import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { AuditEntry } from '../domain/model';
import { DatabaseManagerService } from './database-manager.service';
import { json, readJsonRows } from './json-store';

export interface AuditInput {
  action: string;
  objectType: string;
  objectId?: string | null;
  before?: unknown;
  after?: unknown;
  details?: Record<string, string | number | boolean | null>;
}

@Injectable()
export class AuditService {
  constructor(private readonly databases: DatabaseManagerService) {}

  append(projectId: string, input: AuditInput): AuditEntry {
    const database = this.databases.get(projectId);
    const previous = database
      .prepare(
        'SELECT sequence, entry_hash FROM audit_entries WHERE project_id = ? ORDER BY sequence DESC LIMIT 1',
      )
      .get(projectId) as { sequence: number; entry_hash: string } | undefined;
    const createdAt = new Date().toISOString();
    const unsigned = {
      id: randomUUID(),
      projectId,
      action: input.action,
      objectType: input.objectType,
      objectId: input.objectId ?? null,
      beforeHash: input.before === undefined ? null : hash(input.before),
      afterHash: input.after === undefined ? null : hash(input.after),
      previousEntryHash: previous?.entry_hash ?? null,
      details: input.details ?? {},
      createdAt,
    };
    const entry: AuditEntry = { ...unsigned, entryHash: hash(unsigned) };
    database
      .prepare(
        `INSERT INTO audit_entries(id, project_id, sequence, entry_hash, data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        projectId,
        (previous?.sequence ?? 0) + 1,
        entry.entryHash,
        json(entry),
        createdAt,
      );
    return entry;
  }

  list(projectId: string, limit = 200): AuditEntry[] {
    return readJsonRows<AuditEntry>(
      this.databases.get(projectId),
      'SELECT data_json FROM audit_entries WHERE project_id = ? ORDER BY sequence DESC LIMIT ?',
      projectId,
      Math.min(1_000, Math.max(1, limit)),
    ).reverse();
  }
}

function hash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
