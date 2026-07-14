import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

export type RuntimeMode = 'development' | 'production' | 'test';

@Injectable()
export class RuntimeConfigService {
  readonly mode: RuntimeMode;
  readonly host = '127.0.0.1';
  readonly port: number;
  readonly dataDirectory: string;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly sessionToken: string;
  readonly maxFileBytes: number;
  readonly ollamaUrl: string;
  readonly ollamaModel: string | null;
  readonly ollamaModelDigest: string | null;
  readonly ollamaEmbeddingModel: string | null;
  readonly ollamaEmbeddingModelDigest: string | null;

  constructor() {
    this.mode = parseMode(process.env.NODE_ENV);
    const configuredHost = process.env.REGUSIM_HOST ?? this.host;
    if (configuredHost !== this.host) {
      throw new Error('REGUSIM_HOST harus 127.0.0.1; binding non-loopback ditolak.');
    }
    this.port = parseInteger(process.env.REGUSIM_PORT, 43_123, 1_024, 65_535, 'REGUSIM_PORT');
    this.dataDirectory = resolve(process.env.REGUSIM_DATA_DIR ?? './runtime-data');
    this.maxFileBytes = parseInteger(
      process.env.REGUSIM_MAX_FILE_BYTES,
      50 * 1024 * 1024,
      1,
      250 * 1024 * 1024,
      'REGUSIM_MAX_FILE_BYTES',
    );
    this.allowedOrigins = new Set(
      (
        process.env.REGUSIM_ALLOWED_ORIGINS ??
        'http://127.0.0.1:1420,http://localhost:1420,http://tauri.localhost,tauri://localhost'
      )
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    );
    this.sessionToken = this.resolveSessionToken();
    this.ollamaUrl = validateLoopbackUrl(
      process.env.REGUSIM_OLLAMA_URL ?? 'http://127.0.0.1:11434',
    );
    this.ollamaModel = process.env.REGUSIM_OLLAMA_MODEL?.trim() || null;
    this.ollamaModelDigest = parseOptionalDigest(
      process.env.REGUSIM_OLLAMA_MODEL_DIGEST,
      'REGUSIM_OLLAMA_MODEL_DIGEST',
    );
    this.ollamaEmbeddingModel = process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL?.trim() || null;
    this.ollamaEmbeddingModelDigest = parseOptionalDigest(
      process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST,
      'REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST',
    );
    if (this.ollamaModelDigest && !this.ollamaModel) {
      throw new Error('REGUSIM_OLLAMA_MODEL_DIGEST memerlukan REGUSIM_OLLAMA_MODEL.');
    }
    if (this.ollamaEmbeddingModelDigest && !this.ollamaEmbeddingModel) {
      throw new Error(
        'REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST memerlukan REGUSIM_OLLAMA_EMBEDDING_MODEL.',
      );
    }
  }

  private resolveSessionToken(): string {
    if (this.mode === 'production') {
      const token = process.env.REGUSIM_SESSION_TOKEN?.trim();
      if (!token || token.length < 32) {
        throw new Error(
          'Production memerlukan REGUSIM_SESSION_TOKEN acak minimal 32 karakter dari bootstrap Tauri.',
        );
      }
      return token;
    }
    const developmentToken = process.env.REGUSIM_LOCAL_TOKEN?.trim();
    if (developmentToken && developmentToken.length >= 16) {
      return developmentToken;
    }
    if (this.mode === 'test') {
      return `test-only-${randomBytes(24).toString('hex')}`;
    }
    throw new Error(
      'Development memerlukan REGUSIM_LOCAL_TOKEN minimal 16 karakter. Jangan gunakan token ini di production.',
    );
  }
}

function parseOptionalDigest(raw: string | undefined, name: string): string | null {
  if (!raw?.trim()) return null;
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`${name} harus berupa digest SHA-256 64 karakter hex.`);
  }
  return normalized;
}

function parseMode(value: string | undefined): RuntimeMode {
  if (value === 'production' || value === 'test') {
    return value;
  }
  return 'development';
}

function parseInteger(
  raw: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} harus berupa integer antara ${minimum} dan ${maximum}.`);
  }
  return parsed;
}

function validateLoopbackUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')) {
    throw new Error('REGUSIM_OLLAMA_URL harus berupa URL HTTP loopback.');
  }
  return url.toString().replace(/\/$/, '');
}
