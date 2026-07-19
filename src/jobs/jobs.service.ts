import { Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { JobResponse, JobStatus, JobType } from '../contracts/api-contract';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRow, readJsonRows } from '../persistence/json-store';

type ResumableJobType = 'document_import' | 'compiler' | 'embedding_index';

interface RecoveryState {
  documentImports: Array<{ jobId: string; documentId: string }>;
  compilerJobs: Array<{ jobId: string; projectId: string }>;
  embeddingJobs: Array<{ jobId: string; projectId: string }>;
}

@Injectable()
export class JobsService implements OnModuleInit {
  private recovery: RecoveryState | null = null;

  constructor(private readonly databases: DatabaseManagerService) {}

  onModuleInit(): void {
    this.recoverInterruptedJobs();
  }

  recoverDocumentImports(): Array<{ jobId: string; documentId: string }> {
    return this.recoverInterruptedJobs().documentImports.map((entry) => ({ ...entry }));
  }

  recoverCompilerJobs(): Array<{ jobId: string; projectId: string }> {
    return this.recoverInterruptedJobs().compilerJobs.map((entry) => ({ ...entry }));
  }

  recoverEmbeddingJobs(): Array<{ jobId: string; projectId: string }> {
    return this.recoverInterruptedJobs().embeddingJobs.map((entry) => ({ ...entry }));
  }

