import { createHash } from 'node:crypto';
import type {
  Distribution,
  SensitivityAnalysis,
  SensitivityEffect,
  SensitivityNotPerformedReason,
  SensitivityScope,
  SimulationRunResult,
  SimulationSnapshot,
} from '../domain/model';

export const DEFAULT_SENSITIVITY_FACTOR_CAP = 6;
export const DEFAULT_SENSITIVITY_RUN_CAP_PER_ARM = 30;
export const HARD_SENSITIVITY_FACTOR_CAP = 8;
export const HARD_SENSITIVITY_RUN_CAP_PER_ARM = 50;
export const HARD_SENSITIVITY_ADDITIONAL_RUN_CAP =
  HARD_SENSITIVITY_FACTOR_CAP * HARD_SENSITIVITY_RUN_CAP_PER_ARM * 2;

export interface SensitivityArmResult {
  runs: SimulationRunResult[];
  cancelled: boolean;
}

export type SensitivityArmExecutor = (
  snapshot: SimulationSnapshot,
  runCount: number,
  seedBase: number,
) => Promise<SensitivityArmResult>;

export interface SensitivityOptions {
  maxFactors?: number;
  maxRunsPerArm?: number;
  fixedPerturbation?: number;
  shouldCancel?: () => boolean;
  onProgress?: (completedArms: number, totalArms: number) => void;
}

export interface SensitivityResult {
  analysis: SensitivityAnalysis;
  cancelled: boolean;
}

interface SensitivityFactor {
  factorId: string;
  scope: SensitivityScope;
  lowValue: number;
  highValue: number;
}

export async function analyzeOneAtATimeSensitivity(
  snapshot: SimulationSnapshot,
  baselineRuns: SimulationRunResult[],
  executeArm: SensitivityArmExecutor,
  options: SensitivityOptions = {},
): Promise<SensitivityResult> {
  const requestedFactorCap = positiveInteger(options.maxFactors, DEFAULT_SENSITIVITY_FACTOR_CAP);
  const requestedRunCap = positiveInteger(
    options.maxRunsPerArm,
    DEFAULT_SENSITIVITY_RUN_CAP_PER_ARM,
  );
  const factorCap = Math.min(requestedFactorCap, HARD_SENSITIVITY_FACTOR_CAP);
  const runCapPerArm = Math.min(requestedRunCap, HARD_SENSITIVITY_RUN_CAP_PER_ARM);
  const perturbation = clamp(options.fixedPerturbation ?? 0.1);
  const orderedBaseline = [...baselineRuns].sort((left, right) => left.runIndex - right.runIndex);
  if (orderedBaseline.length === 0) {
    return {
      analysis: notPerformedSensitivity(snapshot.scenario.randomSeed, 'NO_BASELINE_RUNS', {
        factorCap,
        runCapPerArm,
      }),
      cancelled: false,
    };
  }
  const candidates = buildFactors(snapshot, perturbation);
  if (candidates.length === 0) {
    return {
      analysis: notPerformedSensitivity(snapshot.scenario.randomSeed, 'NO_VARIABLE_FACTORS', {
        factorCap,
        runCapPerArm,
        candidateFactorCount: 0,
      }),
      cancelled: false,
    };
  }
  const factors = candidates.slice(0, factorCap);
  const runsPerArm = Math.min(runCapPerArm, orderedBaseline.length);
  const baseline = orderedBaseline.slice(0, runsPerArm);
  const seedSequence = baseline.map((run) => run.seed);
  const baselineMetric = delayedOrNonCompliantRate(baseline);
  const totalArms = factors.length * 2;
  const effects: SensitivityEffect[] = [];
  let completedArms = 0;
  let totalAdditionalRuns = 0;

  for (const factor of factors) {
    if (options.shouldCancel?.()) {
      return cancelledResult(
        snapshot,
        candidates.length,
        effects,
        seedSequence,
        runsPerArm,
        runCapPerArm,
        factorCap,
        totalAdditionalRuns,
      );
    }
    const low = await executeArm(
      applyFactor(snapshot, factor, factor.lowValue),
      runsPerArm,
      snapshot.scenario.randomSeed,
    );
    totalAdditionalRuns += low.runs.length;
    completedArms += 1;
    options.onProgress?.(completedArms, totalArms);
    if (low.cancelled) {
      return cancelledResult(
        snapshot,
        candidates.length,
        effects,
        seedSequence,
        runsPerArm,
        runCapPerArm,
        factorCap,
        totalAdditionalRuns,
      );
    }
    assertCommonSeeds(seedSequence, low.runs);

    const high = await executeArm(
      applyFactor(snapshot, factor, factor.highValue),
      runsPerArm,
      snapshot.scenario.randomSeed,
    );
    totalAdditionalRuns += high.runs.length;
    completedArms += 1;
    options.onProgress?.(completedArms, totalArms);
    if (high.cancelled) {
      return cancelledResult(
        snapshot,
        candidates.length,
        effects,
        seedSequence,
        runsPerArm,
        runCapPerArm,
        factorCap,
        totalAdditionalRuns,
      );
    }
    assertCommonSeeds(seedSequence, high.runs);

    const lowMetric = delayedOrNonCompliantRate(low.runs);
    const highMetric = delayedOrNonCompliantRate(high.runs);
    const magnitude = highMetric - lowMetric;
    effects.push({
      factorId: factor.factorId,
      scope: structuredClone(factor.scope),
      lowValue: factor.lowValue,
      highValue: factor.highValue,
      baselineMetric,
      lowMetric,
      highMetric,
      magnitude,
      absoluteMagnitude: Math.abs(magnitude),
      direction:
        magnitude > 1e-12 ? 'increases_risk' : magnitude < -1e-12 ? 'decreases_risk' : 'neutral',
      lowArmHash: armHash(low.runs),
      highArmHash: armHash(high.runs),
    });
  }

  effects.sort(
    (left, right) =>
      right.absoluteMagnitude - left.absoluteMagnitude ||
      left.factorId.localeCompare(right.factorId),
  );
  return {
    analysis: {
      ...baseAnalysis(snapshot.scenario.randomSeed, factorCap, runCapPerArm),
      performed: true,
      complete: true,
      cancelled: false,
      reason: null,
      commonSeedSequence: true,
      seedSequence,
      runsPerArm,
      candidateFactorCount: candidates.length,
      evaluatedFactorCount: effects.length,
      totalAdditionalRuns,
      capped:
        candidates.length > factorCap ||
        orderedBaseline.length > runCapPerArm ||
        requestedFactorCap > HARD_SENSITIVITY_FACTOR_CAP ||
        requestedRunCap > HARD_SENSITIVITY_RUN_CAP_PER_ARM,
      effects,
    },
    cancelled: false,
  };
}

