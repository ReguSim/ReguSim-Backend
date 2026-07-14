import { defineConfig } from 'vitest/config';
import ts from 'typescript';

export default defineConfig({
  plugins: [
    {
      name: 'regusim-typescript-decorator-metadata',
      enforce: 'pre',
      transform(source, id) {
        const filename = id.split('?')[0] ?? id;
        if (!filename.endsWith('.ts') || filename.endsWith('.d.ts')) return null;
        const result = ts.transpileModule(source, {
          fileName: filename,
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            experimentalDecorators: true,
            emitDecoratorMetadata: true,
            sourceMap: true,
          },
        });
        return { code: result.outputText, map: result.sourceMapText ?? null };
      },
    },
  ],
  test: {
    environment: 'node',
    globals: true,
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html'],
      exclude: ['src/main.ts', 'src/**/*.module.ts'],
    },
  },
});
