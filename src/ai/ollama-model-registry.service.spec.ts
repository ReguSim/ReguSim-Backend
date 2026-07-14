import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { OllamaModelRegistryService } from './ollama-model-registry.service';

const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

describe('OllamaModelRegistryService', () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = './runtime-data-test';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
  });

  it('resolves an exact manifest from name/model and digest', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ models: [{ name: 'qwen3:8b', model: 'qwen3:8b', digest: DIGEST }] }),
            { status: 200 },
          ),
        ),
    );
    const registry = new OllamaModelRegistryService(new RuntimeConfigService());

    await expect(registry.resolve('qwen3:8b', DIGEST)).resolves.toEqual({
      status: 'ready',
      manifest: { provider: 'ollama', model: 'qwen3:8b', version: DIGEST },
      code: null,
      reason: null,
    });
  });

  it('fails closed when the installed model has no valid digest', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }), { status: 200 }),
        ),
    );
    const registry = new OllamaModelRegistryService(new RuntimeConfigService());

    await expect(registry.resolve('qwen3:8b', null)).resolves.toMatchObject({
      status: 'degraded',
      manifest: null,
      code: 'MODEL_DIGEST_MISSING',
    });
  });

  it('fails closed when the installed digest differs from the configured checkpoint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ models: [{ model: 'qwen3:8b', digest: OTHER_DIGEST }] }), {
          status: 200,
        }),
      ),
    );
    const registry = new OllamaModelRegistryService(new RuntimeConfigService());

    await expect(registry.resolve('qwen3:8b', DIGEST)).resolves.toMatchObject({
      status: 'degraded',
      manifest: null,
      code: 'MODEL_DIGEST_MISMATCH',
    });
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
