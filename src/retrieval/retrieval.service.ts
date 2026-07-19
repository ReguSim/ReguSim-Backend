import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
  type OnModuleInit,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type {
  BaselineBinding,
  CompilerCandidate,
  DocumentRecord,
  Passage,
  Relationship,
  Stakeholder,
} from '../domain/model';
import {
  type BaselineEvidenceRecord,
  ContextPackRegistryService,
} from '../persistence/context-pack-registry.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { AuditService } from '../persistence/audit.service';
import { readJsonRow, readJsonRows } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { JobsService } from '../jobs/jobs.service';
import {
  EMBEDDING_PROVIDER,
  type EmbeddingManifest,
  type EmbeddingProvider,
  EmbeddingProviderError,
} from './embedding-provider';
import { ExactVectorIndex } from './exact-vector-index';
import {
  contextPackVectorNamespace,
  PersistentVectorIndexService,
  projectVectorNamespace,
} from './persistent-vector-index.service';
import { expandStakeholders, type RelationshipExpansion } from './relationship-expander';
import {
  retrievalQuerySchema,
  type RetrievalFilters,
  type RetrievalQuery,
  type RetrievalQueryInput,
} from './retrieval-query';
import type {
  EligibleEvidence,
  EmbeddingIndexResponse,
  EvidenceRetrievalHit,
  HybridRetrievalResponse,
  NoAnswerReason,
  RetrievalDegradation,
} from './retrieval.types';
import type { JobResponse } from '../contracts/api-contract';

interface PassageDocumentRow {
  id: string;
  project_id: string;
  document_id: string;
  ordinal: number;
  text: string;
  hierarchy_json: string;
  anchor_json: string;
  document_json: string;
}

interface LexicalMatch {
  passageId: string;
  rank: number;
  bm25: number;
}

interface SemanticMatch {
  passageId: string;
  rank: number;
  cosine: number;
}

type EmbeddingCheckpointStage = 'queued' | 'indexing' | 'rebuilding' | 'completed';

interface EmbeddingIndexCheckpoint {
  jobId: string;
  projectId: string;
  stage: EmbeddingCheckpointStage;
  manifest: EmbeddingManifest | null;
  lastPassageId: string | null;
  processedPassages: number;
  totalPassages: number;
  indexed: number;
  skippedUnchanged: number;
  createdAt: string;
  updatedAt: string;
}

const EMBEDDING_PASSAGE_BATCH_SIZE = 24;

@Injectable()
export class RetrievalService implements OnModuleInit {
  private readonly legacyMigrationInFlight = new Map<string, Promise<void>>();
  private readonly activeIndexJobs = new Set<string>();

  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly vectorIndex: ExactVectorIndex,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddingProvider: EmbeddingProvider,
    @Optional() private readonly persistentVectorIndex?: PersistentVectorIndexService,
    @Optional() private readonly contextPacks?: ContextPackRegistryService,
    @Optional() private readonly jobs?: JobsService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  onModuleInit(): void {
    if (!this.jobs) return;
    for (const recovered of this.jobs.recoverEmbeddingJobs()) {
      this.scheduleIndex(recovered.projectId, recovered.jobId);
    }
  }

  queueIndex(projectId: string, idempotencyKey?: string): JobResponse {
    const jobs = this.requireJobs();
    this.projects.assertMutable(projectId);
    return this.projects.withIdempotency(
      projectId,
      'retrieval.index',
      idempotencyKey,
      () => {
        const job = jobs.create(projectId, 'embedding_index');
        this.createIndexCheckpoint(projectId, job.id);
        this.scheduleIndex(projectId, job.id);
        return { id: job.id, value: job };
      },
      (jobId) => jobs.get(jobId),
    );
  }

