import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { DiagnosticBundleResponse, JobResponse } from '../contracts/api-contract';
import type { DocumentRecord, Passage } from '../domain/model';
import type { createDiagnosticsSchema } from '../domain/schemas';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRows } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';

type DiagnosticsInput = z.infer<typeof createDiagnosticsSchema>;

const TABLES = [
  'documents',
  'passages',
  'compiler_candidates',
  'stakeholders',
  'obligations',
  'relationships',
  'stakeholder_obligations',
  'assumptions',
  'scenarios',
  'simulation_batches',
  'simulation_runs',
  'simulation_run_traces',
  'reports',
  'chats',
  'chat_messages',
  'audit_entries',
] as const;

const MAX_RAW_PASSAGES = 2_000;
const MAX_RAW_MESSAGES = 1_000;
const DIAGNOSTIC_CONTENT_TYPE = 'application/json; charset=utf-8' as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const diagnosticBundleMetadataSchema = z
  .object({
    id: z.string().uuid(),
    projectId: z.string().uuid().nullable(),
    filename: z.string().min(1).max(100),
    contentType: z.literal(DIAGNOSTIC_CONTENT_TYPE),
    downloadPath: z.string().startsWith('/').max(500),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().min(1),
    rawContentIncluded: z.boolean(),
    redactions: z.array(z.string().min(1).max(200)).max(100),
    createdAt: z.string().min(1).max(100),
  })
  .strict();

export interface DownloadedDiagnostic {
  bundle: DiagnosticBundleResponse;
  path: string;
}

@Injectable()
export class DiagnosticsService {
  constructor(
    private readonly config: RuntimeConfigService,
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
  ) {}

