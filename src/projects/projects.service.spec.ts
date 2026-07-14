import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { CURRENT_SCHEMA_VERSION } from '../persistence/migrations';
import { ProjectsService } from './projects.service';

describe('ProjectsService persistence', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let audit: AuditService;
  let projects: ProjectsService;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-projects-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-local-token-for-projects';
    const config = new RuntimeConfigService();
    databases = new DatabaseManagerService(config);
    audit = new AuditService(databases);
    projects = new ProjectsService(databases, audit);
  });

  afterEach(() => {
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
  });

  it('creates an isolated SQLite project and reopens it from disk', () => {
    const created = createProject(projects, 'Analisis Pelaporan Insiden');

    expect(created.counts).toEqual({
      documents: 0,
      pendingCandidates: 0,
      stakeholders: 0,
      obligations: 0,
      scenarios: 0,
      simulations: 0,
    });
    expect(created.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(databases.listProjectIds()).toEqual([created.id]);

    databases.close(created.id);

    const reopened = projects.get(created.id);
    expect(reopened.name).toBe('Analisis Pelaporan Insiden');
    expect(projects.workspace(created.id).auditEntries).toHaveLength(1);
  });

  it('replays project creation globally for the same key and payload', () => {
    const input = projectInput('Proyek Create Idempotent');

    const first = projects.create(input, 'project-create-key-1');
    const replay = projects.create(input, 'project-create-key-1');

    expect(replay.id).toBe(first.id);
    expect(databases.listProjectIds()).toEqual([first.id]);
    expect(projects.workspace(first.id).auditEntries).toHaveLength(1);
  });

  it('rejects a reused project creation key with a different payload', () => {
    projects.create(projectInput('Proyek Awal'), 'project-create-key-2');

    expect(() => projects.create(projectInput('Proyek Berbeda'), 'project-create-key-2')).toThrow(
      ConflictException,
    );
    expect(databases.listProjectIds()).toHaveLength(1);
  });

  it('rejects an invalid creation key before allocating a project directory', () => {
    expect(() => projects.create(projectInput('Proyek Invalid'), 'invalid key')).toThrow(
      ConflictException,
    );
    expect(databases.listProjectIds()).toEqual([]);
  });

  it('keeps projects and their audit chains isolated', () => {
    const first = createProject(projects, 'Proyek Pertama');
    const second = createProject(projects, 'Proyek Kedua');

    projects.update(first.id, { description: 'Diperbarui oleh analis.' });

    const firstEntries = audit.list(first.id);
    const secondEntries = audit.list(second.id);
    expect(firstEntries).toHaveLength(2);
    expect(secondEntries).toHaveLength(1);
    expect(firstEntries[1]?.previousEntryHash).toBe(firstEntries[0]?.entryHash);
    expect(firstEntries[1]?.entryHash).not.toBe(firstEntries[0]?.entryHash);
  });

  it('makes archived projects read-only until reopened', () => {
    const created = createProject(projects, 'Proyek Arsip');

    expect(projects.setStatus(created.id, 'archived').status).toBe('archived');
    expect(() => projects.assertMutable(created.id)).toThrow(ConflictException);

    expect(projects.setStatus(created.id, 'active').status).toBe('active');
    expect(() => projects.assertMutable(created.id)).not.toThrow();
  });

  it('replays idempotent creation without invoking the creator twice', () => {
    const created = createProject(projects, 'Proyek Idempotensi');
    let createCount = 0;
    const create = () => {
      createCount += 1;
      return { id: 'resource-1', value: { id: 'resource-1', created: true } };
    };

    const first = projects.withIdempotency(
      created.id,
      'fixture.create',
      'same-request-key',
      create,
      (id) => ({ id, created: false }),
    );
    const replay = projects.withIdempotency(
      created.id,
      'fixture.create',
      'same-request-key',
      create,
      (id) => ({ id, created: false }),
    );

    expect(first).toEqual({ id: 'resource-1', created: true });
    expect(replay).toEqual({ id: 'resource-1', created: false });
    expect(createCount).toBe(1);
  });

  it('rejects deletion unless the project id is confirmed exactly', () => {
    const created = createProject(projects, 'Proyek Hapus');

    expect(() => projects.delete(created.id, crypto.randomUUID())).toThrow(ConflictException);
    expect(projects.get(created.id).id).toBe(created.id);

    expect(projects.delete(created.id, created.id)).toEqual({
      projectId: created.id,
      deleted: true,
    });
    expect(() => projects.get(created.id)).toThrow(NotFoundException);
  });

  it('rejects non-UUID project paths before touching storage', () => {
    expect(() => databases.get('../outside-workspace')).toThrow(NotFoundException);
    expect(() => databases.get('not-a-project-id')).toThrow(NotFoundException);
  });
});

function createProject(projects: ProjectsService, name: string) {
  return projects.create(projectInput(name));
}

function projectInput(name: string) {
  return {
    name,
    description: '',
    policyQuestion: 'Bagaimana kesiapan pemenuhan kewajiban pelaporan insiden?',
    classification: 'public' as const,
    retentionDays: 180,
  };
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
