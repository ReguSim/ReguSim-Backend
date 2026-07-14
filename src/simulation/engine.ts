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
import { calculateFactors, sampleInputs, type SampledInputs } from './factors';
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
  const maxEvents = Math.min(MAX_EVENTS, options.maxEvents ?? MAX_EVENTS);
  const random = new SeededRandom(options.seed);
  const queue = new StablePriorityQueue<ScenarioEvent>((left, right) => left.atDay - right.atDay);
  const events = withBaselineEvents(snapshot);
  for (const event of events) {
    queue.enqueue(structuredClone(event));
  }

  const assignmentById = new Map(snapshot.assignments.map((assignment) => [assignment.id, assignment]));
  const stakeholderById = new Map(snapshot.stakeholders.map((stakeholder) => [stakeholder.id, stakeholder]));
  const stateByAssignment = new Map(
    snapshot.assignments.map((assignment) => [assignment.id, assignment.initialState]),
  );
  const sampledInputs = new Map<Id, SampledInputs>();
  for (const assignment of snapshot.assignments) {
    const stakeholder = stakeholderById.get(assignment.stakeholderId)!;
    sampledInputs.set(assignment.id, sampleInputs(stakeholder, snapshot.scenario, random));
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
      const adjustedFactors = applyEventEffect(factors, event.type, severity);
      const decision = decideTransition(
        before,
        assignment,
        event,
        adjustedFactors,
        snapshot.ruleSet,
        random,
      );
      if (!decision) {
        continue;
      }
      stateByAssignment.set(assignment.id, decision.nextState);
      if (decision.nextState === 'compliant' && timeToCompliant[assignment.id] === null) {
        timeToCompliant[assignment.id] = event.atDay;
      }
      recordDrivers(driverTotals, adjustedFactors);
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
        evidenceIds: assignment.provenance.evidenceIds,
        assumptionIds: inputs.assumptionIds,
      });
    }

    const propagationLimited = event.hop >= MAX_PROPAGATION_HOPS || processed >= maxEvents;
    if (!propagationLimited && PROPAGATING_TYPES.has(event.type)) {
      for (const generated of propagateEvent(event, severity, snapshot.relationships, random)) {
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
  const stakeholders = new Set(snapshot.stakeholders.map((entry) => entry.id));
  const obligations = new Set(snapshot.obligations.map((entry) => entry.id));
  const assignmentIds = new Set(snapshot.scenario.assignmentIds);
  for (const assignment of snapshot.assignments) {
    if (!stakeholders.has(assignment.stakeholderId) || !obligations.has(assignment.obligationId)) {
      throw new Error(`Assignment ${assignment.id} merujuk object yang tidak tersedia.`);
    }
    if (!assignmentIds.has(assignment.id)) {
      throw new Error(`Assignment ${assignment.id} tidak termasuk scenario snapshot.`);
    }
  }
}

function withBaselineEvents(snapshot: SimulationSnapshot): ScenarioEvent[] {
  const events = [...snapshot.scenario.events];
  const types = new Set(events.map((event) => event.type));
  const provenance = {
    kind: 'template' as const,
    evidenceIds: [],
    note: 'Baseline event generated by simulation engine.',
  };
  if (!types.has('regulation_published')) {
    events.push(baselineEvent('baseline-publication', 0, 'regulation_published', provenance));
  }
  if (!types.has('deadline_approaching')) {
    events.push(
      baselineEvent(
        'baseline-deadline',
        Math.max(1, Math.floor(snapshot.scenario.horizonDays * 0.75)),
        'deadline_approaching',
        provenance,
      ),
    );
  }
  if (!types.has('effective_date_reached')) {
    events.push(
      baselineEvent(
        'baseline-effective-date',
        snapshot.scenario.horizonDays,
        'effective_date_reached',
        provenance,
      ),
    );
  }
  return events;
}

function baselineEvent(
  id: string,
  atDay: number,
  type: ScenarioEvent['type'],
  provenance: ScenarioEvent['provenance'],
): ScenarioEvent {
  return {
    id,
    atDay,
    type,
    sourceStakeholderId: null,
    targetStakeholderIds: [],
    targetObligationIds: [],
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
): FactorSnapshot {
  const next = { ...factors };
  if (eventType === 'vendor_delayed' || eventType === 'system_failure') {
    next.dependencyGap = Math.min(1, next.dependencyGap + severity * 0.35);
    next.operationalDisruption = Math.min(1, next.operationalDisruption + severity * 0.35);
  }
  if (eventType === 'guidance_issued') {
    next.regulatoryClarity = Math.min(1, next.regulatoryClarity + severity * 0.35);
  }
  if (eventType === 'enforcement_notice' || eventType === 'sanction_applied') {
    next.enforcementIntensity = Math.min(1, next.enforcementIntensity + severity * 0.3);
    next.sanctionSeverity = Math.min(1, next.sanctionSeverity + severity * 0.3);
  }
  next.compliancePressure = Math.min(
    1,
    factors.compliancePressure + (next.enforcementIntensity - factors.enforcementIntensity) * 0.2,
  );
  next.implementationFriction = Math.min(
    1,
    factors.implementationFriction +
      (next.dependencyGap - factors.dependencyGap) * 0.18 +
      (next.operationalDisruption - factors.operationalDisruption) * 0.12,
  );
  next.netFeasibility = next.compliancePressure - next.implementationFriction;
  return next;
}

function propagateEvent(
  event: ScenarioEvent,
  severity: number,
  relationships: Relationship[],
  random: SeededRandom,
): ScenarioEvent[] {
  if (!event.sourceStakeholderId) {
    return [];
  }
  const result: ScenarioEvent[] = [];
  for (const relationship of relationships) {
    let target: string | null = null;
    if (relationship.sourceStakeholderId === event.sourceStakeholderId) {
      target = relationship.targetStakeholderId;
    } else if (relationship.bidirectional && relationship.targetStakeholderId === event.sourceStakeholderId) {
      target = relationship.sourceStakeholderId;
    }
    if (!target) {
      continue;
    }
    const strength = sampleDistribution(relationship.strength, random);
    const downstreamSeverity = Math.min(1, severity * strength * 0.75);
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
      parentEventId: event.id,
      hop: event.hop + 1,
    });
  }
  return result;
}

function eventKey(event: ScenarioEvent): string {
  return [
    event.type,
    event.atDay,
    event.sourceStakeholderId ?? '*',
    [...event.targetStakeholderIds].sort().join(','),
    [...event.targetObligationIds].sort().join(','),
    event.hop,
  ].join('|');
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
