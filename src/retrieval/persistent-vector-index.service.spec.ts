import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeConfigService } from '../config/runtime-config.service';
import type { EmbeddingManifest } from './embedding-provider';
import {
  IVF_FLAT_ALGORITHM,
  PersistentVectorIndexService,
  contextPackVectorNamespace,
  projectVectorNamespace,
} from './persistent-vector-index.service';

const manifest: EmbeddingManifest = {
  provider: 'ollama',
  model: 'qwen3-embedding:4b',
  version: 'a'.repeat(64),
};

describe('PersistentVectorIndexService', () => {
  const roots: string[] = [];
  const services: PersistentVectorIndexService[] = [];

  afterEach(() => {
    for (const service of services.splice(0)) service.onModuleDestroy();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('persists Float32 BLOB vectors in a namespace/model/dimension-specific IVF-flat index', () => {
    const { service } = fixture();
    const namespace = projectVectorNamespace('11111111-1111-4111-8111-111111111111');
    service.upsert(namespace, manifest, records());
    const rebuilt = service.rebuild(namespace, manifest);

    expect(rebuilt).toMatchObject({
      namespace,
      dimension: 2,
      algorithm: IVF_FLAT_ALGORITHM,
      vectorCount: 16,
      clusterCount: 4,
      generation: 1,
      status: 'ready',
    });
    const database = new DatabaseSync(rebuilt!.path, { open: true, readOnly: true });
    const row = database.prepare('SELECT vector, metadata_json FROM vectors LIMIT 1').get() as {
      vector: Uint8Array;
      metadata_json: string;
    };
    expect(row.vector).toBeInstanceOf(Uint8Array);
    expect(row.vector.byteLength).toBe(2 * Float32Array.BYTES_PER_ELEMENT);
    expect(JSON.parse(row.metadata_json)).not.toHaveProperty('vector');
    database.close();
  });

  it('reopens the persistent index and exact-reranks only eligible IVF candidates', () => {
    const { service, root } = fixture();
    const namespace = projectVectorNamespace('22222222-2222-4222-8222-222222222222');
    service.upsert(namespace, manifest, records());
    service.rebuild(namespace, manifest);
    service.onModuleDestroy();
    services.splice(services.indexOf(service), 1);

    const reopened = makeService(root);
    services.push(reopened);
    const allowed = new Set(['east-00', 'north-00']);
    const result = reopened.search(namespace, manifest, [1, 0], {
      limit: 5,
      minimumCosine: -1,
      allowedPassageIds: allowed,
      probeCount: 4,
    });

    expect(result).not.toBeNull();
    expect(result!.candidateCount).toBe(2);
    expect(result!.matches.map((match) => match.passageId)).toEqual(['east-00', 'north-00']);
    expect(result!.matches[0]!.cosine).toBeCloseTo(1, 5);
    expect(result!.generation).toBe(1);
  });

  it('supports incremental upsert, text-hash coverage, removal, and deterministic rebuild', () => {
    const { service } = fixture();
    const namespace = projectVectorNamespace('33333333-3333-4333-8333-333333333333');
    const initial = records().slice(0, 8);
    service.upsert(namespace, manifest, initial);
    const first = service.rebuild(namespace, manifest)!;
    service.upsert(namespace, manifest, records().slice(8));

    const hashes = new Map(records().map((record) => [record.passageId, record.textSha256]));
    expect(service.unchangedPassageIds(namespace, manifest, hashes).size).toBe(16);
    expect(
      service.coverageForPassages(namespace, [...hashes.keys()], manifest, hashes),
    ).toMatchObject({ complete: true, missingPassageIds: [] });
    const second = service.rebuild(namespace, manifest)!;
    const third = service.rebuild(namespace, manifest)!;
    expect(second.vectorCount).toBe(16);
    expect(second.clusterCount).toBe(4);
    expect(third.clusterCount).toBe(second.clusterCount);
    expect(third.generation).toBe(second.generation + 1);
    expect(first.generation).toBe(1);

    expect(service.remove(namespace, manifest, ['east-00'])).toBe(1);
    expect(service.stats(namespace, manifest)).toMatchObject({ vectorCount: 15, status: 'dirty' });
  });

  it('offers the same durable rebuild contract through the background-worker API', async () => {
    const { service } = fixture();
    const namespace = projectVectorNamespace('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    service.upsert(namespace, manifest, records());

    const rebuilt = await service.rebuildInWorker(namespace, manifest);

    expect(rebuilt).toMatchObject({
      vectorCount: 16,
      clusterCount: 4,
      generation: 1,
      status: 'ready',
    });
  });

  it('isolates project and immutable context-pack namespaces', () => {
    const { service } = fixture();
    const project = projectVectorNamespace('44444444-4444-4444-8444-444444444444');
    const pack = contextPackVectorNamespace('regulatory-core', '2026.07', 'b'.repeat(64));
    service.upsert(project, manifest, [records()[0]!]);
    service.rebuild(project, manifest);
    service.upsert(pack, manifest, [records()[1]!]);
    service.rebuild(pack, manifest);

    expect(service.stats(project, manifest)!.path).not.toBe(service.stats(pack, manifest)!.path);
    expect(
      service.search(project, manifest, [1, 0], { limit: 5, minimumCosine: -1 })!.matches,
    ).toHaveLength(1);
    expect(
      service.search(pack, manifest, [1, 0], { limit: 5, minimumCosine: -1 })!.matches,
    ).toHaveLength(1);
  });

  function fixture(): { service: PersistentVectorIndexService; root: string } {
    const root = mkdtempSync(join(tmpdir(), 'regusim-vector-index-'));
    roots.push(root);
    const service = makeService(root);
    services.push(service);
    return { service, root };
  }
});

function makeService(dataDirectory: string): PersistentVectorIndexService {
  return new PersistentVectorIndexService({ dataDirectory } as RuntimeConfigService);
}

function records() {
  const groups = [
    ['east', [1, 0]],
    ['north', [0, 1]],
    ['west', [-1, 0]],
    ['south', [0, -1]],
  ] as const;
  return groups.flatMap(([name, vector]) =>
    Array.from({ length: 4 }, (_, index) => {
      const passageId = `${name}-${String(index).padStart(2, '0')}`;
      return {
        passageId,
        documentId: `document-${name}`,
        textSha256: createHash('sha256').update(passageId).digest('hex'),
        vector: [...vector],
        metadata: { origin: 'test' },
      };
    }),
  );
}