  async indexProject(projectId: string, passageIds?: string[]): Promise<EmbeddingIndexResponse> {
    const project = this.projects.get(projectId);
    if (!this.embeddingProvider.isConfigured()) {
      return {
        status: 'degraded',
        indexed: 0,
        skippedUnchanged: 0,
        manifest: null,
        degradations: [degradation('SEMANTIC_NOT_CONFIGURED')],
      };
    }
    let manifest;
    try {
      manifest = await this.resolveEmbeddingManifest();
    } catch (error) {
      return {
        status: 'degraded',
        indexed: 0,
        skippedUnchanged: 0,
        manifest: null,
        degradations: [embeddingFailure(error)],
      };
    }
    if (!manifest) {
      return {
        status: 'degraded',
        indexed: 0,
        skippedUnchanged: 0,
        manifest: null,
        degradations: [degradation('EMBEDDING_MANIFEST_UNVERIFIED')],
      };
    }
    const degradations: RetrievalDegradation[] = [];
    const baselineIndex = await this.indexBaseline(project.baselineBinding, manifest, degradations);
    const selectedIds = passageIds ? new Set(passageIds) : null;
    const passages = this.loadPassages(projectId).filter(
      (passage) => !selectedIds || selectedIds.has(passage.id),
    );
    if (passages.length === 0) {
      return {
        status:
          baselineIndex.available && degradations.length === 0
            ? 'completed'
            : degradations.length > 0
              ? 'degraded'
              : 'no_passages',
        indexed: baselineIndex.indexed,
        skippedUnchanged: baselineIndex.skippedUnchanged,
        manifest,
        degradations: uniqueDegradations(degradations),
      };
    }
    const namespace = projectVectorNamespace(projectId);
    const passageHashes = new Map(passages.map((passage) => [passage.id, sha256(passage.text)]));
    let migratedLegacy = 0;
    if (this.persistentVectorIndex) {
      const existingStats = this.persistentVectorIndex.stats(namespace, manifest);
      const migrationComplete = existingStats
        ? this.persistentVectorIndex.legacyJsonMigrationComplete(
            namespace,
            manifest,
            existingStats.dimension,
          )
        : false;
      const legacyRecords = migrationComplete
        ? []
        : this.vectorIndex
            .records(projectId, manifest)
            .filter((record) => passageHashes.get(record.passageId) === record.textSha256);
      if (!migrationComplete && legacyRecords.length > 0) {
        const legacyDimension = legacyRecords[0]!.dimension;
        if (legacyRecords.some((record) => record.dimension !== legacyDimension)) {
          degradations.push(degradation('EMBEDDING_DIMENSION_MISMATCH'));
        }
        const compatible = legacyRecords.filter((record) => record.dimension === legacyDimension);
        this.persistentVectorIndex.upsert(
          namespace,
          manifest,
          compatible.map((record) => ({
            passageId: record.passageId,
            documentId: record.documentId,
            textSha256: record.textSha256,
            vector: record.vector,
            metadata: { migratedFrom: 'project.sqlite/artifacts' },
          })),
        );
        migratedLegacy = compatible.length;
        this.persistentVectorIndex.markLegacyJsonMigrationComplete(
          namespace,
          manifest,
          legacyDimension,
          migratedLegacy,
        );
      } else if (!migrationComplete && existingStats) {
        this.persistentVectorIndex.markLegacyJsonMigrationComplete(
          namespace,
          manifest,
          existingStats.dimension,
          0,
        );
      }
    }
    const unchanged = this.persistentVectorIndex
      ? this.persistentVectorIndex.unchangedPassageIds(namespace, manifest, passageHashes)
      : this.vectorIndex.unchangedPassageIds(projectId, passages, manifest);
    const pending = passages.filter((passage) => !unchanged.has(passage.id));
    let indexed = baselineIndex.indexed;
    let indexedDimension: number | null = null;
    for (const batch of chunks(pending, 32)) {
      try {
        const embeddings = await this.embeddingProvider.embed(
          batch.map((passage) => passage.text),
          manifest,
        );
        if (this.persistentVectorIndex) {
          indexedDimension = embeddings[0]?.length ?? indexedDimension;
          this.persistentVectorIndex.upsert(
            namespace,
            manifest,
            batch.map((passage, index) => ({
              passageId: passage.id,
              documentId: passage.documentId,
              textSha256: passageHashes.get(passage.id)!,
              vector: embeddings[index]!,
              metadata: { projectId, ordinal: passage.ordinal },
            })),
          );
        } else {
          // Compatibility path for older test harnesses and pre-migration runtimes.
          this.vectorIndex.upsert(projectId, batch, manifest, embeddings);
        }
        indexed += batch.length;
      } catch (error) {
        degradations.push(embeddingFailure(error));
        break;
      }
    }
    if (this.persistentVectorIndex && indexedDimension !== null) {
      const migrationAlreadyMarked = this.persistentVectorIndex.legacyJsonMigrationComplete(
        namespace,
        manifest,
        indexedDimension,
      );
      if (!migrationAlreadyMarked) {
        this.persistentVectorIndex.markLegacyJsonMigrationComplete(
          namespace,
          manifest,
          indexedDimension,
          migratedLegacy,
        );
      }
    }
    const projectIndexDirty =
      this.persistentVectorIndex?.stats(namespace, manifest)?.status === 'dirty';
    if (
      this.persistentVectorIndex &&
      (pending.length > 0 || migratedLegacy > 0 || projectIndexDirty)
    ) {
      try {
        await this.persistentVectorIndex.rebuildInWorker(namespace, manifest);
      } catch {
        degradations.push(degradation('SEMANTIC_UNAVAILABLE'));
      }
    }
    return {
      status: degradations.length > 0 ? 'degraded' : 'completed',
      indexed,
      skippedUnchanged: unchanged.size + baselineIndex.skippedUnchanged,
      manifest,
      degradations: uniqueDegradations(degradations),
    };
  }

  private scheduleIndex(projectId: string, jobId: string): void {
    setImmediate(() => {
      void this.processIndexJob(projectId, jobId);
    });
  }

