import { Controller, Get, Optional } from '@nestjs/common';
import { DatabaseSync } from 'node:sqlite';
import {
  API_CONTRACT_VERSION,
  envelope,
  type RuntimeModelReadiness,
  type RuntimeResponse,
} from '../contracts/api-contract';
import { PublicRoute } from '../common/public-route';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { OllamaModelRegistryService } from '../ai/ollama-model-registry.service';

@Controller()
export class SystemController {
  private readonly registry: OllamaModelRegistryService;

  constructor(
    private readonly config: RuntimeConfigService,
    @Optional() registry?: OllamaModelRegistryService,
  ) {
    this.registry = registry ?? new OllamaModelRegistryService(config);
  }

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
    const [generation, embedding] = await Promise.all([
      this.probeModel(
        this.config.ollamaModel,
        this.config.ollamaModelDigest,
        'generation/explanation',
      ),
      this.probeModel(
        this.config.ollamaEmbeddingModel,
        this.config.ollamaEmbeddingModelDigest,
        'embedding/semantic retrieval',
      ),
    ]);
    const model: RuntimeResponse['model'] = {
      status: generation.status,
      provider: generation.provider,
      model: generation.model,
      reason: generation.reason,
    };
    const response: RuntimeResponse = {
      status: generation.status === 'ready' && embedding.status === 'ready' ? 'ready' : 'degraded',
      apiVersion: '0.1.0',
      apiContractVersion: API_CONTRACT_VERSION,
      mode: this.config.mode,
      database: { status: 'ready', engine: 'node:sqlite', sqliteVersion },
      model,
      models: { generation, embedding },
      security: { loopbackOnly: true, tokenRequired: true, telemetryEnabled: false },
    };
    return envelope(response);
  }

  private async probeModel(
    configuredModel: string | null,
    configuredDigest: string | null,
    purpose: string,
  ): Promise<RuntimeModelReadiness> {
    if (!configuredModel) {
      return {
        status: 'degraded',
        provider: 'deterministic-fallback',
        model: null,
        version: null,
        reason: `Model ${purpose} belum dikonfigurasi; jalur terkait berjalan degraded.`,
      };
    }
    const resolution = await this.registry.resolve(configuredModel, configuredDigest);
    if (resolution.status === 'ready') {
      return {
        status: 'ready',
        provider: 'ollama',
        model: resolution.manifest.model,
        version: resolution.manifest.version,
        reason: null,
      };
    }
    return {
      status: 'degraded',
      provider: 'deterministic-fallback',
      model: configuredModel,
      version: null,
      reason: `${purpose}: ${resolution.reason}`,
    };
  }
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
