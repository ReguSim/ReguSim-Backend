import type {
  CompilerCandidate,
  CompilerGenerationManifest,
  DocumentRecord,
  AssumptionEntry,
  AuditEntry,
  Obligation,
  ObligationState,
  Project,
  ProportionInterval,
  ModelManifest,
  PromptManifest,
  Provenance,
  ReportClaim,
  Relationship,
  Scenario,
  SensitivityAnalysis,
  SimulationAggregate,
  Distribution,
  Stakeholder,
  StakeholderObligation,
  SimulationSourceComposition,
  RegulatoryImpactClassification,
  RegulatoryImpactMap,
  StakeholderStanceReason,
  QuickSimulationPreparation,
} from '../domain/model';
import type { RetrievalQueryInput } from '../retrieval/retrieval-query';
import type { EmbeddingIndexResponse, HybridRetrievalResponse } from '../retrieval/retrieval.types';

export const API_CONTRACT_VERSION = '2026-07-14.v1' as const;

export interface ApiEnvelope<T> {
  apiContractVersion: typeof API_CONTRACT_VERSION;
  data: T;
}

export interface ApiErrorEnvelope {
  apiContractVersion: typeof API_CONTRACT_VERSION;
  error: {
    code: string;
    message: string;
    details: unknown;
    requestId: string;
  };
}

export type RuntimeComponentStatus = 'ready' | 'degraded' | 'unavailable';

export interface RuntimeModelReadiness {
  status: RuntimeComponentStatus;
  provider: 'ollama' | 'deterministic-fallback';
  model: string | null;
  /** Exact Ollama digest, never a generation timestamp. */
  version: string | null;
  reason: string | null;
}

export interface RuntimeResponse {
  status: RuntimeComponentStatus;
  apiVersion: string;
  apiContractVersion: typeof API_CONTRACT_VERSION;
  mode: 'development' | 'production' | 'test';
  database: { status: RuntimeComponentStatus; engine: 'node:sqlite'; sqliteVersion: string };
  model: {
    status: RuntimeComponentStatus;
    provider: 'ollama' | 'deterministic-fallback';
    model: string | null;
    reason: string | null;
  };
  /** Detailed readiness; `model` above remains the generation-compatible legacy projection. */
  models: {
    generation: RuntimeModelReadiness;
    embedding: RuntimeModelReadiness;
  };
  security: {
    loopbackOnly: true;
    tokenRequired: true;
    telemetryEnabled: false;
  };
}

export interface ProjectSummary extends Project {
  counts: {
    documents: number;
    pendingCandidates: number;
    stakeholders: number;
    obligations: number;
    scenarios: number;
    simulations: number;
  };
}

export interface WorkspaceResponse {
  project: Project;
  documents: DocumentRecord[];
  compilerCandidates: CompilerCandidate[];
  stakeholders: Stakeholder[];
  obligations: Obligation[];
  relationships: Relationship[];
  assignments: StakeholderObligation[];
  scenarios: Scenario[];
  jobs: JobResponse[];
  assumptions: AssumptionEntry[];
  auditEntries: AuditEntry[];
  evidenceSnapshot: EvidenceSnapshotResponse | null;
  latestSimulationBatchId: string | null;
}

