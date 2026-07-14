import type { DatabaseSync } from 'node:sqlite';

export function readJsonRow<T>(
  database: DatabaseSync,
  sql: string,
  ...parameters: Array<string | number | null>
): T | null {
  const row = database.prepare(sql).get(...parameters) as { data_json: string } | undefined;
  return row ? (JSON.parse(row.data_json) as T) : null;
}

export function readJsonRows<T>(
  database: DatabaseSync,
  sql: string,
  ...parameters: Array<string | number | null>
): T[] {
  const rows = database.prepare(sql).all(...parameters) as Array<{ data_json: string }>;
  return rows.map((row) => JSON.parse(row.data_json) as T);
}

export function json(value: unknown): string {
  return JSON.stringify(value);
}

export function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
