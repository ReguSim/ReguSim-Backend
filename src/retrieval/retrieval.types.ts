import type { CompilerCandidate, DocumentRecord, Passage } from '../domain/model';
import type { BaselineEvidenceRecord } from '../persistence/context-pack-registry.service';
import type { EmbeddingManifest } from './embedding-provider';
import type { RelationshipExpansion } from './relationship-expander';

export type RetrievalDegradationCode =
  | 'LEXICAL_QUERY_EMPTY'
  | 'LEXICAL_UNAVAILABLE'
  | 'SEMANTIC_DISABLED'
  | 'SEMANTIC_NOT_CONFIGURED'
  | 'SEMANTIC_INDEX_EMPTY'
  | 'SEMANTIC_INDEX_BUILDING'
  | 'SEMANTIC_UNAVAILABLE'
  | 'EMBEDDING_MANIFEST_UNVERIFIED'
  | 'EMBEDDING_MANIFEST_MISMATCH'
  | 'EMBEDDING_DIMENSION_MISMATCH'
  | 'STALE_EMBEDDING_SKIPPED';

export interface RetrievalDegradation {
  code: RetrievalDegradationCode;
  message: string;
}

export type NoAnswerReason = 'EMPTY_QUERY' | 'NO_ELIGIBLE_PASSAGES' | 'EVIDENCE_INSUFFICIENT';

export interface EvidenceRetrievalHit {
  origin: 'baseline' | 'project';
  passage: Passage;
  document: DocumentRecord;
  baselineEvidence: BaselineEvidenceRecord | null;
  candidateIds: string[];
  scores: {
    rrf: number;
    lexicalRank: number | null;
    lexicalBm25: number | null;
    semanticRank: number | null;
    cosine: number | null;
  };
  matchedBy: Array<'lexical' | 'semantic'>;
  matchedStakeholderIds: string[];
  stakeholderHopById: Record<string, number>;
}

export interface HybridRetrievalResponse {
  status: 'ok' | 'degraded' | 'no_answer';
  query: string;
  results: EvidenceRetrievalHit[];
  evidenceIds: string[];
  answerability: {
    sufficient: boolean;
    reason: NoAnswerReason | null;
    minimumEvidence: number;
    retrievedEvidence: number;
    message: string;
  };
  degradations: RetrievalDegradation[];
  embeddingManifest: EmbeddingManifest | null;
  relationshipExpansion: RelationshipExpansion;
}

export interface EmbeddingIndexResponse {
  status: 'completed' | 'degraded' | 'no_passages';
  indexed: number;
  skippedUnchanged: number;
  manifest: EmbeddingManifest | null;
  degradations: RetrievalDegradation[];
}

export interface EligibleEvidence {
  origin: 'baseline' | 'project';
  passage: Passage;
  document: DocumentRecord;
  baselineEvidence: BaselineEvidenceRecord | null;
  candidates: CompilerCandidate[];
  matchedStakeholderIds: string[];
}
