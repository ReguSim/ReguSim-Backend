import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { EmbeddingManifest } from './embedding-provider';

export const IVF_FLAT_ALGORITHM = 'ivf-flat-v1';

export type VectorIndexNamespace =
  `project:${string}` | `context-pack:${string}@${string}#${string}`;

export interface PersistentVectorRecord {
  passageId: string;
  documentId: string;
  textSha256: string;
  vector: number[];
  metadata?: Record<string, unknown>;
}

export interface PersistentVectorMatch {
  passageId: string;
  documentId: string;
  textSha256: string;
  cosine: number;
}

export interface PersistentVectorSearchOptions {
  limit: number;
  minimumCosine: number;
  /** IDs that passed document/provenance filters before ANN scoring. */
  allowedPassageIds?: ReadonlySet<string>;
  /** Number of IVF lists to probe. Defaults to sqrt(cluster count). */
  probeCount?: number;
}

export interface PersistentVectorSearchResult {
  matches: PersistentVectorMatch[];
  candidateCount: number;
  probeCount: number;
  totalVectorCount: number;
  generation: number;
}

export interface PersistentVectorIndexStats {
  namespace: VectorIndexNamespace;
  manifest: EmbeddingManifest;
  dimension: number;
  algorithm: typeof IVF_FLAT_ALGORITHM;
  vectorCount: number;
  clusterCount: number;
  generation: number;
  status: 'ready' | 'dirty';
  path: string;
}

interface RebuildWorkerMessage {
  type: 'completed' | 'error';
  message?: string;
}

interface VectorRow {
  passage_id: string;
  document_id: string;
  text_sha256: string;
  vector: Uint8Array;
  vector_norm: number;
  centroid_id: number;
}

interface CentroidRow {
  centroid_id: number;
  vector: Uint8Array;
  vector_norm: number;
}

interface OpenedIndex {
  database: DatabaseSync;
  path: string;
  namespace: VectorIndexNamespace;
  manifest: EmbeddingManifest;
  dimension: number;
}

/**
 * Persistent deterministic IVF-flat index for local-first retrieval.
 *
 * Vectors are Float32 BLOBs in a dedicated SQLite file. Querying probes only
 * selected IVF lists and exact-cosine reranks those candidates; it never reads
 * JSON embedding artifacts from project.sqlite.
 */
@Injectable()
export class PersistentVectorIndexService implements OnModuleDestroy {
  private readonly root: string;
  private readonly connections = new Map<string, OpenedIndex>();

  constructor(config: RuntimeConfigService) {
    this.root = resolve(config.dataDirectory, 'vector-indexes');
    mkdirSync(this.root, { recursive: true });
  }

