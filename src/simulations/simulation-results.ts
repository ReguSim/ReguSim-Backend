import type {
  SimulationAssumptionResponse,
  SimulationAssignmentResultResponse,
  SimulationBatchResponse,
  SimulationResultsResponse,
  SimulationRunSummaryResponse,
  SimulationStakeholderReactionResponse,
} from '../contracts/api-contract';
import type {
  Distribution,
  ObligationState,
  Provenance,
  SimulationSnapshot,
  Stakeholder,
} from '../domain/model';
import {
  isCompactSimulationRun,
  runEventCount,
  runTransitionCount,
  type StoredSimulationRun,
  type TraceRetentionReason,
  transitionEvidenceForAssignment,
} from './simulation-run-storage';

const STATE_ORDER: ObligationState[] = [
  'not_assessed',
  'assessing',
  'clarification_requested',
  'preparing',
  'compliant',
  'partially_compliant',
  'delayed',
  'objecting',
  'non_compliant',
  'exempt',
];

export function buildSimulationResults(
  batch: SimulationBatchResponse,
  snapshot: SimulationSnapshot,
  runs: StoredSimulationRun[],
  traceRetentionByRun: ReadonlyMap<number, TraceRetentionReason | 'legacy_full'> = new Map(),
): SimulationResultsResponse {
  if (!batch.aggregate) {
    throw new Error('Aggregate hasil simulasi tidak tersedia.');
  }
  const aggregate = structuredClone(batch.aggregate);
  const orderedRuns = [...runs].sort((left, right) => left.runIndex - right.runIndex);
  const obligations = buildObligationResults(snapshot, orderedRuns, aggregate.assignments);
  const summaries = orderedRuns.map((run) =>
    summarizeRun(
      run,
      traceRetentionByRun.get(run.runIndex) ?? (isCompactSimulationRun(run) ? null : 'legacy_full'),
    ),
  );
  const outlierIndices = new Set(aggregate.outlierRunIndices);
  const reactions = buildReactions(
    snapshot,
    obligations,
    aggregate.runCount,
    aggregate.bottlenecks,
  );
  return {
    ...structuredClone(batch),
    aggregate,
    stateDistribution: overallStateDistribution(obligations),
    obligations,
    drivers: {
      topDrivers: structuredClone(aggregate.topDrivers),
      bottlenecks: structuredClone(aggregate.bottlenecks),
      sensitivity: structuredClone(aggregate.sensitivity),
    },
    reactions,
    timeline: snapshot.scenario.events
      .map((event) => ({
        eventId: event.id,
        day: event.atDay,
        type: event.type,
        sourceStakeholderId: event.sourceStakeholderId,
        targetStakeholderIds: [...event.targetStakeholderIds],
        targetObligationIds: [...event.targetObligationIds],
        severity: structuredClone(event.severity),
        evidenceIds: [...event.provenance.evidenceIds],
      }))
      .sort((left, right) => left.day - right.day || left.eventId.localeCompare(right.eventId)),
    traces: {
      availableRunCount: summaries.length,
      persistedFullTraceCount: summaries.filter((run) => run.traceAvailability === 'persisted')
        .length,
      regenerableRunCount: summaries.filter((run) => run.traceAvailability === 'regenerable')
        .length,
      retentionPolicy: 'sampled_outlier_debug',
      runs: summaries,
      outlierRuns: summaries.filter((run) => outlierIndices.has(run.runIndex)),
      traceEndpointTemplate: `/simulations/${batch.id}/traces?runIndex={runIndex}`,
      debugPersistenceEndpointTemplate: `/simulations/${batch.id}/traces/{runIndex}/regenerate`,
    },
    assumptions: snapshotAssumptions(snapshot),
    limitations: buildLimitations(batch, snapshot, orderedRuns.some(isCompactSimulationRun)),
    generatedAt: aggregate.generatedAt,
  };
}

