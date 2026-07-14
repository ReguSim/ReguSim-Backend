import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { DatabaseManagerService } from './database-manager.service';
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from './migrations';

describe('DatabaseManagerService migrations', () => {
  let dataDirectory: string;
  let manager: DatabaseManagerService | null = null;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-migration-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-local-token-for-migrations';
  });

  afterEach(() => {
    manager?.onModuleDestroy();
    manager = null;
    rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
  });

  it('backs up and migrates the oldest supported v2 project to the current schema', () => {
    const projectId = randomUUID();
    const databasePath = seedVersionTwoProject(dataDirectory, projectId);

    manager = new DatabaseManagerService(new RuntimeConfigService());
    const migrated = manager.get(projectId);

    expect(
      (migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    ).toBe(CURRENT_SCHEMA_VERSION);
    expect(
      migrated.prepare('SELECT version, name FROM schema_migrations WHERE version = 3').get(),
    ).toEqual({ version: 3, name: 'unique_active_assumption_identity' });
    const storedProject = JSON.parse(
      (
        migrated.prepare('SELECT data_json FROM projects WHERE id = ?').get(projectId) as {
          data_json: string;
        }
      ).data_json,
    ) as { schemaVersion: number };
    expect(storedProject.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    const backupDirectory = join(dataDirectory, 'projects', projectId, 'backups');
    expect(
      readdirSync(backupDirectory).some((name) => /^pre-migration-v2-\d+\.sqlite$/.test(name)),
    ).toBe(true);
    expect(existsSync(databasePath)).toBe(true);

    const insert = migrated.prepare(
      `INSERT INTO assumptions(
        id, project_id, scope_type, scope_id, status, data_json, created_at, updated_at
      ) VALUES (?, ?, 'stakeholder', ?, 'active', ?, ?, ?)`,
    );
    const now = new Date().toISOString();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const scopeId = randomUUID();
    insert.run(
      firstId,
      projectId,
      scopeId,
      JSON.stringify({ id: firstId, key: 'uncertainty' }),
      now,
      now,
    );
    expect(() =>
      insert.run(
        secondId,
        projectId,
        scopeId,
        JSON.stringify({ id: secondId, key: 'uncertainty' }),
        now,
        now,
      ),
    ).toThrow();
  });

  it('refuses a project schema newer than the application supports', () => {
    const projectId = randomUUID();
    const databasePath = seedVersionTwoProject(dataDirectory, projectId);
    const database = new DatabaseSync(databasePath);
    database.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    database.close();

    manager = new DatabaseManagerService(new RuntimeConfigService());
    expect(() => manager!.get(projectId)).toThrow(/lebih baru dari dukungan aplikasi/);
  });
});

function seedVersionTwoProject(dataDirectory: string, projectId: string): string {
  const projectDirectory = join(dataDirectory, 'projects', projectId);
  for (const directory of ['source-docs', 'exports', 'backups', 'diagnostics']) {
    mkdirSync(join(projectDirectory, directory), { recursive: true });
  }
  const databasePath = join(projectDirectory, 'project.sqlite');
  const database = new DatabaseSync(databasePath);
  database.exec('PRAGMA foreign_keys = ON;');
  for (const migration of MIGRATIONS.filter(({ version }) => version <= 2)) {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(migration.sql);
      database
        .prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString());
      database.exec(`PRAGMA user_version = ${migration.version}`);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      database.close();
      throw error;
    }
  }
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO projects(id, name, status, data_json, created_at, updated_at)
       VALUES (?, ?, 'active', ?, ?, ?)`,
    )
    .run(
      projectId,
      'Legacy v2 fixture',
      JSON.stringify({
        id: projectId,
        name: 'Legacy v2 fixture',
        description: '',
        policyQuestion: 'Apakah migrasi mempertahankan project?',
        classification: 'public',
        retentionDays: 30,
        status: 'active',
        schemaVersion: 2,
        createdAt: now,
        updatedAt: now,
      }),
      now,
      now,
    );
  database.close();
  return databasePath;
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
