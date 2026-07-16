import multipart from '@fastify/multipart';
import { Test, type TestingModule } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request, { type Response, type Test as RequestTest } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { ApiExceptionFilter } from '../src/common/api-exception.filter';
import type { ProjectSummary, WorkspaceResponse } from '../src/contracts/api-contract';
import { ProjectBackupService } from '../src/operations/project-backup.service';
import { DatabaseManagerService } from '../src/persistence/database-manager.service';
import { ProjectsService } from '../src/projects/projects.service';

const TOKEN = 'atomic-import-test-token-at-least-32-characters';

describe('atomic document multipart intake', () => {
  let app: NestFastifyApplication;
  let moduleRef: TestingModule;
  let dataDirectory: string;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeAll(async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-document-atomic-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = TOKEN;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.register(multipart, {
      limits: { fileSize: 64, files: 5, fields: 5, parts: 10 },
    });
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
  });

  it('creates neither document nor job when a trailing manifest is invalid', async () => {
    const createdResponse = await authenticated(request(app.getHttpServer()).post('/projects'))
      .send({
        name: 'Atomic intake fixture',
        description: 'Validasi two-phase multipart intake.',
        policyQuestion: 'Apa dampak kewajiban sintetis?',
        classification: 'public',
        retentionDays: 30,
      })
      .expect(201);
    const projectId = responseData<ProjectSummary>(createdResponse).id;

    await authenticated(request(app.getHttpServer()).post(`/projects/${projectId}/documents`))
      .attach('file', Buffer.from('# Kebijakan\n\nKonten sintetis.'), 'kebijakan.md')
      .field('manifest', JSON.stringify({ documents: [] }))
      .expect(400);

    const workspaceResponse = await authenticated(
      request(app.getHttpServer()).get(`/projects/${projectId}/workspace`),
    ).expect(200);
    const workspace = responseData<WorkspaceResponse>(workspaceResponse);
    expect(workspace.documents).toEqual([]);
    expect(workspace.jobs).toEqual([]);
    const databases = moduleRef.get(DatabaseManagerService);
    expect(readdirSync(databases.projectSubpath(projectId, 'ingestion-staging'))).toEqual([]);
    expect(readdirSync(databases.projectSubpath(projectId, 'source-docs'))).toEqual([]);
  });

  it('overrides the document-sized transport limit for portable backup import', async () => {
    const projects = moduleRef.get(ProjectsService);
    const backups = moduleRef.get(ProjectBackupService);
    const project = projects.create({
      name: 'Portable limit fixture',
      description: 'Package harus melebihi multipart default pada test.',
      policyQuestion: 'Apakah package dapat dipulihkan?',
      classification: 'public',
      retentionDays: 30,
    });
    const backup = backups.backup(project.id);
    const portable = readFileSync(backups.download(project.id, backup.id).path);
    expect(portable.length).toBeGreaterThan(64);
    projects.delete(project.id, project.id);

    const importedResponse = await authenticated(
      request(app.getHttpServer()).post('/backups/import'),
    )
      .set('x-content-sha256', backup.sha256)
      .attach('backup', portable, backup.filename)
      .expect(201);
    expect(responseData<ProjectSummary>(importedResponse).id).toBe(project.id);
  });
});

function authenticated(test: RequestTest): RequestTest {
  return test.set('x-regusim-token', TOKEN);
}

function responseData<T>(response: Response): T {
  return (response.body as { data: T }).data;
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
