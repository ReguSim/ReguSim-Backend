import { Injectable } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { SimulationRunResult, SimulationSnapshot } from '../domain/model';
import { runDiscreteEventSimulation } from '../simulation/engine';
import { deriveSeed } from '../simulation/seeded-random';
import {
  isWorkerOutput,
  type SimulationWorkerCommand,
  type SimulationWorkerInput,
} from './simulation-worker.protocol';

export interface SimulationExecutionCallbacks {
  shouldCancel: () => boolean;
  onRun: (run: SimulationRunResult) => Promise<void> | void;
}

export interface SimulationExecutionResult {
  cancelled: boolean;
}

@Injectable()
export class SimulationBatchExecutor {
  async execute(
    snapshot: SimulationSnapshot,
    runCount: number,
    seedBase: number,
    callbacks: SimulationExecutionCallbacks,
  ): Promise<SimulationExecutionResult> {
    if (callbacks.shouldCancel()) {
      return { cancelled: true };
    }
    const workerPath = join(__dirname, 'simulation-batch.worker.js');
    if (process.env.NODE_ENV !== 'test' && existsSync(workerPath)) {
      return this.executeInWorker(workerPath, snapshot, runCount, seedBase, callbacks);
    }
    return this.executeInline(snapshot, runCount, seedBase, callbacks);
  }

  private async executeInline(
    snapshot: SimulationSnapshot,
    runCount: number,
    seedBase: number,
    callbacks: SimulationExecutionCallbacks,
  ): Promise<SimulationExecutionResult> {
    for (let runIndex = 0; runIndex < runCount; runIndex += 1) {
      if (callbacks.shouldCancel()) {
        return { cancelled: true };
      }
      const run = runDiscreteEventSimulation(snapshot, {
        runIndex,
        seed: deriveSeed(seedBase, runIndex),
      });
      await callbacks.onRun(run);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return { cancelled: false };
  }

  private executeInWorker(
    workerPath: string,
    snapshot: SimulationSnapshot,
    runCount: number,
    seedBase: number,
    callbacks: SimulationExecutionCallbacks,
  ): Promise<SimulationExecutionResult> {
    const input: SimulationWorkerInput = { snapshot, runCount, seedBase };
    const worker = new Worker(workerPath, { workerData: input });
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        void worker.terminate();
        reject(error);
      };
      const handleMessage = async (message: unknown): Promise<void> => {
        if (settled) {
          return;
        }
        if (!isWorkerOutput(message)) {
          fail(new Error('Simulation worker mengirim response yang tidak valid.'));
          return;
        }
        if (message.type === 'error') {
          fail(new Error(message.message));
          return;
        }
        if (message.type === 'done') {
          settled = true;
          resolve({ cancelled: message.cancelled });
          return;
        }
        try {
          await callbacks.onRun(message.run);
          const allRunsCompleted = message.run.runIndex + 1 >= runCount;
          const command: SimulationWorkerCommand =
            !allRunsCompleted && callbacks.shouldCancel()
              ? { type: 'cancel' }
              : { type: 'continue' };
          worker.postMessage(command);
        } catch (error) {
          fail(error instanceof Error ? error : new Error('Gagal menyimpan simulation run.'));
        }
      };
      worker.on('message', (message: unknown) => {
        void handleMessage(message);
      });
      worker.on('error', fail);
      worker.on('exit', (code) => {
        if (!settled) {
          fail(new Error(`Simulation worker berhenti sebelum selesai (exit ${code}).`));
        }
      });
    });
  }
}
