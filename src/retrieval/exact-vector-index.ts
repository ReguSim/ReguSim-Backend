import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Passage } from '../domain/model';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRows, transaction } from '../persistence/json-store';
import type { EmbeddingManifest } from './embedding-provider';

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

@Injectable()
export class ExactVectorIndex {
  constructor(private readonly databases: DatabaseManagerService) {}

  records(projectId: string, manifest: EmbeddingManifest): PassageEmbeddingRecord[] {
    return readJsonRows<PassageEmbeddingRecord>(
      this.databases.get(projectId),
      `SELECT data_json FROM artifacts
       WHERE project_id = ? AND kind = 'passage_embedding' ORDER BY created_at`,
      projectId,
    ).filter((record) => sameManifest(record.manifest, manifest));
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
    return new Set(
      this.records(projectId, manifest)
        .filter((record) => textHashes.get(record.passageId) === record.textSha256)
        .map((record) => record.passageId),
    );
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

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
