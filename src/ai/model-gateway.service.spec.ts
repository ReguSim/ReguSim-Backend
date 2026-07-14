import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { ModelGatewayService } from './model-gateway.service';

const DIGEST = 'c'.repeat(64);
const prompt = {
  id: 'fixture-extraction',
  version: '1.2.3',
  system: 'system',
  template: '{{TEXT}}',
};

describe('ModelGatewayService manifest validation', () => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    model: process.env.REGUSIM_OLLAMA_MODEL,
    digest: process.env.REGUSIM_OLLAMA_MODEL_DIGEST,
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_OLLAMA_MODEL = 'qwen3:8b';
    process.env.REGUSIM_OLLAMA_MODEL_DIGEST = DIGEST;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_OLLAMA_MODEL', previous.model);
    restore('REGUSIM_OLLAMA_MODEL_DIGEST', previous.digest);
  });

  it('uses the validated tag digest and never the generation created_at as version', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ models: [{ name: 'qwen3:8b', digest: DIGEST }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            response: JSON.stringify({ answer: 'terstruktur' }),
            model: 'qwen3:8b',
            created_at: '2099-01-01T00:00:00Z',
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const gateway = new ModelGatewayService(new RuntimeConfigService());

    const generated = await gateway.generateStructured(
      prompt,
      'input',
      z.object({ answer: z.string() }).strict(),
    );

    expect(generated).toMatchObject({
      manifest: { provider: 'ollama', model: 'qwen3:8b', version: DIGEST },
      prompt: { id: 'fixture-extraction', version: '1.2.3' },
    });
    expect(generated?.manifest.version).not.toBe('2099-01-01T00:00:00Z');
  });

  it('returns the deterministic fallback boundary without calling generate on digest mismatch', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:8b', digest: 'd'.repeat(64) }] }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const gateway = new ModelGatewayService(new RuntimeConfigService());

    await expect(
      gateway.generateStructured(prompt, 'input', z.object({ answer: z.string() }).strict()),
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
