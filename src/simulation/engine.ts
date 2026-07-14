import { createHash } from 'node:crypto';
import { sampleDistribution } from '../domain/distribution';
import type {
  EventTrace,
  FactorSnapshot,
  Id,
  ObligationState,
  Relationship,
  ScenarioEvent,
  SimulationRunResult,
  SimulationSnapshot,
  StakeholderObligation,
  TransitionTrace,
} from '../domain/model';
import {
  calculateFactors,
  combineSampledInputs,
  recalculateDerived,
  sampleScenarioParameters,
  sampleStakeholderAttributes,
  type SampledInputs,
} from './factors';
import { StablePriorityQueue } from './priority-queue';
import { SeededRandom } from './seeded-random';
import { decideTransition } from './state-machine';

const MAX_EVENTS = 10_000;
const MAX_PROPAGATION_HOPS = 2;
const PROPAGATING_TYPES = new Set<ScenarioEvent['type']>([
  'vendor_delayed',
  'system_failure',
  'external_shock',
  'peer_adoption_signal',
]);

export interface RunOptions {
  runIndex: number;
  seed: number;
  maxEvents?: number;
}

export function runDiscreteEventSimulation(
  snapshot: SimulationSnapshot,
  options: RunOptions,
): SimulationRunResult {
  validateSnapshot(snapshot);
  if (
    options.maxEvents !== undefined &&
    (!Number.isInteger(options.maxEvents) || options.maxEvents <= 0)
  ) {
    throw new Error('maxEvents harus berupa integer positif.');
  }
  const maxEvents = Math.min(MAX_EVENTS, options.maxEvents ?? MAX_EVENTS);
  const random = new SeededRandom(options.seed);
  const queue = new StablePriorityQueue<ScenarioEvent>((left, right) => {
    const dayDifference = left.atDay - right.atDay;
    return dayDifference === 0
      ? eventPriority(left.type) - eventPriority(right.type)
      : dayDifference;
  });
  const events = withBaselineEvents(snapshot);
  for (const event of events) {
    queue.enqueue(structuredClone(event));
  }

  const stateByAssignment = new Map(
    snapshot.assignments.map((assignment) => [assignment.id, assignment.initialState]),
  );
  const scenarioSample = sampleScenarioParameters(snapshot.scenario, random, snapshot.assumptions);
  const stakeholderSamples = new Map(
    snapshot.stakeholders.map((stakeholder) => [
      stakeholder.id,
      sampleStakeholderAttributes(stakeholder, random, snapshot.assumptions),
    ]),
  );
  const sampledInputs = new Map<Id, SampledInputs>();
  for (const assignment of snapshot.assignments) {
    sampledInputs.set(
      assignment.id,
      combineSampledInputs(
        stakeholderSamples.get(assignment.stakeholderId)!,
        scenarioSample,
        snapshot.ruleSet.version,
      ),
    );
  }

  const transitions: TransitionTrace[] = [];
  const eventTraces: EventTrace[] = [];
  const timeToCompliant: Record<Id, number | null> = Object.fromEntries(
    snapshot.assignments.map((assignment) => [assignment.id, null]),
  );
  const bottlenecks: Record<string, number> = {};
  const driverTotals: Record<string, number> = {};
  const seenEvents = new Set<string>();
  let processed = 0;
  let transitionCounter = 0;
  let driverObservationCount = 0;
  const effectiveAssignments = new Set<Id>();

  while (queue.size > 0 && processed < maxEvents) {
    const event = queue.dequeue()!;
    if (event.atDay > snapshot.scenario.horizonDays) {
      break;
    }
    const deduplicationKey = eventKey(event);
    if (seenEvents.has(deduplicationKey)) {
      continue;
    }
    seenEvents.add(deduplicationKey);
    processed += 1;
    const severity = sampleDistribution(event.severity, random);
    const affected = findAffectedAssignments(snapshot, event);
    if (event.type === 'effective_date_reached') {
      for (const assignment of affected) {
        effectiveAssignments.add(assignment.id);
      }
    }
    const generatedEventIds: string[] = [];

    for (const assignment of affected) {
      const before = stateByAssignment.get(assignment.id)!;
      const inputs = sampledInputs.get(assignment.id)!;
      const factors = calculateFactors(
        inputs,
        severity,
        event.atDay,
        snapshot.scenario.horizonDays,
        snapshot.ruleSet,
      );
      const adjustedFactors = applyEventEffect(factors, event.type, severity, snapshot);
      const prerequisitesMet = assignment.mandatoryPrerequisiteAssignmentIds.every(
        (prerequisiteId) => {
          const state = stateByAssignment.get(prerequisiteId);
          return state === 'compliant' || state === 'exempt';
        },
      );
      const decision = decideTransition(
        before,
        assignment,
        event,
        adjustedFactors,
        snapshot.ruleSet,
        random,
        { prerequisitesMet, effectiveDateReached: effectiveAssignments.has(assignment.id) },
      );
      if (!decision) {
        continue;
      }
      stateByAssignment.set(assignment.id, decision.nextState);
      if (decision.nextState === 'compliant' && timeToCompliant[assignment.id] === null) {
        timeToCompliant[assignment.id] = event.atDay;
      }
      recordDrivers(driverTotals, adjustedFactors);
      driverObservationCount += 1;
      recordBottleneck(bottlenecks, adjustedFactors, decision.nextState);
      transitions.push({
        id: `transition-${options.runIndex}-${transitionCounter++}`,
        stakeholderId: assignment.stakeholderId,
        obligationId: assignment.obligationId,
        before,
        after: decision.nextState,
        eventId: event.id,
        eventType: event.type,
        simulationDay: event.atDay,
        ruleId: decision.ruleId,
        ruleSetVersion: snapshot.ruleSet.version,
        factors: adjustedFactors,
        transitionProbability: decision.transitionProbability,
        sampledValue: decision.sampledValue,
        seed: options.seed,
        reasonCode: decision.reasonCode,
        evidenceIds: [
          ...new Set([...assignment.provenance.evidenceIds, ...event.provenance.evidenceIds]),
        ],
        assumptionIds: [
          ...inputs.assumptionIds,
          ...(event.provenance.kind === 'evidence'
            ? []
            : [
                snapshot.assumptions?.find(
                  (entry) =>
                    entry.status === 'active' &&
                    entry.scopeType === 'event' &&
                    entry.scopeId === event.id &&
                    entry.key === 'severity',
                )?.id ?? `event:${event.id}:severity`,
              ]),
        ],
      });
    }

    let propagationLimited = event.hop >= MAX_PROPAGATION_HOPS || processed >= maxEvents;
    if (!propagationLimited && PROPAGATING_TYPES.has(event.type)) {
      for (const generated of propagateEvent(
        event,
        severity,
        snapshot.relationships,
        snapshot,
        random,
      )) {
        if (generated.atDay > snapshot.scenario.horizonDays) {
          propagationLimited = true;
          continue;
        }
        if (!seenEvents.has(eventKey(generated))) {
          queue.enqueue(generated);
          generatedEventIds.push(generated.id);
        }
      }
    }
    eventTraces.push({
      event,
      sampledSeverity: severity,
      affectedAssignmentIds: affected.map((assignment) => assignment.id),
      generatedEventIds,
      deduplicationKey,
      propagationLimited,
    });
  }

  const finalStates = Object.fromEntries(stateByAssignment) as Record<Id, ObligationState>;
  const truncated = processed >= maxEvents && queue.size > 0;
  const manifestHash = hashStable({
    snapshot,
    runIndex: options.runIndex,
    seed: options.seed,
    finalStates,
    transitions,
    eventTraces,
  });
  return {
    runIndex: options.runIndex,
    seed: options.seed,
    finalStates,
    transitions,
    events: eventTraces,
    timeToCompliant,
    bottlenecks,
    driverTotals,
    driverObservationCount,
    processedEventCount: processed,
    complete: !truncated,
    truncatedReason: truncated ? 'MAX_EVENT_COUNT_REACHED' : null,
    manifestHash,
  };
}

