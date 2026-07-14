import { Injectable } from '@nestjs/common';
import { RuntimeConfigService } from '../config/runtime-config.service';
import {
  type EmbeddingManifest,
  type EmbeddingProvider,
  EmbeddingProviderError,
} from './embedding-provider';

const EMBEDDING_TIMEOUT_MS = 30_000;

@Injectable()
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly config: RuntimeConfigService) {}

  isConfigured(): boolean {
    return this.config.ollamaEmbeddingModel !== null;
  }

  manifest(): EmbeddingManifest | null {
    const model = this.config.ollamaEmbeddingModel;
    return model ? { provider: 'ollama', model, version: model } : null;
  }

  async embed(inputs: string[]): Promise<number[][]> {
    if (inputs.length === 0) {
      return [];
    }
    const manifest = this.manifest();
    if (!manifest) {
      throw new EmbeddingProviderError(
        'EMBEDDING_NOT_CONFIGURED',
        'Model embedding lokal belum dikonfigurasi.',
      );
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), EMBEDDING_TIMEOUT_MS);
    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: manifest.model, input: inputs }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new EmbeddingProviderError(
          'EMBEDDING_RUNTIME_UNAVAILABLE',
          `Runtime embedding lokal merespons HTTP ${response.status}.`,
        );
      }
      const payload: unknown = await response.json();
      return parseEmbeddings(payload, inputs.length);
    } catch (error) {
      if (error instanceof EmbeddingProviderError) {
        throw error;
      }
      throw new EmbeddingProviderError(
        'EMBEDDING_RUNTIME_UNAVAILABLE',
        error instanceof Error && error.name === 'AbortError'
          ? 'Runtime embedding lokal melewati batas waktu.'
          : 'Runtime embedding lokal tidak dapat dihubungi.',
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}

function parseEmbeddings(payload: unknown, expectedCount: number): number[][] {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('embeddings' in payload) ||
    !Array.isArray(payload.embeddings) ||
    payload.embeddings.length !== expectedCount
  ) {
    throw invalidResponse();
  }
  let dimension: number | null = null;
  const embeddings: number[][] = [];
  for (const vector of payload.embeddings) {
    if (!Array.isArray(vector) || vector.length === 0 || !vector.every(isFiniteNumber)) {
      throw invalidResponse();
    }
    if (dimension !== null && dimension !== vector.length) {
      throw invalidResponse();
    }
    dimension = vector.length;
    embeddings.push(vector);
  }
  return embeddings;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function invalidResponse(): EmbeddingProviderError {
  return new EmbeddingProviderError(
    'EMBEDDING_RESPONSE_INVALID',
    'Runtime embedding lokal mengembalikan vector yang tidak valid.',
  );
}
