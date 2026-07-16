import { Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Passage } from '../domain/model';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRows, transaction } from '../persistence/json-store';
import type { EmbeddingManifest } from './embedding-provider';
import {
  PersistentVectorIndexService,
  projectVectorNamespace,
} from './persistent-vector-index.service';

export interface PassageEmbeddingRecord {
  id: string;
  projectId: string;
  passageId: string;
  documentId: string;
  manifest: EmbeddingManifest;
  dimension: number;
  vector: number[];
  vectorNorm: number;
  textSha256: string;
  createdAt: string;
}

export interface VectorMatch {
  passageId: string;
  cosine: number;
}

export interface VectorRankingResult {
  matches: VectorMatch[];
  dimensionMismatchCount: number;
  staleEmbeddingCount: number;
}

export interface EmbeddingCoverageResult {
  complete: boolean;
  manifest: EmbeddingManifest | null;
  coveredPassageIds: string[];
  missingPassageIds: string[];
  reason: string | null;
}

@Injectable()
export class ExactVectorIndex {
  constructor(
    private readonly databases: DatabaseManagerService,
    @Optional() private readonly persistent?: PersistentVectorIndexService,
  ) {}

  records(projectId: string, manifest: EmbeddingManifest): PassageEmbeddingRecord[] {
    return readJsonRows<PassageEmbeddingRecord>(
      this.databases.get(projectId),
      `SELECT data_json FROM artifacts
       WHERE project_id = ? AND kind = 'passage_embedding' ORDER BY created_at`,
      projectId,
    ).filter((record) => sameManifest(record.manifest, manifest));
  }

  coverageForPassages(
    projectId: string,
    passageIds: string[],
    requiredManifest?: EmbeddingManifest,
  ): EmbeddingCoverageResult {
    const requested = [...new Set(passageIds)].sort();
    if (requested.length === 0) {
      return {
        complete: false,
        manifest: null,
        coveredPassageIds: [],
        missingPassageIds: [],
        reason: 'no_evidence_passages',
      };
    }
    const database = this.databases.get(projectId);
    const placeholders = requested.map(() => '?').join(', ');
    const passageRows = database
      .prepare(`SELECT id, text FROM passages WHERE project_id = ? AND id IN (${placeholders})`)
      .all(projectId, ...requested) as unknown as Array<{ id: string; text: string }>;
    const textHashes = new Map(passageRows.map((passage) => [passage.id, sha256(passage.text)]));
    const persistentCoverage = this.persistent?.coverageForPassages(
      projectVectorNamespace(projectId),
      requested,
      requiredManifest,
      textHashes,
    );
    if (persistentCoverage?.complete) return persistentCoverage;
    const requestedSet = new Set(requested);
    const allRecords = readJsonRows<PassageEmbeddingRecord>(
      database,
      `SELECT data_json FROM artifacts
       WHERE project_id = ? AND kind = 'passage_embedding' ORDER BY created_at DESC, id`,
      projectId,
    ).filter(
      (record) =>
        requestedSet.has(record.passageId) &&
        exactDigest(record.manifest.version) &&
        textHashes.get(record.passageId) === record.textSha256,
    );
    const candidates = new Map<
      string,
      { manifest: EmbeddingManifest; passageIds: Set<string>; newest: string }
    >();
    for (const record of allRecords) {
      if (requiredManifest && !sameManifest(record.manifest, requiredManifest)) continue;
      const key = manifestKey(record.manifest);
      const current = candidates.get(key) ?? {
        manifest: structuredClone(record.manifest),
        passageIds: new Set<string>(),
        newest: record.createdAt,
      };
      current.passageIds.add(record.passageId);
      if (record.createdAt > current.newest) current.newest = record.createdAt;
      candidates.set(key, current);
    }
    const complete = [...candidates.values()]
      .filter((candidate) => requested.every((passageId) => candidate.passageIds.has(passageId)))
      .sort(
        (left, right) =>
          right.newest.localeCompare(left.newest) ||
          manifestKey(left.manifest).localeCompare(manifestKey(right.manifest)),
      )[0];
    if (complete) {
      return {
        complete: true,
        manifest: complete.manifest,
        coveredPassageIds: requested,
        missingPassageIds: [],
        reason: null,
      };
    }
    const best = [...candidates.values()].sort(
      (left, right) =>
        right.passageIds.size - left.passageIds.size || right.newest.localeCompare(left.newest),
    )[0];
    const legacyCovered = best ? [...best.passageIds].sort() : [];
    const coveredPassageIds =
      persistentCoverage && persistentCoverage.coveredPassageIds.length > legacyCovered.length
        ? persistentCoverage.coveredPassageIds
        : legacyCovered;
    return {
      complete: false,
      manifest: null,
      coveredPassageIds,
      missingPassageIds: requested.filter((passageId) => !coveredPassageIds.includes(passageId)),
      reason: requiredManifest
        ? 'required_embedding_manifest_not_fully_covered'
        : allRecords.length > 0 || Boolean(persistentCoverage)
          ? 'no_single_embedding_manifest_covers_all_evidence'
          : 'no_validated_embedding_records',
    };
  }