  create(input: DiagnosticsInput): DiagnosticBundleResponse {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const redactions = defaultRedactions(input.includeRawContent);
    const project = input.projectId ? this.projectDiagnostics(input.projectId, input) : null;
    const payload = {
      format: 'regusim-diagnostic-bundle',
      formatVersion: 1,
      id,
      createdAt,
      projectId: input.projectId,
      runtime: {
        applicationVersion: '0.1.0',
        nodeVersion: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        mode: this.config.mode,
        loopbackOnly: true,
        telemetryEnabled: false,
        generationModelConfigured: this.config.ollamaModel !== null,
        embeddingModelConfigured: this.config.ollamaEmbeddingModel !== null,
      },
      project,
      privacy: {
        rawContentIncluded: input.includeRawContent,
        explicitConsentRecorded: input.includeRawContent && input.consent,
        redactions,
        note: 'Diagnostic bundle adalah data lokal sensitif. Periksa kembali sebelum dibagikan ke pihak lain.',
      },
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const filename = `${id}.diagnostic.json`;
    const directory = this.diagnosticsDirectory(input.projectId);
    const path = resolve(directory, filename);
    assertContained(directory, path);
    writeFileSync(path, serialized, { flag: 'wx', mode: 0o600 });
    const response: DiagnosticBundleResponse = {
      id,
      projectId: input.projectId,
      filename,
      contentType: DIAGNOSTIC_CONTENT_TYPE,
      downloadPath: input.projectId
        ? `/projects/${input.projectId}/diagnostics/${id}/download`
        : `/diagnostics/${id}/download`,
      sha256: createHash('sha256').update(serialized).digest('hex'),
      sizeBytes: Buffer.byteLength(serialized),
      rawContentIncluded: input.includeRawContent,
      redactions,
      createdAt,
    };
    if (input.projectId) {
      const database = this.databases.get(input.projectId);
      database
        .prepare(
          `INSERT INTO artifacts(id, project_id, kind, data_json, created_at)
           VALUES (?, ?, 'diagnostic', ?, ?)`,
        )
        .run(id, input.projectId, json(response), createdAt);
      this.audit.append(input.projectId, {
        action: 'diagnostic.created',
        objectType: 'diagnostic',
        objectId: id,
        after: response,
        details: {
          rawContentIncluded: response.rawContentIncluded,
          sizeBytes: response.sizeBytes,
        },
      });
    } else {
      const metadataPath = resolve(directory, `${id}.metadata.json`);
      assertContained(directory, metadataPath);
      writeFileSync(metadataPath, `${JSON.stringify(response, null, 2)}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
    }
    return response;
  }

  download(diagnosticId: string, projectId: string | null): DownloadedDiagnostic {
    if (!UUID_PATTERN.test(diagnosticId)) throw diagnosticNotFound();
    const directory = this.diagnosticsDirectory(projectId);
    const bundle = projectId
      ? this.projectBundle(projectId, diagnosticId)
      : this.globalBundle(directory, diagnosticId);
    if (bundle.filename !== `${diagnosticId}.diagnostic.json`) throw diagnosticNotFound();
    const path = resolve(directory, bundle.filename);
    assertContained(directory, path);
    if (!existsSync(path)) throw diagnosticNotFound();
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size !== bundle.sizeBytes ||
      createHash('sha256').update(readFileSync(path)).digest('hex') !== bundle.sha256
    ) {
      throw new UnprocessableEntityException({
        code: 'DIAGNOSTIC_INTEGRITY_FAILED',
        message: 'Ukuran atau checksum diagnostic bundle tidak cocok.',
      });
    }
    return { bundle, path };
  }

  private projectBundle(projectId: string, diagnosticId: string): DiagnosticBundleResponse {
    this.projects.get(projectId);
    const row = this.databases
      .get(projectId)
      .prepare(
        `SELECT data_json FROM artifacts
         WHERE id = ? AND project_id = ? AND kind = 'diagnostic'`,
      )
      .get(diagnosticId, projectId) as { data_json: string } | undefined;
    if (!row) throw diagnosticNotFound();
    return parseBundleMetadata(row.data_json, diagnosticId, projectId);
  }

  private globalBundle(directory: string, diagnosticId: string): DiagnosticBundleResponse {
    const metadataPath = resolve(directory, `${diagnosticId}.metadata.json`);
    assertContained(directory, metadataPath);
    if (
      !existsSync(metadataPath) ||
      !lstatSync(metadataPath).isFile() ||
      lstatSync(metadataPath).isSymbolicLink() ||
      statSync(metadataPath).size > 1024 * 1024
    ) {
      throw diagnosticNotFound();
    }
    return parseBundleMetadata(readFileSync(metadataPath, 'utf8'), diagnosticId, null);
  }

  private projectDiagnostics(projectId: string, input: DiagnosticsInput) {
    const project = this.projects.get(projectId);
    const database = this.databases.get(projectId);
    const schema = database.prepare('PRAGMA user_version').get() as { user_version: number };
    const sqliteVersion = database.prepare('SELECT sqlite_version() AS version').get() as {
      version: string;
    };
    const integrityRows = database.prepare('PRAGMA integrity_check').all() as Array<
      Record<string, string>
    >;
    const foreignKeyViolations = database.prepare('PRAGMA foreign_key_check').all();
    const auditSummary = database
      .prepare(
        `SELECT COUNT(*) AS count, MAX(sequence) AS latest_sequence
         FROM audit_entries WHERE project_id = ?`,
      )
      .get(projectId) as { count: number; latest_sequence: number | null };
    const latestAudit = database
      .prepare(
        `SELECT entry_hash FROM audit_entries
         WHERE project_id = ? ORDER BY sequence DESC LIMIT 1`,
      )
      .get(projectId) as { entry_hash: string } | undefined;
    const jobs = readJsonRows<JobResponse>(
      database,
      'SELECT data_json FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 500',
      projectId,
    ).map((job) => ({
      id: job.id,
      type: job.type,
      status: job.status,
      progress: job.progress,
      phase: job.phase,
      cancelRequested: job.cancelRequested,
      errorCode: job.errorCode,
    }));
    return {
      project: input.includeRawContent
        ? project
        : {
            id: project.id,
            status: project.status,
            classification: project.classification,
            retentionDays: project.retentionDays,
            schemaVersion: project.schemaVersion,
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
      database: {
        engine: 'node:sqlite',
        sqliteVersion: sqliteVersion.version,
        schemaVersion: schema.user_version,
        integrity: integrityRows.map((row) => Object.values(row)[0] ?? 'unknown'),
        foreignKeyViolationCount: foreignKeyViolations.length,
        tableCounts: Object.fromEntries(
          TABLES.map((table) => {
            const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
              count: number;
            };
            return [table, Number(row.count)];
          }),
        ),
      },
      jobs,
      audit: {
        entryCount: Number(auditSummary.count),
        latestSequence: auditSummary.latest_sequence,
        latestEntryHash: latestAudit?.entry_hash ?? null,
      },
      rawContent: input.includeRawContent ? this.rawContentSamples(projectId) : null,
    };
  }

  private rawContentSamples(projectId: string) {
    const database = this.databases.get(projectId);
    const documents = readJsonRows<DocumentRecord>(
      database,
      'SELECT data_json FROM documents WHERE project_id = ? ORDER BY created_at',
      projectId,
    );
    const passageRows = database
      .prepare(
        `SELECT id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
         FROM passages WHERE project_id = ? ORDER BY document_id, ordinal LIMIT ?`,
      )
      .all(projectId, MAX_RAW_PASSAGES) as unknown as Array<{
      id: string;
      project_id: string;
      document_id: string;
      ordinal: number;
      text: string;
      hierarchy_json: string;
      anchor_json: string;
    }>;
    const passages: Passage[] = passageRows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      documentId: row.document_id,
      ordinal: row.ordinal,
      text: row.text.slice(0, 4_000),
      hierarchy: JSON.parse(row.hierarchy_json) as string[],
      anchor: JSON.parse(row.anchor_json) as Passage['anchor'],
    }));
    const messages = (
      database
        .prepare(
          `SELECT m.data_json FROM chat_messages m
           JOIN chats c ON c.id = m.chat_id
           WHERE c.project_id = ? ORDER BY m.created_at LIMIT ?`,
        )
        .all(projectId, MAX_RAW_MESSAGES) as unknown as Array<{ data_json: string }>
    ).map((row) => redactOversizedChat(JSON.parse(row.data_json) as Record<string, unknown>));
    const passageCount = count(database, 'passages', projectId);
    const messageCount = countChatMessages(database, projectId);
    return {
      documents,
      passages,
      chatMessages: messages,
      truncated: {
        passages: passageCount > passages.length,
        chatMessages: messageCount > messages.length,
      },
      limits: {
        maxPassages: MAX_RAW_PASSAGES,
        maxCharactersPerPassage: 4_000,
        maxChatMessages: MAX_RAW_MESSAGES,
        maxCharactersPerChatMessage: 5_000,
      },
    };
  }

  private diagnosticsDirectory(projectId: string | null): string {
    if (projectId) return this.databases.projectSubpath(projectId, 'diagnostics');
    const applicationRoot = resolve(this.config.dataDirectory, 'app');
    const directory = resolve(applicationRoot, 'diagnostics');
    assertContained(this.config.dataDirectory, applicationRoot);
    assertContained(applicationRoot, directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return directory;
  }
}

function count(
  database: ReturnType<DatabaseManagerService['get']>,
  table: string,
  projectId: string,
) {
  const row = database
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ?`)
    .get(projectId) as { count: number };
  return Number(row.count);
}

function countChatMessages(database: ReturnType<DatabaseManagerService['get']>, projectId: string) {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS count FROM chat_messages m
       JOIN chats c ON c.id = m.chat_id WHERE c.project_id = ?`,
    )
    .get(projectId) as { count: number };
  return Number(row.count);
}

function redactOversizedChat(message: Record<string, unknown>): Record<string, unknown> {
  return {
    ...message,
    content:
      typeof message.content === 'string' ? message.content.slice(0, 5_000) : message.content,
  };
}

function defaultRedactions(includeRawContent: boolean): string[] {
  const redactions = [
    'session_token',
    'environment_variable_values',
    'absolute_paths',
    'source_document_binary_files',
    'job_error_messages',
  ];
  if (!includeRawContent) {
    redactions.push(
      'project_name_description_and_policy_question',
      'document_names_and_metadata',
      'document_text_and_source_anchors',
      'chat_message_content',
    );
  }
  return redactions;
}

function parseBundleMetadata(
  serialized: string,
  diagnosticId: string,
  projectId: string | null,
): DiagnosticBundleResponse {
  let raw: unknown;
  try {
    raw = JSON.parse(serialized) as unknown;
  } catch {
    throw diagnosticNotFound();
  }
  const parsed = diagnosticBundleMetadataSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== diagnosticId || parsed.data.projectId !== projectId) {
    throw diagnosticNotFound();
  }
  const expectedPath = projectId
    ? `/projects/${projectId}/diagnostics/${diagnosticId}/download`
    : `/diagnostics/${diagnosticId}/download`;
  if (
    parsed.data.filename !== `${diagnosticId}.diagnostic.json` ||
    parsed.data.downloadPath !== expectedPath
  ) {
    throw diagnosticNotFound();
  }
  return parsed.data;
}

function diagnosticNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'DIAGNOSTIC_NOT_FOUND',
    message: 'Diagnostic bundle tidak ditemukan.',
  });
}

function assertContained(root: string, target: string): void {
  const relativePath = relative(resolve(root), resolve(target));
  if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new Error('Path diagnostic keluar dari data root yang diizinkan.');
  }
}