function buildObligationResults(
  snapshot: SimulationSnapshot,
  runs: StoredSimulationRun[],
  aggregates: NonNullable<SimulationBatchResponse['aggregate']>['assignments'],
): SimulationAssignmentResultResponse[] {
  const stakeholders = new Map(snapshot.stakeholders.map((entry) => [entry.id, entry]));
  const obligations = new Map(snapshot.obligations.map((entry) => [entry.id, entry]));
  const assignments = new Map(snapshot.assignments.map((entry) => [entry.id, entry]));
  return aggregates.map((aggregate) => {
    const assignment = assignments.get(aggregate.assignmentId);
    const stakeholder = stakeholders.get(aggregate.stakeholderId);
    const obligation = obligations.get(aggregate.obligationId);
    const likely = STATE_ORDER.reduce(
      (best, state) =>
        aggregate.stateFrequencies[state] > aggregate.stateFrequencies[best] ? state : best,
      STATE_ORDER[0]!,
    );
    const transitionEvidence = runs.flatMap((run) =>
      transitionEvidenceForAssignment(
        run,
        aggregate.assignmentId,
        aggregate.stakeholderId,
        aggregate.obligationId,
      ),
    );
    const eventEvidence = snapshot.scenario.events
      .filter(
        (event) =>
          targets(event.targetStakeholderIds, aggregate.stakeholderId) &&
          targets(event.targetObligationIds, aggregate.obligationId),
      )
      .flatMap((event) => event.provenance.evidenceIds);
    const timeToCompliantDays = summarizeTimeToCompliantDays(runs, aggregate.assignmentId);
    return {
      assignmentId: aggregate.assignmentId,
      stakeholderId: aggregate.stakeholderId,
      stakeholderName: stakeholder?.name ?? aggregate.stakeholderId,
      obligationId: aggregate.obligationId,
      obligationName: obligation?.name ?? aggregate.obligationId,
      obligationAction: obligation?.action ?? '',
      stateFrequencies: structuredClone(aggregate.stateFrequencies),
      stateIntervals: structuredClone(aggregate.stateIntervals),
      likelyState: likely,
      likelyStateFrequency: aggregate.stateFrequencies[likely],
      delayedOrNonCompliantFrequency: aggregate.delayedOrNonCompliantFrequency,
      timeToCompliantDays,
      medianDaysToCompliant: timeToCompliantDays.p50,
      evidenceIds: unique([
        ...(stakeholder?.provenance.evidenceIds ?? []),
        ...(obligation?.provenance.evidenceIds ?? []),
        ...(assignment?.provenance.evidenceIds ?? []),
        ...transitionEvidence,
        ...eventEvidence,
      ]),
    };
  });
}

export function summarizeTimeToCompliantDays(
  runs: StoredSimulationRun[],
  assignmentId: string,
): SimulationAssignmentResultResponse['timeToCompliantDays'] {
  const observed = runs
    .map((run) => run.timeToCompliant[assignmentId])
    .filter((value): value is number => typeof value === 'number')
    .sort((left, right) => left - right);
  return {
    p10: quantileR7(observed, 0.1),
    p50: quantileR7(observed, 0.5),
    p90: quantileR7(observed, 0.9),
    observedRunCount: observed.length,
    totalRunCount: runs.length,
    population: 'persisted_runs_reaching_compliant',
    method: 'linear_interpolation_r7',
  };
}

function quantileR7(sortedValues: number[], probability: number): number | null {
  if (sortedValues.length === 0) return null;
  const rank = (sortedValues.length - 1) * probability;
  const lowerIndex = Math.floor(rank);
  const upperIndex = Math.ceil(rank);
  const lower = sortedValues[lowerIndex]!;
  const upper = sortedValues[upperIndex]!;
  return lower + (upper - lower) * (rank - lowerIndex);
}

function buildReactions(
  snapshot: SimulationSnapshot,
  obligations: SimulationAssignmentResultResponse[],
  runCount: number,
  bottlenecks: Array<{ key: string; frequency: number }>,
): SimulationStakeholderReactionResponse[] {
  return snapshot.stakeholders.map((stakeholder) => {
    const relevant = obligations.filter((result) => result.stakeholderId === stakeholder.id);
    const modeledRisk = average(relevant.map((result) => result.delayedOrNonCompliantFrequency));
    const modeledReadiness = average(
      relevant.map(
        (result) =>
          result.stateFrequencies.compliant +
          result.stateFrequencies.exempt +
          result.stateFrequencies.partially_compliant * 0.5 +
          result.stateFrequencies.preparing * 0.25,
      ),
    );
    const stance = stanceFor(modeledRisk, modeledReadiness);
    const dominance = average(relevant.map((result) => result.likelyStateFrequency));
    const sampleFactor = 1 - Math.exp(-runCount / 30);
    const confidence = clamp(0.2 + dominance * sampleFactor * 0.75);
    const concerns = bottlenecks
      .filter((entry) => entry.frequency > 0)
      .slice(0, 3)
      .map((entry) => `${entry.key} (${formatPercent(entry.frequency)} run)`);
    const highestRisk = [...relevant].sort(
      (left, right) => right.delayedOrNonCompliantFrequency - left.delayedOrNonCompliantFrequency,
    )[0];
    const reasoning = [
      `Risiko modeled delayed/non-compliant: ${formatPercent(modeledRisk)}.`,
      `Readiness modeled: ${formatPercent(modeledReadiness)}.`,
    ];
    if (highestRisk) {
      reasoning.push(
        `Obligation paling berisiko: ${highestRisk.obligationName} (${formatPercent(highestRisk.delayedOrNonCompliantFrequency)}).`,
      );
    }
    return {
      stakeholderId: stakeholder.id,
      stakeholderName: stakeholder.name,
      stance,
      modeledRisk,
      modeledReadiness,
      confidence,
      influence: stakeholderInfluence(stakeholder),
      reasoning,
      likelyActions: likelyActionsFor(stance),
      concerns,
      simulatedQuote: simulatedQuote(stakeholder.name, stance, modeledRisk),
      evidenceIds: unique(relevant.flatMap((result) => result.evidenceIds)),
      limitation:
        'Reaksi ini diturunkan secara deterministik dari state simulasi; bukan opini, kutipan, atau prediksi perilaku stakeholder nyata.',
    };
  });
}

