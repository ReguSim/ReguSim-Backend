import { describe, expect, it } from 'vitest';
import { makeRunResult } from '../../test/fixtures/simulation';
import { summarizeTimeToCompliantDays } from './simulation-results';

describe('summarizeTimeToCompliantDays', () => {
  it('computes canonical P10/P50/P90 from persisted compliant-run timings', () => {
    const runs = [10, 1, 8, 2, 7, 3, 9, 4, 6, 5].map((days, runIndex) =>
      makeRunResult(
        runIndex,
        { 'assignment-1': 'compliant' },
        {
          timeToCompliant: { 'assignment-1': days },
        },
      ),
    );

    expect(summarizeTimeToCompliantDays(runs, 'assignment-1')).toEqual({
      p10: 1.9,
      p50: 5.5,
      p90: 9.1,
      observedRunCount: 10,
      totalRunCount: 10,
      population: 'persisted_runs_reaching_compliant',
      method: 'linear_interpolation_r7',
    });
  });

  it('excludes null timings while retaining the persisted-run denominator', () => {
    const runs = [
      makeRunResult(
        0,
        { 'assignment-1': 'compliant' },
        {
          timeToCompliant: { 'assignment-1': 4 },
        },
      ),
      makeRunResult(1, { 'assignment-1': 'delayed' }),
      makeRunResult(
        2,
        { 'assignment-1': 'compliant' },
        {
          timeToCompliant: { 'assignment-1': 8 },
        },
      ),
    ];

    expect(summarizeTimeToCompliantDays(runs, 'assignment-1')).toMatchObject({
      p10: 4.4,
      p50: 6,
      p90: 7.6,
      observedRunCount: 2,
      totalRunCount: 3,
    });
  });

  it('returns explicit null percentiles when no persisted run reaches compliant', () => {
    const runs = [
      makeRunResult(0, { 'assignment-1': 'delayed' }),
      makeRunResult(1, { 'assignment-1': 'non_compliant' }),
    ];

    expect(summarizeTimeToCompliantDays(runs, 'assignment-1')).toMatchObject({
      p10: null,
      p50: null,
      p90: null,
      observedRunCount: 0,
      totalRunCount: 2,
    });
  });
});