  upsert(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    records: PersistentVectorRecord[],
  ): { indexed: number; dimension: number | null } {
    this.assertNamespace(namespace);
    this.assertManifest(manifest);
    if (records.length === 0) return { indexed: 0, dimension: null };
    const dimension = records[0]!.vector.length;
    if (dimension === 0 || records.some((record) => record.vector.length !== dimension)) {
      throw new Error(
        'Semua embedding pada satu index harus memiliki dimensi yang sama dan non-zero.',
      );
    }
    const opened = this.open(namespace, manifest, dimension, true);
    const centroids = this.readCentroids(opened);
    const now = new Date().toISOString();
    opened.database.exec('BEGIN IMMEDIATE');
    try {
      const statement = opened.database.prepare(
        `INSERT INTO vectors(
           passage_id, document_id, text_sha256, vector, vector_norm, centroid_id,
           metadata_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(passage_id) DO UPDATE SET
           document_id = excluded.document_id,
           text_sha256 = excluded.text_sha256,
           vector = excluded.vector,
           vector_norm = excluded.vector_norm,
           centroid_id = excluded.centroid_id,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      );
      for (const record of records) {
        const vector = toFloat32(record.vector);
        const vectorNorm = norm(vector);
        const centroidId = nearestCentroid(vector, vectorNorm, centroids)?.id ?? 0;
        statement.run(
          record.passageId,
          record.documentId,
          record.textSha256,
          vectorToBlob(vector),
          vectorNorm,
          centroidId,
          JSON.stringify(record.metadata ?? {}),
          now,
        );
      }
      if (centroids.length === 0) {
        const first = toFloat32(records[0]!.vector);
        opened.database
          .prepare(
            `INSERT OR IGNORE INTO centroids(
               centroid_id, vector, vector_norm, member_count
             ) VALUES (0, ?, ?, 0)`,
          )
          .run(vectorToBlob(first), norm(first));
      }
      setMetadata(opened.database, 'status', 'dirty');
      setMetadata(opened.database, 'updated_at', now);
      opened.database.exec('COMMIT');
    } catch (error) {
      opened.database.exec('ROLLBACK');
      throw error;
    }
    return { indexed: records.length, dimension };
  }

  rebuild(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension?: number,
  ): PersistentVectorIndexStats | null {
    const opened = this.findOrOpen(namespace, manifest, dimension);
    if (!opened) return null;
    const rows = this.readVectors(opened);
    if (rows.length === 0) {
      const now = new Date().toISOString();
      opened.database.exec('BEGIN IMMEDIATE');
      try {
        const generation = Number(getMetadata(opened.database, 'generation') ?? '0') + 1;
        setMetadata(opened.database, 'generation', String(generation));
        setMetadata(opened.database, 'status', 'ready');
        setMetadata(opened.database, 'updated_at', now);
        opened.database.exec('COMMIT');
      } catch (error) {
        opened.database.exec('ROLLBACK');
        throw error;
      }
      return this.statsFor(opened);
    }
    const vectorRows = rows.map((row) => ({
      id: row.passage_id,
      vector: blobToVector(row.vector, opened.dimension),
      norm: Number(row.vector_norm),
    }));
    const clusterCount = targetClusterCount(vectorRows.length);
    const clusters = deterministicKMeans(vectorRows, clusterCount);
    const now = new Date().toISOString();
    opened.database.exec('BEGIN IMMEDIATE');
    try {
      opened.database.exec('DELETE FROM centroids');
      const insertCentroid = opened.database.prepare(
        `INSERT INTO centroids(
           centroid_id, vector, vector_norm, member_count
         ) VALUES (?, ?, ?, ?)`,
      );
      const updateVector = opened.database.prepare(
        'UPDATE vectors SET centroid_id = ? WHERE passage_id = ?',
      );
      clusters.centroids.forEach((centroid, index) => {
        insertCentroid.run(
          index,
          vectorToBlob(centroid.vector),
          centroid.norm,
          clusters.memberCounts[index] ?? 0,
        );
      });
      for (const [passageId, centroidId] of clusters.assignments) {
        updateVector.run(centroidId, passageId);
      }
      const generation = Number(getMetadata(opened.database, 'generation') ?? '0') + 1;
      setMetadata(opened.database, 'generation', String(generation));
      setMetadata(opened.database, 'status', 'ready');
      setMetadata(opened.database, 'updated_at', now);
      opened.database.exec('COMMIT');
    } catch (error) {
      opened.database.exec('ROLLBACK');
      throw error;
    }
    return this.statsFor(opened);
  }

  /**
   * Rebuild an IVF-flat index outside the API process. The worker owns the
   * memory-heavy vector scan and deterministic k-means pass, while SQLite WAL
   * keeps reads and the completed write transaction safe for the main process.
   */
  async rebuildInWorker(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension?: number,
  ): Promise<PersistentVectorIndexStats | null> {
    const opened = this.findOrOpen(namespace, manifest, dimension);
    if (!opened) return null;
    const workerPath = join(__dirname, 'persistent-vector-index.worker.js');
    if (process.env.NODE_ENV === 'test' || !existsSync(workerPath)) {
      return this.rebuild(namespace, manifest, opened.dimension);
    }
    await runRebuildWorker(workerPath, opened.path, opened.dimension);
    return this.statsFor(opened);
  }

  search(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    queryVector: number[],
    options: PersistentVectorSearchOptions,
  ): PersistentVectorSearchResult | null {
    if (queryVector.length === 0) throw new Error('Query embedding tidak boleh kosong.');
    const opened = this.findOrOpen(namespace, manifest, queryVector.length);
    if (!opened) return null;
    // A dirty index can contain vectors assigned to stale IVF centroids. Never
    // query it as though it were ready; the caller reports an explicit
    // building/degraded state until the owning indexing workflow rebuilds it.
    if (getMetadata(opened.database, 'status') !== 'ready') return null;
    const query = toFloat32(queryVector);
    const queryNorm = norm(query);
    const centroids = this.readCentroids(opened);
    if (centroids.length === 0) return null;
    const rankedCentroids = centroids
      .map((centroid) => ({
        id: centroid.id,
        cosine: cosineSimilarity(query, centroid.vector, queryNorm, centroid.norm),
      }))
      .sort((left, right) => right.cosine - left.cosine || left.id - right.id);
    const defaultProbeCount = Math.max(1, Math.ceil(Math.sqrt(centroids.length)));
    const probeCount = Math.max(
      1,
      Math.min(options.probeCount ?? defaultProbeCount, centroids.length),
    );
    const probedIds = rankedCentroids.slice(0, probeCount).map((entry) => entry.id);
    const placeholders = probedIds.map(() => '?').join(', ');
    const rows = opened.database
      .prepare(
        `SELECT passage_id, document_id, text_sha256, vector, vector_norm, centroid_id
         FROM vectors WHERE centroid_id IN (${placeholders}) ORDER BY passage_id`,
      )
      .all(...probedIds) as unknown as VectorRow[];
    const allowed = options.allowedPassageIds;
    const matches: PersistentVectorMatch[] = [];
    let candidateCount = 0;
    for (const row of rows) {
      if (allowed && !allowed.has(row.passage_id)) continue;
      candidateCount += 1;
      const vector = blobToVector(row.vector, opened.dimension);
      const cosine = cosineSimilarity(query, vector, queryNorm, Number(row.vector_norm));
      if (cosine >= options.minimumCosine) {
        matches.push({
          passageId: row.passage_id,
          documentId: row.document_id,
          textSha256: row.text_sha256,
          cosine,
        });
      }
    }
    matches.sort(
      (left, right) => right.cosine - left.cosine || left.passageId.localeCompare(right.passageId),
    );
    return {
      matches: matches.slice(0, options.limit),
      candidateCount,
      probeCount,
      totalVectorCount: this.vectorCount(opened),
      generation: Number(getMetadata(opened.database, 'generation') ?? '0'),
    };
  }

  unchangedPassageIds(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    expectedTextHashes: ReadonlyMap<string, string>,
  ): Set<string> {
    const opened = this.findOrOpen(namespace, manifest);
    if (!opened || expectedTextHashes.size === 0) return new Set();
    const unchanged = new Set<string>();
    const statement = opened.database.prepare(
      'SELECT text_sha256 FROM vectors WHERE passage_id = ?',
    );
    for (const [passageId, expectedHash] of expectedTextHashes) {
      const row = statement.get(passageId) as { text_sha256: string } | undefined;
      if (row?.text_sha256 === expectedHash) unchanged.add(passageId);
    }
    return unchanged;
  }

  coverageForPassages(
    namespace: VectorIndexNamespace,
    passageIds: string[],
    requiredManifest?: EmbeddingManifest,
    expectedTextHashes?: ReadonlyMap<string, string>,
  ): {
    complete: boolean;
    manifest: EmbeddingManifest | null;
    coveredPassageIds: string[];
    missingPassageIds: string[];
    reason: string | null;
  } | null {
    const requested = [...new Set(passageIds)].sort();
    if (requested.length === 0) return null;
    const candidates = requiredManifest
      ? [this.findOrOpen(namespace, requiredManifest)].filter(
          (entry): entry is OpenedIndex => entry !== null,
        )
      : this.openAllForNamespace(namespace);
    let best: { opened: OpenedIndex; covered: string[] } | undefined;
    for (const opened of candidates) {
      const statement = opened.database.prepare(
        'SELECT text_sha256 FROM vectors WHERE passage_id = ?',
      );
      const covered = requested.filter((passageId) => {
        const row = statement.get(passageId) as { text_sha256: string } | undefined;
        return (
          row !== undefined &&
          (!expectedTextHashes || expectedTextHashes.get(passageId) === row.text_sha256)
        );
      });
      if (!best || covered.length > best.covered.length) best = { opened, covered };
      if (covered.length === requested.length) break;
    }
    if (!best) return null;
    const missing = requested.filter((passageId) => !best.covered.includes(passageId));
    return {
      complete: missing.length === 0,
      manifest: missing.length === 0 ? structuredClone(best.opened.manifest) : null,
      coveredPassageIds: best.covered,
      missingPassageIds: missing,
      reason:
        missing.length === 0
          ? null
          : requiredManifest
            ? 'required_embedding_manifest_not_fully_covered'
            : 'no_single_embedding_manifest_covers_all_evidence',
    };
  }

  remove(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    passageIds: string[],
  ): number {
    const opened = this.findOrOpen(namespace, manifest);
    if (!opened || passageIds.length === 0) return 0;
    const statement = opened.database.prepare('DELETE FROM vectors WHERE passage_id = ?');
    let removed = 0;
    opened.database.exec('BEGIN IMMEDIATE');
    try {
      for (const passageId of new Set(passageIds)) {
        removed += Number(statement.run(passageId).changes);
      }
      if (removed > 0) setMetadata(opened.database, 'status', 'dirty');
      opened.database.exec('COMMIT');
    } catch (error) {
      opened.database.exec('ROLLBACK');
      throw error;
    }
    return removed;
  }

  stats(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension?: number,
  ): PersistentVectorIndexStats | null {
    const opened = this.findOrOpen(namespace, manifest, dimension);
    return opened ? this.statsFor(opened) : null;
  }

  legacyJsonMigrationComplete(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension: number,
  ): boolean {
    const opened = this.findOrOpen(namespace, manifest, dimension);
    return opened
      ? getMetadata(opened.database, 'legacy_json_migration_status') === 'complete'
      : false;
  }

  /**
   * Persist the one-shot legacy-artifact migration marker in the same
   * namespace/model/dimension index that owns the migrated vectors.
   *
   * Opening an empty index is intentional: a project with no legacy JSON
   * embeddings must also remember that the audit was completed, otherwise
   * every search would rescan project.sqlite forever.
   */
  markLegacyJsonMigrationComplete(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension: number,
    migratedRecordCount: number,
  ): void {
    const opened = this.open(namespace, manifest, dimension, true);
    const now = new Date().toISOString();
    opened.database.exec('BEGIN IMMEDIATE');
    try {
      setMetadata(opened.database, 'legacy_json_migration_status', 'complete');
      setMetadata(
        opened.database,
        'legacy_json_migration_record_count',
        String(migratedRecordCount),
      );
      setMetadata(opened.database, 'legacy_json_migration_completed_at', now);
      setMetadata(opened.database, 'updated_at', now);
      opened.database.exec('COMMIT');
    } catch (error) {
      opened.database.exec('ROLLBACK');
      throw error;
    }
  }

  onModuleDestroy(): void {
    for (const opened of this.connections.values()) opened.database.close();
    this.connections.clear();
  }

  private findOrOpen(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension?: number,
  ): OpenedIndex | null {
    this.assertNamespace(namespace);
    this.assertManifest(manifest);
    if (dimension !== undefined) {
      const path = this.indexPath(namespace, manifest.version, dimension);
      return existsSync(path) ? this.open(namespace, manifest, dimension, false) : null;
    }
    const namespaceDirectory = this.namespaceDirectory(namespace);
    if (!existsSync(namespaceDirectory)) return null;
    const prefix = `${manifest.version}-d`;
    const dimensions = readdirSync(namespaceDirectory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map((entry) => Number(entry.name.slice(prefix.length)))
      .filter((entry) => Number.isInteger(entry) && entry > 0)
      .sort((left, right) => left - right);
    if (dimensions.length === 0) return null;
    if (dimensions.length > 1) {
      throw new Error('Lebih dari satu dimensi ditemukan untuk digest model yang sama.');
    }
    return this.open(namespace, manifest, dimensions[0]!, false);
  }

  private openAllForNamespace(namespace: VectorIndexNamespace): OpenedIndex[] {
    const namespaceDirectory = this.namespaceDirectory(namespace);
    if (!existsSync(namespaceDirectory)) return [];
    const opened: OpenedIndex[] = [];
    for (const entry of readdirSync(namespaceDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const match = /^([a-f0-9]{64})-d([1-9][0-9]*)$/.exec(entry.name);
      if (!match) continue;
      const path = join(namespaceDirectory, entry.name, 'index.sqlite');
      if (!existsSync(path)) continue;
      const database = new DatabaseSync(path, { open: true, readOnly: true });
      try {
        const provider = getMetadata(database, 'provider');
        const model = getMetadata(database, 'model');
        if (!provider || !model) continue;
        opened.push(
          this.open(namespace, { provider, model, version: match[1]! }, Number(match[2]), false),
        );
      } finally {
        database.close();
      }
    }
    return opened;
  }

  private open(
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension: number,
    create: boolean,
  ): OpenedIndex {
    const path = this.indexPath(namespace, manifest.version, dimension);
    const existing = this.connections.get(path);
    if (existing) {
      this.assertIdentity(existing, namespace, manifest, dimension);
      return existing;
    }
    if (!create && !existsSync(path)) throw new Error('Persistent vector index tidak ditemukan.');
    mkdirSync(resolve(path, '..'), { recursive: true });
    const database = new DatabaseSync(path, {
      open: true,
      readOnly: false,
      enableForeignKeyConstraints: true,
    });
    database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    migrateIndex(database);
    const opened = { database, path, namespace, manifest, dimension };
    this.initializeOrVerify(opened);
    this.connections.set(path, opened);
    return opened;
  }

  private initializeOrVerify(opened: OpenedIndex): void {
    const existingNamespace = getMetadata(opened.database, 'namespace');
    if (!existingNamespace) {
      setMetadata(opened.database, 'namespace', opened.namespace);
      setMetadata(opened.database, 'provider', opened.manifest.provider);
      setMetadata(opened.database, 'model', opened.manifest.model);
      setMetadata(opened.database, 'model_digest', opened.manifest.version);
      setMetadata(opened.database, 'dimension', String(opened.dimension));
      setMetadata(opened.database, 'algorithm', IVF_FLAT_ALGORITHM);
      setMetadata(opened.database, 'generation', '0');
      setMetadata(opened.database, 'status', 'dirty');
      setMetadata(opened.database, 'created_at', new Date().toISOString());
    }
    this.assertIdentity(opened, opened.namespace, opened.manifest, opened.dimension);
  }

  private assertIdentity(
    opened: OpenedIndex,
    namespace: VectorIndexNamespace,
    manifest: EmbeddingManifest,
    dimension: number,
  ): void {
    const identity = {
      namespace: getMetadata(opened.database, 'namespace'),
      provider: getMetadata(opened.database, 'provider'),
      model: getMetadata(opened.database, 'model'),
      digest: getMetadata(opened.database, 'model_digest'),
      dimension: Number(getMetadata(opened.database, 'dimension')),
      algorithm: getMetadata(opened.database, 'algorithm'),
    };
    if (
      identity.namespace !== namespace ||
      identity.provider !== manifest.provider ||
      identity.model !== manifest.model ||
      identity.digest !== manifest.version ||
      identity.dimension !== dimension ||
      identity.algorithm !== IVF_FLAT_ALGORITHM
    ) {
      throw new Error(
        'Identitas persistent vector index tidak cocok dengan namespace/model/dimensi.',
      );
    }
  }

  private readCentroids(
    opened: OpenedIndex,
  ): Array<{ id: number; vector: number[]; norm: number }> {
    return (
      opened.database
        .prepare('SELECT centroid_id, vector, vector_norm FROM centroids ORDER BY centroid_id')
        .all() as unknown as CentroidRow[]
    ).map((row) => ({
      id: Number(row.centroid_id),
      vector: blobToVector(row.vector, opened.dimension),
      norm: Number(row.vector_norm),
    }));
  }

  private readVectors(opened: OpenedIndex): VectorRow[] {
    return opened.database
      .prepare(
        `SELECT passage_id, document_id, text_sha256, vector, vector_norm, centroid_id
         FROM vectors ORDER BY passage_id`,
      )
      .all() as unknown as VectorRow[];
  }

  private statsFor(opened: OpenedIndex): PersistentVectorIndexStats {
    const status = getMetadata(opened.database, 'status');
    return {
      namespace: opened.namespace,
      manifest: structuredClone(opened.manifest),
      dimension: opened.dimension,
      algorithm: IVF_FLAT_ALGORITHM,
      vectorCount: this.vectorCount(opened),
      clusterCount: Number(
        (
          opened.database.prepare('SELECT COUNT(*) AS count FROM centroids').get() as {
            count: number;
          }
        ).count,
      ),
      generation: Number(getMetadata(opened.database, 'generation') ?? '0'),
      status: status === 'ready' ? 'ready' : 'dirty',
      path: opened.path,
    };
  }

  private vectorCount(opened: OpenedIndex): number {
    return Number(
      (opened.database.prepare('SELECT COUNT(*) AS count FROM vectors').get() as { count: number })
        .count,
    );
  }

  private indexPath(
    namespace: VectorIndexNamespace,
    modelDigest: string,
    dimension: number,
  ): string {
    const path = resolve(
      this.namespaceDirectory(namespace),
      `${modelDigest}-d${dimension}`,
      'index.sqlite',
    );
    this.assertWithinRoot(path);
    return path;
  }

  private namespaceDirectory(namespace: VectorIndexNamespace): string {
    const directory = resolve(this.root, sha256(namespace));
    this.assertWithinRoot(directory);
    return directory;
  }

  private assertWithinRoot(target: string): void {
    const relativePath = relative(this.root, target);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
      throw new Error('Path vector index keluar dari data root.');
    }
  }

  private assertNamespace(namespace: string): asserts namespace is VectorIndexNamespace {
    if (
      !/^project:[0-9a-f-]{36}$/i.test(namespace) &&
      !/^context-pack:[^@#\s]+@[^#\s]+#[a-f0-9]{64}$/i.test(namespace)
    ) {
      throw new Error('Namespace vector index tidak valid.');
    }
  }

  private assertManifest(manifest: EmbeddingManifest): void {
    if (
      !manifest.provider.trim() ||
      !manifest.model.trim() ||
      !/^[a-f0-9]{64}$/.test(manifest.version)
    ) {
      throw new Error('Manifest vector index memerlukan provider/model dan digest SHA-256 exact.');
    }
  }
}

export function projectVectorNamespace(projectId: string): VectorIndexNamespace {
  return `project:${projectId}`;
}

/** Runs in a worker thread; it deliberately opens its own SQLite connection. */
export function rebuildPersistentIndexFile(path: string, dimension: number): void {
  const database = new DatabaseSync(path, {
    open: true,
    readOnly: false,
    enableForeignKeyConstraints: true,
  });
  database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  try {
    const rows = database
      .prepare(
        `SELECT passage_id, document_id, text_sha256, vector, vector_norm, centroid_id
         FROM vectors ORDER BY passage_id`,
      )
      .all() as unknown as VectorRow[];
    const now = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      if (rows.length === 0) {
        const generation = Number(getMetadata(database, 'generation') ?? '0') + 1;
        setMetadata(database, 'generation', String(generation));
      } else {
        const vectorRows = rows.map((row) => ({
          id: row.passage_id,
          vector: blobToVector(row.vector, dimension),
          norm: Number(row.vector_norm),
        }));
        const clusters = deterministicKMeans(vectorRows, targetClusterCount(vectorRows.length));
        database.exec('DELETE FROM centroids');
        const insertCentroid = database.prepare(
          `INSERT INTO centroids(
             centroid_id, vector, vector_norm, member_count
           ) VALUES (?, ?, ?, ?)`,
        );
        const updateVector = database.prepare(
          'UPDATE vectors SET centroid_id = ? WHERE passage_id = ?',
        );
        clusters.centroids.forEach((centroid, index) => {
          insertCentroid.run(
            index,
            vectorToBlob(centroid.vector),
            centroid.norm,
            clusters.memberCounts[index] ?? 0,
          );
        });
        for (const [passageId, centroidId] of clusters.assignments) {
          updateVector.run(centroidId, passageId);
        }
        const generation = Number(getMetadata(database, 'generation') ?? '0') + 1;
        setMetadata(database, 'generation', String(generation));
      }
      setMetadata(database, 'status', 'ready');
      setMetadata(database, 'updated_at', now);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  } finally {
    database.close();
  }
}

export function contextPackVectorNamespace(
  packId: string,
  version: string,
  snapshotHash: string,
): VectorIndexNamespace {
  return `context-pack:${packId}@${version}#${snapshotHash}`;
}

function migrateIndex(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS centroids (
      centroid_id INTEGER PRIMARY KEY,
      vector BLOB NOT NULL,
      vector_norm REAL NOT NULL,
      member_count INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS vectors (
      passage_id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      text_sha256 TEXT NOT NULL,
      vector BLOB NOT NULL,
      vector_norm REAL NOT NULL,
      centroid_id INTEGER NOT NULL,
      metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_vectors_centroid ON vectors(centroid_id, passage_id);
    CREATE INDEX IF NOT EXISTS idx_vectors_document ON vectors(document_id, passage_id);
  `);
}

function getMetadata(database: DatabaseSync, key: string): string | null {
  const row = database.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value ?? null;
}

function setMetadata(database: DatabaseSync, key: string, value: string): void {
  database
    .prepare(
      `INSERT INTO metadata(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

function targetClusterCount(vectorCount: number): number {
  return Math.max(1, Math.min(64, Math.floor(Math.sqrt(vectorCount))));
}

function deterministicKMeans(
  rows: Array<{ id: string; vector: number[]; norm: number }>,
  clusterCount: number,
): {
  centroids: Array<{ vector: number[]; norm: number }>;
  assignments: Map<string, number>;
  memberCounts: number[];
} {
  const centroids: Array<{ vector: number[]; norm: number }> = [
    { vector: [...rows[0]!.vector], norm: rows[0]!.norm },
  ];
  while (centroids.length < clusterCount) {
    let selected = rows[0]!;
    let selectedDistance = -1;
    for (const row of rows) {
      const nearest = Math.max(
        ...centroids.map((centroid) =>
          cosineSimilarity(row.vector, centroid.vector, row.norm, centroid.norm),
        ),
      );
      const distance = 1 - nearest;
      if (
        distance > selectedDistance ||
        (distance === selectedDistance && row.id.localeCompare(selected.id) < 0)
      ) {
        selected = row;
        selectedDistance = distance;
      }
    }
    centroids.push({ vector: [...selected.vector], norm: selected.norm });
  }

  let assignments = new Map<string, number>();
  let memberCounts = Array.from({ length: clusterCount }, () => 0);
  for (let iteration = 0; iteration < 6; iteration += 1) {
    assignments = new Map<string, number>();
    memberCounts = Array.from({ length: clusterCount }, () => 0);
    const sums = Array.from({ length: clusterCount }, () =>
      Array.from({ length: rows[0]!.vector.length }, () => 0),
    );
    for (const row of rows) {
      const nearest = nearestCentroid(row.vector, row.norm, centroids)!;
      assignments.set(row.id, nearest.id);
      memberCounts[nearest.id] = (memberCounts[nearest.id] ?? 0) + 1;
      const sum = sums[nearest.id]!;
      for (let dimension = 0; dimension < row.vector.length; dimension += 1) {
        sum[dimension] = sum[dimension]! + row.vector[dimension]!;
      }
    }
    for (let index = 0; index < centroids.length; index += 1) {
      const count = memberCounts[index]!;
      if (count === 0) continue;
      const vector = toFloat32(sums[index]!.map((value) => value / count));
      centroids[index] = { vector, norm: norm(vector) };
    }
  }
  return { centroids, assignments, memberCounts };
}

function nearestCentroid(
  vector: number[],
  vectorNorm: number,
  centroids: Array<{ id?: number; vector: number[]; norm: number }>,
): { id: number; cosine: number } | null {
  let best: { id: number; cosine: number } | null = null;
  centroids.forEach((centroid, index) => {
    const id = centroid.id ?? index;
    const cosine = cosineSimilarity(vector, centroid.vector, vectorNorm, centroid.norm);
    if (!best || cosine > best.cosine || (cosine === best.cosine && id < best.id)) {
      best = { id, cosine };
    }
  });
  return best;
}

function toFloat32(vector: number[]): number[] {
  if (vector.length === 0 || !vector.every(Number.isFinite)) {
    throw new Error('Embedding harus berupa vector finite yang non-zero.');
  }
  return Array.from(Float32Array.from(vector));
}

function vectorToBlob(vector: number[]): Buffer {
  const buffer = Buffer.allocUnsafe(vector.length * Float32Array.BYTES_PER_ELEMENT);
  vector.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
}

function blobToVector(blob: Uint8Array, dimension: number): number[] {
  const buffer = Buffer.from(blob);
  if (buffer.byteLength !== dimension * Float32Array.BYTES_PER_ELEMENT) {
    throw new Error('BLOB embedding corrupt atau dimensinya tidak cocok.');
  }
  return Array.from({ length: dimension }, (_, index) => buffer.readFloatLE(index * 4));
}

function norm(vector: number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

function cosineSimilarity(
  left: number[],
  right: number[],
  leftNorm = norm(left),
  rightNorm = norm(right),
): number {
  if (left.length !== right.length || left.length === 0 || leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  let dot = 0;
  for (let index = 0; index < left.length; index += 1) dot += left[index]! * right[index]!;
  return Math.max(-1, Math.min(1, dot / (leftNorm * rightNorm)));
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function runRebuildWorker(workerPath: string, path: string, dimension: number): Promise<void> {
  const worker = new Worker(workerPath, { workerData: { path, dimension } });
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(error);
    };
    worker.on('message', (message: unknown) => {
      if (!isRebuildWorkerMessage(message)) {
        fail(new Error('Worker rebuild index mengirim respons tidak valid.'));
        return;
      }
      if (message.type === 'error') {
        fail(new Error(message.message ?? 'Worker rebuild index gagal.'));
        return;
      }
      settled = true;
      resolvePromise();
    });
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (!settled) fail(new Error(`Worker rebuild index berhenti (exit ${code}).`));
    });
  });
}

function isRebuildWorkerMessage(value: unknown): value is RebuildWorkerMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as { type?: unknown; message?: unknown };
  return (
    (message.type === 'completed' || message.type === 'error') &&
    (message.message === undefined || typeof message.message === 'string')
  );
}