export function notPerformedSensitivity(
  seedBase: number,
  reason: SensitivityNotPerformedReason,
  overrides: Partial<
    Pick<SensitivityAnalysis, 'factorCap' | 'runCapPerArm' | 'candidateFactorCount' | 'cancelled'>
  > = {},
): SensitivityAnalysis {
  return {
    ...baseAnalysis(
      seedBase,
      overrides.factorCap ?? DEFAULT_SENSITIVITY_FACTOR_CAP,
      overrides.runCapPerArm ?? DEFAULT_SENSITIVITY_RUN_CAP_PER_ARM,
    ),
    performed: false,
    complete: false,
    cancelled: overrides.cancelled ?? reason === 'BATCH_CANCELLED',
    reason,
    commonSeedSequence: false,
    candidateFactorCount: overrides.candidateFactorCount ?? 0,
  };
}

export function delayedOrNonCompliantRate(runs: SimulationRunResult[]): number {
  if (runs.length === 0) {
    return 0;
  }
  let observations = 0;
  let riskStates = 0;
  for (const run of runs) {
    for (const state of Object.values(run.finalStates)) {
      observations += 1;
      if (state === 'delayed' || state === 'non_compliant') {
        riskStates += 1;
      }
    }
  }
  return observations === 0 ? 0 : riskStates / observations;
}

function buildFactors(
  snapshot: SimulationSnapshot,
  fixedPerturbation: number,
): SensitivityFactor[] {
  const factors: SensitivityFactor[] = [];
  for (const parameter of snapshot.scenario.parameters) {
    const bounds = sensitivityBounds(parameter.distribution, fixedPerturbation);
    if (bounds.low < bounds.high) {
      factors.push({
        factorId: `scenario:${snapshot.scenario.id}:${parameter.key}`,
        scope: {
          type: 'scenario_parameter',
          scenarioId: snapshot.scenario.id,
          key: parameter.key,
        },
        lowValue: bounds.low,
        highValue: bounds.high,
      });
    }
  }
  for (const stakeholder of snapshot.stakeholders) {
    for (const attribute of stakeholder.attributes) {
      if (attribute.distribution === null) continue;
      const bounds = sensitivityBounds(attribute.distribution, fixedPerturbation);
      if (bounds.low < bounds.high) {
        factors.push({
          factorId: `stakeholder:${stakeholder.id}:${attribute.key}`,
          scope: {
            type: 'stakeholder_attribute',
            stakeholderId: stakeholder.id,
            key: attribute.key,
          },
          lowValue: bounds.low,
          highValue: bounds.high,
        });
      }
    }
  }
  return factors.sort((left, right) => left.factorId.localeCompare(right.factorId));
}

