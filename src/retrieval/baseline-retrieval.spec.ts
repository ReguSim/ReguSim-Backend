import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RuntimeConfigService } from '../config/runtime-config.service';
import { AuditService } from '../persistence/audit.service';
import { ContextPackRegistryService } from '../persistence/context-pack-registry.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { ProjectsService } from '../projects/projects.service';
import type { EmbeddingManifest, EmbeddingProvider } from './embedding-provider';
import { ExactVectorIndex } from './exact-vector-index';
import {
  contextPackVectorNamespace,
  PersistentVectorIndexService,
} from './persistent-vector-index.service';
import { RetrievalService } from './retrieval.service';

describe('baseline retrieval', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let contextPacks: ContextPackRegistryService;
  let persistent: PersistentVectorIndexService;

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-baseline-retrieval-'));
    const config = { mode: 'test', dataDirectory } as RuntimeConfigService;
    databases = new DatabaseManagerService(config);
    contextPacks = new ContextPackRegistryService(config);
    persistent = new PersistentVectorIndexService(config);
  });

  afterEach(() => {
    persistent.onModuleDestroy();
    contextPacks.onModuleDestroy();
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
  });

  it('retrieves pinned baseline evidence before the user uploads any document', async () => {
    const audit = new AuditService(databases);
    const projects = new ProjectsService(
      databases,
      audit,
      new EvidenceStateService(databases),
      contextPacks,
    );
    const project = projects.create({
      name: 'Project tanpa upload lama',
      description: 'Baseline harus langsung tersedia.',
      policyQuestion: 'Apa batas baseline starter?',
      classification: 'public',
      retentionDays: null,
    });
    const provider = new BaselineEmbeddingProvider();
    const retrieval = new RetrievalService(
      databases,
      projects,
      new ExactVectorIndex(databases, persistent),
      provider,
      persistent,
      contextPacks,
    );

    const lexical = await retrieval.search(project.id, {
      text: 'baseline starter',
      semantic: false,
    });
    expect(lexical.evidenceIds).toContain('baseline-evidence:1.0.1:1');
    expect(lexical.results[0]).toMatchObject({
      origin: 'baseline',
      baselineEvidence: {
        packId: project.baselineBinding!.packId,
        version: project.baselineBinding!.version,
        templateOnly: true,
      },
    });

    const indexed = await retrieval.indexProject(project.id);
    expect(indexed).toMatchObject({ status: 'completed', indexed: 3, skippedUnchanged: 0 });
    expect(
      databases
        .get(project.id)
        .prepare("SELECT COUNT(*) AS count FROM artifacts WHERE kind = 'passage_embedding'")
        .get(),
    ).toMatchObject({ count: 0 });
    const binding = project.baselineBinding!;
    expect(
      persistent.stats(
        contextPackVectorNamespace(binding.packId, binding.version, binding.snapshotHash),
        provider.manifest(),
      ),
    ).toMatchObject({ vectorCount: 3, status: 'ready', dimension: 3 });

    const semantic = await retrieval.search(project.id, {
      text: 'vektoristime',
      semantic: true,
    });
    expect(semantic.results[0]).toMatchObject({
      origin: 'baseline',
      matchedBy: ['semantic'],
      scores: { semanticRank: 1, cosine: 1 },
    });
  });
});

class BaselineEmbeddingProvider implements EmbeddingProvider {
  private readonly exactManifest: EmbeddingManifest = {
    provider: 'fixture',
    model: 'baseline-fixture',
    version: 'c'.repeat(64),
  };

  isConfigured(): boolean {
    return true;
  }

  manifest(): EmbeddingManifest {
    return structuredClone(this.exactManifest);
  }

  resolveManifest(): Promise<EmbeddingManifest> {
    return Promise.resolve(this.manifest());
  }

  embed(inputs: string[]): Promise<number[][]> {
    return Promise.resolve(
      inputs.map((input) =>
        input.toLocaleLowerCase('id-ID').includes('baseline') || input === 'vektoristime'
          ? [1, 0, 0]
          : [0, 1, 0],
      ),
    );
  }
}
