import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
  runnableScenarioInput,
} from '../../test/fixtures/application-slice';

describe('SimulationsService', () => {
  let fixture: ApplicationSliceFixture;
  let scenarioId: string;

  beforeEach(() => {
    fixture = createApplicationSliceFixture();
    scenarioId = randomUUID();
    fixture.scenarios.upsert(fixture.ids.projectId, scenarioId, runnableScenarioInput(fixture));
  });

  afterEach(() => {
    fixture.dispose();
  });

  it('persists aggregate-ready summaries and retains only sampled/outlier/debug full traces', async () => {
    const started = fixture.simulations.start(
      scenarioId,
      { runCount: 4, seed: 91_337 },
      'simulation-request-1',
    );
    const replayedRequest = fixture.simulations.start(
      scenarioId,
      { runCount: 4, seed: 91_337 },
      'simulation-request-1',
    );
    expect(replayedRequest.id).toBe(started.id);
    expect(() =>
      fixture.simulations.start(scenarioId, { runCount: 4, seed: 91_338 }, 'simulation-request-1'),
    ).toThrow(ConflictException);
    expect(() => fixture.simulations.getResults(started.id)).toThrow(ConflictException);

    await fixture.simulations.waitForIdle(started.id);
    const result = fixture.simulations.getResults(started.id);
    expect(result).toMatchObject({
      status: 'completed',
      runCount: 4,
      completedRuns: 4,
      seedBase: 91_337,
    });
    expect(result.aggregate).toMatchObject({ runCount: 4, cancelled: false });
    expect(result.aggregate?.assignments).toHaveLength(1);
    expect(result.aggregate?.sensitivity).toMatchObject({
      performed: true,
      complete: true,
      commonSeedSequence: true,
      runsPerArm: 4,
      factorCap: 6,
      evaluatedFactorCount: 6,
      totalAdditionalRuns: 48,
      maximumAdditionalRuns: 360,
      capped: true,
    });
    expect(result.aggregate?.sensitivity.effects).toHaveLength(6);
    expect(result.reactions).toHaveLength(1);
    expect(result.timeline.length).toBeGreaterThan(0);
    expect(result.assumptions.length).toBeGreaterThan(0);
    expect(result.traces).toMatchObject({
      availableRunCount: 4,
      persistedFullTraceCount: 1,
      regenerableRunCount: 3,
      retentionPolicy: 'sampled_outlier_debug',
    });
    const storedRows = fixture.databases
      .get(fixture.ids.projectId)
      .prepare('SELECT data_json FROM simulation_runs WHERE batch_id = ? ORDER BY run_index')
      .all(started.id) as unknown as Array<{ data_json: string }>;
    expect(storedRows).toHaveLength(4);
    expect(JSON.parse(storedRows[0]!.data_json)).toMatchObject({
      format: 'regusim-run-summary/1',
      transitionCount: expect.any(Number),
      eventCount: expect.any(Number),
    });
    expect(JSON.parse(storedRows[0]!.data_json)).not.toHaveProperty('transitions');
    expect(JSON.parse(storedRows[0]!.data_json)).not.toHaveProperty('events');
    expect(result.traces.runs.map((run) => run.seed)).toEqual(
      [0, 1, 2, 3].map((runIndex) => fixture.simulations.getTrace(started.id, runIndex).seed),
    );
    expect(
      result.traces.outlierRuns.every((run) =>
        result.aggregate.outlierRunIndices.includes(run.runIndex),
      ),
    ).toBe(true);
    expect(fixture.jobs.get(result.jobId)).toMatchObject({
      status: 'completed',
      progress: 1,
      resultRef: result.id,
    });

    const trace = fixture.simulations.getTrace(started.id, 0);
    expect(trace.events.length).toBeGreaterThan(0);
    expect(trace.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(trace).toMatchObject({
      source: 'persisted',
      persisted: true,
      retentionReason: 'deterministic_sample',
      regenerationVerified: true,
    });
    const regenerated = fixture.simulations.getTrace(started.id, 1);
    expect(regenerated).toMatchObject({
      source: 'regenerated',
      persisted: false,
      retentionReason: null,
      regenerationVerified: true,
    });
    expect(regenerated.manifestHash).toBe(result.traces.runs[1]!.manifestHash);
    expect(fixture.simulations.regenerateTrace(started.id, 1)).toMatchObject({
      source: 'persisted',
      persisted: true,
      retentionReason: 'debug',
    });
    const resultAfterDebug = fixture.simulations.getResults(started.id);
    expect(resultAfterDebug.traces).toMatchObject({
      persistedFullTraceCount: 2,
      regenerableRunCount: 2,
    });
    expect(fixture.simulations.verifyReplay(started.id, 0)).toMatchObject({
      snapshotHashMatches: true,
      runHashMatches: true,
    });

    fixture.databases.close(fixture.ids.projectId);
    expect(fixture.simulations.getResults(started.id)).toEqual(resultAfterDebug);
  });

  it('replays the same frozen snapshot and seed deterministically across batches', async () => {
    const first = fixture.simulations.start(scenarioId, { runCount: 2, seed: 42 });
    await fixture.simulations.waitForIdle(first.id);
    const second = fixture.simulations.start(scenarioId, { runCount: 2, seed: 42 });
    await fixture.simulations.waitForIdle(second.id);

    expect(fixture.simulations.getTrace(first.id, 0).manifestHash).toBe(
      fixture.simulations.getTrace(second.id, 0).manifestHash,
    );
    expect(fixture.simulations.getResults(first.id).aggregate).toEqual(
      expect.objectContaining({
        assignments: fixture.simulations.getResults(second.id).aggregate?.assignments,
        bottlenecks: fixture.simulations.getResults(second.id).aggregate?.bottlenecks,
        topDrivers: fixture.simulations.getResults(second.id).aggregate?.topDrivers,
        sensitivity: fixture.simulations.getResults(second.id).aggregate?.sensitivity,
      }),
    );
  });

  it('fails closed when an on-demand regenerated trace does not match the stored run hash', async () => {
    const started = fixture.simulations.start(scenarioId, { runCount: 2, seed: 777 });
    await fixture.simulations.waitForIdle(started.id);
    const database = fixture.databases.get(fixture.ids.projectId);
    const row = database
      .prepare('SELECT data_json FROM simulation_runs WHERE batch_id = ? AND run_index = 1')
      .get(started.id) as { data_json: string };
    const compact = JSON.parse(row.data_json) as Record<string, unknown>;
    compact.manifestHash = 'f'.repeat(64);
    database
      .prepare('UPDATE simulation_runs SET data_json = ? WHERE batch_id = ? AND run_index = 1')
      .run(JSON.stringify(compact), started.id);

    expect(() => fixture.simulations.getTrace(started.id, 1)).toThrow(ConflictException);
    expect(
      database
        .prepare(
          'SELECT COUNT(*) AS count FROM simulation_run_traces WHERE batch_id = ? AND run_index = 1',
        )
        .get(started.id),
    ).toMatchObject({ count: 0 });
  });

  it('honors a cooperative cancel before the first run and persists a consistent partial aggregate', async () => {
    const started = fixture.simulations.start(scenarioId, { runCount: 1_000, seed: 101 });
    expect(fixture.simulations.requestCancel(started.id).id).toBe(started.id);

    await fixture.simulations.waitForIdle(started.id);
    const cancelled = fixture.simulations.getResults(started.id);
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      completedRuns: 0,
      runCount: 1_000,
    });
    expect(cancelled.aggregate).toMatchObject({ runCount: 0, cancelled: true });
    expect(cancelled.aggregate?.sensitivity).toMatchObject({
      performed: false,
      cancelled: true,
      reason: 'BATCH_CANCELLED',
    });
    expect(fixture.jobs.get(started.jobId)).toMatchObject({
      status: 'cancelled',
      cancelRequested: true,
    });
  });

  it('reconciles an interrupted persisted batch and its partial runs after restart', async () => {
    const started = fixture.simulations.start(scenarioId, { runCount: 2, seed: 909 });
    await fixture.simulations.waitForIdle(started.id);
    const completed = fixture.simulations.getProgress(started.id);
    const database = fixture.databases.get(fixture.ids.projectId);
    database
      .prepare('DELETE FROM simulation_runs WHERE batch_id = ? AND run_index > 0')
      .run(started.id);
    const row = database
      .prepare('SELECT data_json FROM simulation_batches WHERE id = ?')
      .get(started.id) as { data_json: string };
    const interrupted = {
      ...(JSON.parse(row.data_json) as Record<string, unknown>),
      status: 'running',
      completedRuns: 1,
      aggregate: null,
      completedAt: null,
      failure: null,
    };
    database
      .prepare(
        'UPDATE simulation_batches SET status = ?, data_json = ?, updated_at = ? WHERE id = ?',
      )
      .run('running', JSON.stringify(interrupted), new Date().toISOString(), started.id);
    fixture.jobs.update(completed.jobId, {
      status: 'running',
      phase: 'monte-carlo:1/2',
      progress: 0.4,
      completedAt: null,
      errorCode: null,
      errorMessage: null,
    });

    expect(fixture.simulations.reconcileInterruptedBatches()).toBe(1);
    const recovered = fixture.simulations.getProgress(started.id);
    expect(recovered).toMatchObject({
      status: 'failed',
      completedRuns: 1,
      completedAt: expect.any(String),
      aggregate: {
        runCount: 1,
        sensitivity: {
          performed: false,
          reason: 'PROCESS_RESTARTED',
        },
      },
    });
    expect(fixture.jobs.get(completed.jobId)).toMatchObject({
      status: 'failed',
      errorCode: 'PROCESS_RESTARTED',
      completedAt: expect.any(String),
    });
    expect(fixture.simulations.getResults(started.id).traces.runs).toHaveLength(1);
    expect(
      fixture.audit
        .list(fixture.ids.projectId)
        .some((entry) => entry.action === 'simulation.interrupted_by_restart'),
    ).toBe(true);
    expect(fixture.simulations.reconcileInterruptedBatches()).toBe(0);
  });
});
