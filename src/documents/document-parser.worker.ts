import { parentPort, workerData } from 'node:worker_threads';
import { DocumentParserService, type ParsedDocument } from './document-parser.service';
import type { DocumentKind } from '../domain/model';

interface ParserWorkerInput {
  kind: DocumentKind;
  sourcePath: string;
}

const port = (() => {
  if (!parentPort) throw new Error('Worker parser hanya dapat dijalankan melalui Worker Thread.');
  return parentPort;
})();

const input = workerData as ParserWorkerInput;
const parser = new DocumentParserService();

void parser
  .parseFileInline(input.kind, input.sourcePath)
  .then((parsed: ParsedDocument) => {
    port.postMessage({ type: 'completed', parsed });
  })
  .catch((error: unknown) => {
    port.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'Worker parser gagal.',
    });
    process.exitCode = 1;
  });
