import { readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join, relative } from 'node:path';

describe('simulation architecture boundary', () => {
  it('has no production dependency on an LLM or model adapter', () => {
    const simulationDirectory = join(process.cwd(), 'src', 'simulation');
    const productionFiles = walk(simulationDirectory).filter(
      (file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'),
    );
    const violations: string[] = [];

    for (const file of productionFiles) {
      const source = readFileSync(file, 'utf8');
      for (const imported of importSpecifiers(source)) {
        if (isModelAdapterImport(imported)) {
          violations.push(`${relative(process.cwd(), file)} -> ${imported}`);
        }
      }
    }

    expect(productionFiles.length).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });
});

function walk(directory: string): string[] {
  const entries: Dirent[] = readdirSync(directory, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) {
        specifiers.push(match[1]);
      }
    }
  }
  return specifiers;
}

function isModelAdapterImport(specifier: string): boolean {
  const normalized = specifier.replaceAll('\\', '/');
  return (
    /(^|\/)(ai|llm|inference|ollama|openai)(\/|$)/i.test(normalized) ||
    /model[-_.]?(adapter|registry|client|provider|runtime)/i.test(normalized)
  );
}
