import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type {
  CompilerCandidate,
  DocumentRecord,
  FocusRegulation,
  PolicyDelta,
} from '../domain/model';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { DocumentParserService } from './document-parser.service';
import { DocumentsService } from './documents.service';

describe('document role and provenance metadata invariants', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let documents: DocumentsService;
  let jobs: JobsService;
  let projects: ProjectsService;
  let projectId: string;
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-document-invariants-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-token-document-invariants';
    const config = new RuntimeConfigService();
    databases = new DatabaseManagerService(config);
    const audit = new AuditService(databases);
    const evidenceState = new EvidenceStateService(databases);
    projects = new ProjectsService(databases, audit, evidenceState);
    jobs = new JobsService(databases);
    documents = new DocumentsService(
      config,
      databases,
      projects,
      jobs,
      new DocumentParserService(),
      audit,
      evidenceState,
    );
    projectId = projects.create({
      name: 'Document invariant fixture',
      description: '',
      policyQuestion: 'Apa perubahan aturan terbaru?',
      classification: 'public',
      retentionDays: 30,
    }).id;
  });

  afterEach(() => {
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
    restore('REGUSIM_LOCAL_TOKEN', previous.localToken);
    vi.restoreAllMocks();
  });

  it('defaults an omitted upload role to an explicitly declared context role', async () => {
    const job = documents.queueImport(
      projectId,
      'context.md',
      Buffer.from('# Context\n\nPenyelenggara wajib menyimpan bukti.', 'utf8'),
    );
    await vi.waitFor(() => expect(jobs.get(job.id).status).toBe('completed'));

    expect(documents.list(projectId)).toMatchObject([
      { role: 'context', roleDeclared: true, status: 'ready' },
    ]);
  });

  it('rejects context to focus role changes after a compiler candidate exists', () => {
    const document = seedDocumentCandidate('context');

    expectLocked(() =>
      documents.updateMetadata(projectId, document.id, { role: 'focus_regulation' }),
    );

    expect(documents.get(projectId, document.id)).toMatchObject({ role: 'context' });
    expect(
      databases
        .get(projectId)
        .prepare('SELECT COUNT(*) AS count FROM focus_regulations WHERE document_id = ?')
        .get(document.id),
    ).toMatchObject({ count: 0 });
  });

  it('rejects focus to context role changes after its policy delta is approved', () => {
    const document = seedDocumentCandidate('focus_regulation');
    const database = databases.get(projectId);
    const now = new Date().toISOString();
    const baseline = projects.get(projectId).baselineBinding!;
    const focus: FocusRegulation = {
      id: randomUUID(),
      projectId,
      documentId: document.id,
      baseline,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    };
    const delta: PolicyDelta = {
      id: randomUUID(),
      projectId,
      focusRegulationId: focus.id,
      documentId: document.id,
      baseline,
      candidateIds: [],
      reviewStatus: 'approved',
      reviewerNote: 'approved fixture',
      operations: [],
      createdAt: now,
      reviewedAt: now,
    };
    database
      .prepare(
        `INSERT INTO focus_regulations(
           id, project_id, document_id, status, data_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(focus.id, projectId, document.id, focus.status, json(focus), now, now);
    database
      .prepare(
        `INSERT INTO policy_deltas(
           id, project_id, focus_regulation_id, document_id, review_status,
           data_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(delta.id, projectId, focus.id, document.id, 'approved', json(delta), now, now);

    expectLocked(() => documents.updateMetadata(projectId, document.id, { role: 'context' }));

    expect(documents.get(projectId, document.id)).toMatchObject({ role: 'focus_regulation' });
    expect(
      database.prepare('SELECT review_status FROM policy_deltas WHERE id = ?').get(delta.id),
    ).toMatchObject({ review_status: 'approved' });
  });

  it('rejects provenance-affecting metadata edits after candidate extraction', () => {
    const document = seedDocumentCandidate('focus_regulation');

    expectLocked(() =>
      documents.updateMetadata(projectId, document.id, {
        issuer: 'Issuer yang diubah',
        effectiveAt: '2027-01-01',
      }),
    );

    expect(documents.get(projectId, document.id)).toMatchObject({
      issuer: 'Regulator Fixture',
      effectiveAt: '2026-08-01',
    });
  });

  function seedDocumentCandidate(role: 'context' | 'focus_regulation'): DocumentRecord {
    const now = new Date().toISOString();
    const document: DocumentRecord = {
      id: randomUUID(),
      projectId,
      originalName: `${role}.md`,
      storedName: `${randomUUID()}.md`,
      kind: 'md',
      role,
      roleDeclared: true,
      sha256: randomUUID().replaceAll('-', '').padEnd(64, '0'),
      sizeBytes: 120,
      issuer: 'Regulator Fixture',
      title: 'Aturan Fixture',
      number: 'FIX/2026',
      publishedAt: '2026-07-16',
      effectiveAt: '2026-08-01',
      officialStatus: 'official',
      version: '1',
      language: 'id',
      parserVersion: 'fixture',
      status: 'ready',
      warnings: [],
      passageCount: 1,
      pageCount: null,
      hasTextLayer: true,
      ocrGenerated: false,
      importedAt: now,
    };
    const passageId = randomUUID();
    const anchor = {
      documentId: document.id,
      page: null,
      section: 'Pasal 1',
      paragraph: 1,
      startOffset: 0,
      endOffset: 46,
      excerpt: 'Penyelenggara wajib menyimpan bukti pelaporan.',
    };
    const candidate: CompilerCandidate = {
      id: randomUUID(),
      projectId,
      passageId,
      sourceAnchor: anchor,
      modality: 'obligation',
      actorCandidate: 'Penyelenggara',
      action: 'menyimpan bukti pelaporan',
      object: 'bukti pelaporan',
      trigger: null,
      deadline: null,
      frequency: null,
      threshold: null,
      exception: null,
      sanctionOrConsequence: null,
      sector: 'keuangan',
      extractionConfidence: 0.9,
      provenance: { kind: 'derived', evidenceIds: [passageId], confidence: 0.9 },
      reviewStatus: 'pending',
      validationIssues: [],
      reviewerNote: null,
      materializedStakeholderId: null,
      materializedObligationId: null,
      extractionModelManifest: null,
      extractionPromptManifest: null,
      createdAt: now,
      reviewedAt: null,
    };
    const database = databases.get(projectId);
    database
      .prepare(
        `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(document.id, projectId, document.sha256, document.status, json(document), now, now);
    database
      .prepare(
        `INSERT INTO passages(
           id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(passageId, projectId, document.id, 0, anchor.excerpt, json(['Pasal 1']), json(anchor));
    database
      .prepare(
        `INSERT INTO compiler_candidates(
           id, project_id, passage_id, review_status, data_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(candidate.id, projectId, passageId, 'pending', json(candidate), now, now);
    return document;
  }
});

function expectLocked(operation: () => unknown): void {
  try {
    operation();
    throw new Error('Expected DOCUMENT_METADATA_LOCKED');
  } catch (error) {
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'DOCUMENT_METADATA_LOCKED',
    });
  }
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