  private async processIndexJob(projectId: string, jobId: string): Promise<void> {
    if (this.activeIndexJobs.has(jobId)) return;
    const jobs = this.requireJobs();
    this.activeIndexJobs.add(jobId);
    try {
      let checkpoint = this.getIndexCheckpoint(projectId, jobId);
      if (checkpoint.stage === 'completed') {
        jobs.complete(jobId, projectId);
        return;
      }
      if (!this.embeddingProvider.isConfigured()) {
        throw new Error('Embedding lokal belum dikonfigurasi.');
      }
      const manifest = checkpoint.manifest ?? (await this.resolveEmbeddingManifest());
      if (!manifest) throw new Error('Manifest embedding tidak dapat diverifikasi.');
      const project = this.projects.get(projectId);
      const degradations: RetrievalDegradation[] = [];
      await this.indexBaseline(project.baselineBinding, manifest, degradations);
      const totalPassages = checkpoint.totalPassages || this.countIndexablePassages(projectId);
      checkpoint = this.updateIndexCheckpoint(checkpoint, {
        stage: 'indexing',
        manifest,
        totalPassages,
      });
      jobs.start(jobId, 'embedding_passages');
      const namespace = projectVectorNamespace(projectId);
      while (true) {
        if (jobs.isCancellationRequested(jobId)) {
          jobs.cancel(jobId);
          return;
        }
        const passages = this.loadPassageBatch(projectId, checkpoint.lastPassageId);
        if (passages.length === 0) break;
        const hashes = new Map(passages.map((passage) => [passage.id, sha256(passage.text)]));
        const unchanged = this.persistentVectorIndex
          ? this.persistentVectorIndex.unchangedPassageIds(namespace, manifest, hashes)
          : this.vectorIndex.unchangedPassageIds(projectId, passages, manifest);
        const pending = passages.filter((passage) => !unchanged.has(passage.id));
        let indexed = 0;
        if (pending.length > 0) {
          const embeddings = await this.embeddingProvider.embed(
            pending.map((passage) => passage.text),
            manifest,
          );
          if (this.persistentVectorIndex) {
            const dimension = embeddings[0]?.length;
            if (!dimension) throw new Error('Runtime embedding tidak mengembalikan vector.');
            this.persistentVectorIndex.upsert(
              namespace,
              manifest,
              pending.map((passage, index) => ({
                passageId: passage.id,
                documentId: passage.documentId,
                textSha256: hashes.get(passage.id)!,
                vector: embeddings[index]!,
                metadata: { projectId, ordinal: passage.ordinal },
              })),
            );
            this.persistentVectorIndex.markLegacyJsonMigrationComplete(
              namespace,
              manifest,
              dimension,
              0,
            );
          } else {
            this.vectorIndex.upsert(projectId, pending, manifest, embeddings);
          }
          indexed = pending.length;
        }
        checkpoint = this.updateIndexCheckpoint(checkpoint, {
          lastPassageId: passages.at(-1)!.id,
          processedPassages: checkpoint.processedPassages + passages.length,
          indexed: checkpoint.indexed + indexed,
          skippedUnchanged: checkpoint.skippedUnchanged + unchanged.size,
        });
        jobs.progress(
          jobId,
          totalPassages === 0 ? 0.9 : 0.1 + (checkpoint.processedPassages / totalPassages) * 0.8,
          `embedding_passages:${checkpoint.processedPassages}/${totalPassages}`,
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      checkpoint = this.updateIndexCheckpoint(checkpoint, { stage: 'rebuilding' });
      jobs.progress(jobId, 0.93, 'rebuilding_ann_index');
      if (this.persistentVectorIndex) {
        await this.persistentVectorIndex.rebuildInWorker(namespace, manifest);
      }
      checkpoint = this.updateIndexCheckpoint(checkpoint, { stage: 'completed' });
      jobs.complete(jobId, projectId);
      this.auditIndexCompleted(projectId, jobId, checkpoint, degradations);
    } catch (error) {
      jobs.fail(
        jobId,
        'EMBEDDING_INDEX_FAILED',
        error instanceof Error ? error.message : 'Index embedding gagal.',
      );
    } finally {
      this.activeIndexJobs.delete(jobId);
    }
  }

  private createIndexCheckpoint(projectId: string, jobId: string): EmbeddingIndexCheckpoint {
    const now = new Date().toISOString();
    const checkpoint: EmbeddingIndexCheckpoint = {
      jobId,
      projectId,
      stage: 'queued',
      manifest: null,
      lastPassageId: null,
      processedPassages: 0,
      totalPassages: 0,
      indexed: 0,
      skippedUnchanged: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.databases
      .get(projectId)
      .prepare(
        `INSERT INTO embedding_index_checkpoints(
          job_id, project_id, stage, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(jobId, projectId, checkpoint.stage, JSON.stringify(checkpoint), now, now);
    return checkpoint;
  }

  private getIndexCheckpoint(projectId: string, jobId: string): EmbeddingIndexCheckpoint {
    const checkpoint = readJsonRow<EmbeddingIndexCheckpoint>(
      this.databases.get(projectId),
      'SELECT data_json FROM embedding_index_checkpoints WHERE job_id = ? AND project_id = ?',
      jobId,
      projectId,
    );
    if (!checkpoint) throw new Error('Checkpoint embedding index tidak ditemukan.');
    return checkpoint;
  }

  private updateIndexCheckpoint(
    current: EmbeddingIndexCheckpoint,
    patch: Partial<
      Pick<
        EmbeddingIndexCheckpoint,
        | 'stage'
        | 'manifest'
        | 'lastPassageId'
        | 'processedPassages'
        | 'totalPassages'
        | 'indexed'
        | 'skippedUnchanged'
      >
    >,
  ): EmbeddingIndexCheckpoint {
    const updated: EmbeddingIndexCheckpoint = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.databases
      .get(current.projectId)
      .prepare(
        `UPDATE embedding_index_checkpoints
         SET stage = ?, data_json = ?, updated_at = ? WHERE job_id = ?`,
      )
      .run(updated.stage, JSON.stringify(updated), updated.updatedAt, updated.jobId);
    return updated;
  }

  private countIndexablePassages(projectId: string): number {
    const row = this.databases
      .get(projectId)
      .prepare(
        `SELECT COUNT(*) AS count FROM passages p JOIN documents d ON d.id = p.document_id
         WHERE p.project_id = ? AND d.status IN ('ready', 'needs_review')`,
      )
      .get(projectId) as { count: number };
    return Number(row.count);
  }

  private loadPassageBatch(projectId: string, afterId: string | null): Passage[] {
    return (
      this.databases
        .get(projectId)
        .prepare(
          `SELECT p.id, p.project_id, p.document_id, p.ordinal, p.text, p.hierarchy_json, p.anchor_json
           FROM passages p JOIN documents d ON d.id = p.document_id
           WHERE p.project_id = ? AND d.status IN ('ready', 'needs_review')
             AND (? IS NULL OR p.id > ?)
           ORDER BY p.id LIMIT ?`,
        )
        .all(
          projectId,
          afterId,
          afterId,
          EMBEDDING_PASSAGE_BATCH_SIZE,
        ) as unknown as PassageDocumentRow[]
    ).map(mapPassage);
  }

  private auditIndexCompleted(
    projectId: string,
    jobId: string,
    checkpoint: EmbeddingIndexCheckpoint,
    degradations: RetrievalDegradation[],
  ): void {
    if (!this.audit) return;
    this.audit.append(projectId, {
      action: 'retrieval.embedding_index_completed',
      objectType: 'embedding_index_job',
      objectId: jobId,
      details: {
        indexed: checkpoint.indexed,
        skippedUnchanged: checkpoint.skippedUnchanged,
        totalPassages: checkpoint.totalPassages,
        embeddingModelDigest: checkpoint.manifest?.version ?? null,
        degradationCodes: uniqueDegradations(degradations)
          .map((entry) => entry.code)
          .join(','),
      },
    });
  }

  private requireJobs(): JobsService {
    if (!this.jobs)
      throw new Error('JobsService diperlukan untuk index embedding yang diantrikan.');
    return this.jobs;
  }

  async search(projectId: string, input: RetrievalQueryInput): Promise<HybridRetrievalResponse> {
    const project = this.projects.get(projectId);
    const query = parseQuery(input);
    const relationships = readJsonRows<Relationship>(
      this.databases.get(projectId),
      'SELECT data_json FROM relationships WHERE project_id = ? ORDER BY created_at',
      projectId,
    );
    const relationshipExpansion = expandStakeholders(
      query.filters.stakeholderIds,
      relationships,
      query.relationshipExpansionHops,
    );
    if (!query.text.trim()) {
      return noAnswerResponse(
        query,
        'EMPTY_QUERY',
        [],
        relationshipExpansion,
        [],
        this.embeddingProvider.manifest(),
      );
    }
    const eligible = this.loadEligibleEvidence(projectId, query.filters, relationshipExpansion);
    for (const [passageId, evidence] of this.loadBaselineEligibleEvidence(
      projectId,
      project.baselineBinding,
      query.filters,
    )) {
      eligible.set(passageId, evidence);
    }
    if (eligible.size === 0) {
      return noAnswerResponse(
        query,
        'NO_ELIGIBLE_PASSAGES',
        [],
        relationshipExpansion,
        [],
        this.embeddingProvider.manifest(),
      );
    }

    const degradations: RetrievalDegradation[] = [];
    const lexical = this.lexicalSearch(
      projectId,
      project.baselineBinding,
      query,
      eligible,
      degradations,
    );
    const semanticResult = await this.semanticSearch(
      projectId,
      project.baselineBinding,
      query,
      eligible,
      degradations,
    );
    const semantic = semanticResult.matches;
    const fused = fuseRanks(lexical, semantic, query.rrfK).slice(0, query.limit);
    const results = fused.map(({ passageId, score }) =>
      this.toHit(
        eligible.get(passageId)!,
        score,
        lexical.find((entry) => entry.passageId === passageId),
        semantic.find((entry) => entry.passageId === passageId),
        relationshipExpansion,
      ),
    );
    const sufficient = results.length >= query.minimumEvidence;
    return {
      status: sufficient ? (degradations.length > 0 ? 'degraded' : 'ok') : 'no_answer',
      query: query.text,
      results,
      evidenceIds: results.map((result) => result.passage.id),
      answerability: answerability(
        sufficient,
        sufficient ? null : 'EVIDENCE_INSUFFICIENT',
        query.minimumEvidence,
        results.length,
      ),
      degradations: uniqueDegradations(degradations),
      embeddingManifest: semanticResult.manifest,
      relationshipExpansion,
    };
  }

  private lexicalSearch(
    projectId: string,
    baseline: BaselineBinding | undefined,
    query: RetrievalQuery,
    eligible: Map<string, EligibleEvidence>,
    degradations: RetrievalDegradation[],
  ): LexicalMatch[] {
    const matchQuery = toFtsQuery(query.text);
    if (!matchQuery) {
      degradations.push(degradation('LEXICAL_QUERY_EMPTY'));
      return [];
    }
    const ids = [...eligible.values()]
      .filter((entry) => entry.origin === 'project')
      .map((entry) => entry.passage.id);
    const matches: Array<Omit<LexicalMatch, 'rank'>> = [];
    try {
      if (ids.length > 0) {
        const rows = this.databases
          .get(projectId)
          .prepare(
            `SELECT p.id AS passage_id, bm25(passages_fts) AS bm25_score
             FROM passages_fts
             JOIN passages p ON p.id = passages_fts.passage_id
             WHERE passages_fts MATCH ? AND p.project_id = ?
               AND p.id IN (${placeholders(ids.length)})
             ORDER BY bm25_score, p.id
             LIMIT ?`,
          )
          .all(matchQuery, projectId, ...ids, query.lexicalLimit) as unknown as Array<{
          passage_id: string;
          bm25_score: number;
        }>;
        matches.push(
          ...rows.map((row) => ({
            passageId: row.passage_id,
            bm25: Number(row.bm25_score),
          })),
        );
      }
      if (baseline && this.contextPacks) {
        matches.push(
          ...this.contextPacks
            .searchEvidence(baseline, query.text, query.lexicalLimit)
            .filter((entry) => eligible.has(entry.evidence.id))
            .map((entry) => ({ passageId: entry.evidence.id, bm25: entry.bm25 })),
        );
      }
      return matches
        .sort(
          (left, right) => left.bm25 - right.bm25 || left.passageId.localeCompare(right.passageId),
        )
        .slice(0, query.lexicalLimit)
        .map((match, index) => ({ ...match, rank: index + 1 }));
    } catch {
      degradations.push(degradation('LEXICAL_UNAVAILABLE'));
      return [];
    }
  }

  private async semanticSearch(
    projectId: string,
    baseline: BaselineBinding | undefined,
    query: RetrievalQuery,
    eligible: Map<string, EligibleEvidence>,
    degradations: RetrievalDegradation[],
  ): Promise<{
    matches: SemanticMatch[];
    manifest: EmbeddingManifest | null;
  }> {
    if (!query.semantic) {
      degradations.push(degradation('SEMANTIC_DISABLED'));
      return { matches: [], manifest: null };
    }
    if (!this.embeddingProvider.isConfigured()) {
      degradations.push(degradation('SEMANTIC_NOT_CONFIGURED'));
      return { matches: [], manifest: null };
    }
    let manifest;
    try {
      manifest = await this.resolveEmbeddingManifest();
    } catch (error) {
      degradations.push(embeddingFailure(error));
      return { matches: [], manifest: null };
    }
    if (!manifest) {
      degradations.push(degradation('EMBEDDING_MANIFEST_UNVERIFIED'));
      return { matches: [], manifest: null };
    }
    try {
      if (this.persistentVectorIndex && baseline) {
        await this.indexBaseline(baseline, manifest, degradations);
      }
      const [queryVector] = await this.embeddingProvider.embed([query.text], manifest);
      if (!queryVector) {
        degradations.push(degradation('SEMANTIC_UNAVAILABLE'));
        return { matches: [], manifest };
      }
      if (this.persistentVectorIndex) {
        await this.migrateLegacyProjectIndexOnce(
          projectId,
          manifest,
          queryVector.length,
          degradations,
        );
        const persistentMatches: Array<{
          passageId: string;
          cosine: number;
          textSha256: string;
        }> = [];
        let persistentIndexReady = false;
        const projectNamespace = projectVectorNamespace(projectId);
        const projectStats = this.persistentVectorIndex.stats(
          projectNamespace,
          manifest,
          queryVector.length,
        );
        if (projectStats && projectStats.dimension !== queryVector.length) {
          degradations.push(degradation('EMBEDDING_DIMENSION_MISMATCH'));
        }
        if (projectStats?.status === 'dirty') {
          degradations.push(degradation('SEMANTIC_INDEX_BUILDING'));
        }
        if (projectStats?.status === 'ready') persistentIndexReady = true;
        const projectRanking =
          projectStats?.status === 'ready'
            ? this.persistentVectorIndex.search(projectNamespace, manifest, queryVector, {
                limit: query.semanticLimit,
                minimumCosine: query.semanticMinimumCosine,
                allowedPassageIds: new Set(
                  [...eligible.values()]
                    .filter((entry) => entry.origin === 'project')
                    .map((entry) => entry.passage.id),
                ),
              })
            : null;
        if (projectRanking) {
          persistentMatches.push(...projectRanking.matches);
        }
        if (baseline) {
          const baselineNamespace = contextPackVectorNamespace(
            baseline.packId,
            baseline.version,
            baseline.snapshotHash,
          );
          const baselineStats = this.persistentVectorIndex.stats(baselineNamespace, manifest);
          if (baselineStats && baselineStats.dimension !== queryVector.length) {
            degradations.push(degradation('EMBEDDING_DIMENSION_MISMATCH'));
          }
          if (baselineStats?.status === 'dirty') {
            degradations.push(degradation('SEMANTIC_INDEX_BUILDING'));
          }
          if (baselineStats?.status === 'ready') persistentIndexReady = true;
          const baselineRanking =
            baselineStats?.status === 'ready'
              ? this.persistentVectorIndex.search(baselineNamespace, manifest, queryVector, {
                  limit: query.semanticLimit,
                  minimumCosine: query.semanticMinimumCosine,
                  allowedPassageIds: new Set(
                    [...eligible.values()]
                      .filter((entry) => entry.origin === 'baseline')
                      .map((entry) => entry.passage.id),
                  ),
                })
              : null;
          if (baselineRanking) {
            persistentMatches.push(...baselineRanking.matches);
          }
        }
        if (persistentIndexReady) {
          let staleEmbeddingCount = 0;
          const matches = persistentMatches.filter((match) => {
            const evidence = eligible.get(match.passageId);
            const current = evidence && sha256(evidence.passage.text) === match.textSha256;
            if (!current) staleEmbeddingCount += 1;
            return current;
          });
          if (staleEmbeddingCount > 0) {
            degradations.push(degradation('STALE_EMBEDDING_SKIPPED'));
          }
          if (matches.length === 0) {
            degradations.push(degradation('SEMANTIC_INDEX_EMPTY'));
          }
          return {
            matches: matches
              .sort(
                (left, right) =>
                  right.cosine - left.cosine || left.passageId.localeCompare(right.passageId),
              )
              .slice(0, query.semanticLimit)
              .map((match, index) => ({
                passageId: match.passageId,
                cosine: match.cosine,
                rank: index + 1,
              })),
            manifest,
          };
        }
        // Persistent indexing is authoritative whenever the service is
        // installed. A missing/dirty index degrades explicitly; normal search
        // never falls back to scanning legacy JSON embedding artifacts.
        if (!degradations.some((entry) => entry.code === 'SEMANTIC_INDEX_BUILDING')) {
          degradations.push(degradation('SEMANTIC_INDEX_EMPTY'));
        }
        return { matches: [], manifest };
      }
      const records = this.vectorIndex
        .records(projectId, manifest)
        .filter((record) => eligible.has(record.passageId));
      if (records.length === 0) {
        degradations.push(degradation('SEMANTIC_INDEX_EMPTY'));
        return { matches: [], manifest };
      }
      const passages = new Map(
        [...eligible.values()].map((entry) => [entry.passage.id, entry.passage]),
      );
      const ranking = this.vectorIndex.rank(
        queryVector,
        records,
        passages,
        query.semanticLimit,
        query.semanticMinimumCosine,
      );
      if (ranking.dimensionMismatchCount > 0) {
        degradations.push(degradation('EMBEDDING_DIMENSION_MISMATCH'));
      }
      if (ranking.staleEmbeddingCount > 0) {
        degradations.push(degradation('STALE_EMBEDDING_SKIPPED'));
      }
      return {
        matches: ranking.matches.map((match, index) => ({ ...match, rank: index + 1 })),
        manifest,
      };
    } catch (error) {
      degradations.push(embeddingFailure(error));
      return { matches: [], manifest: null };
    }
  }

  private async resolveEmbeddingManifest() {
    return this.embeddingProvider.resolveManifest
      ? this.embeddingProvider.resolveManifest()
      : Promise.resolve(this.embeddingProvider.manifest());
  }

  private async migrateLegacyProjectIndexOnce(
    projectId: string,
    manifest: EmbeddingManifest,
    dimension: number,
    degradations: RetrievalDegradation[],
  ): Promise<void> {
    if (!this.persistentVectorIndex) return;
    const namespace = projectVectorNamespace(projectId);
    if (this.persistentVectorIndex.legacyJsonMigrationComplete(namespace, manifest, dimension)) {
      return;
    }
    const key = `${namespace}\u0000${manifest.provider}\u0000${manifest.model}\u0000${manifest.version}\u0000${dimension}`;
    const running = this.legacyMigrationInFlight.get(key);
    if (running) {
      await running;
      return;
    }
    const task = Promise.resolve().then(() => {
      if (
        !this.persistentVectorIndex ||
        this.persistentVectorIndex.legacyJsonMigrationComplete(namespace, manifest, dimension)
      ) {
        return;
      }
      const hashes = new Map(
        this.loadPassages(projectId).map((passage) => [passage.id, sha256(passage.text)]),
      );
      const allLegacy = this.vectorIndex
        .records(projectId, manifest)
        .filter((record) => hashes.get(record.passageId) === record.textSha256);
      const compatible = allLegacy.filter((record) => record.dimension === dimension);
      if (allLegacy.length !== compatible.length) {
        degradations.push(degradation('EMBEDDING_DIMENSION_MISMATCH'));
      }
      if (compatible.length > 0) {
        this.persistentVectorIndex.upsert(
          namespace,
          manifest,
          compatible.map((record) => ({
            passageId: record.passageId,
            documentId: record.documentId,
            textSha256: record.textSha256,
            vector: record.vector,
            metadata: { migratedFrom: 'project.sqlite/artifacts' },
          })),
        );
      }
      this.persistentVectorIndex.rebuild(namespace, manifest, dimension);
      this.persistentVectorIndex.markLegacyJsonMigrationComplete(
        namespace,
        manifest,
        dimension,
        compatible.length,
      );
    });
    this.legacyMigrationInFlight.set(key, task);
    try {
      await task;
    } catch {
      degradations.push(degradation('SEMANTIC_UNAVAILABLE'));
    } finally {
      this.legacyMigrationInFlight.delete(key);
    }
  }

  private async indexBaseline(
    binding: BaselineBinding | undefined,
    manifest: EmbeddingManifest,
    degradations: RetrievalDegradation[],
  ): Promise<{ available: boolean; indexed: number; skippedUnchanged: number }> {
    if (!binding || !this.contextPacks || !this.persistentVectorIndex) {
      return { available: false, indexed: 0, skippedUnchanged: 0 };
    }
    const evidence = this.contextPacks.listEvidence(binding);
    if (evidence.length === 0) return { available: true, indexed: 0, skippedUnchanged: 0 };
    const namespace = contextPackVectorNamespace(
      binding.packId,
      binding.version,
      binding.snapshotHash,
    );
    const ready = this.persistentVectorIndex.stats(namespace, manifest);
    if (ready?.status === 'ready') {
      return { available: true, indexed: 0, skippedUnchanged: ready.vectorCount };
    }
    const hashes = new Map(evidence.map((entry) => [entry.id, sha256(entry.text)]));
    let unchanged: Set<string>;
    try {
      unchanged = this.persistentVectorIndex.unchangedPassageIds(namespace, manifest, hashes);
    } catch {
      degradations.push(degradation('SEMANTIC_UNAVAILABLE'));
      return { available: true, indexed: 0, skippedUnchanged: 0 };
    }
    const pending = evidence.filter((entry) => !unchanged.has(entry.id));
    let indexed = 0;
    for (const batch of chunks(pending, 32)) {
      try {
        const embeddings = await this.embeddingProvider.embed(
          batch.map((entry) => entry.text),
          manifest,
        );
        this.persistentVectorIndex.upsert(
          namespace,
          manifest,
          batch.map((entry, index) => ({
            passageId: entry.id,
            documentId: entry.sourceAnchor.documentId,
            textSha256: hashes.get(entry.id)!,
            vector: embeddings[index]!,
            metadata: {
              origin: 'baseline',
              packId: entry.packId,
              version: entry.version,
              issuer: entry.issuer,
              jurisdiction: entry.jurisdiction,
              effectiveDate: entry.effectiveDate,
              confidence: entry.confidence,
              templateOnly: entry.templateOnly,
            },
          })),
        );
        indexed += batch.length;
      } catch (error) {
        degradations.push(embeddingFailure(error));
        break;
      }
    }
    try {
      const stats = this.persistentVectorIndex.stats(namespace, manifest);
      if (pending.length > 0 || stats?.status === 'dirty') {
        await this.persistentVectorIndex.rebuildInWorker(namespace, manifest);
      }
    } catch {
      degradations.push(degradation('SEMANTIC_UNAVAILABLE'));
    }
    return { available: true, indexed, skippedUnchanged: unchanged.size };
  }

  private loadEligibleEvidence(
    projectId: string,
    filters: RetrievalFilters,
    expansion: RelationshipExpansion,
  ): Map<string, EligibleEvidence> {
    const database = this.databases.get(projectId);
    const candidates = readJsonRows<CompilerCandidate>(
      database,
      'SELECT data_json FROM compiler_candidates WHERE project_id = ? ORDER BY created_at',
      projectId,
    );
    const candidatesByPassage = groupBy(candidates, (candidate) => candidate.passageId);
    const stakeholders = new Map(
      readJsonRows<Stakeholder>(
        database,
        'SELECT data_json FROM stakeholders WHERE project_id = ? ORDER BY created_at',
        projectId,
      ).map((stakeholder) => [stakeholder.id, stakeholder]),
    );
    const expandedStakeholders = new Set(expansion.includedStakeholderIds);
    const sectors = new Set(filters.sectors.map(normalize));
    const rows = database
      .prepare(
        `SELECT p.id, p.project_id, p.document_id, p.ordinal, p.text, p.hierarchy_json,
                p.anchor_json, d.data_json AS document_json
         FROM passages p JOIN documents d ON d.id = p.document_id
         WHERE p.project_id = ? ORDER BY p.document_id, p.ordinal`,
      )
      .all(projectId) as unknown as PassageDocumentRow[];
    const eligible = new Map<string, EligibleEvidence>();
    for (const row of rows) {
      const passage = mapPassage(row);
      const document = JSON.parse(row.document_json) as DocumentRecord;
      const passageCandidates = candidatesByPassage.get(passage.id) ?? [];
      const acceptedCandidates = passageCandidates.filter(
        (candidate) => candidate.reviewStatus === 'accepted',
      );
      const matchedStakeholderIds = acceptedCandidates
        .map((candidate) => candidate.materializedStakeholderId)
        .filter((id): id is string => id !== null && expandedStakeholders.has(id));
      if (
        !matchesDocumentFilters(document, filters) ||
        (filters.candidateReviewStatuses.length > 0 &&
          !passageCandidates.some((candidate) =>
            filters.candidateReviewStatuses.includes(candidate.reviewStatus),
          )) ||
        (filters.stakeholderIds.length > 0 && matchedStakeholderIds.length === 0) ||
        (filters.obligationIds.length > 0 &&
          !acceptedCandidates.some(
            (candidate) =>
              candidate.materializedObligationId !== null &&
              filters.obligationIds.includes(candidate.materializedObligationId),
          )) ||
        (sectors.size > 0 &&
          !acceptedCandidates.some((candidate) => {
            const stakeholderSector = candidate.materializedStakeholderId
              ? stakeholders.get(candidate.materializedStakeholderId)?.sector
              : null;
            return (
              (candidate.sector !== null && sectors.has(normalize(candidate.sector))) ||
              (stakeholderSector !== null &&
                stakeholderSector !== undefined &&
                sectors.has(normalize(stakeholderSector)))
            );
          }))
      ) {
        continue;
      }
      eligible.set(passage.id, {
        origin: 'project',
        passage,
        document,
        baselineEvidence: null,
        candidates: passageCandidates,
        matchedStakeholderIds: [...new Set(matchedStakeholderIds)].sort(),
      });
    }
    return eligible;
  }

  private loadBaselineEligibleEvidence(
    projectId: string,
    binding: BaselineBinding | undefined,
    filters: RetrievalFilters,
  ): Map<string, EligibleEvidence> {
    const eligible = new Map<string, EligibleEvidence>();
    if (!binding || !this.contextPacks || !baselineAllowedByFilters(filters, binding)) {
      return eligible;
    }
    for (const evidence of this.contextPacks.listEvidence(binding)) {
      if (
        filters.publishedFrom ||
        filters.publishedTo ||
        !dateInRange(evidence.effectiveDate, filters.effectiveFrom, filters.effectiveTo)
      ) {
        continue;
      }
      const document = baselineDocument(projectId, binding, evidence);
      eligible.set(evidence.id, {
        origin: 'baseline',
        passage: {
          id: evidence.id,
          projectId,
          documentId: evidence.sourceAnchor.documentId,
          ordinal: evidence.sourceAnchor.paragraph,
          text: evidence.text,
          hierarchy: [evidence.title],
          anchor: structuredClone(evidence.sourceAnchor),
        },
        document,
        baselineEvidence: structuredClone(evidence),
        candidates: [],
        matchedStakeholderIds: [],
      });
    }
    return eligible;
  }

  private loadPassages(projectId: string): Passage[] {
    return this.databases
      .get(projectId)
      .prepare(
        `SELECT id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
         FROM passages WHERE project_id = ? ORDER BY document_id, ordinal`,
      )
      .all(projectId)
      .map((row) => mapPassage(row as unknown as PassageDocumentRow));
  }

  private toHit(
    evidence: EligibleEvidence,
    score: number,
    lexical: LexicalMatch | undefined,
    semantic: SemanticMatch | undefined,
    expansion: RelationshipExpansion,
  ): EvidenceRetrievalHit {
    return {
      origin: evidence.origin,
      passage: structuredClone(evidence.passage),
      document: structuredClone(evidence.document),
      baselineEvidence: evidence.baselineEvidence
        ? structuredClone(evidence.baselineEvidence)
        : null,
      candidateIds: evidence.candidates.map((candidate) => candidate.id),
      scores: {
        rrf: score,
        lexicalRank: lexical?.rank ?? null,
        lexicalBm25: lexical?.bm25 ?? null,
        semanticRank: semantic?.rank ?? null,
        cosine: semantic?.cosine ?? null,
      },
      matchedBy: [lexical ? 'lexical' : null, semantic ? 'semantic' : null].filter(
        (value): value is 'lexical' | 'semantic' => value !== null,
      ),
      matchedStakeholderIds: evidence.matchedStakeholderIds,
      stakeholderHopById: Object.fromEntries(
        evidence.matchedStakeholderIds.map((id) => [id, expansion.hopByStakeholderId[id] ?? 0]),
      ),
    };
  }
}

export function fuseRanks(
  lexical: LexicalMatch[],
  semantic: SemanticMatch[],
  rrfK: number,
): Array<{ passageId: string; score: number }> {
  const scores = new Map<string, number>();
  for (const result of [...lexical, ...semantic]) {
    scores.set(result.passageId, (scores.get(result.passageId) ?? 0) + 1 / (rrfK + result.rank));
  }
  return [...scores.entries()]
    .map(([passageId, score]) => ({ passageId, score }))
    .sort(
      (left, right) => right.score - left.score || left.passageId.localeCompare(right.passageId),
    );
}

function parseQuery(input: RetrievalQueryInput): RetrievalQuery {
  const result = retrievalQuerySchema.safeParse(input);
  if (!result.success) {
    throw new BadRequestException({
      code: 'INVALID_RETRIEVAL_QUERY',
      message: 'Query retrieval tidak valid.',
      details: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
        message: issue.message,
      })),
    });
  }
  return result.data;
}

function matchesDocumentFilters(document: DocumentRecord, filters: RetrievalFilters): boolean {
  return (
    includesOrAll(filters.documentIds, document.id) &&
    includesOrAll(filters.documentVersions, document.version) &&
    includesOrAll(filters.documentStatuses, document.status) &&
    includesOrAll(filters.officialStatuses, document.officialStatus) &&
    dateInRange(document.publishedAt, filters.publishedFrom, filters.publishedTo) &&
    dateInRange(document.effectiveAt, filters.effectiveFrom, filters.effectiveTo)
  );
}

function baselineAllowedByFilters(filters: RetrievalFilters, binding: BaselineBinding): boolean {
  const baselineDocumentId = `context-pack:${binding.packId}@${binding.version}`;
  return (
    includesOrAll(filters.documentIds, baselineDocumentId) &&
    includesOrAll(filters.documentVersions, binding.version) &&
    filters.documentStatuses.includes('ready') &&
    includesOrAll(filters.officialStatuses, 'unknown') &&
    filters.stakeholderIds.length === 0 &&
    filters.obligationIds.length === 0 &&
    filters.sectors.length === 0 &&
    filters.candidateReviewStatuses.length === 0
  );
}

function baselineDocument(
  projectId: string,
  binding: BaselineBinding,
  evidence: BaselineEvidenceRecord,
): DocumentRecord {
  return {
    id: evidence.sourceAnchor.documentId,
    projectId,
    originalName: `${binding.packId}@${binding.version} (baseline context pack)`,
    storedName: 'immutable-context-pack',
    kind: 'md',
    role: 'context',
    roleDeclared: true,
    sha256: binding.snapshotHash,
    sizeBytes: Buffer.byteLength(evidence.text, 'utf8'),
    issuer: evidence.issuer,
    title: evidence.title,
    number: null,
    publishedAt: null,
    effectiveAt: evidence.effectiveDate,
    officialStatus: 'unknown',
    version: binding.version,
    language: 'id',
    parserVersion: 'context-pack-v1',
    status: 'ready',
    warnings: evidence.templateOnly
      ? ['Baseline starter adalah template, bukan corpus regulasi resmi.']
      : [],
    passageCount: 1,
    pageCount: null,
    hasTextLayer: null,
    ocrGenerated: false,
    importedAt: binding.boundAt,
  };
}

function dateInRange(value: string | null, from?: string, to?: string): boolean {
  if (!from && !to) {
    return true;
  }
  return value !== null && (!from || value >= from) && (!to || value <= to);
}

function includesOrAll<T>(values: T[], value: T): boolean {
  return values.length === 0 || values.includes(value);
}

function mapPassage(row: PassageDocumentRow): Passage {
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

function toFtsQuery(query: string): string {
  return (
    query
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]{2,}/gu)
      ?.slice(0, 30)
      .map((token) => `"${token.replaceAll('"', '""')}"*`)
      .join(' AND ') ?? ''
  );
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

function groupBy<T>(values: T[], key: (value: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const value of values) {
    const groupKey = key(value);
    result.set(groupKey, [...(result.get(groupKey) ?? []), value]);
  }
  return result;
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('id-ID').replace(/\s+/g, ' ').trim();
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function degradation(code: RetrievalDegradation['code']): RetrievalDegradation {
  const messages: Record<RetrievalDegradation['code'], string> = {
    LEXICAL_QUERY_EMPTY: 'Query tidak mengandung token yang dapat dicari secara lexical.',
    LEXICAL_UNAVAILABLE: 'Pencarian lexical FTS5 tidak tersedia.',
    SEMANTIC_DISABLED: 'Pencarian semantic dinonaktifkan untuk query ini.',
    SEMANTIC_NOT_CONFIGURED: 'Model embedding lokal belum dikonfigurasi.',
    SEMANTIC_INDEX_EMPTY: 'Embedding passage untuk model aktif belum tersedia.',
    SEMANTIC_INDEX_BUILDING:
      'Index semantic masih dibangun dan belum aman digunakan untuk pencarian.',
    SEMANTIC_UNAVAILABLE: 'Pencarian semantic lokal tidak tersedia.',
    EMBEDDING_MANIFEST_UNVERIFIED:
      'Digest model embedding tidak dapat diverifikasi dari registry lokal.',
    EMBEDDING_MANIFEST_MISMATCH:
      'Digest model embedding berubah atau tidak cocok dengan checkpoint yang dipilih.',
    EMBEDDING_DIMENSION_MISMATCH: 'Dimensi embedding query tidak sama dengan index passage.',
    STALE_EMBEDDING_SKIPPED: 'Embedding passage lama dilewati karena teks sumber berubah.',
  };
  return { code, message: messages[code] };
}

function embeddingFailure(error: unknown): RetrievalDegradation {
  if (error instanceof EmbeddingProviderError && error.code === 'EMBEDDING_NOT_CONFIGURED') {
    return degradation('SEMANTIC_NOT_CONFIGURED');
  }
  if (error instanceof EmbeddingProviderError && error.code === 'EMBEDDING_MANIFEST_UNVERIFIED') {
    return degradation('EMBEDDING_MANIFEST_UNVERIFIED');
  }
  if (error instanceof EmbeddingProviderError && error.code === 'EMBEDDING_MANIFEST_MISMATCH') {
    return degradation('EMBEDDING_MANIFEST_MISMATCH');
  }
  return degradation('SEMANTIC_UNAVAILABLE');
}

function uniqueDegradations(values: RetrievalDegradation[]): RetrievalDegradation[] {
  return [...new Map(values.map((entry) => [entry.code, entry])).values()];
}

function answerability(
  sufficient: boolean,
  reason: NoAnswerReason | null,
  minimumEvidence: number,
  retrievedEvidence: number,
) {
  return {
    sufficient,
    reason,
    minimumEvidence,
    retrievedEvidence,
    message: sufficient
      ? 'Evidence tersedia; setiap penggunaan wajib menyimpan passage ID.'
      : 'Evidence tidak cukup. Sistem tidak boleh membuat jawaban tanpa sumber yang memadai.',
  };
}

function noAnswerResponse(
  query: RetrievalQuery,
  reason: NoAnswerReason,
  degradations: RetrievalDegradation[],
  relationshipExpansion: RelationshipExpansion,
  results: EvidenceRetrievalHit[],
  embeddingManifest: HybridRetrievalResponse['embeddingManifest'],
): HybridRetrievalResponse {
  return {
    status: 'no_answer',
    query: query.text,
    results,
    evidenceIds: results.map((result) => result.passage.id),
    answerability: answerability(false, reason, query.minimumEvidence, results.length),
    degradations: uniqueDegradations(degradations),
    embeddingManifest,
    relationshipExpansion,
  };
}
