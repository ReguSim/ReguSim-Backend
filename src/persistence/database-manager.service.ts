import { Injectable, NotFoundException, Optional, type OnModuleDestroy } from '@nestjs/common';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { DataDirectoryLockService } from '../config/data-directory-lock.service';
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from './migrations';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class DatabaseManagerService implements OnModuleDestroy {
  private readonly connections = new Map<string, DatabaseSync>();
  private readonly projectsRoot: string;
  private readonly resourceLocations: DatabaseSync;
  private resourceLocationsClosed = false;

  constructor(
    private readonly config: RuntimeConfigService,
    @Optional() dataDirectoryLock?: DataDirectoryLockService,
  ) {
    if (
      (this.config.mode !== 'test' || dataDirectoryLock !== undefined) &&
      !dataDirectoryLock?.isHeld
    ) {
      throw new Error('Lock direktori data wajib aktif sebelum database dibuka.');
    }
    this.projectsRoot = join(this.config.dataDirectory, 'projects');
    mkdirSync(this.projectsRoot, { recursive: true });
    this.resourceLocations = new DatabaseSync(
      join(this.config.dataDirectory, 'resource-locations.sqlite'),
      { open: true, readOnly: false, enableForeignKeyConstraints: true },
    );
    this.resourceLocations.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS resource_locations (
        resource_type TEXT NOT NULL CHECK(resource_type IN ('scenarios', 'simulation_batches', 'jobs')),
        resource_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(resource_type, resource_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_resource_locations_project
        ON resource_locations(project_id, resource_type);
    `);
  }

  createProjectDatabase(projectId: string): DatabaseSync {
    this.assertProjectId(projectId);
    const directory = this.projectDirectory(projectId);
    if (existsSync(directory)) {
      throw new Error(`Project directory ${projectId} sudah ada.`);
    }
    mkdirSync(join(directory, 'source-docs'), { recursive: true });
    mkdirSync(join(directory, 'ingestion-staging'), { recursive: true });
    mkdirSync(join(directory, 'ingestion-jobs'), { recursive: true });
    mkdirSync(join(directory, 'exports'), { recursive: true });
    mkdirSync(join(directory, 'backups'), { recursive: true });
    mkdirSync(join(directory, 'diagnostics'), { recursive: true });
    const database = this.openAndMigrate(projectId, true);
    this.connections.set(projectId, database);
    return database;
  }

  get(projectId: string): DatabaseSync {
    this.assertProjectId(projectId);
    const existing = this.connections.get(projectId);
    if (existing) {
      return existing;
    }
    if (!existsSync(this.databasePath(projectId))) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project tidak ditemukan.',
      });
    }
    const database = this.openAndMigrate(projectId, false);
    this.connections.set(projectId, database);
    return database;
  }

  listProjectIds(): string[] {
    if (!existsSync(this.projectsRoot)) {
      return [];
    }
    return readdirSync(this.projectsRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          UUID_PATTERN.test(entry.name) &&
          existsSync(join(this.projectsRoot, entry.name, 'project.sqlite')),
      )
      .map((entry) => entry.name)
      .sort();
  }

  locateProjectContaining(table: 'scenarios' | 'simulation_batches' | 'jobs', id: string): string {
    const cached = this.resourceLocations
      .prepare(
        'SELECT project_id FROM resource_locations WHERE resource_type = ? AND resource_id = ?',
      )
      .get(table, id) as { project_id: string } | undefined;
    if (cached) {
      try {
        const database = this.get(cached.project_id);
        const found = database.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id);
        if (found) return cached.project_id;
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
      this.resourceLocations
        .prepare('DELETE FROM resource_locations WHERE resource_type = ? AND resource_id = ?')
        .run(table, id);
    }
    // Compatibility recovery for projects created before the resource registry.
    // A found legacy row is immediately cached, so ordinary API reads never scan all projects.
    for (const projectId of this.listProjectIds()) {
      const database = this.get(projectId);
      const found = database.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id);
      if (found) {
        this.registerResource(table, id, projectId);
        return projectId;
      }
    }
    throw new NotFoundException({
      code: 'RESOURCE_NOT_FOUND',
      message: 'Resource tidak ditemukan pada project lokal.',
    });
  }

  registerResource(
    table: 'scenarios' | 'simulation_batches' | 'jobs',
    resourceId: string,
    projectId: string,
  ): void {
    this.assertProjectId(projectId);
    this.resourceLocations
      .prepare(
        `INSERT INTO resource_locations(resource_type, resource_id, project_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(resource_type, resource_id) DO UPDATE SET
           project_id = excluded.project_id,
           updated_at = excluded.updated_at`,
      )
      .run(table, resourceId, projectId, new Date().toISOString());
  }

  close(projectId: string): void {
    const database = this.connections.get(projectId);
    if (database) {
      database.close();
      this.connections.delete(projectId);
    }
  }

  deleteProjectDirectory(projectId: string): void {
    this.assertProjectId(projectId);
    this.close(projectId);
    this.resourceLocations
      .prepare('DELETE FROM resource_locations WHERE project_id = ?')
      .run(projectId);
    const directory = this.projectDirectory(projectId);
    this.assertWithinProjectsRoot(directory);
    if (existsSync(directory)) {
      rmSync(directory, { recursive: true, force: false });
    }
  }

  projectDirectory(projectId: string): string {
    this.assertProjectId(projectId);
    const directory = resolve(this.projectsRoot, projectId);
    this.assertWithinProjectsRoot(directory);
    return directory;
  }

  projectSubpath(
    projectId: string,
    directory:
      | 'source-docs'
      | 'ingestion-staging'
      | 'ingestion-jobs'
      | 'exports'
      | 'backups'
      | 'diagnostics',
  ) {
    const path = resolve(this.projectDirectory(projectId), directory);
    this.assertWithinProjectsRoot(path);
    return path;
  }

  databasePath(projectId: string): string {
    return join(this.projectDirectory(projectId), 'project.sqlite');
  }

  onModuleDestroy(): void {
    for (const database of this.connections.values()) {
      database.close();
    }
    this.connections.clear();
    if (!this.resourceLocationsClosed) {
      this.resourceLocations.close();
      this.resourceLocationsClosed = true;
    }
  }

  private openAndMigrate(projectId: string, isNew: boolean): DatabaseSync {
    const path = this.databasePath(projectId);
    const database = new DatabaseSync(path, {
      open: true,
      readOnly: false,
      enableForeignKeyConstraints: true,
    });
    database.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;',
    );
    try {
      this.applyMigrations(database, projectId, isNew);
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private applyMigrations(database: DatabaseSync, projectId: string, isNew: boolean): void {
    const userVersion = database.prepare('PRAGMA user_version').get() as { user_version: number };
    if (userVersion.user_version > CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `Schema project ${userVersion.user_version} lebih baru dari dukungan aplikasi ${CURRENT_SCHEMA_VERSION}.`,
      );
    }
    const pending = MIGRATIONS.filter((migration) => migration.version > userVersion.user_version);
    if (pending.length === 0) {
      return;
    }
    if (
      !isNew &&
      existsSync(this.databasePath(projectId)) &&
      statSync(this.databasePath(projectId)).size > 0
    ) {
      const backupDirectory = this.projectSubpath(projectId, 'backups');
      mkdirSync(backupDirectory, { recursive: true });
      database
        .prepare('VACUUM INTO ?')
        .run(
          join(backupDirectory, `pre-migration-v${userVersion.user_version}-${Date.now()}.sqlite`),
        );
    }
    for (const migration of pending) {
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
        throw error;
      }
    }
  }

  private assertProjectId(projectId: string): void {
    if (!UUID_PATTERN.test(projectId)) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project tidak ditemukan.',
      });
    }
  }

  private assertWithinProjectsRoot(target: string): void {
    const relativePath = relative(this.projectsRoot, target);
    if (
      relativePath.startsWith('..') ||
      isAbsolute(relativePath) ||
      basename(this.projectsRoot) !== 'projects'
    ) {
      throw new Error('Path project keluar dari data root yang diizinkan.');
    }
  }
}
