import { aggregateRuns, runMonteCarlo, runMonteCarloCooperative } from './monte-carlo';
import { makeRunResult, makeSnapshot } from '../../test/fixtures/simulation';

describe('Monte Carlo aggregation', () => {
  it('produces normalized state sums, bounded intervals, medians, and bounded bottlenecks', () => {
    const snapshot = makeSnapshot();
    const runs = [
      makeRunResult(
        0,
        { 'assignment-1': 'compliant' },
        {
          timeToCompliant: { 'assignment-1': 10 },
          bottlenecks: { dependency_gap: 4 },
          driverTotals: { compliance_pressure: 2, readiness: 1 },
          driverObservationCount: 2,
        },
      ),
      makeRunResult(
        1,
        { 'assignment-1': 'delayed' },
        {
          bottlenecks: { dependency_gap: 1, uncertainty: 2 },
          driverTotals: { compliance_pressure: 1, readiness: 0.5 },
          driverObservationCount: 1,
        },
      ),
      makeRunResult(
        2,
        { 'assignment-1': 'non_compliant' },
        {
          bottlenecks: { uncertainty: 9 },
          driverTotals: { compliance_pressure: 0, readiness: 0.5 },
          driverObservationCount: 1,
          complete: false,
          truncatedReason: 'MAX_EVENT_COUNT_REACHED',
        },
      ),
      makeRunResult(
        3,
        { 'assignment-1': 'compliant' },
        {
          timeToCompliant: { 'assignment-1': 20 },
          driverTotals: { compliance_pressure: 1, readiness: 2 },
          driverObservationCount: 2,
        },
      ),
    ];

    const aggregate = aggregateRuns(snapshot, runs, 123, '2026-07-14T12:00:00.000Z');
    const assignment = aggregate.assignments[0]!;
    const frequencySum = Object.values(assignment.stateFrequencies).reduce(
      (sum, value) => sum + value,
      0,
    );

    expect(aggregate.runCount).toBe(4);
    expect(frequencySum).toBeCloseTo(1, 12);
    expect(assignment.stateFrequencies).toMatchObject({
      compliant: 0.5,
      delayed: 0.25,
      non_compliant: 0.25,
    });
    expect(assignment.delayedOrNonCompliantFrequency).toBe(0.5);
    expect(assignment.medianDaysToCompliant).toBe(15);
    for (const interval of Object.values(assignment.stateIntervals)) {
      expect(interval.lower).toBeGreaterThanOrEqual(0);
      expect(interval.upper).toBeLessThanOrEqual(1);
      expect(interval.lower).toBeLessThanOrEqual(interval.proportion);
      expect(interval.upper).toBeGreaterThanOrEqual(interval.proportion);
    }
    expect(aggregate.bottlenecks).toEqual([
      { key: 'dependency_gap', frequency: 0.5 },
      { key: 'uncertainty', frequency: 0.5 },
    ]);
    expect(aggregate.bottlenecks.every(({ frequency }) => frequency >= 0 && frequency <= 1)).toBe(
      true,
    );
    expect(aggregate.topDrivers).toEqual([
      { key: 'compliance_pressure', meanContribution: 4 / 6 },
      { key: 'readiness', meanContribution: 4 / 6 },
    ]);
    expect(aggregate.incompleteRunCount).toBe(1);
    expect(aggregate.sensitivity).toMatchObject({
      performed: false,
      reason: 'APPLICATION_LAYER_NOT_RUN',
    });
    expect(aggregate.generatedAt).toBe('2026-07-14T12:00:00.000Z');
    expect(aggregate.disclaimer).toMatch(/bukan probabilitas dunia nyata/i);
  });

  it('returns explicit zero aggregates when cancellation occurs before any run', () => {
    const aggregate = aggregateRuns(makeSnapshot(), [], 77, '2026-07-14T12:00:00.000Z');
    const assignment = aggregate.assignments[0]!;

    expect(aggregate.runCount).toBe(0);
    expect(Object.values(assignment.stateFrequencies).every((value) => value === 0)).toBe(true);
    expect(
      Object.values(assignment.stateIntervals).every(
        ({ proportion, lower, upper }) => proportion === 0 && lower === 0 && upper === 0,
      ),
    ).toBe(true);
    expect(aggregate.bottlenecks).toEqual([]);
    expect(aggregate.topDrivers).toEqual([]);
    expect(aggregate.sensitivity.performed).toBe(false);
    expect(assignment.medianDaysToCompliant).toBeNull();
  });

  it('replays all runs and the aggregate exactly when time is injected', () => {
    const snapshot = makeSnapshot({ runCount: 12, randomSeed: 890 });
    const options = {
      now: '2026-07-14T12:00:00.000Z',
      runCount: 12,
      seedBase: 890,
    };

    expect(runMonteCarlo(structuredClone(snapshot), options)).toEqual(
      runMonteCarlo(snapshot, options),
    );
  });
});

describe('Monte Carlo cancellation and parameter bounds', () => {
  it('marks both the synchronous result and its partial aggregate as cancelled', () => {
    const progress: number[] = [];
    let cancellationChecks = 0;
    const result = runMonteCarlo(makeSnapshot({ runCount: 10 }), {
      runCount: 10,
      now: '2026-07-14T12:00:00.000Z',
      shouldCancel: () => {
        cancellationChecks += 1;
        return cancellationChecks >= 3;
      },
      onProgress: (completed) => progress.push(completed),
    });

    expect(result.runs).toHaveLength(2);
    expect(progress).toEqual([1, 2]);
    expect(result.cancelled).toBe(true);
    expect(result.aggregate.cancelled).toBe(true);
    expect(result.aggregate.runCount).toBe(2);
  });

  it('cooperatively observes cancellation between runs and marks its partial aggregate', async () => {
    const progress: number[] = [];
    let cancelled = false;
    const result = await runMonteCarloCooperative(makeSnapshot({ runCount: 10 }), {
      runCount: 10,
      now: '2026-07-14T12:00:00.000Z',
      shouldCancel: () => cancelled,
      onProgress: (completed) => {
        progress.push(completed);
        if (completed === 2) {
          cancelled = true;
        }
      },
    });

    expect(result.runs).toHaveLength(2);
    expect(progress).toEqual([1, 2]);
    expect(result.cancelled).toBe(true);
    expect(result.aggregate.cancelled).toBe(true);
    expect(result.aggregate.runCount).toBe(2);
  });

  it.each([0, -1, 1.5, 1_001, Number.NaN])('rejects invalid runCount=%s', (runCount) => {
    expect(() => runMonteCarlo(makeSnapshot(), { runCount })).toThrow(/1 sampai 1\.000/);
  });

  it('accepts the maximum run count without assignments or events', () => {
    const snapshot = makeSnapshot({
      stakeholders: [],
      obligations: [],
      assignments: [],
      events: [],
    });
    const result = runMonteCarlo(snapshot, {
      runCount: 1_000,
      now: '2026-07-14T12:00:00.000Z',
    });

    expect(result.runs).toHaveLength(1_000);
    expect(result.aggregate.runCount).toBe(1_000);
    expect(result.aggregate.assignments).toEqual([]);
  });
});
