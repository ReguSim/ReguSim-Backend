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
      return {
        runs,
        aggregate: aggregateRuns(snapshot, runs, seedBase, options.now),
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
      delayedOrNonCompliantFrequency:
        stateFrequencies.delayed + stateFrequencies.non_compliant,
      medianDaysToCompliant: median(times),
    };
  });

  const bottleneckCounts: Record<string, number> = {};
  const driverSums: Record<string, number> = {};
  for (const run of runs) {
    for (const [key, value] of Object.entries(run.bottlenecks)) {
      bottleneckCounts[key] = (bottleneckCounts[key] ?? 0) + value;
    }
    for (const [key, value] of Object.entries(run.driverTotals)) {
      driverSums[key] = (driverSums[key] ?? 0) + value;
    }
  }

  return {
    runCount,
    seedBase,
    assignments,
    bottlenecks: Object.entries(bottleneckCounts)
      .map(([key, count]) => ({ key, frequency: runCount === 0 ? 0 : count / runCount }))
      .sort((left, right) => right.frequency - left.frequency),
    topDrivers: Object.entries(driverSums)
      .map(([key, sum]) => ({ key, meanContribution: runCount === 0 ? 0 : sum / runCount }))
      .sort((left, right) => right.meanContribution - left.meanContribution),
    generatedAt: now,
    disclaimer:
      'Frekuensi ini berlaku di dalam model, scenario, rule set, evidence, dan asumsi yang tercatat; bukan probabilitas dunia nyata sebelum kalibrasi.',
  };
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
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}
