import { parentPort, workerData } from 'node:worker_threads';
import { runDiscreteEventSimulation } from '../simulation/engine';
import { deriveSeed } from '../simulation/seeded-random';
import {
  isWorkerCommand,
  type SimulationWorkerCommand,
  type SimulationWorkerInput,
  type SimulationWorkerOutput,
} from './simulation-worker.protocol';

const port = (() => {
  if (!parentPort) {
    throw new Error('Simulation worker hanya dapat dijalankan melalui Worker Thread.');
  }
  return parentPort;
})();

const input = workerData as SimulationWorkerInput;

async function execute(): Promise<void> {
  for (let runIndex = 0; runIndex < input.runCount; runIndex += 1) {
    const run = runDiscreteEventSimulation(input.snapshot, {
      runIndex,
      seed: deriveSeed(input.seedBase, runIndex),
    });
    post({ type: 'run', run });
    const command = await nextCommand();
    if (command.type === 'cancel') {
      post({ type: 'done', cancelled: true });
      return;
    }
  }
  post({ type: 'done', cancelled: false });
}

function nextCommand(): Promise<SimulationWorkerCommand> {
  return new Promise((resolve, reject) => {
    port.once('message', (message: unknown) => {
      if (!isWorkerCommand(message)) {
        reject(new Error('Simulation worker menerima command yang tidak valid.'));
        return;
      }
      resolve(message);
    });
  });
}

function post(message: SimulationWorkerOutput): void {
  port.postMessage(message);
}

void execute().catch((error: unknown) => {
  post({
    type: 'error',
    message: error instanceof Error ? error.message : 'Simulation worker gagal.',
  });
  process.exitCode = 1;
});
