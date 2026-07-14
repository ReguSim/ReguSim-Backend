import { UnprocessableEntityException } from '@nestjs/common';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { createDiagnosticsSchema } from '../domain/schemas';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { ProjectsService } from '../projects/projects.service';
import { DiagnosticsService } from './diagnostics.service';

const PRIVATE_POLICY_MARKER = 'RAHASIA-KEBIJAKAN-UNTUK-UJI';
const TOKEN = 'test-local-token-diagnostic-do-not-export';

describe('DiagnosticsService privacy boundary', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let projects: ProjectsService;
  let diagnostics: DiagnosticsService;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-diagnostics-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = TOKEN;
    const config = new RuntimeConfigService();
    databases = new DatabaseManagerService(config);
    const audit = new AuditService(databases);
    projects = new ProjectsService(databases, audit, new EvidenceStateService(databases));
    diagnostics = new DiagnosticsService(config, databases, projects, audit);
  });

  afterEach(() => {
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
  });

  it('excludes project text and secrets by default', () => {
    const projectId = createProject(projects);
    const response = diagnostics.create({
      projectId,
      includeRawContent: false,
      consent: false,
    });
    const serialized = readFileSync(
      join(databases.projectSubpath(projectId, 'diagnostics'), response.filename),
      'utf8',
    );

    expect(response.rawContentIncluded).toBe(false);
    expect(response.contentType).toBe('application/json; charset=utf-8');
    expect(response.downloadPath).toBe(
      `/projects/${projectId}/diagnostics/${response.id}/download`,
    );
    expect(serialized).not.toContain(PRIVATE_POLICY_MARKER);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).toContain('project_name_description_and_policy_question');
  });

  it('includes bounded project content only after explicit consent', () => {
    const projectId = createProject(projects);
    const response = diagnostics.create({
      projectId,
      includeRawContent: true,
      consent: true,
    });
    const serialized = readFileSync(
      join(databases.projectSubpath(projectId, 'diagnostics'), response.filename),
      'utf8',
    );

    expect(response.rawContentIncluded).toBe(true);
    expect(serialized).toContain(PRIVATE_POLICY_MARKER);
    expect(serialized).not.toContain(TOKEN);
  });

  it('rejects raw-content requests without consent at the API boundary', () => {
    expect(
      createDiagnosticsSchema.safeParse({
        projectId: null,
        includeRawContent: true,
        consent: false,
      }).success,
    ).toBe(false);
  });

  it('persists global download metadata and rejects modified bundle bytes', () => {
    const response = diagnostics.create({
      projectId: null,
      includeRawContent: false,
      consent: false,
    });
    const downloaded = diagnostics.download(response.id, null);
    expect(downloaded.bundle).toEqual(response);
    expect(readFileSync(downloaded.path, 'utf8')).toContain('regusim-diagnostic-bundle');

    appendFileSync(downloaded.path, Buffer.from('tamper'));
    expect(() => diagnostics.download(response.id, null)).toThrow(UnprocessableEntityException);
  });
});

function createProject(projects: ProjectsService): string {
  return projects.create({
    name: 'Diagnostic Project',
    description: 'Tidak boleh masuk bundle default.',
    policyQuestion: PRIVATE_POLICY_MARKER,
    classification: 'confidential',
    retentionDays: 30,
  }).id;
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
