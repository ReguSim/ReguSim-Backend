import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { JobResponse } from '../contracts/api-contract';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { DocumentParserService } from './document-parser.service';
import { DocumentsService } from './documents.service';

interface CheckpointFixture {
  jobId: string;
  projectId: string;
  documentId: string;
  sourceSha256: string;
  sourceSizeBytes: number;
  stage: string;
  parsedArtifact: string | null;
  parsedArtifactSha256: string | null;
  passageCount: number;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

describe('resumable document ingestion', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let projectId: string;
  let documents: DocumentsService;
  let jobs: JobsService;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-ingestion-recovery-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-local-token-for-ingestion-recovery';
    ({ databases, projectId, documents, jobs } = createServices());
  });

  afterEach(() => {
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
    vi.restoreAllMocks();
  });

  it('requeues an interrupted import and resumes from a verified parsed checkpoint once', async () => {
    const content = Buffer.from('# Pasal 1\n\nPenyelenggara wajib melaporkan insiden.', 'utf8');
    const queued = queueWithoutStarting(content);
    const document = documents.list(projectId)[0]!;
    const sourcePath = join(
      databases.projectSubpath(projectId, 'source-docs'),
      document.storedName,
    );
    const sourceBeforeRestart = readFileSync(sourcePath);

    const parsed = await new DocumentParserService().parse('md', content);
    const artifactContent = Buffer.from(JSON.stringify(parsed), 'utf8');
    const artifactName = `${queued.id}.parsed.json`;
    writeFileSync(
      join(databases.projectSubpath(projectId, 'ingestion-jobs'), artifactName),
      artifactContent,
      { flag: 'wx', mode: 0o600 },
    );
    const checkpoint = readCheckpoint(databases, projectId, queued.id);
    checkpoint.stage = 'parsed';
    checkpoint.attemptCount = 1;
    checkpoint.parsedArtifact = artifactName;
    checkpoint.parsedArtifactSha256 = createHash('sha256').update(artifactContent).digest('hex');
    checkpoint.passageCount = parsed.passages.length;
    checkpoint.updatedAt = new Date().toISOString();
    databases
      .get(projectId)
      .prepare(
        `UPDATE document_import_checkpoints
         SET stage = ?, data_json = ?, updated_at = ? WHERE job_id = ?`,
      )
      .run(checkpoint.stage, json(checkpoint), checkpoint.updatedAt, queued.id);
    jobs.start(queued.id, 'parsing_structure');

    databases.onModuleDestroy();
    ({ databases, documents, jobs } = createServices(projectId));
    jobs.onModuleInit();
    expect(jobs.get(queued.id)).toMatchObject({
      status: 'queued',
      phase: 'resume_parsed',
      errorCode: null,
    });

    const parseSpy = vi
      .spyOn(DocumentParserService.prototype, 'parse')
      .mockRejectedValue(new Error('Parser tidak boleh dipanggil dari checkpoint parsed.'));
    documents.onModuleInit();
    documents.onModuleInit();
    await vi.waitFor(() => expect(jobs.get(queued.id).status).toBe('completed'), {
      timeout: 5_000,
    });

    expect(parseSpy).not.toHaveBeenCalled();
    const recovered = documents.get(projectId, document.id);
    expect(recovered).toMatchObject({ status: 'ready', passageCount: 2 });
    expect(readFileSync(sourcePath)).toEqual(sourceBeforeRestart);
    expect(createHash('sha256').update(readFileSync(sourcePath)).digest('hex')).toBe(
      document.sha256,
    );
    expect(readCheckpoint(databases, projectId, queued.id)).toMatchObject({
      stage: 'completed',
      documentId: document.id,
      sourceSha256: document.sha256,
    });
    const passageCount = databases
      .get(projectId)
      .prepare('SELECT COUNT(*) AS count FROM passages WHERE document_id = ?')
      .get(document.id) as { count: number };
    expect(passageCount.count).toBe(2);
    const parsedAuditCount = databases
      .get(projectId)
      .prepare(
        `SELECT COUNT(*) AS count FROM audit_entries
         WHERE project_id = ? AND json_extract(data_json, '$.action') = 'document.parsed'`,
      )
      .get(projectId) as { count: number };
    expect(parsedAuditCount.count).toBe(1);
  });

  it('fails closed without indexing passages when the immutable source is corrupted', async () => {
    const content = Buffer.from('# Pasal 2\n\nKewajiban berlaku hari ini.', 'utf8');
    const queued = queueWithoutStarting(content);
    const document = documents.list(projectId)[0]!;
    const sourcePath = join(
      databases.projectSubpath(projectId, 'source-docs'),
      document.storedName,
    );
    const corrupted = Buffer.from(content);
    corrupted[corrupted.length - 2] = corrupted[corrupted.length - 2]! ^ 1;
    writeFileSync(sourcePath, corrupted);

    jobs.onModuleInit();
    documents.onModuleInit();
    await vi.waitFor(() => expect(jobs.get(queued.id).status).toBe('failed'), { timeout: 5_000 });

    expect(jobs.get(queued.id).errorMessage).toContain('Checksum source immutable tidak cocok');
    expect(documents.get(projectId, document.id).status).toBe('failed');
    const passageCount = databases
      .get(projectId)
      .prepare('SELECT COUNT(*) AS count FROM passages WHERE document_id = ?')
      .get(document.id) as { count: number };
    expect(passageCount.count).toBe(0);
  });

  it('enforces the persisted retry budget before parsing again after restart', async () => {
    const queued = queueWithoutStarting(Buffer.from('# Pasal 3\n\nBatas percobaan.', 'utf8'));
    const checkpoint = readCheckpoint(databases, projectId, queued.id);
    checkpoint.stage = 'parsing';
    checkpoint.attemptCount = checkpoint.maxAttempts;
    checkpoint.updatedAt = new Date().toISOString();
    databases
      .get(projectId)
      .prepare(
        `UPDATE document_import_checkpoints
         SET stage = ?, data_json = ?, updated_at = ? WHERE job_id = ?`,
      )
      .run(checkpoint.stage, json(checkpoint), checkpoint.updatedAt, queued.id);
    jobs.start(queued.id, 'parsing_structure');
    const parseSpy = vi.spyOn(DocumentParserService.prototype, 'parse');

    jobs.onModuleInit();
    documents.onModuleInit();
    await vi.waitFor(() => expect(jobs.get(queued.id).status).toBe('failed'), { timeout: 5_000 });

    expect(parseSpy).not.toHaveBeenCalled();
    expect(jobs.get(queued.id)).toMatchObject({
      errorCode: 'DOCUMENT_IMPORT_RETRY_EXHAUSTED',
      errorMessage: `Import dokumen telah mencapai batas ${checkpoint.maxAttempts} percobaan.`,
    });
  });

  it('keeps the multipart controller independent from Fastify toBuffer', () => {
    const controllerSource = readFileSync(join(__dirname, 'documents.controller.ts'), 'utf8');
    expect(controllerSource).not.toContain('.toBuffer(');
    expect(controllerSource).toContain('stageUpload(');
  });

  function queueWithoutStarting(content: Buffer): JobResponse {
    vi.useFakeTimers();
    try {
      return documents.queueImport(
        projectId,
        'regulasi.md',
        content,
        undefined,
        'focus_regulation',
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }

  function createServices(existingProjectId?: string): {
    databases: DatabaseManagerService;
    projectId: string;
    documents: DocumentsService;
    jobs: JobsService;
  } {
    const config = new RuntimeConfigService();
    const nextDatabases = new DatabaseManagerService(config);
    const audit = new AuditService(nextDatabases);
    const evidenceState = new EvidenceStateService(nextDatabases);
    const projects = new ProjectsService(nextDatabases, audit, evidenceState);
    const nextProjectId =
      existingProjectId ??
      projects.create({
        name: 'Import resumable',
        description: '',
        policyQuestion: 'Apa dampak regulasi fokus?',
        classification: 'public',
        retentionDays: 30,
      }).id;
    const nextJobs = new JobsService(nextDatabases);
    const nextDocuments = new DocumentsService(
      config,
      nextDatabases,
      projects,
      nextJobs,
      new DocumentParserService(),
      audit,
      evidenceState,
    );
    return {
      databases: nextDatabases,
      projectId: nextProjectId,
      documents: nextDocuments,
      jobs: nextJobs,
    };
  }
});

function readCheckpoint(
  databases: DatabaseManagerService,
  projectId: string,
  jobId: string,
): CheckpointFixture {
  const checkpoint = readJsonRow<CheckpointFixture>(
    databases.get(projectId),
    'SELECT data_json FROM document_import_checkpoints WHERE job_id = ?',
    jobId,
  );
  if (!checkpoint) throw new Error('Checkpoint fixture tidak ditemukan.');
  return checkpoint;
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