function validateSnapshot(snapshot: SimulationSnapshot): void {
  if (snapshot.scenario.status !== 'frozen') {
    throw new Error('Scenario harus dibekukan sebelum simulasi.');
  }
  if (!snapshot.evidenceSnapshotVersion || !snapshot.scenario.evidenceSnapshotVersion) {
    throw new Error('Evidence snapshot wajib dibekukan sebelum simulasi.');
  }
  if (!Number.isInteger(snapshot.scenario.horizonDays) || snapshot.scenario.horizonDays < 0) {
    throw new Error('Scenario horizonDays harus berupa integer non-negatif.');
  }
  for (const event of snapshot.scenario.events) {
    if (!Number.isInteger(event.atDay) || event.atDay < 0) {
      throw new Error(`Event ${event.id} memiliki atDay yang tidak valid.`);
    }
  }
  const stakeholders = new Set(snapshot.stakeholders.map((entry) => entry.id));
  const obligations = new Set(snapshot.obligations.map((entry) => entry.id));
  const assignmentIds = new Set(snapshot.scenario.assignmentIds);
  const availableAssignmentIds = new Set(snapshot.assignments.map((entry) => entry.id));
  for (const assignment of snapshot.assignments) {
    if (!stakeholders.has(assignment.stakeholderId) || !obligations.has(assignment.obligationId)) {
      throw new Error(`Assignment ${assignment.id} merujuk object yang tidak tersedia.`);
    }
    if (!assignmentIds.has(assignment.id)) {
      throw new Error(`Assignment ${assignment.id} tidak termasuk scenario snapshot.`);
    }
    for (const prerequisiteId of assignment.mandatoryPrerequisiteAssignmentIds) {
      if (prerequisiteId === assignment.id || !availableAssignmentIds.has(prerequisiteId)) {
        throw new Error(
          `Assignment ${assignment.id} memiliki prerequisite assignment yang tidak valid: ${prerequisiteId}.`,
        );
      }
    }
    const hasEffectiveEvent = snapshot.scenario.events.some(
      (event) =>
        event.type === 'effective_date_reached' &&
        (event.targetStakeholderIds.length === 0 ||
          event.targetStakeholderIds.includes(assignment.stakeholderId)) &&
        (event.targetObligationIds.length === 0 ||
          event.targetObligationIds.includes(assignment.obligationId)),
    );
    if (!hasEffectiveEvent) {
      throw new Error(
        `Scenario tidak memiliki effective_date_reached untuk assignment ${assignment.id}.`,
      );
    }
  }
}

