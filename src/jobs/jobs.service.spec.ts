import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { ProjectsService } from '../projects/projects.service';
import { JobsService } from './jobs.service';

describe('JobsService restart recovery', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let jobs: JobsService;
  let projectId: string;
  const previousEnvironment = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-jobs-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-local-token-for-job-recovery';
    databases = new DatabaseManagerService(new RuntimeConfigService());
    const audit = new AuditService(databases);
    const projects = new ProjectsService(databases, audit);
    projectId = projects.create({
      name: 'Recovery job lokal',
      description: '',
      policyQuestion: 'Bagaimana job lokal pulih setelah restart?',
      classification: 'public',
      retentionDays: 30,
    }).id;
    jobs = new JobsService(databases);
  });

  afterEach(() => {
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
  });

  it('marks queued and running jobs as explicitly interrupted while preserving terminal jobs', () => {
    const queued = jobs.create(projectId, 'document_import');
    const running = jobs.start(jobs.create(projectId, 'compiler').id, 'compiling');
    const completed = jobs.complete(jobs.create(projectId, 'report').id, 'report-1');

    new JobsService(databases).onModuleInit();

    for (const id of [queued.id, running.id]) {
      expect(jobs.get(id)).toMatchObject({
        status: 'failed',
        phase: 'interrupted',
        errorCode: 'PROCESS_RESTARTED',
      });
      expect(jobs.get(id).completedAt).not.toBeNull();
    }
    expect(jobs.get(completed.id)).toEqual(completed);
  });

  it('recovers compiler and embedding index jobs when their durable checkpoint exists', () => {
    const compiler = jobs.create(projectId, 'compiler');
    const embedding = jobs.create(projectId, 'embedding_index');
    const database = databases.get(projectId);
    const now = new Date().toISOString();
    database
      .prepare(
        `INSERT INTO compiler_job_checkpoints(
          job_id, project_id, stage, data_json, created_at, updated_at
        ) VALUES (?, ?, 'extracting', ?, ?, ?)`,
      )
      .run(
        compiler.id,
        projectId,
        JSON.stringify({ jobId: compiler.id, projectId, stage: 'extracting' }),
        now,
        now,
      );
    database
      .prepare(
        `INSERT INTO embedding_index_checkpoints(
          job_id, project_id, stage, data_json, created_at, updated_at
        ) VALUES (?, ?, 'rebuilding', ?, ?, ?)`,
      )
      .run(
        embedding.id,
        projectId,
        JSON.stringify({ jobId: embedding.id, projectId, stage: 'rebuilding' }),
        now,
        now,
      );

    expect(jobs.recoverCompilerJobs()).toEqual([{ jobId: compiler.id, projectId }]);
    expect(jobs.recoverEmbeddingJobs()).toEqual([{ jobId: embedding.id, projectId }]);
    expect(jobs.get(compiler.id)).toMatchObject({ status: 'queued', phase: 'resume_extracting' });
    expect(jobs.get(embedding.id)).toMatchObject({ status: 'queued', phase: 'resume_rebuilding' });
  });
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
