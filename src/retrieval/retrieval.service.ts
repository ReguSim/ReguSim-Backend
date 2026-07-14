import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type {
  CompilerCandidate,
  DocumentRecord,
  Passage,
  Relationship,
  Stakeholder,
} from '../domain/model';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { readJsonRows } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import {
  EMBEDDING_PROVIDER,
  type EmbeddingManifest,
  type EmbeddingProvider,
  EmbeddingProviderError,
} from './embedding-provider';
import { ExactVectorIndex } from './exact-vector-index';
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

@Injectable()
export class RetrievalService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly vectorIndex: ExactVectorIndex,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddingProvider: EmbeddingProvider,
  ) {}

  async indexProject(projectId: string, passageIds?: string[]): Promise<EmbeddingIndexResponse> {
    this.projects.get(projectId);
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
    const selectedIds = passageIds ? new Set(passageIds) : null;
    const passages = this.loadPassages(projectId).filter(
      (passage) => !selectedIds || selectedIds.has(passage.id),
    );
    if (passages.length === 0) {
      return {
        status: 'no_passages',
        indexed: 0,
        skippedUnchanged: 0,
        manifest,
        degradations: [],
      };
    }
    const unchanged = this.vectorIndex.unchangedPassageIds(projectId, passages, manifest);
    const pending = passages.filter((passage) => !unchanged.has(passage.id));
    let indexed = 0;
    const degradations: RetrievalDegradation[] = [];
    for (const batch of chunks(pending, 32)) {
      try {
        const embeddings = await this.embeddingProvider.embed(
          batch.map((passage) => passage.text),
          manifest,
        );
        this.vectorIndex.upsert(projectId, batch, manifest, embeddings);
        indexed += batch.length;
      } catch (error) {
        degradations.push(embeddingFailure(error));
        break;
      }
    }
    return {
      status: degradations.length > 0 ? 'degraded' : 'completed',
      indexed,
      skippedUnchanged: unchanged.size,
      manifest,
      degradations: uniqueDegradations(degradations),
    };
  }

  async search(projectId: string, input: RetrievalQueryInput): Promise<HybridRetrievalResponse> {
    this.projects.get(projectId);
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
    const lexical = this.lexicalSearch(projectId, query, eligible, degradations);
    const semanticResult = await this.semanticSearch(projectId, query, eligible, degradations);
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
    query: RetrievalQuery,
    eligible: Map<string, EligibleEvidence>,
    degradations: RetrievalDegradation[],
  ): LexicalMatch[] {
    const matchQuery = toFtsQuery(query.text);
    if (!matchQuery) {
      degradations.push(degradation('LEXICAL_QUERY_EMPTY'));
      return [];
    }
    const ids = [...eligible.keys()];
    try {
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
      return rows.map((row, index) => ({
        passageId: row.passage_id,
        rank: index + 1,
        bm25: Number(row.bm25_score),
      }));
    } catch {
      degradations.push(degradation('LEXICAL_UNAVAILABLE'));
      return [];
    }
  }

  private async semanticSearch(
    projectId: string,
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
    const records = this.vectorIndex
      .records(projectId, manifest)
      .filter((record) => eligible.has(record.passageId));
    if (records.length === 0) {
      degradations.push(degradation('SEMANTIC_INDEX_EMPTY'));
      return { matches: [], manifest };
    }
    try {
      const [queryVector] = await this.embeddingProvider.embed([query.text], manifest);
      if (!queryVector) {
        degradations.push(degradation('SEMANTIC_UNAVAILABLE'));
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
        passage,
        document,
        candidates: passageCandidates,
        matchedStakeholderIds: [...new Set(matchedStakeholderIds)].sort(),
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
      passage: structuredClone(evidence.passage),
      document: structuredClone(evidence.document),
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

function degradation(code: RetrievalDegradation['code']): RetrievalDegradation {
  const messages: Record<RetrievalDegradation['code'], string> = {
    LEXICAL_QUERY_EMPTY: 'Query tidak mengandung token yang dapat dicari secara lexical.',
    LEXICAL_UNAVAILABLE: 'Pencarian lexical FTS5 tidak tersedia.',
    SEMANTIC_DISABLED: 'Pencarian semantic dinonaktifkan untuk query ini.',
    SEMANTIC_NOT_CONFIGURED: 'Model embedding lokal belum dikonfigurasi.',
    SEMANTIC_INDEX_EMPTY: 'Embedding passage untuk model aktif belum tersedia.',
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