function withBaselineEvents(snapshot: SimulationSnapshot): ScenarioEvent[] {
  const events = [...snapshot.scenario.events];
  const provenance = {
    kind: 'template' as const,
    evidenceIds: [],
    note: 'Baseline event generated by simulation engine.',
  };
  const required: Array<[ScenarioEvent['type'], number, string]> = [
    ['regulation_published', 0, 'publication'],
    [
      'deadline_approaching',
      Math.max(1, Math.floor(snapshot.scenario.horizonDays * 0.75)),
      'deadline',
    ],
  ];
  for (const [type, day, label] of required) {
    for (const assignment of snapshot.assignments) {
      const covered = events.some(
        (event) =>
          event.type === type &&
          (event.targetStakeholderIds.length === 0 ||
            event.targetStakeholderIds.includes(assignment.stakeholderId)) &&
          (event.targetObligationIds.length === 0 ||
            event.targetObligationIds.includes(assignment.obligationId)),
      );
      if (!covered) {
        events.push(
          baselineEvent(
            `baseline-${label}-${assignment.id}`,
            day,
            type,
            provenance,
            assignment.stakeholderId,
            assignment.obligationId,
          ),
        );
      }
    }
  }
  return events;
}

function baselineEvent(
  id: string,
  atDay: number,
  type: ScenarioEvent['type'],
  provenance: ScenarioEvent['provenance'],
  stakeholderId?: string,
  obligationId?: string,
): ScenarioEvent {
  return {
    id,
    atDay,
    type,
    sourceStakeholderId: null,
    targetStakeholderIds: stakeholderId ? [stakeholderId] : [],
    targetObligationIds: obligationId ? [obligationId] : [],
    severity: { type: 'fixed', value: 0.5 },
    payload: {},
    provenance,
    parentEventId: null,
    hop: 0,
  };
}

function findAffectedAssignments(
  snapshot: SimulationSnapshot,
  event: ScenarioEvent,
): StakeholderObligation[] {
  const stakeholderFilter = new Set(event.targetStakeholderIds);
  const obligationFilter = new Set(event.targetObligationIds);
  return snapshot.assignments.filter(
    (assignment) =>
      (stakeholderFilter.size === 0 || stakeholderFilter.has(assignment.stakeholderId)) &&
      (obligationFilter.size === 0 || obligationFilter.has(assignment.obligationId)),
  );
}

