import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleInit,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  createWriteStream,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';
import type {
  DocumentKind,
  DocumentRecord,
  DocumentRole,
  FocusRegulation,
  Passage,
} from '../domain/model';
import type { documentManifestSchema, updateDocumentMetadataSchema } from '../domain/schemas';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow, readJsonRows, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { DocumentParserService, type ParsedDocument } from './document-parser.service';

type DocumentMetadataInput = z.infer<typeof updateDocumentMetadataSchema>;
type DocumentManifestInput = z.infer<typeof documentManifestSchema>;

export interface DocumentSearchResult {
  passage: Passage;
  rank: number;
}

export interface PendingDocumentUpload {
  filename: string;
  buffer: Buffer;
  role?: DocumentRole;
}

export interface StagedDocumentUpload {
  projectId: string;
  originalName: string;
  kind: DocumentKind;
  mimeType: string;
  stagingPath: string;
  sha256: string;
  sizeBytes: number;
}

type ImportCheckpointStage =
  'source_committed' | 'parsing' | 'parsed' | 'indexing' | 'indexed' | 'completed';

interface DocumentImportCheckpoint {
  jobId: string;
  projectId: string;
  documentId: string;
  sourceSha256: string;
  sourceSizeBytes: number;
  stage: ImportCheckpointStage;
  parsedArtifact: string | null;
  parsedArtifactSha256: string | null;
  passageCount: number;
  indexedPassageCount: number;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

class DocumentImportFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DocumentImportFailure';
  }
}

@Injectable()
export class DocumentsService implements OnModuleInit {
  private readonly activeImports = new Set<string>();

  constructor(
    private readonly config: RuntimeConfigService,
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly jobs: JobsService,
    private readonly parser: DocumentParserService,
    private readonly audit: AuditService,
    private readonly evidenceState: EvidenceStateService,
  ) {}

  onModuleInit(): void {
    for (const resumable of this.jobs.recoverDocumentImports()) {
      this.scheduleImport(resumable.documentId, resumable.jobId);
    }
  }

  queueImport(
    projectId: string,
    filename: string,
    buffer: Buffer,
    idempotencyKey?: string,
    role?: DocumentRole,
  ) {
    const staged = this.stageBuffer(projectId, filename, buffer);
    try {
      return this.queueStagedImport(staged, idempotencyKey, role);
    } finally {
      this.discardStagedUpload(staged);
    }
  }