  upsert(
    projectId: string,
    passages: Passage[],
    manifest: EmbeddingManifest,
    embeddings: number[][],
  ): PassageEmbeddingRecord[] {
    if (passages.length !== embeddings.length) {
      throw new Error('Jumlah passage dan embedding harus sama.');
    }
    const now = new Date().toISOString();
    const records = passages.map((passage, index) => {
      const vector = toFloat32Vector(embeddings[index]!);
      return {
        id: embeddingId(passage.id, manifest),
        projectId,
        passageId: passage.id,
        documentId: passage.documentId,
        manifest: structuredClone(manifest),
        dimension: vector.length,
        vector,
        vectorNorm: norm(vector),
        textSha256: sha256(passage.text),
        createdAt: now,
      } satisfies PassageEmbeddingRecord;
    });
    const database = this.databases.get(projectId);
    transaction(database, () => {
      const statement = database.prepare(
        `INSERT INTO artifacts(id, project_id, kind, data_json, created_at)
         VALUES (?, ?, 'passage_embedding', ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, created_at = excluded.created_at`,
      );
      for (const record of records) {
        statement.run(record.id, projectId, json(record), now);
      }
    });
    return records;
  }

  unchangedPassageIds(
    projectId: string,
    passages: Passage[],
    manifest: EmbeddingManifest,
  ): Set<string> {
    const textHashes = new Map(passages.map((passage) => [passage.id, sha256(passage.text)]));
    const persistent = this.persistent?.unchangedPassageIds(
      projectVectorNamespace(projectId),
      manifest,
      textHashes,
    );
    const unchanged = new Set(
      this.records(projectId, manifest)
        .filter((record) => textHashes.get(record.passageId) === record.textSha256)
        .map((record) => record.passageId),
    );
    for (const passageId of persistent ?? []) unchanged.add(passageId);
    return unchanged;
  }

  rank(
    queryVector: number[],
    records: PassageEmbeddingRecord[],
    passages: Map<string, Passage>,
    limit: number,
    minimumCosine: number,
  ): VectorRankingResult {
    const normalizedQuery = toFloat32Vector(queryVector);
    const queryNorm = norm(normalizedQuery);
    let dimensionMismatchCount = 0;
    let staleEmbeddingCount = 0;
    const matches: VectorMatch[] = [];
    for (const record of records) {
      const passage = passages.get(record.passageId);
      if (!passage || record.textSha256 !== sha256(passage.text)) {
        staleEmbeddingCount += 1;
        continue;
      }
      if (record.dimension !== normalizedQuery.length) {
        dimensionMismatchCount += 1;
        continue;
      }
      const cosine = cosineSimilarity(normalizedQuery, record.vector, queryNorm, record.vectorNorm);
      if (cosine >= minimumCosine) {
        matches.push({ passageId: record.passageId, cosine });
      }
    }
    matches.sort(
      (left, right) => right.cosine - left.cosine || left.passageId.localeCompare(right.passageId),
    );
    return {
      matches: matches.slice(0, limit),
      dimensionMismatchCount,
      staleEmbeddingCount,
    };
  }
}

export function cosineSimilarity(
  left: number[],
  right: number[],
  leftNorm = norm(left),
  rightNorm = norm(right),
): number {
  if (left.length !== right.length || left.length === 0 || leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  let dot = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
  }
  return Math.max(-1, Math.min(1, dot / (leftNorm * rightNorm)));
}

function toFloat32Vector(vector: number[]): number[] {
  if (vector.length === 0 || !vector.every((value) => Number.isFinite(value))) {
    throw new Error('Embedding harus berupa vector finite yang tidak kosong.');
  }
  return Array.from(Float32Array.from(vector));
}

function norm(vector: number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

function embeddingId(passageId: string, manifest: EmbeddingManifest): string {
  return sha256(
    `${manifest.provider}\u0000${manifest.model}\u0000${manifest.version}\u0000${passageId}`,
  );
}

function sameManifest(left: EmbeddingManifest, right: EmbeddingManifest): boolean {
  return (
    left.provider === right.provider && left.model === right.model && left.version === right.version
  );
}

function manifestKey(manifest: EmbeddingManifest): string {
  return `${manifest.provider}\u0000${manifest.model}\u0000${manifest.version}`;
}

function exactDigest(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
