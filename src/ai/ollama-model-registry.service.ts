import { Injectable } from '@nestjs/common';
import { RuntimeConfigService } from '../config/runtime-config.service';

export interface OllamaModelManifest {
  provider: 'ollama';
  model: string;
  /** Exact SHA-256 digest reported by Ollama /api/tags. */
  version: string;
}

export type OllamaModelResolutionCode =
  | 'MODEL_NOT_CONFIGURED'
  | 'OLLAMA_UNAVAILABLE'
  | 'OLLAMA_TAGS_INVALID'
  | 'MODEL_NOT_INSTALLED'
  | 'MODEL_DIGEST_MISSING'
  | 'MODEL_DIGEST_MISMATCH'
  | 'MODEL_TAG_AMBIGUOUS';

export type OllamaModelResolution =
  | { status: 'ready'; manifest: OllamaModelManifest; code: null; reason: null }
  | {
      status: 'degraded';
      manifest: null;
      code: OllamaModelResolutionCode;
      reason: string;
    };

interface OllamaTag {
  names: string[];
  digest: string | null;
}

@Injectable()
export class OllamaModelRegistryService {
  constructor(private readonly config: RuntimeConfigService) {}

  async resolve(
    configuredModel: string | null,
    expectedDigest: string | null,
    timeoutMs = 1_500,
  ): Promise<OllamaModelResolution> {
    if (!configuredModel) {
      return degraded('MODEL_NOT_CONFIGURED', 'Model lokal belum dikonfigurasi.');
    }
    let response: Response;
    try {
      response = await fetch(`${this.config.ollamaUrl}/api/tags`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return degraded('OLLAMA_UNAVAILABLE', 'Runtime Ollama lokal tidak dapat dijangkau.');
    }
    if (!response.ok) {
      return degraded(
        'OLLAMA_UNAVAILABLE',
        `Runtime Ollama lokal merespons HTTP ${response.status}.`,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return degraded('OLLAMA_TAGS_INVALID', 'Daftar model Ollama bukan JSON yang valid.');
    }
    const tags = parseTags(payload);
    if (!tags) {
      return degraded('OLLAMA_TAGS_INVALID', 'Daftar model Ollama tidak memiliki struktur valid.');
    }
    const matches = tags.filter((tag) =>
      tag.names.some((name) => modelNameMatches(name, configuredModel)),
    );
    if (matches.length === 0) {
      return degraded(
        'MODEL_NOT_INSTALLED',
        `Model ${configuredModel} belum tersedia pada runtime Ollama lokal.`,
      );
    }
    const valid = matches.filter(
      (tag): tag is OllamaTag & { digest: string } => tag.digest !== null,
    );
    if (valid.length === 0) {
      return degraded(
        'MODEL_DIGEST_MISSING',
        `Model ${configuredModel} tidak memiliki digest SHA-256 tervalidasi dari /api/tags.`,
      );
    }
    const digests = new Set(valid.map((tag) => tag.digest));
    if (digests.size !== 1) {
      return degraded(
        'MODEL_TAG_AMBIGUOUS',
        `Tag ${configuredModel} menunjuk ke lebih dari satu digest; model ditolak agar reproducible.`,
      );
    }
    const digest = valid[0]!.digest;
    if (expectedDigest && digest !== expectedDigest) {
      return degraded(
        'MODEL_DIGEST_MISMATCH',
        `Digest model ${configuredModel} tidak cocok dengan checkpoint yang dikonfigurasi.`,
      );
    }
    const canonicalName = canonicalModelName(valid[0]!, configuredModel);
    return {
      status: 'ready',
      manifest: { provider: 'ollama', model: canonicalName, version: digest },
      code: null,
      reason: null,
    };
  }
}

function parseTags(value: unknown): OllamaTag[] | null {
  if (!value || typeof value !== 'object') return null;
  const models = (value as Record<string, unknown>).models;
  if (!Array.isArray(models)) return null;
  const output: OllamaTag[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const names = [record.name, record.model].filter(
      (candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0,
    );
    if (names.length === 0) continue;
    output.push({ names: [...new Set(names)], digest: normalizeDigest(record.digest) });
  }
  return output;
}

function normalizeDigest(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null;
}

function modelNameMatches(candidate: string, configured: string): boolean {
  return (
    candidate === configured || (!configured.includes(':') && candidate === `${configured}:latest`)
  );
}

function canonicalModelName(tag: OllamaTag, configured: string): string {
  return (
    tag.names.find((name) => name === configured) ??
    tag.names.find((name) => modelNameMatches(name, configured)) ??
    configured
  );
}

function degraded(code: OllamaModelResolutionCode, reason: string): OllamaModelResolution {
  return { status: 'degraded', manifest: null, code, reason };
}
