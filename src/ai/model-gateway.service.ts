import { Injectable, Optional } from '@nestjs/common';
import { z, type ZodType } from 'zod';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { VersionedPrompt } from './prompts';
import {
  type OllamaModelManifest,
  OllamaModelRegistryService,
} from './ollama-model-registry.service';

interface OllamaGenerateResponse {
  response: string;
  model: string;
  created_at?: string;
}

export interface StructuredGeneration<T> {
  value: T;
  manifest: OllamaModelManifest;
  prompt: { id: string; version: string };
}

@Injectable()
export class ModelGatewayService {
  private readonly registry: OllamaModelRegistryService;

  constructor(
    private readonly config: RuntimeConfigService,
    @Optional() registry?: OllamaModelRegistryService,
  ) {
    this.registry = registry ?? new OllamaModelRegistryService(config);
  }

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
      const resolution = await this.registry.resolve(
        this.config.ollamaModel,
        this.config.ollamaModelDigest,
      );
      if (resolution.status !== 'ready') {
        return null;
      }
      const response = await fetch(`${this.config.ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: resolution.manifest.model,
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
      if (
        typeof raw.model !== 'string' ||
        !sameRequestedModel(raw.model, resolution.manifest.model)
      ) {
        return null;
      }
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
        manifest: resolution.manifest,
        prompt: { id: prompt.id, version: prompt.version },
      };
    } catch {
      return null;
    }
  }
}

function sameRequestedModel(actual: string, expected: string): boolean {
  return actual === expected || (!expected.includes(':') && actual === `${expected}:latest`);
}