function applyEventEffect(
  factors: FactorSnapshot,
  eventType: ScenarioEvent['type'],
  severity: number,
  snapshot: SimulationSnapshot,
): FactorSnapshot {
  const next = { ...factors };
  const effects = snapshot.ruleSet.eventEffects[eventType] ?? {};
  for (const [factor, multiplier] of Object.entries(effects)) {
    const key = factor as keyof FactorSnapshot;
    next[key] = Math.min(1, Math.max(0, next[key] + severity * multiplier));
  }
  return recalculateDerived(next, snapshot.ruleSet);
}

function propagateEvent(
  event: ScenarioEvent,
  severity: number,
  relationships: Relationship[],
  snapshot: SimulationSnapshot,
  random: SeededRandom,
): ScenarioEvent[] {
  if (!event.sourceStakeholderId) {
    return [];
  }
  const result: ScenarioEvent[] = [];
  for (const relationship of relationships) {
    const direction =
      snapshot.ruleSet.propagationDirections[relationship.type] ??
      (relationship.bidirectional ? 'both' : 'forward');
    const target = propagationTarget(event.sourceStakeholderId, relationship, direction);
    if (!target) {
      continue;
    }
    const channelMultiplier =
      snapshot.ruleSet.propagationChannels[event.type]?.[relationship.type] ?? 0;
    if (channelMultiplier <= 0) {
      continue;
    }
    const strength = sampleDistribution(relationship.strength, random);
    const downstreamSeverity = Math.min(1, severity * strength * channelMultiplier);
    if (downstreamSeverity < 0.05) {
      continue;
    }
    result.push({
      ...structuredClone(event),
      id: `${event.id}-hop-${event.hop + 1}-${target}`,
      atDay: event.atDay + 1,
      sourceStakeholderId: target,
      targetStakeholderIds: [target],
      severity: { type: 'fixed', value: downstreamSeverity },
      payload: {
        ...event.payload,
        rootEventId: String(event.payload.rootEventId ?? event.id),
      },
      parentEventId: event.id,
      hop: event.hop + 1,
    });
  }
  return result;
}

function propagationTarget(
  sourceStakeholderId: string,
  relationship: Relationship,
  direction: 'forward' | 'reverse' | 'both',
): string | null {
  if (
    (direction === 'forward' || direction === 'both') &&
    relationship.sourceStakeholderId === sourceStakeholderId
  ) {
    return relationship.targetStakeholderId;
  }
  if (
    (direction === 'reverse' || direction === 'both') &&
    relationship.targetStakeholderId === sourceStakeholderId
  ) {
    return relationship.sourceStakeholderId;
  }
  return null;
}

function eventKey(event: ScenarioEvent): string {
  return [
    String(event.payload.rootEventId ?? event.id),
    event.type,
    event.atDay,
    event.sourceStakeholderId ?? '*',
    [...event.targetStakeholderIds].sort().join(','),
    [...event.targetObligationIds].sort().join(','),
    event.hop,
  ].join('|');
}

function eventPriority(type: ScenarioEvent['type']): number {
  if (type === 'effective_date_reached') {
    return 0;
  }
  if (type === 'enforcement_notice' || type === 'sanction_applied') {
    return 2;
  }
  return 1;
}

function recordDrivers(target: Record<string, number>, factors: FactorSnapshot): void {
  const entries: Array<[string, number]> = [
    ['compliance_pressure', factors.compliancePressure],
    ['implementation_friction', factors.implementationFriction],
    ['readiness', factors.readiness],
    ['dependency_gap', factors.dependencyGap],
    ['regulatory_clarity', factors.regulatoryClarity],
    ['timeline_pressure', factors.timelinePressure],
  ];
  for (const [key, value] of entries) {
    target[key] = (target[key] ?? 0) + value;
  }
}

function recordBottleneck(
  target: Record<string, number>,
  factors: FactorSnapshot,
  state: ObligationState,
): void {
  if (state !== 'delayed' && state !== 'partially_compliant' && state !== 'non_compliant') {
    return;
  }
  const candidates: Array<[string, number]> = [
    ['dependency_gap', factors.dependencyGap],
    ['readiness_gap', 1 - factors.readiness],
    ['compliance_cost', factors.complianceCost],
    ['uncertainty', factors.uncertainty],
    ['timeline_pressure', factors.timelinePressure],
    ['operational_disruption', factors.operationalDisruption],
  ];
  const [key] = candidates.sort((left, right) => right[1] - left[1])[0]!;
  target[key] = (target[key] ?? 0) + 1;
}

function hashStable(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