  async stageUpload(
    projectId: string,
    filename: string,
    mimeType: string,
    stream: Readable,
  ): Promise<StagedDocumentUpload> {
    this.projects.assertMutable(projectId);
    const originalName = validateFilename(filename);
    const kind = kindFromFilename(originalName);
    validateMimeType(kind, mimeType);
    const stagingRoot = this.databases.projectSubpath(projectId, 'ingestion-staging');
    mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    const stagingPath = join(stagingRoot, `${randomUUID()}.upload`);
    const hash = createHash('sha256');
    let sizeBytes = 0;
    let prefix = Buffer.alloc(0);
    const inspector = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        sizeBytes += chunk.length;
        if (sizeBytes > this.config.maxFileBytes) {
          callback(
            new PayloadTooLargeException({
              code: 'FILE_TOO_LARGE',
              message: `Ukuran file melebihi batas ${this.config.maxFileBytes} byte.`,
            }),
          );
          return;
        }
        hash.update(chunk);
        if (prefix.length < 16) {
          prefix = Buffer.concat([prefix, chunk.subarray(0, 16 - prefix.length)]);
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        stream,
        inspector,
        createWriteStream(stagingPath, { flags: 'wx', mode: 0o600 }),
      );
      if (sizeBytes === 0) {
        throw new ConflictException({ code: 'EMPTY_DOCUMENT', message: 'File dokumen kosong.' });
      }
      validateFileSignature(kind, prefix);
      return {
        projectId,
        originalName,
        kind,
        mimeType: normalizeMimeType(mimeType),
        stagingPath,
        sha256: hash.digest('hex'),
        sizeBytes,
      };
    } catch (error) {
      rmSync(stagingPath, { force: true });
      throw error;
    }
  }

  queueStagedImport(staged: StagedDocumentUpload, idempotencyKey?: string, role?: DocumentRole) {
    const { projectId } = staged;
    this.projects.assertMutable(projectId);
    this.assertStagedUpload(staged);
    // An omitted role is a deliberate project-context import, never a legacy escape hatch.
    // Focus regulations must therefore be selected explicitly by the caller.
    const resolvedRole: DocumentRole = role ?? 'context';
    const create = () => {
      const existing = readJsonRow<DocumentRecord>(
        this.databases.get(projectId),
        'SELECT data_json FROM documents WHERE project_id = ? AND sha256 = ?',
        projectId,
        staged.sha256,
      );
      if (existing) {
        if ((existing.role ?? 'context') !== resolvedRole) {
          throw new ConflictException({
            code: 'DOCUMENT_ROLE_CONFLICT',
            message: 'Dokumen dengan hash yang sama sudah diimpor menggunakan role berbeda.',
          });
        }
        const completedJob = this.jobs.create(projectId, 'document_import', 'duplicate_detected');
        const job = this.jobs.complete(completedJob.id, existing.id);
        return { id: job.id, value: job };
      }
      this.commitImmutableSource(staged);
      const document = this.createDocumentRecord(
        projectId,
        staged.originalName,
        staged.kind,
        staged.sha256,
        staged.sizeBytes,
        resolvedRole,
        true,
      );
      const job = this.jobs.create(projectId, 'document_import');
      this.createImportCheckpoint(document, job.id);
      this.scheduleImport(document.id, job.id);
      return { id: job.id, value: job };
    };
    if (idempotencyKey) {
      return this.projects.withIdempotency(
        projectId,
        'document.import',
        idempotencyKey,
        create,
        (jobId) => this.jobs.get(jobId),
      );
    }
    return transaction(this.databases.get(projectId), create).value;
  }

  discardStagedUpload(staged: StagedDocumentUpload): void {
    rmSync(staged.stagingPath, { force: true });
  }

  validateImportBatch(projectId: string, uploads: PendingDocumentUpload[]): void {
    this.projects.assertMutable(projectId);
    for (const upload of uploads) {
      const { safeName, kind } = this.validateImport(projectId, upload.filename, upload.buffer);
      validateFileSignature(kind, upload.buffer.subarray(0, 16));
      void safeName;
    }
  }

  list(projectId: string): DocumentRecord[] {
    this.projects.get(projectId);
    return readJsonRows<DocumentRecord>(
      this.databases.get(projectId),
      'SELECT data_json FROM documents WHERE project_id = ? ORDER BY created_at',
      projectId,
    );
  }

  get(projectId: string, documentId: string): DocumentRecord {
    const document = readJsonRow<DocumentRecord>(
      this.databases.get(projectId),
      'SELECT data_json FROM documents WHERE id = ? AND project_id = ?',
      documentId,
      projectId,
    );
    if (!document) {
      throw new NotFoundException({
        code: 'DOCUMENT_NOT_FOUND',
        message: 'Dokumen tidak ditemukan.',
      });
    }
    return document;
  }

  updateMetadata(
    projectId: string,
    documentId: string,
    input: DocumentMetadataInput,
  ): DocumentRecord {
    this.projects.assertMutable(projectId);
    const current = this.get(projectId, documentId);
    const updated: DocumentRecord = {
      ...current,
      ...input,
      id: current.id,
      projectId,
      role: input.role ?? current.role ?? 'context',
      roleDeclared: input.role === undefined ? (current.roleDeclared ?? false) : true,
    };
    const changedFields = metadataChanges(current, updated, input);
    if (changedFields.length === 0) return current;
    this.assertMetadataMutable(projectId, documentId, changedFields);
    return transaction(this.databases.get(projectId), () => {
      this.saveDocument(updated);
      if (updated.role === 'focus_regulation') {
        this.ensureFocusRegulation(updated);
      } else if ((current.role ?? 'context') === 'focus_regulation') {
        this.databases
          .get(projectId)
          .prepare('DELETE FROM focus_regulations WHERE project_id = ? AND document_id = ?')
          .run(projectId, documentId);
      }
      this.audit.append(projectId, {
        action: 'document.metadata_updated',
        objectType: 'document',
        objectId: documentId,
        before: current,
        after: updated,
        details: { filename: current.originalName },
      });
      this.evidenceState.invalidate(projectId, 'document_metadata_updated', documentId);
      return updated;
    });
  }

  private assertMetadataMutable(
    projectId: string,
    documentId: string,
    changedFields: string[],
  ): void {
    const database = this.databases.get(projectId);
    const dependency = database
      .prepare(
        `SELECT 'compiler_candidate' AS kind
           FROM compiler_candidates c
           JOIN passages p ON p.id = c.passage_id
          WHERE c.project_id = ? AND p.document_id = ?
          LIMIT 1`,
      )
      .get(projectId, documentId) as { kind: string } | undefined;
    const proposal = database
      .prepare(
        `SELECT 'graph_change_set' AS kind FROM graph_change_sets
          WHERE project_id = ? AND document_id = ?
         UNION ALL
         SELECT 'policy_delta' AS kind FROM policy_deltas
          WHERE project_id = ? AND document_id = ?
         LIMIT 1`,
      )
      .get(projectId, documentId, projectId, documentId) as { kind: string } | undefined;
    if (!dependency && !proposal) return;
    throw new ConflictException({
      code: 'DOCUMENT_METADATA_LOCKED',
      message:
        'Role dan metadata provenance dokumen tidak dapat diubah setelah candidate atau proposal graph dibuat.',
      details: {
        dependency: dependency?.kind ?? proposal?.kind ?? 'graph_proposal',
        changedFields,
      },
    });
  }

  applyManifest(projectId: string, input: DocumentManifestInput) {
    this.projects.assertMutable(projectId);
    const documents = this.list(projectId);
    const updated: DocumentRecord[] = [];
    const errors: Array<{ filename: string; code: string; message: string }> = [];
    for (const entry of input.documents) {
      const matches = documents.filter((document) => document.originalName === entry.filename);
      if (matches.length === 0) {
        errors.push({
          filename: entry.filename,
          code: 'DOCUMENT_NOT_IMPORTED',
          message: 'File belum diimpor ke project.',
        });
        continue;
      }
      if (matches.length > 1) {
        errors.push({
          filename: entry.filename,
          code: 'AMBIGUOUS_FILENAME',
          message: 'Nama file cocok dengan lebih dari satu dokumen.',
        });
        continue;
      }
      updated.push(
        this.updateMetadata(projectId, matches[0]!.id, {
          ...entry.metadata,
          role: entry.role ?? entry.metadata.role,
        }),
      );
    }
    return { updated, errors };
  }

  getPassage(projectId: string, passageId: string): Passage {
    const database = this.databases.get(projectId);
    const row = database
      .prepare(
        `SELECT id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
         FROM passages WHERE id = ? AND project_id = ?`,
      )
      .get(passageId, projectId) as PassageRow | undefined;
    if (!row) {
      throw new NotFoundException({
        code: 'PASSAGE_NOT_FOUND',
        message: 'Passage tidak ditemukan.',
      });
    }
    return mapPassage(row);
  }

  search(projectId: string, query: string, limit = 20): DocumentSearchResult[] {
    this.projects.get(projectId);
    const matchQuery = toFtsQuery(query);
    if (!matchQuery) {
      return [];
    }
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = this.databases
      .get(projectId)
      .prepare(
        `SELECT p.id, p.project_id, p.document_id, p.ordinal, p.text, p.hierarchy_json,
                p.anchor_json, bm25(passages_fts) AS rank
         FROM passages_fts
         JOIN passages p ON p.id = passages_fts.passage_id
         WHERE passages_fts MATCH ? AND p.project_id = ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(matchQuery, projectId, safeLimit) as unknown as Array<PassageRow & { rank: number }>;
    return rows.map((row) => ({ passage: mapPassage(row), rank: Number(row.rank) }));
  }

  private createDocumentRecord(
    projectId: string,
    originalName: string,
    kind: DocumentKind,
    sha256: string,
    sizeBytes: number,
    role: DocumentRole,
    roleDeclared: boolean,
  ): DocumentRecord {
    const now = new Date().toISOString();
    const storedName = `${sha256}.${kind}`;
    const sourcePath = join(this.databases.projectSubpath(projectId, 'source-docs'), storedName);
    if (!existsSync(sourcePath)) {
      throw new Error('Immutable source belum dikomit sebelum record dokumen dibuat.');
    }
    const document: DocumentRecord = {
      id: randomUUID(),
      projectId,
      originalName,
      storedName,
      kind,
      role,
      roleDeclared,
      sha256,
      sizeBytes,
      issuer: null,
      title: null,
      number: null,
      publishedAt: null,
      effectiveAt: null,
      officialStatus: 'unknown',
      version: '1',
      language: 'id',
      parserVersion: 'regusim-structure-parser/1.0.0',
      status: 'processing',
      warnings: [],
      passageCount: 0,
      pageCount: null,
      hasTextLayer: null,
      ocrGenerated: false,
      importedAt: now,
    };
    this.databases
      .get(projectId)
      .prepare(
        `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(document.id, projectId, sha256, document.status, json(document), now, now);
    if (role === 'focus_regulation') this.ensureFocusRegulation(document);
    this.audit.append(projectId, {
      action: 'document.imported',
      objectType: 'document',
      objectId: document.id,
      after: { ...document, storedName: '[immutable-source]' },
      details: { filename: originalName, sha256, sizeBytes },
    });
    this.evidenceState.invalidate(projectId, 'document_imported', document.id);
    return document;
  }

  private validateImport(projectId: string, filename: string, buffer: Buffer) {
    this.projects.assertMutable(projectId);
    const safeName = validateFilename(filename);
    const kind = kindFromFilename(safeName);
    if (buffer.length === 0) {
      throw new ConflictException({ code: 'EMPTY_DOCUMENT', message: 'File dokumen kosong.' });
    }
    if (buffer.length > this.config.maxFileBytes) {
      throw new PayloadTooLargeException({
        code: 'FILE_TOO_LARGE',
        message: `Ukuran file melebihi batas ${this.config.maxFileBytes} byte.`,
      });
    }
    return { safeName, kind };
  }

  private stageBuffer(projectId: string, filename: string, buffer: Buffer): StagedDocumentUpload {
    const { safeName, kind } = this.validateImport(projectId, filename, buffer);
    validateFileSignature(kind, buffer.subarray(0, 16));
    const stagingRoot = this.databases.projectSubpath(projectId, 'ingestion-staging');
    mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    const stagingPath = join(stagingRoot, `${randomUUID()}.upload`);
    writeFileSync(stagingPath, buffer, { flag: 'wx', mode: 0o600 });
    return {
      projectId,
      originalName: safeName,
      kind,
      mimeType: defaultMimeType(kind),
      stagingPath,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      sizeBytes: buffer.length,
    };
  }

  private assertStagedUpload(staged: StagedDocumentUpload): void {
    const stagingRoot = this.databases.projectSubpath(staged.projectId, 'ingestion-staging');
    const relativePath = relative(stagingRoot, staged.stagingPath);
    if (
      relativePath.startsWith('..') ||
      isAbsolute(relativePath) ||
      basename(staged.stagingPath) !== `${basename(staged.stagingPath, '.upload')}.upload` ||
      !existsSync(staged.stagingPath)
    ) {
      throw new BadRequestException({
        code: 'INVALID_STAGED_UPLOAD',
        message: 'File staging upload tidak valid.',
      });
    }
    const stat = statSync(staged.stagingPath);
    if (!stat.isFile() || stat.size !== staged.sizeBytes) {
      throw new BadRequestException({
        code: 'STAGED_UPLOAD_SIZE_MISMATCH',
        message: 'Ukuran file staging berubah sebelum dikomit.',
      });
    }
  }

  private commitImmutableSource(staged: StagedDocumentUpload): void {
    this.assertStagedUpload(staged);
    const sourceRoot = this.databases.projectSubpath(staged.projectId, 'source-docs');
    mkdirSync(sourceRoot, { recursive: true, mode: 0o700 });
    const target = join(sourceRoot, `${staged.sha256}.${staged.kind}`);
    if (existsSync(target)) {
      const targetStat = statSync(target);
      if (
        !targetStat.isFile() ||
        targetStat.size !== staged.sizeBytes ||
        hashFileSync(target) !== staged.sha256
      ) {
        throw new ConflictException({
          code: 'IMMUTABLE_SOURCE_CONFLICT',
          message: 'Source immutable dengan digest yang sama tidak cocok dengan upload.',
        });
      }
      this.discardStagedUpload(staged);
      return;
    }
    renameSync(staged.stagingPath, target);
  }

  private createImportCheckpoint(document: DocumentRecord, jobId: string): void {
    const now = new Date().toISOString();
    const checkpoint: DocumentImportCheckpoint = {
      jobId,
      projectId: document.projectId,
      documentId: document.id,
      sourceSha256: document.sha256,
      sourceSizeBytes: document.sizeBytes,
      stage: 'source_committed',
      parsedArtifact: null,
      parsedArtifactSha256: null,
      passageCount: 0,
      indexedPassageCount: 0,
      attemptCount: 0,
      maxAttempts: 3,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.databases
      .get(document.projectId)
      .prepare(
        `INSERT INTO document_import_checkpoints(
          job_id, project_id, document_id, stage, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(jobId, document.projectId, document.id, checkpoint.stage, json(checkpoint), now, now);
  }

  private getImportCheckpoint(projectId: string, jobId: string): DocumentImportCheckpoint {
    const checkpoint = readJsonRow<DocumentImportCheckpoint>(
      this.databases.get(projectId),
      'SELECT data_json FROM document_import_checkpoints WHERE job_id = ? AND project_id = ?',
      jobId,
      projectId,
    );
    if (!checkpoint) {
      throw new Error('Checkpoint import dokumen tidak ditemukan.');
    }
    return checkpoint;
  }

  private updateImportCheckpoint(
    current: DocumentImportCheckpoint,
    patch: Partial<
      Pick<
        DocumentImportCheckpoint,
        | 'stage'
        | 'parsedArtifact'
        | 'parsedArtifactSha256'
        | 'passageCount'
        | 'indexedPassageCount'
        | 'attemptCount'
        | 'lastError'
      >
    >,
  ): DocumentImportCheckpoint {
    const updated: DocumentImportCheckpoint = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.databases
      .get(current.projectId)
      .prepare(
        `UPDATE document_import_checkpoints
         SET stage = ?, data_json = ?, updated_at = ? WHERE job_id = ?`,
      )
      .run(updated.stage, json(updated), updated.updatedAt, updated.jobId);
    return updated;
  }

  private scheduleImport(documentId: string, jobId: string): void {
    setImmediate(() => {
      void this.processImport(documentId, jobId);
    });
  }

  private async processImport(documentId: string, jobId: string): Promise<void> {
    if (this.activeImports.has(jobId)) return;
    this.activeImports.add(jobId);
    const initialJob = this.jobs.get(jobId);
    const projectId = initialJob.projectId;
    try {
      let checkpoint = this.getImportCheckpoint(projectId, jobId);
      if (checkpoint.documentId !== documentId) {
        throw new Error('Checkpoint import tidak cocok dengan dokumen target.');
      }
      const document = this.get(projectId, documentId);
      if (checkpoint.stage === 'completed') {
        this.jobs.complete(jobId, documentId);
        return;
      }
      this.jobs.start(jobId, 'verifying_immutable_source');
      if (this.jobs.isCancellationRequested(jobId)) {
        this.jobs.cancel(jobId);
        return;
      }
      const sourcePath = join(
        this.databases.projectSubpath(projectId, 'source-docs'),
        document.storedName,
      );
      const sourceStat = statSync(sourcePath);
      if (
        !sourceStat.isFile() ||
        sourceStat.size !== checkpoint.sourceSizeBytes ||
        hashFileSync(sourcePath) !== checkpoint.sourceSha256 ||
        checkpoint.sourceSha256 !== document.sha256
      ) {
        throw new Error(
          'Checksum source immutable tidak cocok; import dihentikan untuk mencegah korupsi.',
        );
      }
      let parsed: ParsedDocument;
      if (checkpoint.stage === 'indexed') {
        this.finalizeImport(document, checkpoint);
        return;
      }
      if (
        (checkpoint.stage === 'parsed' || checkpoint.stage === 'indexing') &&
        checkpoint.parsedArtifact &&
        checkpoint.parsedArtifactSha256
      ) {
        try {
          parsed = this.loadParsedArtifact(checkpoint);
          this.jobs.progress(jobId, 0.65, 'resuming_from_parsed_checkpoint');
        } catch {
          this.discardParsedArtifact(checkpoint);
          checkpoint = this.updateImportCheckpoint(checkpoint, {
            stage: 'source_committed',
            parsedArtifact: null,
            parsedArtifactSha256: null,
            passageCount: 0,
            indexedPassageCount: 0,
            lastError: 'Parsed checkpoint tidak valid; parsing diulang dari source immutable.',
          });
          parsed = await this.parseAndCheckpoint(document, checkpoint, sourcePath);
          checkpoint = this.getImportCheckpoint(projectId, jobId);
        }
      } else {
        parsed = await this.parseAndCheckpoint(document, checkpoint, sourcePath);
        checkpoint = this.getImportCheckpoint(projectId, jobId);
      }
      if (this.jobs.isCancellationRequested(jobId)) {
        this.jobs.cancel(jobId);
        return;
      }
      checkpoint = this.updateImportCheckpoint(checkpoint, { stage: 'indexing', lastError: null });
      this.jobs.progress(jobId, 0.75, 'indexing_passages');
      const database = this.databases.get(projectId);
      const indexedPassageCount = checkpoint.indexedPassageCount ?? 0;
      if (indexedPassageCount === 0) {
        database
          .prepare(
            'DELETE FROM passages_fts WHERE passage_id IN (SELECT id FROM passages WHERE document_id = ?)',
          )
          .run(documentId);
        database.prepare('DELETE FROM passages WHERE document_id = ?').run(documentId);
      }
      for (let start = indexedPassageCount; start < parsed.passages.length; start += 250) {
        const batch = parsed.passages.slice(start, start + 250);
        transaction(database, () => {
          const insertPassage = database.prepare(
            `INSERT INTO passages(id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          const insertFts = database.prepare(
            'INSERT INTO passages_fts(passage_id, document_id, text, hierarchy) VALUES (?, ?, ?, ?)',
          );
          for (const parsedPassage of batch) {
            const passageId = stablePassageId(documentId, parsedPassage.ordinal);
            const anchor = { ...parsedPassage.anchor, documentId };
            insertPassage.run(
              passageId,
              projectId,
              documentId,
              parsedPassage.ordinal,
              parsedPassage.text,
              json(parsedPassage.hierarchy),
              json(anchor),
            );
            insertFts.run(
              passageId,
              documentId,
              parsedPassage.text,
              parsedPassage.hierarchy.join(' / '),
            );
          }
        });
        checkpoint = this.updateImportCheckpoint(checkpoint, {
          stage: 'indexing',
          indexedPassageCount: start + batch.length,
          lastError: null,
        });
        this.jobs.progress(
          jobId,
          0.75 + ((start + batch.length) / Math.max(parsed.passages.length, 1)) * 0.2,
          `indexing_passages:${start + batch.length}/${parsed.passages.length}`,
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      transaction(database, () => {
        const updated: DocumentRecord = {
          ...document,
          status: parsed.hasTextLayer ? 'ready' : 'needs_review',
          warnings: parsed.warnings,
          passageCount: parsed.passages.length,
          pageCount: parsed.pageCount,
          hasTextLayer: parsed.hasTextLayer,
          ocrGenerated: parsed.ocrGenerated,
        };
        this.saveDocument(updated);
        if (updated.role === 'focus_regulation') this.updateFocusStatus(updated, 'ready');
        checkpoint = this.updateImportCheckpoint(checkpoint, {
          stage: 'indexed',
          passageCount: parsed.passages.length,
          indexedPassageCount: parsed.passages.length,
          lastError: null,
        });
      });
      this.finalizeImport(document, checkpoint);
    } catch (error) {
      const document = this.get(projectId, documentId);
      const message = safeError(error);
      const checkpoint = this.getImportCheckpoint(projectId, jobId);
      this.updateImportCheckpoint(checkpoint, { lastError: message });
      this.saveDocument({
        ...document,
        status: 'failed',
        warnings: [...document.warnings, message],
      });
      if (document.role === 'focus_regulation') this.updateFocusStatus(document, 'failed');
      this.jobs.fail(
        jobId,
        error instanceof DocumentImportFailure ? error.code : 'DOCUMENT_PARSE_FAILED',
        message,
      );
    } finally {
      this.activeImports.delete(jobId);
    }
  }

  private async parseAndCheckpoint(
    document: DocumentRecord,
    current: DocumentImportCheckpoint,
    sourcePath: string,
  ): Promise<ParsedDocument> {
    if (current.attemptCount >= current.maxAttempts) {
      throw new DocumentImportFailure(
        'DOCUMENT_IMPORT_RETRY_EXHAUSTED',
        `Import dokumen telah mencapai batas ${current.maxAttempts} percobaan.`,
      );
    }
    let checkpoint = this.updateImportCheckpoint(current, {
      stage: 'parsing',
      attemptCount: current.attemptCount + 1,
      lastError: null,
    });
    this.jobs.progress(current.jobId, 0.2, 'parsing_structure');
    const parsed = await this.parser.parseFile(document.kind, sourcePath);
    this.jobs.progress(current.jobId, 0.5, 'chunking_passages');
    const artifact = this.persistParsedArtifact(checkpoint, parsed);
    checkpoint = this.updateImportCheckpoint(checkpoint, {
      stage: 'parsed',
      parsedArtifact: artifact.filename,
      parsedArtifactSha256: artifact.sha256,
      passageCount: parsed.passages.length,
      lastError: null,
    });
    void checkpoint;
    return parsed;
  }

  private persistParsedArtifact(
    checkpoint: DocumentImportCheckpoint,
    parsed: ParsedDocument,
  ): { filename: string; sha256: string } {
    const root = this.databases.projectSubpath(checkpoint.projectId, 'ingestion-jobs');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const filename = `${checkpoint.jobId}.parsed.json`;
    const target = join(root, filename);
    const temporary = join(root, `${checkpoint.jobId}.${randomUUID()}.tmp`);
    const content = Buffer.from(JSON.stringify(parsed), 'utf8');
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    rmSync(target, { force: true });
    renameSync(temporary, target);
    return { filename, sha256: createHash('sha256').update(content).digest('hex') };
  }

  private loadParsedArtifact(checkpoint: DocumentImportCheckpoint): ParsedDocument {
    if (!checkpoint.parsedArtifact || !checkpoint.parsedArtifactSha256) {
      throw new Error('Checkpoint parsed tidak lengkap.');
    }
    if (basename(checkpoint.parsedArtifact) !== checkpoint.parsedArtifact) {
      throw new Error('Path artifact parsed tidak valid.');
    }
    const path = join(
      this.databases.projectSubpath(checkpoint.projectId, 'ingestion-jobs'),
      checkpoint.parsedArtifact,
    );
    const content = readFileSync(path);
    if (createHash('sha256').update(content).digest('hex') !== checkpoint.parsedArtifactSha256) {
      throw new Error('Checksum artifact parsed tidak cocok.');
    }
    const parsed = JSON.parse(content.toString('utf8')) as ParsedDocument;
    if (!Array.isArray(parsed.passages) || parsed.passages.length !== checkpoint.passageCount) {
      throw new Error('Isi artifact parsed tidak cocok dengan checkpoint.');
    }
    return parsed;
  }

  private discardParsedArtifact(checkpoint: DocumentImportCheckpoint): void {
    if (
      !checkpoint.parsedArtifact ||
      basename(checkpoint.parsedArtifact) !== checkpoint.parsedArtifact
    ) {
      return;
    }
    rmSync(
      join(
        this.databases.projectSubpath(checkpoint.projectId, 'ingestion-jobs'),
        checkpoint.parsedArtifact,
      ),
      { force: true },
    );
  }

  private finalizeImport(document: DocumentRecord, checkpoint: DocumentImportCheckpoint): void {
    const current = this.get(document.projectId, document.id);
    this.audit.append(document.projectId, {
      action: 'document.parsed',
      objectType: 'document',
      objectId: document.id,
      details: {
        passageCount: current.passageCount,
        pageCount: current.pageCount ?? 0,
        hasTextLayer: current.hasTextLayer ?? false,
      },
    });
    this.evidenceState.invalidate(document.projectId, 'document_reparsed', document.id);
    const completed = this.updateImportCheckpoint(checkpoint, {
      stage: 'completed',
      lastError: null,
    });
    this.discardParsedArtifact(completed);
    this.jobs.complete(checkpoint.jobId, document.id);
  }

  private saveDocument(document: DocumentRecord): void {
    this.databases
      .get(document.projectId)
      .prepare('UPDATE documents SET status = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run(document.status, json(document), new Date().toISOString(), document.id);
  }

  private ensureFocusRegulation(document: DocumentRecord): FocusRegulation {
    const database = this.databases.get(document.projectId);
    const existing = readJsonRow<FocusRegulation>(
      database,
      'SELECT data_json FROM focus_regulations WHERE document_id = ? AND project_id = ?',
      document.id,
      document.projectId,
    );
    if (existing) return existing;
    const now = new Date().toISOString();
    const focus: FocusRegulation = {
      id: randomUUID(),
      projectId: document.projectId,
      documentId: document.id,
      baseline: structuredClone(
        this.projects.get(document.projectId).baselineBinding ??
          (() => {
            throw new Error('Project belum memiliki baseline binding.');
          })(),
      ),
      status:
        document.status === 'failed'
          ? 'failed'
          : document.status === 'processing'
            ? 'processing'
            : 'ready',
      createdAt: now,
      updatedAt: now,
    };
    database
      .prepare(
        `INSERT INTO focus_regulations(
          id, project_id, document_id, status, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(focus.id, focus.projectId, focus.documentId, focus.status, json(focus), now, now);
    return focus;
  }

  private updateFocusStatus(document: DocumentRecord, status: FocusRegulation['status']): void {
    const current = this.ensureFocusRegulation(document);
    if (current.status === status) return;
    const updated: FocusRegulation = {
      ...current,
      status,
      updatedAt: new Date().toISOString(),
    };
    this.databases
      .get(document.projectId)
      .prepare(
        'UPDATE focus_regulations SET status = ?, data_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(updated.status, json(updated), updated.updatedAt, updated.id);
  }
}

interface PassageRow {
  id: string;
  project_id: string;
  document_id: string;
  ordinal: number;
  text: string;
  hierarchy_json: string;
  anchor_json: string;
}

function metadataChanges(
  current: DocumentRecord,
  updated: DocumentRecord,
  input: DocumentMetadataInput,
): string[] {
  return Object.keys(input).filter((key) => {
    const field = key as keyof DocumentMetadataInput;
    return JSON.stringify(current[field]) !== JSON.stringify(updated[field]);
  });
}

function mapPassage(row: PassageRow): Passage {
  return {
    id: row.id,
    projectId: row.project_id,
    documentId: row.document_id,
    ordinal: Number(row.ordinal),
    text: row.text,
    hierarchy: JSON.parse(row.hierarchy_json) as string[],
    anchor: JSON.parse(row.anchor_json) as Passage['anchor'],
  };
}

function normalizeMimeType(mimeType: string): string {
  return mimeType.split(';', 1)[0]!.trim().toLowerCase();
}

function defaultMimeType(kind: DocumentKind): string {
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'md') return 'text/markdown';
  return 'text/plain';
}

function validateMimeType(kind: DocumentKind, rawMimeType: string): void {
  const mimeType = normalizeMimeType(rawMimeType);
  const allowed: Record<DocumentKind, Set<string>> = {
    pdf: new Set(['application/pdf', 'application/octet-stream']),
    txt: new Set(['text/plain', 'application/octet-stream']),
    md: new Set(['text/markdown', 'text/plain', 'application/octet-stream']),
  };
  if (!allowed[kind].has(mimeType)) {
    throw new UnsupportedMediaTypeException({
      code: 'DOCUMENT_MIME_MISMATCH',
      message: `MIME ${mimeType || '[kosong]'} tidak cocok dengan ekstensi dokumen.`,
    });
  }
}

function validateFileSignature(kind: DocumentKind, prefix: Buffer): void {
  if (kind === 'pdf' && !prefix.subarray(0, 5).equals(Buffer.from('%PDF-', 'ascii'))) {
    throw new UnsupportedMediaTypeException({
      code: 'INVALID_PDF_SIGNATURE',
      message: 'File berekstensi PDF tidak memiliki signature PDF yang valid.',
    });
  }
}

function hashFileSync(path: string): string {
  const descriptor = openSync(path, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    while (true) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    closeSync(descriptor);
  }
}

function stablePassageId(documentId: string, ordinal: number): string {
  const bytes = createHash('sha256').update(`${documentId}:${ordinal}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validateFilename(filename: string): string {
  const trimmed = filename.trim();
  if (
    !trimmed ||
    trimmed.length > 500 ||
    basename(trimmed) !== trimmed ||
    [...trimmed].some((character) => character.charCodeAt(0) < 32)
  ) {
    throw new ConflictException({
      code: 'INVALID_FILENAME',
      message: 'Nama file tidak valid atau mengandung path.',
    });
  }
  return trimmed;
}

function kindFromFilename(filename: string): DocumentKind {
  const extension = extname(filename).toLowerCase();
  if (extension === '.pdf') return 'pdf';
  if (extension === '.txt') return 'txt';
  if (extension === '.md' || extension === '.markdown') return 'md';
  throw new UnsupportedMediaTypeException({
    code: 'UNSUPPORTED_DOCUMENT_TYPE',
    message: 'Format yang didukung adalah PDF, TXT, dan MD.',
  });
}

function toFtsQuery(query: string): string {
  return (
    query
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]{2,}/gu)
      ?.slice(0, 20)
      .map((token) => `"${token.replaceAll('"', '""')}"*`)
      .join(' AND ') ?? ''
  );
}

function safeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 1_000);
  }
  return 'Dokumen tidak dapat diproses.';
}