function sensitivityBounds(
  distribution: Distribution,
  fixedPerturbation: number,
): { low: number; high: number } {
  if (distribution.type === 'fixed') {
    return {
      low: clamp(distribution.value - fixedPerturbation),
      high: clamp(distribution.value + fixedPerturbation),
    };
  }
  if (distribution.type === 'uniform' || distribution.type === 'triangular') {
    return { low: distribution.min, high: distribution.max };
  }
  const values = distribution.values.map((entry) => entry.value);
  return { low: Math.min(...values), high: Math.max(...values) };
}

function applyFactor(
  snapshot: SimulationSnapshot,
  factor: SensitivityFactor,
  value: number,
): SimulationSnapshot {
  const variant = structuredClone(snapshot);
  if (factor.scope.type === 'scenario_parameter') {
    const parameter = variant.scenario.parameters.find((entry) => entry.key === factor.scope.key);
    if (!parameter) {
      throw new Error(`Sensitivity factor ${factor.factorId} tidak ditemukan.`);
    }
    parameter.distribution = { type: 'fixed', value };
    return variant;
  }
  const stakeholderScope = factor.scope;
  const stakeholder = variant.stakeholders.find(
    (entry) => entry.id === stakeholderScope.stakeholderId,
  );
  const attribute = stakeholder?.attributes.find((entry) => entry.key === stakeholderScope.key);
  if (!attribute || attribute.distribution === null) {
    throw new Error(`Sensitivity factor ${factor.factorId} tidak ditemukan.`);
  }
  attribute.distribution = { type: 'fixed', value };
  return variant;
}

function assertCommonSeeds(expected: number[], runs: SimulationRunResult[]): void {
  if (runs.length !== expected.length || runs.some((run, index) => run.seed !== expected[index])) {
    throw new Error('Sensitivity executor melanggar common seed sequence.');
  }
}

function cancelledResult(
  snapshot: SimulationSnapshot,
  candidateFactorCount: number,
  effects: SensitivityEffect[],
  seedSequence: number[],
  runsPerArm: number,
  runCapPerArm: number,
  factorCap: number,
  totalAdditionalRuns: number,
): SensitivityResult {
  return {
    analysis: {
      ...baseAnalysis(snapshot.scenario.randomSeed, factorCap, runCapPerArm),
      performed: effects.length > 0,
      complete: false,
      cancelled: true,
      reason: 'BATCH_CANCELLED',
      commonSeedSequence: effects.length > 0,
      seedSequence,
      runsPerArm,
      candidateFactorCount,
      evaluatedFactorCount: effects.length,
      totalAdditionalRuns,
      capped: candidateFactorCount > factorCap,
      effects,
    },
    cancelled: true,
  };
}

function baseAnalysis(
  seedBase: number,
  factorCap: number,
  runCapPerArm: number,
): SensitivityAnalysis {
  return {
    method: 'one_at_a_time',
    metric: 'delayed_or_non_compliant_rate',
    performed: false,
    complete: false,
    cancelled: false,
    reason: null,
    commonSeedSequence: false,
    seedBase,
    seedSequence: [],
    runsPerArm: 0,
    runCapPerArm,
    factorCap,
    candidateFactorCount: 0,
    evaluatedFactorCount: 0,
    totalAdditionalRuns: 0,
    maximumAdditionalRuns: factorCap * runCapPerArm * 2,
    capped: false,
    effects: [],
    disclaimer:
      'Sensitivity OAT mengubah satu faktor pada satu waktu dengan common seed; magnitude berlaku di dalam model dan bukan efek kausal dunia nyata.',
  };
}

function armHash(runs: SimulationRunResult[]): string {
  return createHash('sha256')
    .update(JSON.stringify(runs.map((run) => run.manifestHash)))
    .digest('hex');
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}
