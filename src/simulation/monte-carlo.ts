import type {
  AssignmentAggregate,
  ObligationState,
  ProportionInterval,
  SimulationAggregate,
  SimulationRunResult,
  SimulationSnapshot,
} from '../domain/model';
import { runDiscreteEventSimulation } from './engine';
import { deriveSeed } from './seeded-random';
import { notPerformedSensitivity } from './sensitivity';

const ALL_STATES: ObligationState[] = [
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

export interface MonteCarloOptions {
  runCount?: number;
  seedBase?: number;
  now?: string;
  shouldCancel?: () => boolean;
  onProgress?: (completed: number, total: number) => void;
}

export interface MonteCarloResult {
  runs: SimulationRunResult[];
  aggregate: SimulationAggregate;
  cancelled: boolean;
}

export async function runMonteCarloCooperative(
  snapshot: SimulationSnapshot,
  options: MonteCarloOptions = {},
): Promise<MonteCarloResult> {
  const runCount = options.runCount ?? snapshot.scenario.runCount;
  const seedBase = options.seedBase ?? snapshot.scenario.randomSeed;
  if (!Number.isInteger(runCount) || runCount < 1 || runCount > 1_000) {
    throw new Error('Monte Carlo runCount harus berada pada rentang 1 sampai 1.000.');
  }
  const runs: SimulationRunResult[] = [];
  for (let runIndex = 0; runIndex < runCount; runIndex += 1) {
    if (options.shouldCancel?.()) {
      const aggregate = aggregateRuns(snapshot, runs, seedBase, options.now);
      aggregate.cancelled = true;
      return { runs, aggregate, cancelled: true };
    }
    runs.push(
      runDiscreteEventSimulation(snapshot, {
        runIndex,
        seed: deriveSeed(seedBase, runIndex),
      }),
    );
    options.onProgress?.(runIndex + 1, runCount);
    // Give the API event loop a cancellation/progress window after every run.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return {
    runs,
    aggregate: aggregateRuns(snapshot, runs, seedBase, options.now),
    cancelled: false,
  };
}

export function runMonteCarlo(
  snapshot: SimulationSnapshot,
  options: MonteCarloOptions = {},
): MonteCarloResult {
  const runCount = options.runCount ?? snapshot.scenario.runCount;
  const seedBase = options.seedBase ?? snapshot.scenario.randomSeed;
  if (!Number.isInteger(runCount) || runCount < 1 || runCount > 1_000) {
    throw new Error('Monte Carlo runCount harus berada pada rentang 1 sampai 1.000.');
  }

  const runs: SimulationRunResult[] = [];
  for (let runIndex = 0; runIndex < runCount; runIndex += 1) {
    if (options.shouldCancel?.()) {
      const aggregate = aggregateRuns(snapshot, runs, seedBase, options.now);
      aggregate.cancelled = true;
      return {
        runs,
        aggregate,
        cancelled: true,
      };
    }
    runs.push(
      runDiscreteEventSimulation(snapshot, {
        runIndex,
        seed: deriveSeed(seedBase, runIndex),
      }),
    );
    options.onProgress?.(runIndex + 1, runCount);
  }
  return {
    runs,
    aggregate: aggregateRuns(snapshot, runs, seedBase, options.now),
    cancelled: false,
  };
}

export function aggregateRuns(
  snapshot: SimulationSnapshot,
  runs: SimulationRunResult[],
  seedBase: number,
  now = new Date().toISOString(),
): SimulationAggregate {
  const runCount = runs.length;
  const assignments: AssignmentAggregate[] = snapshot.assignments.map((assignment) => {
    const counts = Object.fromEntries(ALL_STATES.map((state) => [state, 0])) as Record<
      ObligationState,
      number
    >;
    const times: number[] = [];
    for (const run of runs) {
      counts[run.finalStates[assignment.id]!] += 1;
      const time = run.timeToCompliant[assignment.id];
      if (typeof time === 'number') {
        times.push(time);
      }
    }
    const stateFrequencies = Object.fromEntries(
      ALL_STATES.map((state) => [state, runCount === 0 ? 0 : counts[state] / runCount]),
    ) as Record<ObligationState, number>;
    const stateIntervals = Object.fromEntries(
      ALL_STATES.map((state) => [state, wilsonInterval(counts[state], runCount)]),
    ) as Record<ObligationState, ProportionInterval>;
    return {
      assignmentId: assignment.id,
      stakeholderId: assignment.stakeholderId,
      obligationId: assignment.obligationId,
      stateFrequencies,
      stateIntervals,
      delayedOrNonCompliantFrequency: stateFrequencies.delayed + stateFrequencies.non_compliant,
      medianDaysToCompliant: median(times),
    };
  });

  const bottleneckCounts: Record<string, number> = {};
  const driverSums: Record<string, number> = {};
  let driverObservations = 0;
  for (const run of runs) {
    for (const [key, value] of Object.entries(run.bottlenecks)) {
      if (value > 0) {
        bottleneckCounts[key] = (bottleneckCounts[key] ?? 0) + 1;
      }
    }
    for (const [key, value] of Object.entries(run.driverTotals)) {
      driverSums[key] = (driverSums[key] ?? 0) + value;
    }
    driverObservations += run.driverObservationCount;
  }

  const outcomeScores = runs.map(
    (run) =>
      Object.values(run.finalStates).filter(
        (state) => state === 'delayed' || state === 'non_compliant',
      ).length,
  );
  const outcomeMean =
    outcomeScores.length === 0
      ? 0
      : outcomeScores.reduce((sum, value) => sum + value, 0) / outcomeScores.length;
  const outcomeStd = Math.sqrt(
    outcomeScores.length === 0
      ? 0
      : outcomeScores.reduce((sum, value) => sum + (value - outcomeMean) ** 2, 0) /
          outcomeScores.length,
  );

  return {
    runCount,
    seedBase,
    assignments,
    bottlenecks: Object.entries(bottleneckCounts)
      .map(([key, count]) => ({ key, frequency: runCount === 0 ? 0 : count / runCount }))
      .sort((left, right) => right.frequency - left.frequency),
    topDrivers: Object.entries(driverSums)
      .map(([key, sum]) => ({
        key,
        meanContribution: driverObservations === 0 ? 0 : sum / driverObservations,
      }))
      .sort((left, right) => right.meanContribution - left.meanContribution),
    incompleteRunCount: runs.filter((run) => !run.complete).length,
    outlierRunIndices: runs
      .filter(
        (_, index) =>
          outcomeStd > 0 && Math.abs(outcomeScores[index]! - outcomeMean) > 2 * outcomeStd,
      )
      .map((run) => run.runIndex),
    sensitivity: notPerformedSensitivity(seedBase, 'APPLICATION_LAYER_NOT_RUN'),
    converged: runCount < 30 ? null : estimateConvergence(runs),
    cancelled: false,
    generatedAt: now,
    disclaimer:
      'Frekuensi ini berlaku di dalam model, scenario, rule set, evidence, dan asumsi yang tercatat; bukan probabilitas dunia nyata sebelum kalibrasi.',
  };
}

function estimateConvergence(runs: SimulationRunResult[]): boolean {
  if (runs.length < 30) {
    return false;
  }
  const midpoint = Math.floor(runs.length / 2);
  const riskRate = (subset: SimulationRunResult[]): number => {
    const states = subset.flatMap((run) => Object.values(run.finalStates));
    if (states.length === 0) {
      return 0;
    }
    return (
      states.filter((state) => state === 'delayed' || state === 'non_compliant').length /
      states.length
    );
  };
  return Math.abs(riskRate(runs.slice(0, midpoint)) - riskRate(runs.slice(midpoint))) <= 0.03;
}

function wilsonInterval(successes: number, total: number, z = 1.96): ProportionInterval {
  if (total === 0) {
    return { proportion: 0, lower: 0, upper: 0 };
  }
  const proportion = successes / total;
  const denominator = 1 + (z * z) / total;
  const center = (proportion + (z * z) / (2 * total)) / denominator;
  const margin =
    (z / denominator) *
    Math.sqrt((proportion * (1 - proportion)) / total + (z * z) / (4 * total * total));
  return {
    proportion,
    lower: Math.max(0, center - margin),
    upper: Math.min(1, center + margin),
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}
