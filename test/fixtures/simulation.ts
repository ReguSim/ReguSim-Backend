import {
  DEFAULT_RULE_SET,
  type Distribution,
  type FactorSnapshot,
  type Obligation,
  type ObligationState,
  type Provenance,
  type Relationship,
  type RelationshipType,
  type RuleSet,
  type ScenarioEvent,
  type SimulationRunResult,
  type SimulationSnapshot,
  type Stakeholder,
  type StakeholderAttribute,
  type StakeholderObligation,
} from '../../src/domain/model';

const NOW = '2026-07-14T00:00:00.000Z';

export const analystProvenance: Provenance = {
  kind: 'analyst',
  evidenceIds: [],
  note: 'Synthetic test fixture.',
};

export const evidenceProvenance: Provenance = {
  kind: 'evidence',
  evidenceIds: ['evidence-1'],
  note: 'Synthetic evidence fixture.',
};

export function fixed(value: number): Distribution {
  return { type: 'fixed', value };
}

export function attribute(
  key: string,
  distribution: Distribution,
  provenance: Provenance = analystProvenance,
): StakeholderAttribute {
  return { key, distribution, provenance: structuredClone(provenance) };
}

export function makeStakeholder(
  id = 'stakeholder-1',
  attributes: StakeholderAttribute[] = defaultAttributes(),
): Stakeholder {
  return {
    id,
    projectId: 'project-1',
    name: `Stakeholder ${id}`,
    aliases: [],
    type: 'regulated_entity',
    sector: 'keuangan',
    jurisdiction: 'Indonesia',
    roles: ['regulated_entity'],
    attributes: structuredClone(attributes),
    provenance: structuredClone(analystProvenance),
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

export function defaultAttributes(value = 0.75): StakeholderAttribute[] {
  return [
    attribute('technology_capacity', fixed(value)),
    attribute('people_capacity', fixed(value)),
    attribute('process_maturity', fixed(value)),
    attribute('budget_capacity', fixed(value)),
    attribute('data_readiness', fixed(value)),
    attribute('legal_exposure', fixed(0.8)),
    attribute('sanction_exposure', fixed(0.7)),
    attribute('incentive_alignment', fixed(0.65)),
    attribute('compliance_cost', fixed(0.25)),
    attribute('dependency_gap', fixed(0.2)),
    attribute('uncertainty', fixed(0.2)),
    attribute('operational_disruption', fixed(0.1)),
  ];
}

export function makeObligation(id = 'obligation-1'): Obligation {
  return {
    id,
    projectId: 'project-1',
    name: `Obligation ${id}`,
    action: 'menyampaikan laporan',
    object: 'laporan kepatuhan',
    trigger: 'peraturan berlaku',
    deadline: '30 hari',
    exception: null,
    sanctionOrConsequence: 'teguran tertulis',
    sourceCandidateId: null,
    provenance: structuredClone(evidenceProvenance),
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

export function makeAssignment(
  id = 'assignment-1',
  stakeholderId = 'stakeholder-1',
  obligationId = 'obligation-1',
  initialState: ObligationState = 'not_assessed',
  overrides: Partial<
    Pick<StakeholderObligation, 'mandatoryPrerequisiteAssignmentIds' | 'exemptionConfirmed'>
  > = {},
): StakeholderObligation {
  return {
    id,
    projectId: 'project-1',
    stakeholderId,
    obligationId,
    initialState,
    mandatoryPrerequisiteAssignmentIds: overrides.mandatoryPrerequisiteAssignmentIds ?? [],
    exemptionConfirmed: overrides.exemptionConfirmed ?? false,
    provenance: structuredClone(evidenceProvenance),
  };
}

export function makeEvent(
  id: string,
  type: ScenarioEvent['type'],
  overrides: Partial<Omit<ScenarioEvent, 'id' | 'type'>> = {},
): ScenarioEvent {
  return {
    id,
    atDay: overrides.atDay ?? 1,
    type,
    sourceStakeholderId: overrides.sourceStakeholderId ?? null,
    targetStakeholderIds: overrides.targetStakeholderIds ?? [],
    targetObligationIds: overrides.targetObligationIds ?? [],
    severity: overrides.severity ?? fixed(0.5),
    payload: overrides.payload ?? {},
    provenance: overrides.provenance ?? structuredClone(analystProvenance),
    parentEventId: overrides.parentEventId ?? null,
    hop: overrides.hop ?? 0,
  };
}

export function makeRelationship(
  id: string,
  sourceStakeholderId: string,
  targetStakeholderId: string,
  type: RelationshipType = 'supplies',
  overrides: Partial<Pick<Relationship, 'strength' | 'bidirectional'>> = {},
): Relationship {
  return {
    id,
    projectId: 'project-1',
    sourceStakeholderId,
    targetStakeholderId,
    type,
    strength: overrides.strength ?? fixed(1),
    bidirectional: overrides.bidirectional ?? false,
    provenance: structuredClone(analystProvenance),
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

export function makeRuleSet(): RuleSet {
  const ruleSet = structuredClone(DEFAULT_RULE_SET);
  ruleSet.status = 'approved';
  return ruleSet;
}

interface SnapshotOptions {
  stakeholders?: Stakeholder[];
  obligations?: Obligation[];
  assignments?: StakeholderObligation[];
  relationships?: Relationship[];
  events?: ScenarioEvent[];
  parameters?: SimulationSnapshot['scenario']['parameters'];
  horizonDays?: number;
  runCount?: number;
  randomSeed?: number;
  ruleSet?: RuleSet;
}

export function makeSnapshot(options: SnapshotOptions = {}): SimulationSnapshot {
  const stakeholders = options.stakeholders ?? [makeStakeholder()];
  const obligations = options.obligations ?? [makeObligation()];
  const assignments = options.assignments ?? [makeAssignment()];
  const ruleSet = options.ruleSet ?? makeRuleSet();
  const horizonDays = options.horizonDays ?? 30;
  const events = structuredClone(options.events ?? []);
  if (
    assignments.length > 0 &&
    !events.some(
      (event) =>
        event.type === 'effective_date_reached' &&
        event.targetStakeholderIds.length === 0 &&
        event.targetObligationIds.length === 0,
    )
  ) {
    events.push(
      makeEvent('fixture-effective-date', 'effective_date_reached', {
        atDay: Math.max(0, horizonDays),
        provenance: {
          kind: 'template',
          evidenceIds: [],
          note: 'Explicit effective date required by the simulation contract.',
        },
      }),
    );
  }
  return {
    scenario: {
      id: 'scenario-1',
      projectId: 'project-1',
      name: 'Synthetic regulatory scenario',
      version: 1,
      status: 'frozen',
      policyObjective: 'Menguji respons implementasi.',
      startDate: '2026-07-14',
      horizonDays,
      selectedDocumentIds: ['document-1'],
      stakeholderIds: stakeholders.map(({ id }) => id),
      obligationIds: obligations.map(({ id }) => id),
      assignmentIds: assignments.map(({ id }) => id),
      parameters: options.parameters ?? defaultParameters(),
      events,
      evidenceSnapshotVersion: 'evidence-v1',
      ruleSetVersion: ruleSet.version,
      randomSeed: options.randomSeed ?? 7_310_021,
      runCount: options.runCount ?? 8,
      author: 'Test analyst',
      createdAt: NOW,
      updatedAt: NOW,
    },
    stakeholders: structuredClone(stakeholders),
    obligations: structuredClone(obligations),
    assignments: structuredClone(assignments),
    relationships: structuredClone(options.relationships ?? []),
    ruleSet: structuredClone(ruleSet),
    documentHashes: ['a'.repeat(64)],
    evidenceSnapshotVersion: 'evidence-v1',
    stakeholderModelVersion: 'stakeholder-v1',
    compilerVersion: 'compiler-v1',
    modelManifest: null,
    embeddingManifest: null,
    applicationVersion: '0.1.0-test',
    locale: 'id-ID',
    timezone: 'Asia/Jakarta',
  };
}

export function defaultParameters(
  provenance: Provenance = analystProvenance,
): SimulationSnapshot['scenario']['parameters'] {
  return [
    { key: 'enforcement_intensity', distribution: fixed(0.7), provenance },
    { key: 'sanction_severity', distribution: fixed(0.65), provenance },
    { key: 'support_incentive_level', distribution: fixed(0.55), provenance },
    { key: 'peer_pressure', distribution: fixed(0.45), provenance },
    { key: 'guidance_clarity', distribution: fixed(0.75), provenance },
    { key: 'clarity_event_multiplier', distribution: fixed(0.1), provenance },
    { key: 'timeline_pressure', distribution: fixed(0.2), provenance },
  ];
}

export function neutralFactors(overrides: Partial<FactorSnapshot> = {}): FactorSnapshot {
  return {
    legalExposure: 0.5,
    enforcementIntensity: 0.5,
    sanctionSeverity: 0.5,
    incentiveAlignment: 0.5,
    peerPressure: 0.5,
    regulatoryClarity: 0.6,
    complianceCost: 0.4,
    readiness: 0.7,
    dependencyGap: 0.3,
    uncertainty: 0.3,
    timelinePressure: 0.5,
    operationalDisruption: 0.2,
    compliancePressure: 0.6,
    implementationFriction: 0.4,
    netFeasibility: 0.2,
    ...overrides,
  };
}

export function makeRunResult(
  runIndex: number,
  finalStates: Record<string, ObligationState>,
  overrides: Partial<SimulationRunResult> = {},
): SimulationRunResult {
  return {
    runIndex,
    seed: 100 + runIndex,
    finalStates,
    transitions: [],
    events: [],
    timeToCompliant: Object.fromEntries(Object.keys(finalStates).map((id) => [id, null])),
    bottlenecks: {},
    driverTotals: {},
    driverObservationCount: 0,
    processedEventCount: 0,
    complete: true,
    truncatedReason: null,
    manifestHash: String(runIndex).padStart(64, '0'),
    ...overrides,
  };
}
