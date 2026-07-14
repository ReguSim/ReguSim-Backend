import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { SystemController } from './system.controller';

describe('SystemController model readiness', () => {
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
    model: process.env.REGUSIM_OLLAMA_MODEL,
    modelDigest: process.env.REGUSIM_OLLAMA_MODEL_DIGEST,
    embeddingModel: process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL,
    embeddingDigest: process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST,
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_LOCAL_TOKEN = 'test-local-runtime-token';
    process.env.REGUSIM_OLLAMA_MODEL = 'qwen3:8b';
    process.env.REGUSIM_OLLAMA_MODEL_DIGEST = 'a'.repeat(64);
    process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL = 'nomic-embed-text:latest';
    process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST = 'b'.repeat(64);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
    restoreEnvironment('REGUSIM_OLLAMA_MODEL', previousEnvironment.model);
    restoreEnvironment('REGUSIM_OLLAMA_MODEL_DIGEST', previousEnvironment.modelDigest);
    restoreEnvironment('REGUSIM_OLLAMA_EMBEDDING_MODEL', previousEnvironment.embeddingModel);
    restoreEnvironment(
      'REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST',
      previousEnvironment.embeddingDigest,
    );
  });

  it('reports ready only when the configured model is installed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              models: [
                { name: 'qwen3:8b', digest: 'a'.repeat(64) },
                { name: 'nomic-embed-text:latest', digest: 'b'.repeat(64) },
              ],
            }),
            { status: 200 },
          ),
        ),
      ),
    );

    const response = await new SystemController(new RuntimeConfigService()).runtime();

    expect(response.data.model).toEqual({
      status: 'ready',
      provider: 'ollama',
      model: 'qwen3:8b',
      reason: null,
    });
    expect(response.data.models).toEqual({
      generation: {
        status: 'ready',
        provider: 'ollama',
        model: 'qwen3:8b',
        version: 'a'.repeat(64),
        reason: null,
      },
      embedding: {
        status: 'ready',
        provider: 'ollama',
        model: 'nomic-embed-text:latest',
        version: 'b'.repeat(64),
        reason: null,
      },
    });
    expect(response.data.status).toBe('ready');
  });

  it('degrades when Ollama is reachable but the configured model is absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              models: [
                { name: 'model-lain:latest', digest: 'c'.repeat(64) },
                { name: 'nomic-embed-text:latest', digest: 'b'.repeat(64) },
              ],
            }),
            { status: 200 },
          ),
        ),
      ),
    );

    const response = await new SystemController(new RuntimeConfigService()).runtime();

    expect(response.data.status).toBe('degraded');
    expect(response.data.model).toMatchObject({
      status: 'degraded',
      provider: 'deterministic-fallback',
      model: 'qwen3:8b',
    });
    expect(response.data.model.reason).toContain('belum tersedia');
  });
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