  private recoverInterruptedJobs(): RecoveryState {
    if (this.recovery) return this.recovery;
    const completedAt = new Date().toISOString();
    const recovery: RecoveryState = {
      documentImports: [],
      compilerJobs: [],
      embeddingJobs: [],
    };
    for (const projectId of this.databases.listProjectIds()) {
      const database = this.databases.get(projectId);
      const interrupted = readJsonRows<JobResponse>(
        database,
        "SELECT data_json FROM jobs WHERE status IN ('queued', 'running') ORDER BY created_at ASC",
      );
      if (interrupted.length === 0) continue;

      const update = database.prepare(
        'UPDATE jobs SET status = ?, data_json = ?, updated_at = ? WHERE id = ?',
      );
      database.exec('BEGIN IMMEDIATE');
      try {
        for (const job of interrupted) {
          const checkpoint = isResumableJobType(job.type)
            ? checkpointFor(database, job.type, job.id, projectId)
            : undefined;
          if (checkpoint?.stage === 'completed') {
            const completed: JobResponse = {
              ...job,
              status: 'completed',
              progress: 1,
              phase: 'completed',
              resultRef: checkpoint.resultRef,
              errorCode: null,
              errorMessage: null,
              completedAt,
            };
            update.run(completed.status, json(completed), completedAt, completed.id);
            continue;
          }
          if (checkpoint && checkpoint.stage !== 'completed' && !job.cancelRequested) {
            const recovered: JobResponse = {
              ...job,
              status: 'queued',
              phase: `resume_${checkpoint.stage}`,
              errorCode: null,
              errorMessage: null,
              startedAt: null,
              completedAt: null,
            };
            update.run(recovered.status, json(recovered), completedAt, recovered.id);
            if (job.type === 'document_import') {
              recovery.documentImports.push({
                jobId: recovered.id,
                documentId: checkpoint.documentId,
              });
            } else if (job.type === 'compiler') {
              recovery.compilerJobs.push({ jobId: recovered.id, projectId });
            } else {
              recovery.embeddingJobs.push({ jobId: recovered.id, projectId });
            }
            continue;
          }
          if (checkpoint && job.cancelRequested) {
            const cancelled: JobResponse = {
              ...job,
              status: 'cancelled',
              phase: 'cancelled',
              completedAt,
            };
            update.run(cancelled.status, json(cancelled), completedAt, cancelled.id);
            continue;
          }
          const recovered: JobResponse = {
            ...job,
            status: 'failed',
            phase: 'interrupted',
            errorCode: 'PROCESS_RESTARTED',
            errorMessage:
              'Proses lokal berhenti sebelum job selesai. Jalankan ulang operasi untuk melanjutkan.',
            completedAt,
          };
          update.run(recovered.status, json(recovered), completedAt, recovered.id);
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
    this.recovery = recovery;
    return recovery;
  }

  create(projectId: string, type: JobType, phase = 'queued'): JobResponse {
    const database = this.databases.get(projectId);
    const now = new Date().toISOString();
    const job: JobResponse = {
      id: randomUUID(),
      projectId,
      type,
      status: 'queued',
      progress: 0,
      phase,
      cancelRequested: false,
      resultRef: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      startedAt: null,
      completedAt: null,
    };
    database
      .prepare(
        `INSERT INTO jobs(id, project_id, type, status, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(job.id, projectId, type, job.status, json(job), now, now);
    this.databases.registerResource('jobs', job.id, projectId);
    return job;
  }

  get(jobId: string): JobResponse {
    const projectId = this.databases.locateProjectContaining('jobs', jobId);
    const job = readJsonRow<JobResponse>(
      this.databases.get(projectId),
      'SELECT data_json FROM jobs WHERE id = ?',
      jobId,
    );
    if (!job) {
      throw this.notFound();
    }
    return job;
  }

  update(
    jobId: string,
    patch: Partial<
      Pick<
        JobResponse,
        | 'status'
        | 'progress'
        | 'phase'
        | 'cancelRequested'
        | 'resultRef'
        | 'errorCode'
        | 'errorMessage'
        | 'startedAt'
        | 'completedAt'
      >
    >,
  ): JobResponse {
    const current = this.get(jobId);
    const database = this.databases.get(current.projectId);
    const updated: JobResponse = {
      ...current,
      ...patch,
      progress: Math.min(1, Math.max(0, patch.progress ?? current.progress)),
    };
    database
      .prepare('UPDATE jobs SET status = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run(updated.status, json(updated), new Date().toISOString(), jobId);
    return updated;
  }

  start(jobId: string, phase: string): JobResponse {
    return this.update(jobId, {
      status: 'running',
      phase,
      startedAt: new Date().toISOString(),
    });
  }

  progress(jobId: string, progress: number, phase: string): JobResponse {
    const current = this.get(jobId);
    if (isTerminal(current.status)) {
      return current;
    }
    return this.update(jobId, { progress, phase });
  }

  complete(jobId: string, resultRef: string): JobResponse {
    return this.update(jobId, {
      status: 'completed',
      progress: 1,
      phase: 'completed',
      resultRef,
      completedAt: new Date().toISOString(),
    });
  }

  fail(jobId: string, code: string, message: string): JobResponse {
    return this.update(jobId, {
      status: 'failed',
      phase: 'failed',
      errorCode: code,
      errorMessage: message.slice(0, 1_000),
      completedAt: new Date().toISOString(),
    });
  }

  requestCancel(jobId: string): JobResponse {
    const current = this.get(jobId);
    if (isTerminal(current.status)) {
      return current;
    }
    return this.update(jobId, { cancelRequested: true, phase: 'cancelling' });
  }

  cancel(jobId: string): JobResponse {
    return this.update(jobId, {
      status: 'cancelled',
      phase: 'cancelled',
      cancelRequested: true,
      completedAt: new Date().toISOString(),
    });
  }

  isCancellationRequested(jobId: string): boolean {
    return this.get(jobId).cancelRequested;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({ code: 'JOB_NOT_FOUND', message: 'Job tidak ditemukan.' });
  }
}

function isResumableJobType(type: JobResponse['type']): type is ResumableJobType {
  return type === 'document_import' || type === 'compiler' || type === 'embedding_index';
}

function checkpointFor(
  database: ReturnType<DatabaseManagerService['get']>,
  type: ResumableJobType,
  jobId: string,
  projectId: string,
): { documentId: string; stage: string; resultRef: string } | undefined {
  if (type === 'document_import') {
    const row = database
      .prepare(
        `SELECT document_id, stage FROM document_import_checkpoints
         WHERE job_id = ? AND project_id = ?`,
      )
      .get(jobId, projectId) as { document_id: string; stage: string } | undefined;
    return row
      ? { documentId: row.document_id, stage: row.stage, resultRef: row.document_id }
      : undefined;
  }
  const table = type === 'compiler' ? 'compiler_job_checkpoints' : 'embedding_index_checkpoints';
  const row = database
    .prepare(`SELECT stage FROM ${table} WHERE job_id = ? AND project_id = ?`)
    .get(jobId, projectId) as { stage: string } | undefined;
  return row ? { documentId: '', stage: row.stage, resultRef: projectId } : undefined;
}

function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}
