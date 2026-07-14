import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { JobResponse, JobStatus, JobType } from '../contracts/api-contract';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRow } from '../persistence/json-store';

@Injectable()
export class JobsService {
  constructor(private readonly databases: DatabaseManagerService) {}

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

function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}
