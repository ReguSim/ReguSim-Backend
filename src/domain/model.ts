export type Id = string;

export type ProvenanceKind = 'evidence' | 'analyst' | 'template' | 'derived';

export interface Provenance {
  kind: ProvenanceKind;
  evidenceIds: Id[];
  note?: string;
  confidence?: number;
}

export type DataClassification = 'public' | 'internal' | 'confidential' | 'restricted';
export type ProjectStatus = 'active' | 'archived';

export interface Project {
  id: Id;
  name: string;
  description: string;
  policyQuestion: string;
  classification: DataClassification;
  retentionDays: number | null;
  status: ProjectStatus;
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface SourceAnchor {
  documentId: Id;
  page: number | null;
  section: string | null;
  paragraph: number;
  startOffset: number;
  endOffset: number;
  excerpt: string;
}

export type DocumentKind = 'pdf' | 'txt' | 'md';
export type DocumentStatus = 'processing' | 'ready' | 'needs_review' | 'failed';

export interface DocumentRecord {
  id: Id;
  projectId: Id;
  originalName: string;
  storedName: string;
  kind: DocumentKind;
  sha256: string;
  sizeBytes: number;
  issuer: string | null;
  title: string | null;
  number: string | null;
  publishedAt: string | null;
  effectiveAt: string | null;
  officialStatus: 'draft' | 'official' | 'unknown';
  version: string;
  language: string;
  parserVersion: string;
  status: DocumentStatus;
  warnings: string[];
  passageCount: number;
  pageCount: number | null;
  hasTextLayer: boolean | null;
  ocrGenerated: boolean;
  importedAt: string;
}

export interface Passage {
  id: Id;
  projectId: Id;
  documentId: Id;
  ordinal: number;
  text: string;
  hierarchy: string[];
  anchor: SourceAnchor;
}

export type ClauseModality =
  | 'obligation'
  | 'prohibition'
  | 'right'
  | 'authority'
  | 'definition'
  | 'exception'
  | 'sanction'
  | 'other';

export type ReviewStatus = 'pending' | 'accepted' | 'rejected';

export interface ModelManifest {
  provider: string;
  model: string;
  /** Exact immutable model digest/checkpoint identifier. */
  version: string;
}

export interface PromptManifest {
  id: string;
  version: string;
}

export interface CompilerGenerationManifest {
  modelManifest: ModelManifest;
  promptManifest: PromptManifest;
  candidateIds: Id[];
}

export interface CompilerCandidate {
  id: Id;
  projectId: Id;
  passageId: Id;
  sourceAnchor: SourceAnchor;
  modality: ClauseModality;
  actorCandidate: string;
  action: string;
  object: string | null;
  trigger: string | null;
  deadline: string | null;
  frequency: string | null;
  threshold: string | null;
  exception: string | null;
  sanctionOrConsequence: string | null;
  sector: string | null;
  extractionConfidence: number;
  provenance: Provenance;
  reviewStatus: ReviewStatus;
  validationIssues: string[];
  reviewerNote: string | null;
  materializedStakeholderId: Id | null;
  materializedObligationId: Id | null;
  /** Null means deterministic extraction or a fail-closed model fallback. */
  extractionModelManifest?: ModelManifest | null;
  extractionPromptManifest?: PromptManifest | null;
  createdAt: string;
  reviewedAt: string | null;
}

export type Distribution =
  | { type: 'fixed'; value: number }
  | { type: 'uniform'; min: number; max: number }
  | { type: 'triangular'; min: number; mode: number; max: number }
  | { type: 'categorical'; values: Array<{ value: number; probability: number }> };

export interface StakeholderAttribute {
  key: string;
  /** Null is an explicit unknown; the versioned rule-set fallback is then used. */
  distribution: Distribution | null;
  provenance: Provenance;
}

export type StakeholderRole =
  | 'regulator'
  | 'supervisor'
  | 'implementer'
  | 'regulated_entity'
  | 'intermediary'
  | 'dependency_provider'
  | 'affected_group';

export interface Stakeholder {
  id: Id;
  projectId: Id;
  name: string;
  aliases: string[];
  type: string;
  sector: string | null;
  jurisdiction: string | null;
  roles: StakeholderRole[];
  attributes: StakeholderAttribute[];
  provenance: Provenance;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type RelationshipType =
  | 'regulates'
  | 'supervises'
  | 'depends_on'
  | 'supplies'
  | 'reports_to'
  | 'represents'
  | 'affects'
  | 'competes_with'
  | 'shares_infrastructure_with'
  | 'receives_service_from';

export interface Relationship {
  id: Id;
  projectId: Id;
  sourceStakeholderId: Id;
  targetStakeholderId: Id;
  type: RelationshipType;
  strength: Distribution;
  bidirectional: boolean;
  provenance: Provenance;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface Obligation {
  id: Id;
  projectId: Id;
  name: string;
  action: string;
  object: string | null;
  trigger: string | null;
  deadline: string | null;
  exception: string | null;
  sanctionOrConsequence: string | null;
  sourceCandidateId: Id | null;
  provenance: Provenance;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type ObligationState =
  | 'not_assessed'
  | 'assessing'
  | 'clarification_requested'
  | 'preparing'
  | 'compliant'
  | 'partially_compliant'
  | 'delayed'
  | 'objecting'
  | 'non_compliant'
  | 'exempt';

export interface StakeholderObligation {
  id: Id;
  projectId: Id;
  stakeholderId: Id;
  obligationId: Id;
  initialState: ObligationState;
  /** IDs of other stakeholder_obligation assignments that must be compliant/exempt first. */
  mandatoryPrerequisiteAssignmentIds: Id[];
  exemptionConfirmed: boolean;
  provenance: Provenance;
}

export type SimulationEventType =
  | 'regulation_published'
  | 'consultation_opened'
  | 'guidance_issued'
  | 'deadline_approaching'
  | 'effective_date_reached'
  | 'enforcement_notice'
  | 'sanction_applied'
  | 'budget_approved'
  | 'vendor_ready'
  | 'vendor_delayed'
  | 'system_failure'
  | 'peer_adoption_signal'
  | 'public_concern_signal'
  | 'exemption_granted'
  | 'external_shock';

export interface ScenarioEvent {
  id: Id;
  atDay: number;
  type: SimulationEventType;
  sourceStakeholderId: Id | null;
  targetStakeholderIds: Id[];
  targetObligationIds: Id[];
  severity: Distribution;
  payload: Record<string, string | number | boolean | null>;
  provenance: Provenance;
  parentEventId: Id | null;
  hop: number;
}

export interface ScenarioParameter {
  key: string;
  distribution: Distribution;
  provenance: Provenance;
}

export type ScenarioStatus = 'draft' | 'ready' | 'frozen';

export interface Scenario {
  id: Id;
  projectId: Id;
  name: string;
  version: number;
  status: ScenarioStatus;
  policyObjective: string;
  startDate: string;
  horizonDays: number;
  selectedDocumentIds: Id[];
  stakeholderIds: Id[];
  obligationIds: Id[];
  assignmentIds: Id[];
  parameters: ScenarioParameter[];
  events: ScenarioEvent[];
  evidenceSnapshotVersion: string | null;
  ruleSetVersion: string;
  randomSeed: number;
  runCount: number;
  author: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuleSet {
  id: Id;
  version: string;
  status: 'draft' | 'approved';
  weights: {
    pressure: Record<string, number>;
    friction: Record<string, number>;
  };
  readinessWeights: Record<string, number>;
  defaultFactors: Record<string, number>;
  eventEffects: Record<string, Record<string, number>>;
  propagationChannels: Record<string, Record<string, number>>;
  propagationDirections: Partial<Record<RelationshipType, 'forward' | 'reverse' | 'both'>>;
  thresholds: {
    highFeasibility: number;
    lowFeasibility: number;
    readinessForCompliance: number;
  };
  author: string;
  provenance: Provenance;
  createdAt: string;
}

export interface FactorSnapshot {
  legalExposure: number;
  enforcementIntensity: number;
  sanctionSeverity: number;
  incentiveAlignment: number;
  peerPressure: number;
  regulatoryClarity: number;
  complianceCost: number;
  readiness: number;
  dependencyGap: number;
  uncertainty: number;
  timelinePressure: number;
  operationalDisruption: number;
  compliancePressure: number;
  implementationFriction: number;
  netFeasibility: number;
}

export interface TransitionTrace {
  id: Id;
  stakeholderId: Id;
  obligationId: Id;
  before: ObligationState;
  after: ObligationState;
  eventId: Id;
  eventType: SimulationEventType;
  simulationDay: number;
  ruleId: string;
  ruleSetVersion: string;
  factors: FactorSnapshot;
  transitionProbability: number;
  sampledValue: number | null;
  seed: number;
  reasonCode: string;
  evidenceIds: Id[];
  assumptionIds: string[];
}

export interface EventTrace {
  event: ScenarioEvent;
  sampledSeverity: number;
  affectedAssignmentIds: Id[];
  generatedEventIds: Id[];
  deduplicationKey: string;
  propagationLimited: boolean;
}

export interface SimulationSnapshot {
  scenario: Scenario;
  stakeholders: Stakeholder[];
  obligations: Obligation[];
  assignments: StakeholderObligation[];
  relationships: Relationship[];
  /** Frozen assumption register used by this run. Optional only for pre-v2 snapshots. */
  assumptions?: AssumptionEntry[];
  ruleSet: RuleSet;
  documentHashes: string[];
  evidenceSnapshotVersion: string;
  stakeholderModelVersion: string;
  compilerVersion: string;
  modelManifest: ModelManifest | null;
  promptManifest?: PromptManifest | null;
  compilerManifests?: CompilerGenerationManifest[];
  embeddingManifest: ModelManifest | null;
  manifestLimitations?: string[];
  applicationVersion: string;
  locale: string;
  timezone: string;
}

export interface SimulationRunResult {
  runIndex: number;
  seed: number;
  finalStates: Record<Id, ObligationState>;
  transitions: TransitionTrace[];
  events: EventTrace[];
  timeToCompliant: Record<Id, number | null>;
  bottlenecks: Record<string, number>;
  driverTotals: Record<string, number>;
  driverObservationCount: number;
  processedEventCount: number;
  complete: boolean;
  truncatedReason: string | null;
  manifestHash: string;
}

export interface ProportionInterval {
  proportion: number;
  lower: number;
  upper: number;
}

export interface AssignmentAggregate {
  assignmentId: Id;
  stakeholderId: Id;
  obligationId: Id;
  stateFrequencies: Record<ObligationState, number>;
  stateIntervals: Record<ObligationState, ProportionInterval>;
  delayedOrNonCompliantFrequency: number;
  medianDaysToCompliant: number | null;
}

export type SensitivityScope =
  | { type: 'scenario_parameter'; scenarioId: Id; key: string }
  | { type: 'stakeholder_attribute'; stakeholderId: Id; key: string };

export interface SensitivityEffect {
  factorId: string;
  scope: SensitivityScope;
  lowValue: number;
  highValue: number;
  baselineMetric: number;
  lowMetric: number;
  highMetric: number;
  magnitude: number;
  absoluteMagnitude: number;
  direction: 'increases_risk' | 'decreases_risk' | 'neutral';
  lowArmHash: string;
  highArmHash: string;
}

export type SensitivityNotPerformedReason =
  | 'APPLICATION_LAYER_NOT_RUN'
  | 'NO_BASELINE_RUNS'
  | 'NO_VARIABLE_FACTORS'
  | 'BATCH_CANCELLED'
  | 'PROCESS_RESTARTED';

export interface SensitivityAnalysis {
  method: 'one_at_a_time';
  metric: 'delayed_or_non_compliant_rate';
  performed: boolean;
  complete: boolean;
  cancelled: boolean;
  reason: SensitivityNotPerformedReason | null;
  commonSeedSequence: boolean;
  seedBase: number;
  seedSequence: number[];
  runsPerArm: number;
  runCapPerArm: number;
  factorCap: number;
  candidateFactorCount: number;
  evaluatedFactorCount: number;
  totalAdditionalRuns: number;
  maximumAdditionalRuns: number;
  capped: boolean;
  effects: SensitivityEffect[];
  disclaimer: string;
}

export interface SimulationAggregate {
  runCount: number;
  seedBase: number;
  assignments: AssignmentAggregate[];
  bottlenecks: Array<{ key: string; frequency: number }>;
  topDrivers: Array<{ key: string; meanContribution: number }>;
  incompleteRunCount: number;
  outlierRunIndices: number[];
  sensitivity: SensitivityAnalysis;
  converged: boolean | null;
  cancelled: boolean;
  generatedAt: string;
  disclaimer: string;
}

export type ClaimCategory =
  'FACT' | 'ANALYST_ASSUMPTION' | 'TEMPLATE_DEFAULT' | 'DERIVED' | 'SIMULATED' | 'LLM_NARRATIVE';

export interface ReportClaim {
  id: Id;
  category: ClaimCategory;
  text: string;
  evidenceIds: Id[];
  assumptionKeys: string[];
}

export interface AssumptionEntry {
  id: Id;
  projectId: Id;
  scopeType: 'stakeholder' | 'relationship' | 'scenario' | 'rule' | 'event';
  scopeId: Id;
  key: string;
  distribution: Distribution;
  provenance: Provenance;
  status: 'active' | 'superseded' | 'rejected';
  createdAt: string;
  updatedAt: string;
}

export interface AuditEntry {
  id: Id;
  projectId: Id;
  action: string;
  objectType: string;
  objectId: Id | null;
  beforeHash: string | null;
  afterHash: string | null;
  previousEntryHash: string | null;
  entryHash: string;
  details: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export const DEFAULT_RULE_SET: RuleSet = {
  id: 'regusim-baseline-v1',
  version: '1.0.0',
  status: 'draft',
  weights: {
    pressure: {
      legalExposure: 0.22,
      enforcementIntensity: 0.2,
      sanctionSeverity: 0.16,
      incentiveAlignment: 0.14,
      peerPressure: 0.1,
      regulatoryClarity: 0.18,
    },
    friction: {
      complianceCost: 0.18,
      readinessGap: 0.24,
      dependencyGap: 0.18,
      uncertainty: 0.14,
      timelinePressure: 0.14,
      operationalDisruption: 0.12,
    },
  },
  readinessWeights: {
    technology_capacity: 0.3,
    people_capacity: 0.25,
    process_maturity: 0.2,
    budget_capacity: 0.15,
    data_readiness: 0.1,
  },
  defaultFactors: {
    legal_exposure: 0.6,
    enforcement_intensity: 0.5,
    sanction_severity: 0.5,
    sanction_exposure: 0.5,
    incentive_alignment: 0.5,
    support_incentive_level: 0.5,
    peer_pressure: 0.35,
    guidance_clarity: 0.5,
    clarity_event_multiplier: 0.15,
    compliance_cost: 0.5,
    dependency_gap: 0.4,
    uncertainty: 0.5,
    timeline_pressure: 0.35,
    operational_disruption: 0.35,
  },
  eventEffects: {
    vendor_delayed: { dependencyGap: 0.35, operationalDisruption: 0.35 },
    system_failure: { dependencyGap: 0.35, operationalDisruption: 0.35 },
    external_shock: { operationalDisruption: 0.4, uncertainty: 0.2 },
    guidance_issued: { regulatoryClarity: 0.35 },
    enforcement_notice: { enforcementIntensity: 0.3, sanctionSeverity: 0.2 },
    sanction_applied: { enforcementIntensity: 0.3, sanctionSeverity: 0.3 },
    budget_approved: { readiness: 0.15 },
    vendor_ready: { dependencyGap: -0.25 },
  },
  propagationChannels: {
    vendor_delayed: { depends_on: 0.9, supplies: 0.8, receives_service_from: 0.8 },
    system_failure: {
      depends_on: 0.9,
      supplies: 0.8,
      shares_infrastructure_with: 0.75,
      receives_service_from: 0.8,
    },
    external_shock: { affects: 0.7, depends_on: 0.5, shares_infrastructure_with: 0.5 },
    peer_adoption_signal: { represents: 0.45, affects: 0.4, competes_with: 0.55 },
  },
  propagationDirections: {
    depends_on: 'reverse',
    receives_service_from: 'reverse',
    supplies: 'forward',
    affects: 'forward',
    represents: 'forward',
    competes_with: 'both',
    shares_infrastructure_with: 'both',
  },
  thresholds: {
    highFeasibility: 0.2,
    lowFeasibility: -0.18,
    readinessForCompliance: 0.67,
  },
  author: 'ReguSim template — requires domain approval',
  provenance: {
    kind: 'template',
    evidenceIds: [],
    note: 'Baseline engineering values; domain approval and calibration are required.',
    confidence: 0.25,
  },
  createdAt: '2026-07-14T00:00:00.000Z',
};
