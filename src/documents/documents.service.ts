import {
  ConflictException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { z } from 'zod';
import type { DocumentKind, DocumentRecord, Passage } from '../domain/model';
import type { documentManifestSchema, updateDocumentMetadataSchema } from '../domain/schemas';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow, readJsonRows, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { DocumentParserService } from './document-parser.service';

type DocumentMetadataInput = z.infer<typeof updateDocumentMetadataSchema>;
type DocumentManifestInput = z.infer<typeof documentManifestSchema>;

export interface DocumentSearchResult {
  passage: Passage;
  rank: number;
}

export interface PendingDocumentUpload {
  filename: string;
  buffer: Buffer;
}

@Injectable()
export class DocumentsService {
  constructor(
    private readonly config: RuntimeConfigService,
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly jobs: JobsService,
    private readonly parser: DocumentParserService,
    private readonly audit: AuditService,
    private readonly evidenceState: EvidenceStateService,
  ) {}

  queueImport(projectId: string, filename: string, buffer: Buffer, idempotencyKey?: string) {
    const { safeName, kind } = this.validateImport(projectId, filename, buffer);
    const sha256 = createHash('sha256').update(buffer).digest('hex');

    return this.projects.withIdempotency(
      projectId,
      'document.import',
      idempotencyKey,
      () => {
        const existing = readJsonRow<DocumentRecord>(
          this.databases.get(projectId),
          'SELECT data_json FROM documents WHERE project_id = ? AND sha256 = ?',
          projectId,
          sha256,
        );
        if (existing) {
          const completedJob = this.jobs.create(projectId, 'document_import', 'duplicate_detected');
          const job = this.jobs.complete(completedJob.id, existing.id);
          return { id: job.id, value: job };
        }
        const document = this.createDocumentRecord(projectId, safeName, kind, sha256, buffer);
        const job = this.jobs.create(projectId, 'document_import');
        setImmediate(() => {
          void this.processImport(document.id, job.id);
        });
        return { id: job.id, value: job };
      },
      (jobId) => this.jobs.get(jobId),
    );
  }

  validateImportBatch(projectId: string, uploads: PendingDocumentUpload[]): void {
    this.projects.assertMutable(projectId);
    for (const upload of uploads) {
      this.validateImport(projectId, upload.filename, upload.buffer);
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
    const updated: DocumentRecord = { ...current, ...input, id: current.id, projectId };
    this.saveDocument(updated);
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
      updated.push(this.updateMetadata(projectId, matches[0]!.id, entry.metadata));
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
    buffer: Buffer,
  ): DocumentRecord {
    const now = new Date().toISOString();
    const storedName = `${sha256}.${kind}`;
    const sourcePath = join(this.databases.projectSubpath(projectId, 'source-docs'), storedName);
    if (!existsSync(sourcePath)) {
      writeFileSync(sourcePath, buffer, { flag: 'wx', mode: 0o600 });
    }
    const document: DocumentRecord = {
      id: randomUUID(),
      projectId,
      originalName,
      storedName,
      kind,
      sha256,
      sizeBytes: buffer.length,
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
    this.audit.append(projectId, {
      action: 'document.imported',
      objectType: 'document',
      objectId: document.id,
      after: { ...document, storedName: '[immutable-source]' },
      details: { filename: originalName, sha256, sizeBytes: buffer.length },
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

  private async processImport(documentId: string, jobId: string): Promise<void> {
    const job = this.jobs.start(jobId, 'reading_immutable_source');
    const projectId = job.projectId;
    try {
      const document = this.get(projectId, documentId);
      if (this.jobs.isCancellationRequested(jobId)) {
        this.jobs.cancel(jobId);
        return;
      }
      const sourcePath = join(
        this.databases.projectSubpath(projectId, 'source-docs'),
        document.storedName,
      );
      const buffer = readFileSync(sourcePath);
      this.jobs.progress(jobId, 0.2, 'parsing_structure');
      const parsed = await this.parser.parse(document.kind, buffer);
      if (this.jobs.isCancellationRequested(jobId)) {
        this.jobs.cancel(jobId);
        return;
      }
      this.jobs.progress(jobId, 0.7, 'indexing_passages');
      const database = this.databases.get(projectId);
      transaction(database, () => {
        database
          .prepare(
            'DELETE FROM passages_fts WHERE passage_id IN (SELECT id FROM passages WHERE document_id = ?)',
          )
          .run(documentId);
        database.prepare('DELETE FROM passages WHERE document_id = ?').run(documentId);
        const insertPassage = database.prepare(
          `INSERT INTO passages(id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertFts = database.prepare(
          'INSERT INTO passages_fts(passage_id, document_id, text, hierarchy) VALUES (?, ?, ?, ?)',
        );
        for (const parsedPassage of parsed.passages) {
          const passageId = randomUUID();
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
      });
      this.audit.append(projectId, {
        action: 'document.parsed',
        objectType: 'document',
        objectId: documentId,
        details: {
          passageCount: parsed.passages.length,
          pageCount: parsed.pageCount ?? 0,
          hasTextLayer: parsed.hasTextLayer,
        },
      });
      this.evidenceState.invalidate(projectId, 'document_reparsed', documentId);
      this.jobs.complete(jobId, documentId);
    } catch (error) {
      const document = this.get(projectId, documentId);
      this.saveDocument({
        ...document,
        status: 'failed',
        warnings: [...document.warnings, safeError(error)],
      });
      this.jobs.fail(jobId, 'DOCUMENT_PARSE_FAILED', safeError(error));
    }
  }

  private saveDocument(document: DocumentRecord): void {
    this.databases
      .get(document.projectId)
      .prepare('UPDATE documents SET status = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run(document.status, json(document), new Date().toISOString(), document.id);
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
