import { Injectable } from '@nestjs/common';
import { z, type ZodType } from 'zod';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { VersionedPrompt } from './prompts';

interface OllamaGenerateResponse {
  response: string;
  model: string;
  created_at: string;
}

export interface StructuredGeneration<T> {
  value: T;
  manifest: { provider: 'ollama'; model: string; version: string };
  prompt: { id: string; version: string };
}

@Injectable()
export class ModelGatewayService {
  constructor(private readonly config: RuntimeConfigService) {}

  get configured(): boolean {
    return this.config.ollamaModel !== null;
  }

  async generateStructured<T>(
    prompt: VersionedPrompt,
    renderedPrompt: string,
    schema: ZodType<T>,
    seed = 1,
  ): Promise<StructuredGeneration<T> | null> {
    if (!this.config.ollamaModel) {
      return null;
    }
    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.config.ollamaModel,
          system: prompt.system,
          prompt: renderedPrompt,
          stream: false,
          format: z.toJSONSchema(schema),
          options: { temperature: 0, seed, num_predict: 2_048 },
          keep_alive: '5m',
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        return null;
      }
      const raw = (await response.json()) as OllamaGenerateResponse;
      if (typeof raw.response !== 'string' || raw.response.length > 2_000_000) {
        return null;
      }
      const parsedJson = JSON.parse(raw.response) as unknown;
      const parsed = schema.safeParse(parsedJson);
      if (!parsed.success) {
        return null;
      }
      return {
        value: parsed.data,
        manifest: {
          provider: 'ollama',
          model: raw.model || this.config.ollamaModel,
          version: raw.created_at || 'local-runtime',
        },
        prompt: { id: prompt.id, version: prompt.version },
      };
    } catch {
      return null;
    }
  }
}
