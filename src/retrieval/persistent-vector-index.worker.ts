import { parentPort, workerData } from 'node:worker_threads';
import { rebuildPersistentIndexFile } from './persistent-vector-index.service';

interface RebuildWorkerInput {
  path: string;
  dimension: number;
}

const port = (() => {
  if (!parentPort) throw new Error('Worker rebuild hanya dapat dijalankan melalui Worker Thread.');
  return parentPort;
})();

const input = workerData as RebuildWorkerInput;

try {
  rebuildPersistentIndexFile(input.path, input.dimension);
  port.postMessage({ type: 'completed' });
} catch (error) {
  port.postMessage({
    type: 'error',
    message: error instanceof Error ? error.message : 'Worker rebuild index gagal.',
  });
  process.exitCode = 1;
}
