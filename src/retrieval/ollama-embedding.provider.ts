import { Injectable, Optional } from '@nestjs/common';
import { OllamaModelRegistryService } from '../ai/ollama-model-registry.service';
import { RuntimeConfigService } from '../config/runtime-config.service';
import {
  type EmbeddingManifest,
  type EmbeddingProvider,
  EmbeddingProviderError,
} from './embedding-provider';

const EMBEDDING_TIMEOUT_MS = 30_000;

@Injectable()
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private readonly registry: OllamaModelRegistryService;
  private validatedManifest: EmbeddingManifest | null = null;

  constructor(
    private readonly config: RuntimeConfigService,
    @Optional() registry?: OllamaModelRegistryService,
  ) {
    this.registry = registry ?? new OllamaModelRegistryService(config);
  }

  isConfigured(): boolean {
    return this.config.ollamaEmbeddingModel !== null;
  }

  manifest(): EmbeddingManifest | null {
    return this.validatedManifest ? structuredClone(this.validatedManifest) : null;
  }

  async resolveManifest(): Promise<EmbeddingManifest | null> {
    const model = this.config.ollamaEmbeddingModel;
    if (!model) {
      this.validatedManifest = null;
      return null;
    }
    const resolution = await this.registry.resolve(model, this.config.ollamaEmbeddingModelDigest);
    if (resolution.status !== 'ready') {
      this.validatedManifest = null;
      throw new EmbeddingProviderError(
        resolution.code === 'OLLAMA_UNAVAILABLE'
          ? 'EMBEDDING_RUNTIME_UNAVAILABLE'
          : resolution.code === 'MODEL_DIGEST_MISMATCH'
            ? 'EMBEDDING_MANIFEST_MISMATCH'
            : 'EMBEDDING_MANIFEST_UNVERIFIED',
        resolution.reason,
      );
    }
    this.validatedManifest = structuredClone(resolution.manifest);
    return this.manifest();
  }

  async embed(inputs: string[], expectedManifest?: EmbeddingManifest): Promise<number[][]> {
    if (inputs.length === 0) {
      return [];
    }
    const manifest = await this.resolveManifest();
    if (!manifest) {
      throw new EmbeddingProviderError(
        'EMBEDDING_NOT_CONFIGURED',
        'Model embedding lokal belum dikonfigurasi.',
      );
    }
    if (expectedManifest && !sameManifest(manifest, expectedManifest)) {
      throw new EmbeddingProviderError(
        'EMBEDDING_MANIFEST_MISMATCH',
        'Digest model embedding berubah sejak index dipilih; operasi ditolak agar reproducible.',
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

function sameManifest(left: EmbeddingManifest, right: EmbeddingManifest): boolean {
  return (
    left.provider === right.provider && left.model === right.model && left.version === right.version
  );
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