export type JobType =
  | 'document_import'
  | 'compiler'
  | 'embedding_index'
  | 'simulation'
  | 'report'
  | 'backup'
  | 'diagnostics';
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface JobResponse {
  id: string;
  projectId: string;
  type: JobType;
  status: JobStatus;
  progress: number;
  phase: string;
  cancelRequested: boolean;
  resultRef: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface DocumentImportBatchResponse {
  jobs: JobResponse[];
  manifest: {
    updated: DocumentRecord[];
    errors: Array<{ filename: string; code: string; message: string }>;
  } | null;
}

export type RetrievalSearchRequest = RetrievalQueryInput;
export type RetrievalSearchResponse = HybridRetrievalResponse;
export interface RetrievalIndexRequest {
  passageIds?: string[];
}
export type RetrievalIndexResponse = EmbeddingIndexResponse;

export interface EvidenceSnapshotResponse {
  version: string;
  projectId: string;
  documentHashes: string[];
  acceptedCandidateIds: string[];
  stakeholderModelVersion: string;
  acceptedPassageIds?: string[];
  compilerManifests?: CompilerGenerationManifest[];
  modelManifest?: ModelManifest | null;
  promptManifest?: PromptManifest | null;
  embeddingManifest?: ModelManifest | null;
  embeddingCoverage?: {
    complete: boolean;
    coveredPassageIds: string[];
    missingPassageIds: string[];
    reason: string | null;
  };
  limitations?: string[];
  createdAt: string;
  /** Optional only while reading pre-v2 local snapshots; API serializers normalize it. */
  valid?: boolean;
  invalidatedAt?: string | null;
  invalidationReason?: string | null;
}

export interface ScenarioValidationResponse {
  valid: boolean;
  errors: Array<{ code: string; message: string; path: string }>;
  warnings: Array<{ code: string; message: string; path: string }>;
  evidenceSnapshotVersion: string | null;
}

export type QuickSimulationPreparationResponse = QuickSimulationPreparation;

export interface SimulationBatchResponse {
  id: string;
  projectId: string;
  scenarioId: string;
  scenarioVersion: number;
  status: JobStatus;
  runCount: number;
  completedRuns: number;
  cancelRequested: boolean;
  seedBase: number;
  jobId: string;
  aggregate: SimulationAggregate | null;
  manifest: SimulationManifestResponse;
  createdAt: string;
  completedAt: string | null;
}

export interface SimulationAssignmentResultResponse {
  assignmentId: string;
  stakeholderId: string;
  stakeholderName: string;
  obligationId: string;
  obligationName: string;
  obligationAction: string;
  stateFrequencies: Record<ObligationState, number>;
  stateIntervals: Record<ObligationState, ProportionInterval>;
  likelyState: ObligationState;
  likelyStateFrequency: number;
  delayedOrNonCompliantFrequency: number;
  timeToCompliantDays: {
    p10: number | null;
    p50: number | null;
    p90: number | null;
    observedRunCount: number;
    totalRunCount: number;
    population: 'persisted_runs_reaching_compliant';
    method: 'linear_interpolation_r7';
  };
  /** @deprecated Use timeToCompliantDays.p50. */
  medianDaysToCompliant: number | null;
  evidenceIds: string[];
}

export interface SimulationStakeholderReactionResponse {
  stakeholderId: string;
  stakeholderName: string;
  stance: 'supportive' | 'neutral' | 'concerned' | 'resistant';
  ruleClassification: RegulatoryImpactClassification;
  stanceProbabilities: {
    supportive: number;
    neutral: number;
    concerned: number;
    resistant: number;
  };
  conflictCandidateIds: string[];
  modeledRisk: number;
  modeledReadiness: number;
  confidence: number;
  influence: number | null;
  reasoningFactors: StakeholderStanceReason[];
  reasoning: string[];
  likelyActions: string[];
  concerns: string[];
  simulatedQuote: string;
  evidenceIds: string[];
  limitation: string;
}

export interface SimulationRunSummaryResponse {
  runIndex: number;
  seed: number;
  delayedCount: number;
  nonCompliantCount: number;
  compliantOrExemptCount: number;
  transitionCount: number;
  eventCount: number;
  processedEventCount: number;
  complete: boolean;
  truncatedReason: string | null;
  manifestHash: string;
  traceAvailability: 'persisted' | 'regenerable';
  traceRetentionReason: 'deterministic_sample' | 'outlier' | 'debug' | 'legacy_full' | null;
}

export interface SimulationTimelineEntryResponse {
  eventId: string;
  day: number;
  type: string;
  sourceStakeholderId: string | null;
  targetStakeholderIds: string[];
  targetObligationIds: string[];
  severity: Distribution;
  evidenceIds: string[];
}

export interface SimulationAssumptionResponse {
  id: string;
  scopeType: 'stakeholder' | 'relationship' | 'scenario' | 'rule' | 'event';
  scopeId: string;
  key: string;
  distribution: Distribution;
  provenance: Provenance;
  status: 'active' | 'superseded' | 'rejected';
  source:
    | 'register_snapshot'
    | 'scenario_snapshot'
    | 'stakeholder_snapshot'
    | 'relationship_snapshot'
    | 'event_snapshot';
}

export interface SimulationResultsResponse extends SimulationBatchResponse {
  aggregate: SimulationAggregate;
  stateDistribution: Record<ObligationState, number>;
  obligations: SimulationAssignmentResultResponse[];
  drivers: {
    topDrivers: Array<{ key: string; meanContribution: number }>;
    bottlenecks: Array<{ key: string; frequency: number }>;
    sensitivity: SensitivityAnalysis;
  };
  reactions: SimulationStakeholderReactionResponse[];
  impactMap: RegulatoryImpactMap;
  timeline: SimulationTimelineEntryResponse[];
  traces: {
    availableRunCount: number;
    persistedFullTraceCount: number;
    regenerableRunCount: number;
    retentionPolicy: 'sampled_outlier_debug';
    runs: SimulationRunSummaryResponse[];
    outlierRuns: SimulationRunSummaryResponse[];
    traceEndpointTemplate: string;
    debugPersistenceEndpointTemplate: string;
  };
  assumptions: SimulationAssumptionResponse[];
  limitations: string[];
  generatedAt: string;
}

export interface SimulationManifestResponse {
  scenarioId: string;
  scenarioVersion: number;
  evidenceSnapshotVersion: string;
  documentHashes: string[];
  stakeholderModelVersion: string;
  compilerVersion: string;
  ruleSetVersion: string;
  modelManifest: ModelManifest | null;
  promptManifest?: PromptManifest | null;
  compilerManifests?: CompilerGenerationManifest[];
  embeddingManifest: ModelManifest | null;
  limitations?: string[];
  applicationVersion: string;
  seedBase: number;
  locale: string;
  timezone: string;
  /** Missing only for simulation batches persisted before the context-pack migration. */
  sourceComposition?: SimulationSourceComposition;
}

export interface ReportResponse {
  id: string;
  simulationBatchId: string;
  structured: StructuredReportResponse;
  markdown: string;
  narrativeProvider: 'ollama' | 'deterministic-fallback';
  modelManifest: { provider: string; model: string; version: string } | null;
  promptManifest: { id: string; version: string };
  createdAt: string;
}

export interface StructuredReportResponse {
  version: 'regusim-ria/1.0';
  title: string;
  projectId: string;
  simulationBatchId: string;
  scenario: {
    id: string;
    name: string;
    version: number;
    policyObjective: string;
  };
  claims: ReportClaim[];
  sections: Array<{
    id: string;
    title: string;
    narrative: string;
    claimIds: string[];
  }>;
  evidenceIndex: Array<{
    id: string;
    documentId: string;
    documentTitle: string;
    page: number | null;
    section: string | null;
    paragraph: number | null;
    excerpt: string;
  }>;
  metrics: {
    runCount: number;
    completedRuns: number;
    stateDistribution: Record<ObligationState, number>;
    bottlenecks: Array<{ key: string; frequency: number }>;
    sensitivity: SensitivityAnalysis;
    traceRetention: {
      policy: 'sampled_outlier_debug';
      persistedFullTraceCount: number;
      regenerableRunCount: number;
    };
  };
  reactions: SimulationStakeholderReactionResponse[];
  /** Added for human-readable RIA rendering; absent on reports persisted before this projection. */
  obligationImpacts?: SimulationAssignmentResultResponse[];
  /** Rule-pair candidates are candidates for review, never legal conflict conclusions. */
  coordinationCandidates?: RegulatoryImpactMap['conflictCandidates'];
  /** Deterministic scenario timeline used by the simulation batch. */
  timeline?: SimulationTimelineEntryResponse[];
  assumptions: SimulationAssumptionResponse[];
  manifest: SimulationManifestResponse;
  limitations: string[];
}

export type ReportRequest = Record<string, never>;

export interface ChatRequest {
  message: string;
}

export interface ExportProjectRequest {
  simulationBatchId: string;
  formats: Array<'markdown' | 'pdf'>;
}

export interface BackupRequest {
  includeSourceDocuments: true;
}

export interface RestoreRequest {
  backupId: string;
}

export interface DiagnosticsRequest {
  projectId: string | null;
  includeRawContent: boolean;
  consent: boolean;
}

export interface ChatResponse {
  chatId: string | null;
  simulationBatchId: string;
  stakeholderId: string;
  messages: ChatMessageResponse[];
}

export interface ChatMessageResponse {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  evidenceIds: string[];
  /**
   * Resolvable regulatory-source anchors captured with the message. These are
   * intentionally independent from compiler candidates because retrieval may
   * cite any passage in the frozen document set.
   */
  evidenceAnchors: ChatEvidenceAnchorResponse[];
  /** Simulation trace provenance is not regulatory evidence and is rendered separately. */
  traceReferences: ChatTraceReferenceResponse[];
  limitation: string | null;
  modelManifest: { provider: string; model: string; version: string } | null;
  createdAt: string;
}

export interface ChatEvidenceAnchorResponse {
  passageId: string;
  documentTitle: string;
  sourceAnchor: {
    documentId: string;
    page: number | null;
    section: string | null;
    paragraph: number;
    startOffset: number;
    endOffset: number;
    excerpt: string;
  };
}

export interface ChatTraceReferenceResponse {
  traceId: string;
  runIndex: number;
  outlier: boolean;
  seed: number;
  stakeholderId: string;
  obligationId: string;
  before: ObligationState;
  after: ObligationState;
  eventId: string;
  eventType: string;
  simulationDay: number;
  ruleId: string;
  ruleSetVersion: string;
  reasonCode: string;
  sampledValue: number | null;
  transitionProbability: number;
  regulatoryEvidenceIds: string[];
  assumptionIds: string[];
}

export interface ExportArtifactResponse {
  id: string;
  projectId: string;
  simulationBatchId: string;
  reportId: string;
  kind: 'markdown' | 'pdf';
  filename: string;
  contentType: 'text/markdown; charset=utf-8' | 'application/pdf';
  downloadPath: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface BackupResponse {
  id: string;
  projectId: string;
  filename: string;
  contentType: 'application/vnd.regusim.backup';
  downloadPath: string;
  sha256: string;
  sizeBytes: number;
  schemaVersion: number;
  includesSourceDocuments: boolean;
  createdAt: string;
}

export interface DiagnosticBundleResponse {
  id: string;
  projectId: string | null;
  filename: string;
  contentType: 'application/json; charset=utf-8';
  downloadPath: string;
  sha256: string;
  sizeBytes: number;
  rawContentIncluded: boolean;
  redactions: string[];
  createdAt: string;
}

export function envelope<T>(data: T): ApiEnvelope<T> {
  return { apiContractVersion: API_CONTRACT_VERSION, data };
}
