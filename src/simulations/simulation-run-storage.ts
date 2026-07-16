import type { SimulationRunResult, SimulationSnapshot } from '../domain/model';

export const RUN_SUMMARY_FORMAT = 'regusim-run-summary/1' as const;
export const RUN_TRACE_FORMAT = 'regusim-run-trace/1' as const;

export type TraceRetentionReason = 'deterministic_sample' | 'outlier' | 'debug';

export interface CompactSimulationRun {
  format: typeof RUN_SUMMARY_FORMAT;
  runIndex: number;
  seed: number;
  finalStates: SimulationRunResult['finalStates'];
  timeToCompliant: SimulationRunResult['timeToCompliant'];
  bottlenecks: SimulationRunResult['bottlenecks'];
  driverTotals: SimulationRunResult['driverTotals'];
  driverObservationCount: number;
  processedEventCount: number;
  complete: boolean;
  truncatedReason: string | null;
  manifestHash: string;
  transitionCount: number;
  eventCount: number;
  transitionEvidenceIdsByAssignment: Record<string, string[]>;
}

export interface PersistedSimulationTrace {
  format: typeof RUN_TRACE_FORMAT;
  retentionReason: TraceRetentionReason;
  run: SimulationRunResult;
}

/** A legacy record can still contain the complete pre-retention run JSON. */
export type StoredSimulationRun = CompactSimulationRun | SimulationRunResult;

export function compactSimulationRun(
  snapshot: SimulationSnapshot,
  run: SimulationRunResult,
): CompactSimulationRun {
  const assignmentByPair = new Map(
    snapshot.assignments.map((assignment) => [
      pairKey(assignment.stakeholderId, assignment.obligationId),
      assignment.id,
    ]),
  );
  const evidenceByAssignment = new Map<string, Set<string>>();
  for (const transition of run.transitions) {
    const assignmentId = assignmentByPair.get(
      pairKey(transition.stakeholderId, transition.obligationId),
    );
    if (!assignmentId) continue;
    const evidence = evidenceByAssignment.get(assignmentId) ?? new Set<string>();
    transition.evidenceIds.forEach((id) => evidence.add(id));
    evidenceByAssignment.set(assignmentId, evidence);
  }
  return {
    format: RUN_SUMMARY_FORMAT,
    runIndex: run.runIndex,
    seed: run.seed,
    finalStates: structuredClone(run.finalStates),
    timeToCompliant: structuredClone(run.timeToCompliant),
    bottlenecks: structuredClone(run.bottlenecks),
    driverTotals: structuredClone(run.driverTotals),
    driverObservationCount: run.driverObservationCount,
    processedEventCount: run.processedEventCount,
    complete: run.complete,
    truncatedReason: run.truncatedReason,
    manifestHash: run.manifestHash,
    transitionCount: run.transitions.length,
    eventCount: run.events.length,
    transitionEvidenceIdsByAssignment: Object.fromEntries(
      [...evidenceByAssignment.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([assignmentId, ids]) => [assignmentId, [...ids].sort()]),
    ),
  };
}

export function isCompactSimulationRun(run: StoredSimulationRun): run is CompactSimulationRun {
  return 'format' in run && run.format === RUN_SUMMARY_FORMAT;
}

export function toAggregateRun(run: StoredSimulationRun): SimulationRunResult {
  if (!isCompactSimulationRun(run)) return run;
  return {
    runIndex: run.runIndex,
    seed: run.seed,
    finalStates: structuredClone(run.finalStates),
    transitions: [],
    events: [],
    timeToCompliant: structuredClone(run.timeToCompliant),
    bottlenecks: structuredClone(run.bottlenecks),
    driverTotals: structuredClone(run.driverTotals),
    driverObservationCount: run.driverObservationCount,
    processedEventCount: run.processedEventCount,
    complete: run.complete,
    truncatedReason: run.truncatedReason,
    manifestHash: run.manifestHash,
  };
}

export function runTransitionCount(run: StoredSimulationRun): number {
  return isCompactSimulationRun(run) ? run.transitionCount : run.transitions.length;
}

export function runEventCount(run: StoredSimulationRun): number {
  return isCompactSimulationRun(run) ? run.eventCount : run.events.length;
}

export function transitionEvidenceForAssignment(
  run: StoredSimulationRun,
  assignmentId: string,
  stakeholderId: string,
  obligationId: string,
): string[] {
  if (isCompactSimulationRun(run)) {
    return [...(run.transitionEvidenceIdsByAssignment[assignmentId] ?? [])];
  }
  return run.transitions
    .filter(
      (transition) =>
        transition.stakeholderId === stakeholderId && transition.obligationId === obligationId,
    )
    .flatMap((transition) => transition.evidenceIds);
}

export function traceEnvelope(
  run: SimulationRunResult,
  retentionReason: TraceRetentionReason,
): PersistedSimulationTrace {
  return {
    format: RUN_TRACE_FORMAT,
    retentionReason,
    run: structuredClone(run),
  };
}

export function isPersistedSimulationTrace(value: unknown): value is PersistedSimulationTrace {
  return (
    typeof value === 'object' &&
    value !== null &&
    'format' in value &&
    value.format === RUN_TRACE_FORMAT &&
    'run' in value
  );
}

function pairKey(stakeholderId: string, obligationId: string): string {
  return `${stakeholderId}\u0000${obligationId}`;
}
