import { describe, expect, it } from 'vitest';
import type { SimulationRunResult, SimulationSnapshot } from '../domain/model';
import { runDiscreteEventSimulation } from './engine';
import { deriveSeed } from './seeded-random';
import {
  analyzeOneAtATimeSensitivity,
  delayedOrNonCompliantRate,
  HARD_SENSITIVITY_ADDITIONAL_RUN_CAP,
} from './sensitivity';
import { makeRunResult, makeSnapshot } from '../../test/fixtures/simulation';

describe('bounded one-at-a-time sensitivity', () => {
  it('performs actual low/high reruns with a common seed sequence and disclosed caps', async () => {
    const snapshot = makeSnapshot({ runCount: 4, randomSeed: 71_001 });
    const baseline = runInline(snapshot, 4, snapshot.scenario.randomSeed);
    let executedRuns = 0;

    const result = await analyzeOneAtATimeSensitivity(
      snapshot,
      baseline,
      (variant, runCount, seedBase) => {
        const runs = runInline(variant, runCount, seedBase);
        executedRuns += runs.length;
        return Promise.resolve({ runs, cancelled: false });
      },
      { maxFactors: 2, maxRunsPerArm: 3 },
    );

    expect(result.cancelled).toBe(false);
    expect(result.analysis).toMatchObject({
      method: 'one_at_a_time',
      metric: 'delayed_or_non_compliant_rate',
      performed: true,
      complete: true,
      commonSeedSequence: true,
      runsPerArm: 3,
      runCapPerArm: 3,
      factorCap: 2,
      evaluatedFactorCount: 2,
      totalAdditionalRuns: 12,
      maximumAdditionalRuns: 12,
      capped: true,
    });
    expect(executedRuns).toBe(12);
    expect(result.analysis.seedSequence).toEqual(baseline.slice(0, 3).map((run) => run.seed));
    expect(result.analysis.effects).toHaveLength(2);
    for (const effect of result.analysis.effects) {
      expect(effect.scope.type).toMatch(/scenario_parameter|stakeholder_attribute/);
      expect(effect.lowValue).toBeLessThan(effect.highValue);
      expect(effect.magnitude).toBe(effect.highMetric - effect.lowMetric);
      expect(effect.absoluteMagnitude).toBe(Math.abs(effect.magnitude));
      expect(effect.direction).toMatch(/increases_risk|decreases_risk|neutral/);
      expect(effect.lowArmHash).toMatch(/^[a-f0-9]{64}$/);
      expect(effect.highArmHash).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(result.analysis.maximumAdditionalRuns).toBeLessThanOrEqual(
      HARD_SENSITIVITY_ADDITIONAL_RUN_CAP,
    );
  });

  it('fails closed if an executor does not preserve the baseline seed sequence', async () => {
    const snapshot = makeSnapshot({ runCount: 2, randomSeed: 901 });
    const baseline = runInline(snapshot, 2, snapshot.scenario.randomSeed);

    await expect(
      analyzeOneAtATimeSensitivity(
        snapshot,
        baseline,
        (_variant, runCount) =>
          Promise.resolve({
            runs: Array.from({ length: runCount }, (_, index) =>
              makeRunResult(index, { 'assignment-1': 'delayed' }, { seed: 99_000 + index }),
            ),
            cancelled: false,
          }),
        { maxFactors: 1, maxRunsPerArm: 2 },
      ),
    ).rejects.toThrow(/common seed sequence/);
  });

  it('returns a bounded partial disclosure when cancellation occurs between arms', async () => {
    const snapshot = makeSnapshot({ runCount: 3, randomSeed: 902 });
    const baseline = runInline(snapshot, 3, snapshot.scenario.randomSeed);

    const result = await analyzeOneAtATimeSensitivity(
      snapshot,
      baseline,
      () => Promise.resolve({ runs: [], cancelled: true }),
      { maxFactors: 2, maxRunsPerArm: 2 },
    );

    expect(result.cancelled).toBe(true);
    expect(result.analysis).toMatchObject({
      complete: false,
      cancelled: true,
      reason: 'BATCH_CANCELLED',
      totalAdditionalRuns: 0,
      effects: [],
    });
  });

  it('does not claim sensitivity when no factor can be varied', async () => {
    const snapshot = makeSnapshot({ runCount: 2, randomSeed: 903 });
    const baseline = runInline(snapshot, 2, snapshot.scenario.randomSeed);

    const result = await analyzeOneAtATimeSensitivity(
      snapshot,
      baseline,
      () => Promise.reject(new Error('Executor must not be called.')),
      { fixedPerturbation: 0 },
    );
    expect(result.analysis).toMatchObject({
      performed: false,
      reason: 'NO_VARIABLE_FACTORS',
      totalAdditionalRuns: 0,
    });
  });
});

describe('sensitivity metric', () => {
  it('measures delayed or non-compliant observations across assignments and runs', () => {
    const runs = [
      makeRunResult(0, { a: 'delayed', b: 'compliant' }),
      makeRunResult(1, { a: 'non_compliant', b: 'preparing' }),
    ];
    expect(delayedOrNonCompliantRate(runs)).toBe(0.5);
    expect(delayedOrNonCompliantRate([])).toBe(0);
  });
});

function runInline(
  snapshot: SimulationSnapshot,
  runCount: number,
  seedBase: number,
): SimulationRunResult[] {
  return Array.from({ length: runCount }, (_, runIndex) =>
    runDiscreteEventSimulation(snapshot, {
      runIndex,
      seed: deriveSeed(seedBase, runIndex),
    }),
  );
}
