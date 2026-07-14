export interface EmbeddingManifest {
  provider: string;
  model: string;
  version: string;
}

export interface EmbeddingProvider {
  isConfigured(): boolean;
  manifest(): EmbeddingManifest | null;
  embed(inputs: string[]): Promise<number[][]>;
}

export type EmbeddingErrorCode =
  'EMBEDDING_NOT_CONFIGURED' | 'EMBEDDING_RUNTIME_UNAVAILABLE' | 'EMBEDDING_RESPONSE_INVALID';

export class EmbeddingProviderError extends Error {
  constructor(
    readonly code: EmbeddingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EmbeddingProviderError';
  }
}

export const EMBEDDING_PROVIDER = Symbol('REGUSIM_EMBEDDING_PROVIDER');
