import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EvidenceSnapshotResponse } from '../contracts/api-contract';
import { DatabaseManagerService } from './database-manager.service';
import { readJsonRow } from './json-store';

@Injectable()
export class EvidenceStateService {
  constructor(private readonly databases: DatabaseManagerService) {}

  invalidate(projectId: string, reason: string, objectId: string | null): void {
    const database = this.databases.get(projectId);
    const latest = readJsonRow<EvidenceSnapshotResponse>(
      database,
      'SELECT data_json FROM evidence_snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
      projectId,
    );
    if (!latest) {
      return;
    }
    database
      .prepare(
        `INSERT OR IGNORE INTO evidence_snapshot_invalidations(
           id, project_id, snapshot_version, reason, object_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        projectId,
        latest.version,
        reason.slice(0, 200),
        objectId,
        new Date().toISOString(),
      );
  }

  decorate(projectId: string, snapshot: EvidenceSnapshotResponse): EvidenceSnapshotResponse {
    const invalidation = this.databases
      .get(projectId)
      .prepare(
        `SELECT reason, created_at FROM evidence_snapshot_invalidations
         WHERE project_id = ? AND snapshot_version = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(projectId, snapshot.version) as { reason: string; created_at: string } | undefined;
    return {
      ...snapshot,
      valid: !invalidation,
      invalidatedAt: invalidation?.created_at ?? null,
      invalidationReason: invalidation?.reason ?? null,
    };
  }
}
