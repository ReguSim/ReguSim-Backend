import type { SimulationRunResult, SimulationSnapshot } from '../domain/model';

export interface SimulationWorkerInput {
  snapshot: SimulationSnapshot;
  runCount: number;
  seedBase: number;
}

export type SimulationWorkerOutput =
  | { type: 'run'; run: SimulationRunResult }
  | { type: 'done'; cancelled: boolean }
  | { type: 'error'; message: string };

export type SimulationWorkerCommand = { type: 'continue' } | { type: 'cancel' };

export function isWorkerOutput(value: unknown): value is SimulationWorkerOutput {
  if (!value || typeof value !== 'object' || !('type' in value)) {
    return false;
  }
  const type = value.type;
  return type === 'run' || type === 'done' || type === 'error';
}

export function isWorkerCommand(value: unknown): value is SimulationWorkerCommand {
  if (!value || typeof value !== 'object' || !('type' in value)) {
    return false;
  }
  const type = value.type;
  return type === 'continue' || type === 'cancel';
}