function snapshotAssumptions(snapshot: SimulationSnapshot): SimulationAssumptionResponse[] {
  const assumptions = new Map<string, SimulationAssumptionResponse>();
  const registered = new Map(
    (snapshot.assumptions ?? []).map((entry) => [
      scopeKey(entry.scopeType, entry.scopeId, entry.key),
      entry,
    ]),
  );
  for (const parameter of snapshot.scenario.parameters) {
    recordSnapshotAssumption(
      assumptions,
      'scenario',
      snapshot.scenario.id,
      parameter.key,
      parameter.distribution,
      parameter.provenance,
      'scenario_snapshot',
      registered,
    );
  }
  for (const stakeholder of snapshot.stakeholders) {
    for (const attribute of stakeholder.attributes) {
      if (attribute.distribution === null) continue;
      recordSnapshotAssumption(
        assumptions,
        'stakeholder',
        stakeholder.id,
        attribute.key,
        attribute.distribution,
        attribute.provenance,
        'stakeholder_snapshot',
        registered,
      );
    }
  }
  for (const relationship of snapshot.relationships) {
    recordSnapshotAssumption(
      assumptions,
      'relationship',
      relationship.id,
      'strength',
      relationship.strength,
      relationship.provenance,
      'relationship_snapshot',
      registered,
    );
  }
  for (const event of snapshot.scenario.events) {
    recordSnapshotAssumption(
      assumptions,
      'event',
      event.id,
      'severity',
      event.severity,
      event.provenance,
      'event_snapshot',
      registered,
    );
  }
  return [...assumptions.values()].sort(
    (left, right) =>
      left.scopeType.localeCompare(right.scopeType) ||
      left.scopeId.localeCompare(right.scopeId) ||
      left.key.localeCompare(right.key),
  );
}

function recordSnapshotAssumption(
  target: Map<string, SimulationAssumptionResponse>,
  scopeType: SimulationAssumptionResponse['scopeType'],
  scopeId: string,
  key: string,
  distribution: Distribution,
  provenance: Provenance,
  source: SimulationAssumptionResponse['source'],
  registered: Map<string, NonNullable<SimulationSnapshot['assumptions']>[number]>,
): void {
  if (provenance.kind === 'evidence') return;
  const identity = scopeKey(scopeType, scopeId, key);
  const registerEntry = registered.get(identity);
  target.set(identity, {
    id: registerEntry?.id ?? `${scopeType}:${scopeId}:${key}`,
    scopeType,
    scopeId,
    key,
    distribution: structuredClone(distribution),
    provenance: structuredClone(provenance),
    status: 'active',
    source,
  });
}

function summarizeRun(
  run: StoredSimulationRun,
  retentionReason: TraceRetentionReason | 'legacy_full' | null,
): SimulationRunSummaryResponse {
  const states = Object.values(run.finalStates);
  return {
    runIndex: run.runIndex,
    seed: run.seed,
    delayedCount: states.filter((state) => state === 'delayed').length,
    nonCompliantCount: states.filter((state) => state === 'non_compliant').length,
    compliantOrExemptCount: states.filter((state) => state === 'compliant' || state === 'exempt')
      .length,
    transitionCount: runTransitionCount(run),
    eventCount: runEventCount(run),
    processedEventCount: run.processedEventCount,
    complete: run.complete,
    truncatedReason: run.truncatedReason,
    manifestHash: run.manifestHash,
    traceAvailability: retentionReason === null ? 'regenerable' : 'persisted',
    traceRetentionReason: retentionReason,
  };
}

