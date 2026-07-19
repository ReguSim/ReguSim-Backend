import {
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type {
  SimulationBatchResponse,
  SimulationManifestResponse,
  SimulationResultsResponse,
} from '../contracts/api-contract';
import type {
  EventTrace,
  SimulationRunResult,
  SimulationSnapshot,
  TransitionTrace,
} from '../domain/model';
import type { runSimulationSchema } from '../domain/schemas';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRow, readJsonRows } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { ScenariosService } from '../scenarios/scenarios.service';
import { runDiscreteEventSimulation } from '../simulation/engine';
import { aggregateRuns } from '../simulation/monte-carlo';
import {
  analyzeOneAtATimeSensitivity,
  HARD_SENSITIVITY_FACTOR_CAP,
  HARD_SENSITIVITY_RUN_CAP_PER_ARM,
  notPerformedSensitivity,
} from '../simulation/sensitivity';
import { SimulationBatchExecutor } from './simulation-batch.executor';
import { stableHash } from './stable-hash';
import { buildSimulationResults } from './simulation-results';
import {
  compactSimulationRun,
  isCompactSimulationRun,
  isPersistedSimulationTrace,
  type PersistedSimulationTrace,
  type StoredSimulationRun,
  type TraceRetentionReason,
  toAggregateRun,
  traceEnvelope,
} from './simulation-run-storage';

type RunSimulationInput = z.infer<typeof runSimulationSchema>;

interface PersistedSimulationBatch extends SimulationBatchResponse {
  snapshot: SimulationSnapshot;
  snapshotHash: string;
  failure: { code: string; message: string } | null;
}

interface IdempotentStartResult {
  batch: PersistedSimulationBatch;
  created: boolean;
}

export interface SimulationTraceResponse {
  simulationBatchId: string;
  runIndex: number;
  seed: number;
  manifestHash: string;
  finalStates: SimulationRunResult['finalStates'];
  transitions: TransitionTrace[];
  events: EventTrace[];
  processedEventCount: number;
  complete: boolean;
  truncatedReason: string | null;
  source: 'persisted' | 'regenerated';
  persisted: boolean;
  retentionReason: TraceRetentionReason | 'legacy_full' | null;
  regenerationVerified: boolean;
}

export interface ReplayVerificationResponse {
  simulationBatchId: string;
  runIndex: number;
  snapshotHashMatches: boolean;
  runHashMatches: boolean;
  expectedRunHash: string;
  actualRunHash: string;
}

