import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { ProjectsService } from '../projects/projects.service';
import { assertPortablePackageSize, ProjectBackupService } from './project-backup.service';

describe('ProjectBackupService', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let audit: AuditService;
  let projects: ProjectsService;
  let jobs: JobsService;
  let backups: ProjectBackupService;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-backup-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-local-token-for-backup';
    const config = new RuntimeConfigService();
    databases = new DatabaseManagerService(config);
    audit = new AuditService(databases);
    projects = new ProjectsService(databases, audit, new EvidenceStateService(databases));
    jobs = new JobsService(databases);
    backups = new ProjectBackupService(databases, projects, audit);
  });

  afterEach(() => {
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
  });

  it('creates a verified snapshot and restores the prior project state', () => {
    const project = createProject(projects);
    const backup = backups.backup(project.id);

    expect(backup.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(backup.includesSourceDocuments).toBe(true);
    expect(existsSync(join(databases.projectSubpath(project.id, 'backups'), backup.filename))).toBe(
      true,
    );
    expect(backup.downloadPath).toBe(`/projects/${project.id}/backups/${backup.id}/download`);
    const downloaded = backups.download(project.id, backup.id);
    const portable = readFileSync(downloaded.path);
    expect(portable.subarray(0, 18).toString('ascii')).toBe('REGUSIM_BACKUP_V1\n');
    expect(createHash('sha256').update(portable).digest('hex')).toBe(backup.sha256);

    projects.update(project.id, { description: 'Perubahan setelah backup.' });
    expect(projects.get(project.id).description).toBe('Perubahan setelah backup.');

    const restored = backups.restore(project.id, backup.id);
    expect(restored.description).toBe('Sebelum backup.');
    expect(projects.get(project.id).description).toBe('Sebelum backup.');
  });

  it('rejects backup while a persistent job is active', () => {
    const project = createProject(projects);
    jobs.create(project.id, 'compiler');

    expect(() => backups.backup(project.id)).toThrow(ConflictException);
  });

  it('fails closed when a portable package would exceed its configured ceiling', () => {
    expect(() => assertPortablePackageSize(101, 100)).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({ code: 'BACKUP_TOO_LARGE' }),
      }),
    );
    expect(() => assertPortablePackageSize(100, 100)).not.toThrow();
  });

  it('rejects a backup whose database checksum was modified', () => {
    const project = createProject(projects);
    const backup = backups.backup(project.id);
    const databasePath = join(
      databases.projectSubpath(project.id, 'backups'),
      backup.filename,
      'project.sqlite',
    );
    appendFileSync(databasePath, Buffer.from('tamper'));

    expect(() => backups.restore(project.id, backup.id)).toThrow(UnprocessableEntityException);
    expect(projects.get(project.id).description).toBe('Sebelum backup.');
  });

  it('rejects a portable package whose bytes were modified', () => {
    const project = createProject(projects);
    const backup = backups.backup(project.id);
    const portablePath = join(
      databases.projectSubpath(project.id, 'backups'),
      backup.filename,
      backup.filename,
    );
    appendFileSync(portablePath, Buffer.from('tamper'));

    expect(() => backups.download(project.id, backup.id)).toThrow(UnprocessableEntityException);
  });

  it('reimports a deleted project atomically from the portable package', () => {
    const project = createProject(projects);
    const source = addSourceDocument(databases, project.id);
    const backup = backups.backup(project.id);
    const portable = readFileSync(backups.download(project.id, backup.id).path);

    projects.delete(project.id, project.id);
    expect(projects.list()).toEqual([]);

    const imported = backups.importPortable(portable, backup.sha256);
    expect(imported).toMatchObject({
      id: project.id,
      name: 'Backup Project',
      description: 'Sebelum backup.',
    });
    expect(readFileSync(backups.download(project.id, backup.id).path).equals(portable)).toBe(true);
    expect(
      readFileSync(
        join(databases.projectSubpath(project.id, 'source-docs'), source.storedName),
      ).equals(source.content),
    ).toBe(true);
    expect(audit.list(project.id).some((entry) => entry.action === 'project.backup_imported')).toBe(
      true,
    );
    expect(() => backups.importPortable(portable, backup.sha256)).toThrow(ConflictException);
  });
});

function createProject(projects: ProjectsService) {
  return projects.create({
    name: 'Backup Project',
    description: 'Sebelum backup.',
    policyQuestion: 'Bagaimana kesiapan implementasi kewajiban?',
    classification: 'public',
    retentionDays: 180,
  });
}

function addSourceDocument(databases: DatabaseManagerService, projectId: string) {
  const content = Buffer.from('# Ketentuan Sintetis\n\nKewajiban pelaporan.', 'utf8');
  const sha256 = createHash('sha256').update(content).digest('hex');
  const storedName = `${sha256}.md`;
  const id = randomUUID();
  const now = new Date().toISOString();
  const record = {
    id,
    projectId,
    originalName: 'ketentuan-sintetis.md',
    storedName,
    kind: 'md',
    sha256,
    sizeBytes: content.length,
    status: 'ready',
    warnings: [],
    importedAt: now,
  };
  writeFileSync(join(databases.projectSubpath(projectId, 'source-docs'), storedName), content, {
    flag: 'wx',
    mode: 0o600,
  });
  databases
    .get(projectId)
    .prepare(
      `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, projectId, sha256, 'ready', JSON.stringify(record), now, now);
  return { content, storedName };
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