function overallStateDistribution(
  obligations: SimulationAssignmentResultResponse[],
): Record<ObligationState, number> {
  return Object.fromEntries(
    STATE_ORDER.map((state) => [
      state,
      average(obligations.map((obligation) => obligation.stateFrequencies[state])),
    ]),
  ) as Record<ObligationState, number>;
}

function buildLimitations(
  batch: SimulationBatchResponse,
  snapshot: SimulationSnapshot,
  compactTraceRetention: boolean,
): string[] {
  const aggregate = batch.aggregate!;
  const limitations = [
    'Hasil adalah scenario exploration di dalam model, bukan causal prediction atau representasi perilaku masyarakat nyata.',
    'Frekuensi Monte Carlo hanya berlaku untuk evidence, rule set, distribution, dan asumsi pada manifest run ini.',
    'Confidence reaksi mengukur kestabilan output model, bukan tingkat keyakinan stakeholder dunia nyata.',
  ];
  limitations.push(...(snapshot.manifestLimitations ?? []));
  if (snapshot.ruleSet.status !== 'approved') {
    limitations.push('Rule set masih berstatus draft dan memerlukan review domain expert.');
  }
  if (aggregate.runCount < 30) {
    limitations.push('Run kurang dari 30; convergence belum dapat dinilai secara memadai.');
  } else if (aggregate.converged === false) {
    limitations.push('Indikator convergence belum tercapai pada jumlah run ini.');
  }
  if (aggregate.incompleteRunCount > 0) {
    limitations.push(`${aggregate.incompleteRunCount} run tidak selesai penuh atau terpotong.`);
  }
  if (batch.status === 'cancelled') {
    limitations.push('Batch dibatalkan; aggregate hanya mencakup run yang sempat selesai.');
  }
  if (batch.status === 'failed') {
    limitations.push('Batch gagal; hasil parsial tidak boleh dipakai sebagai kesimpulan final.');
  }
  if (!aggregate.sensitivity.complete) {
    limitations.push(
      'Sensitivity analysis tidak selesai; ranking driver tidak boleh dianggap stabil.',
    );
  }
  if (compactTraceRetention) {
    limitations.push(
      'Full trace disimpan hanya untuk deterministic sample, outlier, atau debug; run lain menyimpan summary aggregate-ready dan dapat diregenerasi dari snapshot serta seed setelah verifikasi hash.',
    );
  }
  return limitations;
}

function stanceFor(
  modeledRisk: number,
  modeledReadiness: number,
): SimulationStakeholderReactionResponse['stance'] {
  if (modeledRisk >= 0.6) return 'resistant';
  if (modeledRisk >= 0.3) return 'concerned';
  if (modeledReadiness >= 0.65) return 'supportive';
  return 'neutral';
}

function likelyActionsFor(stance: SimulationStakeholderReactionResponse['stance']): string[] {
  const actions: Record<SimulationStakeholderReactionResponse['stance'], string[]> = {
    supportive: ['melanjutkan persiapan implementasi', 'memantau pemenuhan obligation'],
    neutral: ['melakukan asesmen lanjutan', 'menunggu kejelasan operasional'],
    concerned: ['meminta klarifikasi', 'menambah mitigasi dan kapasitas implementasi'],
    resistant: ['mengajukan keberatan atau penyesuaian', 'menunda sampai dependency terpenuhi'],
  };
  return actions[stance];
}

function simulatedQuote(name: string, stance: string, modeledRisk: number): string {
  return `[Simulasi, bukan kutipan nyata] ${name}: stance modeled ${stance}; risiko implementasi ${formatPercent(modeledRisk)}.`;
}

function stakeholderInfluence(stakeholder: Stakeholder): number | null {
  const attribute = stakeholder.attributes.find(
    (entry) => entry.key === 'influence' || entry.key === 'institutional_influence',
  );
  return attribute?.distribution ? distributionMean(attribute.distribution) : null;
}

function distributionMean(distribution: Distribution): number {
  if (distribution.type === 'fixed') return distribution.value;
  if (distribution.type === 'uniform') return (distribution.min + distribution.max) / 2;
  if (distribution.type === 'triangular') {
    return (distribution.min + distribution.mode + distribution.max) / 3;
  }
  return distribution.values.reduce((sum, entry) => sum + entry.value * entry.probability, 0);
}

function targets(ids: string[], id: string): boolean {
  return ids.length === 0 || ids.includes(id);
}

function scopeKey(scopeType: string, scopeId: string, key: string): string {
  return `${scopeType}:${scopeId}:${key}`;
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}
