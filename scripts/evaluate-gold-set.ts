import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  evaluateGoldSet,
  expectedGoldSetSchema,
  observedEvaluationSchema,
} from '../src/evaluation/gold-set-evaluator';

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Evaluation failed.'}\n`);
  process.exitCode = 1;
});

async function main(): Promise<void> {
  const [expectedPath, observedPath, outputPath] = process.argv.slice(2);
  if (!expectedPath || !observedPath) {
    process.stderr.write(
      'Usage: pnpm evaluate:gold-set -- <expected.json> <observed.json> [report.json]\n',
    );
    process.exitCode = 2;
    return;
  }
  await run(expectedPath, observedPath, outputPath);
}

async function run(
  expectedPath: string,
  observedPath: string,
  outputPath: string | undefined,
): Promise<void> {
  const expected = expectedGoldSetSchema.parse(await readJson(expectedPath));
  const observed = observedEvaluationSchema.parse(await readJson(observedPath));
  const report = evaluateGoldSet(expected, observed);
  const rendered = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) {
    const target = resolve(outputPath);
    await writeFile(target, rendered, { encoding: 'utf8', flag: 'wx' });
    process.stdout.write(`Evaluation report written to ${target}\n`);
    return;
  }
  process.stdout.write(rendered);
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(path), 'utf8')) as unknown;
}