@Injectable()
export class SimulationsService implements OnModuleInit {
  private readonly activeTasks = new Map<string, Promise<void>>();

  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly scenarios: ScenariosService,
    private readonly executor: SimulationBatchExecutor,
  ) {}

  onModuleInit(): void {
    this.reconcileInterruptedBatches();
  }

  reconcileInterruptedBatches(): number {
    let recoveredCount = 0;
    for (const projectId of this.databases.listProjectIds()) {
      const interrupted = readJsonRows<PersistedSimulationBatch>(
        this.databases.get(projectId),
        `SELECT data_json FROM simulation_batches
         WHERE project_id = ? AND status IN ('queued', 'running')
         ORDER BY created_at`,
        projectId,
      );
      for (const current of interrupted) {
        const storedRuns = this.listRunRecords(current);
        const runs = storedRuns.map(toAggregateRun);
        const aggregate = aggregateRuns(current.snapshot, runs, current.seedBase);
        this.persistRegeneratedOutlierTraces(current, storedRuns, aggregate.outlierRunIndices);
        aggregate.sensitivity = notPerformedSensitivity(current.seedBase, 'PROCESS_RESTARTED');
        const completedAt = new Date().toISOString();
        const message =
          'Proses lokal berhenti sebelum simulasi selesai. Hasil parsial hanya untuk diagnosis; jalankan batch baru.';
        this.jobs.fail(current.jobId, 'PROCESS_RESTARTED', message);
        const recovered = this.updateBatch(current, {
          status: 'failed',
          completedRuns: runs.length,
          aggregate,
          completedAt,
          failure: { code: 'PROCESS_RESTARTED', message },
        });
        this.audit.append(projectId, {
          action: 'simulation.interrupted_by_restart',
          objectType: 'simulation_batch',
          objectId: recovered.id,
          after: this.toResponse(recovered),
          details: {
            completedRuns: runs.length,
            requestedRuns: recovered.runCount,
            errorCode: 'PROCESS_RESTARTED',
          },
        });
        recoveredCount += 1;
      }
    }
    return recoveredCount;
  }

  start(
    scenarioId: string,
    input: RunSimulationInput,
    idempotencyKey?: string,
  ): SimulationBatchResponse {
    const current = this.scenarios.getLatest(scenarioId);
    this.projects.assertMutable(current.projectId);
    const key = idempotencyKey ?? `internal:${randomUUID()}`;
    const requestedRunCount = input.runCount ?? current.runCount;
    const requestedSeed = input.seed ?? current.randomSeed;
    const result = this.projects.withIdempotency<IdempotentStartResult>(
      current.projectId,
      `simulation.start:${scenarioId}:v${current.version}:runs${requestedRunCount}:seed${requestedSeed}`,
      key,
      () => {
        const frozen = this.scenarios.freeze(scenarioId);
        const snapshot = this.scenarios.buildSnapshot(frozen);
        snapshot.scenario = {
          ...snapshot.scenario,
          runCount: requestedRunCount,
          randomSeed: requestedSeed,
        };
        const batch = this.createBatch(snapshot);
        return { id: batch.id, value: { batch, created: true } };
      },
      (batchId) => ({ batch: this.getRecord(batchId), created: false }),
    );
    if (
      (result.created || result.batch.status === 'queued') &&
      !this.activeTasks.has(result.batch.id)
    ) {
      this.schedule(result.batch.id);
    }
    return this.toResponse(result.batch);
  }

  getProgress(simulationId: string): SimulationBatchResponse {
    return this.toResponse(this.getRecord(simulationId));
  }

  getSnapshot(simulationId: string): SimulationSnapshot {
    return structuredClone(this.getRecord(simulationId).snapshot);
  }

  getResults(simulationId: string): SimulationResultsResponse {
    const batch = this.getRecord(simulationId);
    if (batch.status === 'queued' || batch.status === 'running') {
      throw new ConflictException({
        code: 'SIMULATION_NOT_FINISHED',
        message:
          'Hasil belum tersedia. Gunakan endpoint progress sampai batch mencapai status terminal.',
      });
    }
    const runs = this.listRunRecords(batch);
    return buildSimulationResults(
      this.toResponse(batch),
      batch.snapshot,
      runs,
      this.traceRetentionByRun(batch, runs),
    );
  }

  requestCancel(simulationId: string): SimulationBatchResponse {
    const batch = this.getRecord(simulationId);
    if (batch.status !== 'queued' && batch.status !== 'running') {
      return this.toResponse(batch);
    }
    this.jobs.requestCancel(batch.jobId);
    const cancelling = this.updateBatch(batch, { cancelRequested: true });
    this.audit.append(batch.projectId, {
      action: 'simulation.cancel_requested',
      objectType: 'simulation_batch',
      objectId: batch.id,
      details: { jobId: batch.jobId },
    });
    return this.toResponse(cancelling);
  }

  getTrace(simulationId: string, runIndex = 0): SimulationTraceResponse {
    if (!Number.isInteger(runIndex) || runIndex < 0) {
      throw this.notFound('SIMULATION_RUN_NOT_FOUND', 'Simulation run tidak ditemukan.');
    }
    const batch = this.getRecord(simulationId);
    const stored = readJsonRow<StoredSimulationRun>(
      this.databases.get(batch.projectId),
      'SELECT data_json FROM simulation_runs WHERE batch_id = ? AND run_index = ?',
      simulationId,
      runIndex,
    );
    if (!stored) {
      throw this.notFound('SIMULATION_RUN_NOT_FOUND', 'Simulation run tidak ditemukan.');
    }
    const retained = readJsonRow<PersistedSimulationTrace>(
      this.databases.get(batch.projectId),
      'SELECT data_json FROM simulation_run_traces WHERE batch_id = ? AND run_index = ?',
      simulationId,
      runIndex,
    );
    if (retained && isPersistedSimulationTrace(retained)) {
      return this.traceResponse(
        simulationId,
        retained.run,
        'persisted',
        retained.retentionReason,
        true,
      );
    }
    if (!isCompactSimulationRun(stored)) {
      return this.traceResponse(simulationId, stored, 'persisted', 'legacy_full', true);
    }
    const regenerated = this.regenerateVerified(batch, stored);
    return this.traceResponse(simulationId, regenerated, 'regenerated', null, true);
  }

  regenerateTrace(simulationId: string, runIndex = 0): SimulationTraceResponse {
    const batch = this.getRecord(simulationId);
    const stored = readJsonRow<StoredSimulationRun>(
      this.databases.get(batch.projectId),
      'SELECT data_json FROM simulation_runs WHERE batch_id = ? AND run_index = ?',
      simulationId,
      runIndex,
    );
    if (!stored) {
      throw this.notFound('SIMULATION_RUN_NOT_FOUND', 'Simulation run tidak ditemukan.');
    }
    const run = isCompactSimulationRun(stored) ? this.regenerateVerified(batch, stored) : stored;
    this.persistTrace(batch, run, 'debug');
    this.audit.append(batch.projectId, {
      action: 'simulation.trace_regenerated',
      objectType: 'simulation_run',
      objectId: `${simulationId}:${runIndex}`,
      details: {
        simulationBatchId: simulationId,
        runIndex,
        seed: run.seed,
        manifestHash: run.manifestHash,
        persistedForDebug: true,
      },
    });
    return this.traceResponse(
      simulationId,
      run,
      'persisted',
      this.traceReason(batch, runIndex),
      true,
    );
  }

  private traceResponse(
    simulationBatchId: string,
    run: SimulationRunResult,
    source: SimulationTraceResponse['source'],
    retentionReason: SimulationTraceResponse['retentionReason'],
    regenerationVerified: boolean,
  ): SimulationTraceResponse {
    return {
      simulationBatchId,
      runIndex: run.runIndex,
      seed: run.seed,
      manifestHash: run.manifestHash,
      finalStates: structuredClone(run.finalStates),
      transitions: structuredClone(run.transitions),
      events: structuredClone(run.events),
      processedEventCount: run.processedEventCount,
      complete: run.complete,
      truncatedReason: run.truncatedReason,
      source,
      persisted: source === 'persisted',
      retentionReason,
      regenerationVerified,
    };
  }

  verifyReplay(simulationId: string, runIndex = 0): ReplayVerificationResponse {
    const batch = this.getRecord(simulationId);
    const runs = this.listRunRecords(batch);
    const stored = runs.find((run) => run.runIndex === runIndex);
    if (!stored) {
      throw this.notFound('SIMULATION_RUN_NOT_FOUND', 'Simulation run tidak ditemukan.');
    }
    const replayed = runDiscreteEventSimulation(batch.snapshot, {
      runIndex: stored.runIndex,
      seed: stored.seed,
    });
    return {
      simulationBatchId: simulationId,
      runIndex,
      snapshotHashMatches: stableHash(batch.snapshot) === batch.snapshotHash,
      runHashMatches: replayed.manifestHash === stored.manifestHash,
      expectedRunHash: stored.manifestHash,
      actualRunHash: replayed.manifestHash,
    };
  }

  async waitForIdle(simulationId: string): Promise<void> {
    await this.activeTasks.get(simulationId);
  }

  private createBatch(snapshot: SimulationSnapshot): PersistedSimulationBatch {
    const job = this.jobs.create(snapshot.scenario.projectId, 'simulation', 'queued');
    const now = new Date().toISOString();
    const manifest = this.manifest(snapshot);
    const batch: PersistedSimulationBatch = {
      id: randomUUID(),
      projectId: snapshot.scenario.projectId,
      scenarioId: snapshot.scenario.id,
      scenarioVersion: snapshot.scenario.version,
      status: 'queued',
      runCount: snapshot.scenario.runCount,
      completedRuns: 0,
      cancelRequested: false,
      seedBase: snapshot.scenario.randomSeed,
      jobId: job.id,
      aggregate: null,
      manifest,
      createdAt: now,
      completedAt: null,
      snapshot: structuredClone(snapshot),
      snapshotHash: stableHash(snapshot),
      failure: null,
    };
    this.databases
      .get(batch.projectId)
      .prepare(
        `INSERT INTO simulation_batches(
           id, project_id, scenario_id, scenario_version, status, data_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        batch.id,
        batch.projectId,
        batch.scenarioId,
        batch.scenarioVersion,
        batch.status,
        json(batch),
        now,
        now,
      );
    this.databases.registerResource('simulation_batches', batch.id, batch.projectId);
    this.audit.append(batch.projectId, {
      action: 'simulation.batch_created',
      objectType: 'simulation_batch',
      objectId: batch.id,
      after: this.toResponse(batch),
      details: {
        scenarioVersion: batch.scenarioVersion,
        runCount: batch.runCount,
        seedBase: batch.seedBase,
      },
    });
    return batch;
  }

  private schedule(simulationId: string): void {
    const task = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.executeBatch(simulationId))
      .finally(() => {
        this.activeTasks.delete(simulationId);
      });
    this.activeTasks.set(simulationId, task);
    void task;
  }

  private async executeBatch(simulationId: string): Promise<void> {
    let batch = this.getRecord(simulationId);
    const executedRuns: StoredSimulationRun[] = [];
    try {
      this.jobs.start(batch.jobId, 'monte-carlo');
      batch = this.updateBatch(batch, { status: 'running' });
      const execution = await this.executor.execute(
        batch.snapshot,
        batch.runCount,
        batch.seedBase,
        {
          shouldCancel: () => this.jobs.isCancellationRequested(batch.jobId),
          onRun: (run) => {
            executedRuns.push(this.persistRun(batch, run));
            batch = this.updateBatch(batch, { completedRuns: run.runIndex + 1 });
            this.jobs.progress(
              batch.jobId,
              (batch.completedRuns / batch.runCount) * 0.8,
              `monte-carlo:${batch.completedRuns}/${batch.runCount}`,
            );
          },
        },
      );
      const runs = executedRuns.map(toAggregateRun);
      const aggregate = aggregateRuns(batch.snapshot, runs, batch.seedBase);
      this.persistRegeneratedOutlierTraces(batch, executedRuns, aggregate.outlierRunIndices);
      let sensitivityCancelled = false;
      if (execution.cancelled) {
        aggregate.sensitivity = notPerformedSensitivity(batch.seedBase, 'BATCH_CANCELLED', {
          cancelled: true,
        });
      } else {
        this.jobs.progress(batch.jobId, 0.8, 'sensitivity:preparing');
        const highCoverage = isEdgeCaseCoverage(batch.snapshot);
        const sensitivity = await analyzeOneAtATimeSensitivity(
          batch.snapshot,
          runs,
          async (variant, runCount, seedBase) => {
            const armRuns: SimulationRunResult[] = [];
            const armExecution = await this.executor.execute(variant, runCount, seedBase, {
              shouldCancel: () => this.jobs.isCancellationRequested(batch.jobId),
              onRun: (run) => {
                armRuns.push(run);
              },
            });
            return { runs: armRuns, cancelled: armExecution.cancelled };
          },
          {
            ...(highCoverage
              ? {
                  maxFactors: HARD_SENSITIVITY_FACTOR_CAP,
                  maxRunsPerArm: HARD_SENSITIVITY_RUN_CAP_PER_ARM,
                  fixedPerturbation: 0.35,
                }
              : {}),
            shouldCancel: () => this.jobs.isCancellationRequested(batch.jobId),
            onProgress: (completedArms, totalArms) => {
              this.jobs.progress(
                batch.jobId,
                0.8 + (completedArms / totalArms) * 0.2,
                `sensitivity:${completedArms}/${totalArms}`,
              );
            },
          },
        );
        aggregate.sensitivity = sensitivity.analysis;
        sensitivityCancelled = sensitivity.cancelled;
      }
      const cancelled = execution.cancelled || sensitivityCancelled;
      aggregate.cancelled = cancelled;
      const completedAt = new Date().toISOString();
      if (cancelled) {
        this.jobs.cancel(batch.jobId);
        batch = this.updateBatch(batch, {
          status: 'cancelled',
          aggregate,
          completedAt,
        });
        this.audit.append(batch.projectId, {
          action: 'simulation.cancelled',
          objectType: 'simulation_batch',
          objectId: batch.id,
          after: this.toResponse(batch),
          details: {
            completedRuns: batch.completedRuns,
            sensitivityRuns: aggregate.sensitivity.totalAdditionalRuns,
          },
        });
        return;
      }
      this.jobs.complete(batch.jobId, batch.id);
      batch = this.updateBatch(batch, {
        status: 'completed',
        aggregate,
        completedAt,
      });
      this.audit.append(batch.projectId, {
        action: 'simulation.completed',
        objectType: 'simulation_batch',
        objectId: batch.id,
        after: this.toResponse(batch),
        details: {
          completedRuns: batch.completedRuns,
          sensitivityRuns: aggregate.sensitivity.totalAdditionalRuns,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 1_000) : 'Simulasi gagal.';
      this.jobs.fail(batch.jobId, 'SIMULATION_EXECUTION_FAILED', message);
      const runs =
        executedRuns.length > 0
          ? executedRuns.map(toAggregateRun)
          : this.listRunRecords(batch).map(toAggregateRun);
      const aggregate = aggregateRuns(batch.snapshot, runs, batch.seedBase);
      this.persistRegeneratedOutlierTraces(batch, executedRuns, aggregate.outlierRunIndices);
      batch = this.updateBatch(batch, {
        status: 'failed',
        aggregate,
        completedAt: new Date().toISOString(),
        failure: { code: 'SIMULATION_EXECUTION_FAILED', message },
      });
      this.audit.append(batch.projectId, {
        action: 'simulation.failed',
        objectType: 'simulation_batch',
        objectId: batch.id,
        after: this.toResponse(batch),
        details: { errorCode: 'SIMULATION_EXECUTION_FAILED' },
      });
    }
  }

  private persistRun(
    batch: PersistedSimulationBatch,
    run: SimulationRunResult,
  ): StoredSimulationRun {
    const now = new Date().toISOString();
    const compact = compactSimulationRun(batch.snapshot, run);
    this.databases
      .get(batch.projectId)
      .prepare(
        `INSERT INTO simulation_runs(
           id, batch_id, run_index, seed, manifest_hash, data_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), batch.id, run.runIndex, run.seed, run.manifestHash, json(compact), now);
    if (run.runIndex === 0) this.persistTrace(batch, run, 'deterministic_sample');
    return compact;
  }

  private listRunRecords(batch: PersistedSimulationBatch): StoredSimulationRun[] {
    return readJsonRows<StoredSimulationRun>(
      this.databases.get(batch.projectId),
      'SELECT data_json FROM simulation_runs WHERE batch_id = ? ORDER BY run_index',
      batch.id,
    );
  }

  private persistRegeneratedOutlierTraces(
    batch: PersistedSimulationBatch,
    runs: StoredSimulationRun[],
    outlierRunIndices: number[],
  ): void {
    const outliers = new Set(outlierRunIndices);
    for (const stored of runs) {
      if (!outliers.has(stored.runIndex) || this.traceReason(batch, stored.runIndex)) continue;
      try {
        const run = isCompactSimulationRun(stored)
          ? this.regenerateVerified(batch, stored)
          : stored;
        this.persistTrace(batch, run, 'outlier');
      } catch {
        // The failed batch remains recoverable, but an unverifiable trace is never persisted.
      }
    }
  }

  private persistTrace(
    batch: PersistedSimulationBatch,
    run: SimulationRunResult,
    requestedReason: TraceRetentionReason,
  ): void {
    const database = this.databases.get(batch.projectId);
    const existing = database
      .prepare(
        'SELECT retention_reason FROM simulation_run_traces WHERE batch_id = ? AND run_index = ?',
      )
      .get(batch.id, run.runIndex) as { retention_reason: TraceRetentionReason } | undefined;
    const retentionReason = preferredTraceReason(existing?.retention_reason, requestedReason);
    const now = new Date().toISOString();
    database
      .prepare(
        `INSERT INTO simulation_run_traces(
           id, batch_id, run_index, retention_reason, data_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(batch_id, run_index) DO UPDATE SET
           retention_reason = excluded.retention_reason,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        randomUUID(),
        batch.id,
        run.runIndex,
        retentionReason,
        json(traceEnvelope(run, retentionReason)),
        now,
        now,
      );
  }

  private regenerateVerified(
    batch: PersistedSimulationBatch,
    stored: StoredSimulationRun,
  ): SimulationRunResult {
    if (stableHash(batch.snapshot) !== batch.snapshotHash) {
      throw new ConflictException({
        code: 'TRACE_REGENERATION_UNSAFE',
        message:
          'Trace tidak diregenerasi karena snapshot hash tidak cocok dengan batch tersimpan.',
      });
    }
    const replayed = runDiscreteEventSimulation(batch.snapshot, {
      runIndex: stored.runIndex,
      seed: stored.seed,
    });
    if (replayed.manifestHash !== stored.manifestHash) {
      throw new ConflictException({
        code: 'TRACE_REGENERATION_MISMATCH',
        message: 'Trace hasil replay tidak cocok dengan manifest hash run tersimpan.',
      });
    }
    return replayed;
  }

  private traceRetentionByRun(
    batch: PersistedSimulationBatch,
    runs: StoredSimulationRun[],
  ): Map<number, TraceRetentionReason | 'legacy_full'> {
    const rows = this.databases
      .get(batch.projectId)
      .prepare(
        `SELECT run_index, retention_reason FROM simulation_run_traces
         WHERE batch_id = ? ORDER BY run_index`,
      )
      .all(batch.id) as unknown as Array<{
      run_index: number;
      retention_reason: TraceRetentionReason;
    }>;
    const result = new Map<number, TraceRetentionReason | 'legacy_full'>(
      rows.map((row) => [Number(row.run_index), row.retention_reason]),
    );
    for (const run of runs) {
      if (!isCompactSimulationRun(run) && !result.has(run.runIndex)) {
        result.set(run.runIndex, 'legacy_full');
      }
    }
    return result;
  }

  private traceReason(
    batch: PersistedSimulationBatch,
    runIndex: number,
  ): TraceRetentionReason | null {
    const row = this.databases
      .get(batch.projectId)
      .prepare(
        'SELECT retention_reason FROM simulation_run_traces WHERE batch_id = ? AND run_index = ?',
      )
      .get(batch.id, runIndex) as { retention_reason: TraceRetentionReason } | undefined;
    return row?.retention_reason ?? null;
  }

  private getRecord(simulationId: string): PersistedSimulationBatch {
    const projectId = this.databases.locateProjectContaining('simulation_batches', simulationId);
    const batch = readJsonRow<PersistedSimulationBatch>(
      this.databases.get(projectId),
      'SELECT data_json FROM simulation_batches WHERE id = ?',
      simulationId,
    );
    if (!batch) {
      throw this.notFound('SIMULATION_NOT_FOUND', 'Simulation batch tidak ditemukan.');
    }
    return batch;
  }

  private updateBatch(
    current: PersistedSimulationBatch,
    patch: Partial<
      Pick<
        PersistedSimulationBatch,
        'status' | 'completedRuns' | 'aggregate' | 'completedAt' | 'failure' | 'cancelRequested'
      >
    >,
  ): PersistedSimulationBatch {
    const updated: PersistedSimulationBatch = { ...current, ...patch };
    const now = new Date().toISOString();
    this.databases
      .get(updated.projectId)
      .prepare(
        'UPDATE simulation_batches SET status = ?, data_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(updated.status, json(updated), now, updated.id);
    return updated;
  }

  private manifest(snapshot: SimulationSnapshot): SimulationManifestResponse {
    return {
      scenarioId: snapshot.scenario.id,
      scenarioVersion: snapshot.scenario.version,
      evidenceSnapshotVersion: snapshot.evidenceSnapshotVersion,
      documentHashes: [...snapshot.documentHashes],
      stakeholderModelVersion: snapshot.stakeholderModelVersion,
      compilerVersion: snapshot.compilerVersion,
      ruleSetVersion: snapshot.ruleSet.version,
      modelManifest: snapshot.modelManifest,
      promptManifest: snapshot.promptManifest ?? null,
      compilerManifests: structuredClone(snapshot.compilerManifests ?? []),
      embeddingManifest: snapshot.embeddingManifest,
      limitations: [...(snapshot.manifestLimitations ?? [])],
      applicationVersion: snapshot.applicationVersion,
      seedBase: snapshot.scenario.randomSeed,
      locale: snapshot.locale,
      timezone: snapshot.timezone,
      sourceComposition: snapshot.sourceComposition
        ? structuredClone(snapshot.sourceComposition)
        : undefined,
    };
  }

  private toResponse(batch: PersistedSimulationBatch): SimulationBatchResponse {
    return structuredClone({
      id: batch.id,
      projectId: batch.projectId,
      scenarioId: batch.scenarioId,
      scenarioVersion: batch.scenarioVersion,
      status: batch.status,
      runCount: batch.runCount,
      completedRuns: batch.completedRuns,
      cancelRequested: batch.cancelRequested,
      seedBase: batch.seedBase,
      jobId: batch.jobId,
      aggregate: batch.aggregate,
      manifest: batch.manifest,
      createdAt: batch.createdAt,
      completedAt: batch.completedAt,
    });
  }

  private notFound(code: string, message: string): NotFoundException {
    return new NotFoundException({ code, message });
  }
}

function isEdgeCaseCoverage(snapshot: SimulationSnapshot): boolean {
  return snapshot.scenario.parameters.some(
    ({ provenance }) => provenance.note?.includes('profile edge_case_coverage') === true,
  );
}

function preferredTraceReason(
  current: TraceRetentionReason | undefined,
  requested: TraceRetentionReason,
): TraceRetentionReason {
  const priority: Record<TraceRetentionReason, number> = {
    debug: 1,
    deterministic_sample: 2,
    outlier: 3,
  };
  return current && priority[current] >= priority[requested] ? current : requested;
}
