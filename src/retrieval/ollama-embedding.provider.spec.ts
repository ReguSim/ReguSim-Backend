import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { OllamaEmbeddingProvider } from './ollama-embedding.provider';

describe('OllamaEmbeddingProvider', () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    embeddingModel: process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL,
    embeddingDigest: process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST,
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = './runtime-data-test';
    process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL = 'nomic-embed-text:fixture';
    process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST = 'a'.repeat(64);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
    restore('REGUSIM_OLLAMA_EMBEDDING_MODEL', previous.embeddingModel);
    restore('REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST', previous.embeddingDigest);
  });

  it('uses the official local /api/embed shape and preserves the exact model tag', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            models: [{ name: 'nomic-embed-text:fixture', digest: 'a'.repeat(64) }],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            embeddings: [
              [0.1, 0.2],
              [0.3, 0.4],
            ],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OllamaEmbeddingProvider(new RuntimeConfigService());

    await expect(provider.embed(['satu', 'dua'])).resolves.toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
    expect(provider.manifest()).toEqual({
      provider: 'ollama',
      model: 'nomic-embed-text:fixture',
      version: 'a'.repeat(64),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe('http://127.0.0.1:11434/api/embed');
    const body = (init as RequestInit).body;
    expect(typeof body).toBe('string');
    if (typeof body !== 'string') {
      throw new Error('Expected JSON request body.');
    }
    expect(JSON.parse(body)).toEqual({
      model: 'nomic-embed-text:fixture',
      input: ['satu', 'dua'],
    });
  });

  it('rejects malformed or dimension-inconsistent runtime responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              models: [{ name: 'nomic-embed-text:fixture', digest: 'a'.repeat(64) }],
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValue(
          new Response(JSON.stringify({ embeddings: [[0.1, 0.2], [0.3]] }), { status: 200 }),
        ),
    );
    const provider = new OllamaEmbeddingProvider(new RuntimeConfigService());

    await expect(provider.embed(['satu', 'dua'])).rejects.toMatchObject({
      code: 'EMBEDDING_RESPONSE_INVALID',
    });
  });

  it('does not expose or use a manifest when the registry digest is missing', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'nomic-embed-text:fixture' }] }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OllamaEmbeddingProvider(new RuntimeConfigService());

    expect(provider.manifest()).toBeNull();
    await expect(provider.embed(['teks'])).rejects.toMatchObject({
      code: 'EMBEDDING_MANIFEST_UNVERIFIED',
    });
    expect(provider.manifest()).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not call a runtime when an embedding model is not configured', async () => {
    delete process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL;
    delete process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OllamaEmbeddingProvider(new RuntimeConfigService());

    expect(provider.isConfigured()).toBe(false);
    await expect(provider.embed(['teks'])).rejects.toMatchObject({
      code: 'EMBEDDING_NOT_CONFIGURED',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
