import { Controller, Get } from '@nestjs/common';
import { DatabaseSync } from 'node:sqlite';
import { API_CONTRACT_VERSION, envelope, type RuntimeResponse } from '../contracts/api-contract';
import { PublicRoute } from '../common/public-route';
import { RuntimeConfigService } from '../config/runtime-config.service';

@Controller()
export class SystemController {
  constructor(private readonly config: RuntimeConfigService) {}

  @Get('health')
  @PublicRoute()
  health(): { status: 'ok'; apiContractVersion: typeof API_CONTRACT_VERSION } {
    return { status: 'ok', apiContractVersion: API_CONTRACT_VERSION };
  }

  @Get('api-contract')
  @PublicRoute()
  apiContract() {
    return envelope({
      apiContractVersion: API_CONTRACT_VERSION,
      baseUrl: `http://127.0.0.1:${this.config.port}`,
      authenticationHeader: 'x-regusim-token',
      schemaArtifact: 'contracts/api-contract.v1.json',
    });
  }

  @Get('runtime')
  async runtime() {
    const sqliteVersion = sqliteVersionOfRuntime();
    const model = await this.probeModel();
    const response: RuntimeResponse = {
      status: model.status === 'ready' ? 'ready' : 'degraded',
      apiVersion: '0.1.0',
      apiContractVersion: API_CONTRACT_VERSION,
      mode: this.config.mode,
      database: { status: 'ready', engine: 'node:sqlite', sqliteVersion },
      model,
      security: { loopbackOnly: true, tokenRequired: true, telemetryEnabled: false },
    };
    return envelope(response);
  }

  private async probeModel(): Promise<RuntimeResponse['model']> {
    if (!this.config.ollamaModel) {
      return {
        status: 'degraded',
        provider: 'deterministic-fallback',
        model: null,
        reason: 'REGUSIM_OLLAMA_MODEL belum dikonfigurasi; explanation fallback tetap tersedia.',
      };
    }
    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/tags`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const availableModels = ollamaModelNames(await response.json());
      if (!hasConfiguredModel(availableModels, this.config.ollamaModel)) {
        return {
          status: 'degraded',
          provider: 'deterministic-fallback',
          model: this.config.ollamaModel,
          reason: `Model ${this.config.ollamaModel} belum tersedia pada runtime Ollama lokal.`,
        };
      }
      return {
        status: 'ready',
        provider: 'ollama',
        model: this.config.ollamaModel,
        reason: null,
      };
    } catch {
      return {
        status: 'degraded',
        provider: 'deterministic-fallback',
        model: this.config.ollamaModel,
        reason: 'Ollama tidak dapat dijangkau; extraction/narrative fallback digunakan.',
      };
    }
  }
}

function ollamaModelNames(value: unknown): string[] {
  if (!value || typeof value !== 'object') {
    return [];
  }
  const models = (value as Record<string, unknown>).models;
  if (!Array.isArray(models)) return [];
  return models.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const model = entry as Record<string, unknown>;
    const candidates = [
      model.name,
      model.model,
    ];
    return candidates.filter((candidate): candidate is string => typeof candidate === 'string');
  });
}

function hasConfiguredModel(available: string[], configured: string): boolean {
  return available.some(
    (candidate) =>
      candidate === configured || (!configured.includes(':') && candidate === `${configured}:latest`),
  );
}

function sqliteVersionOfRuntime(): string {
  const database = new DatabaseSync(':memory:');
  try {
    const row = database.prepare('SELECT sqlite_version() AS version').get() as { version: string };
    return row.version;
  } finally {
    database.close();
  }
}
