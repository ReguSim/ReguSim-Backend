import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type {
  AssumptionEntry,
  BaselineBinding,
  CompilerCandidate,
  DocumentRecord,
  Obligation,
  Project,
  Relationship,
  Scenario,
  Stakeholder,
  StakeholderObligation,
} from '../domain/model';
import type {
  EvidenceSnapshotResponse,
  JobResponse,
  ProjectSummary,
  WorkspaceResponse,
} from '../contracts/api-contract';
import type { createProjectSchema, updateProjectSchema } from '../domain/schemas';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow, readJsonRows, transaction } from '../persistence/json-store';
import { CURRENT_SCHEMA_VERSION } from '../persistence/migrations';
import {
  ContextPackRegistryService,
  DEFAULT_BASELINE_PACK_ID,
  DEFAULT_BASELINE_VERSION,
} from '../persistence/context-pack-registry.service';

type CreateProjectInput = z.infer<typeof createProjectSchema>;
type UpdateProjectInput = z.infer<typeof updateProjectSchema>;

@Injectable()
export class ProjectsService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly audit: AuditService,
    private readonly evidenceState?: EvidenceStateService,
    @Optional() private readonly contextPacks?: ContextPackRegistryService,
  ) {}

  create(input: CreateProjectInput, idempotencyKey?: string): ProjectSummary {
    if (idempotencyKey) {
      validateIdempotencyKey(idempotencyKey);
      const existing = this.findIdempotentProjectCreation(idempotencyKey);
      if (existing) {
        if (!sameProjectInput(existing, input)) {
          throw new ConflictException({
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: 'Idempotency key telah dipakai untuk payload project yang berbeda.',
          });
        }
        return this.summary(existing);
      }
    }
    const id = randomUUID();
    const database = this.databases.createProjectDatabase(id);
    const now = new Date().toISOString();
    const baselineBinding = this.defaultBaselineBinding(now);
    const project: Project = {
      id,
      name: input.name,
      description: input.description,
      policyQuestion: input.policyQuestion,
      classification: input.classification,
      retentionDays: input.retentionDays,
      status: 'active',
      baselineBinding,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      createdAt: now,
      updatedAt: now,
    };
    transaction(database, () => {
      database
        .prepare(
          `INSERT INTO projects(id, name, status, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(project.id, project.name, project.status, json(project), now, now);
      database
        .prepare(
          `INSERT INTO project_context_bindings(
             id, project_id, pack_id, pack_version, snapshot_hash, data_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          project.id,
          baselineBinding.packId,
          baselineBinding.version,
          baselineBinding.snapshotHash,
          json(baselineBinding),
          baselineBinding.boundAt,
        );
      if (idempotencyKey) {
        database
          .prepare(
            `INSERT INTO idempotency_keys(key, project_id, action, resource_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(idempotencyKey, id, 'project.create', id, now);
      }
    });
    this.audit.append(id, {
      action: 'project.created',
      objectType: 'project',
      objectId: id,
      after: project,
      details: {
        classification: project.classification,
        baselinePackId: baselineBinding.packId,
        baselineVersion: baselineBinding.version,
      },
    });
    return this.summary(project);
  }

  list(): ProjectSummary[] {
    return this.databases.listProjectIds().map((projectId) => this.summary(this.get(projectId)));
  }

  get(projectId: string): Project {
    const project = readJsonRow<Project>(
      this.databases.get(projectId),
      'SELECT data_json FROM projects WHERE id = ?',
      projectId,
    );
    if (!project) {
      throw new NotFoundException({
        code: 'PROJECT_NOT_FOUND',
        message: 'Project tidak ditemukan.',
      });
    }
    return this.withBaselineBinding(project);
  }

  getSummary(projectId: string): ProjectSummary {
    return this.summary(this.get(projectId));
  }

  update(projectId: string, input: UpdateProjectInput): ProjectSummary {
    const database = this.databases.get(projectId);
    const current = this.get(projectId);
    const updated: Project = {
      ...current,
      ...input,
      id: current.id,
      status: current.status,
      schemaVersion: current.schemaVersion,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };
    database
      .prepare('UPDATE projects SET name = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run(updated.name, json(updated), updated.updatedAt, projectId);
    this.audit.append(projectId, {
      action: 'project.updated',
      objectType: 'project',
      objectId: projectId,
      before: current,
      after: updated,
    });
    return this.summary(updated);
  }

  setStatus(projectId: string, status: Project['status']): ProjectSummary {
    const database = this.databases.get(projectId);
    const current = this.get(projectId);
    const updated = { ...current, status, updatedAt: new Date().toISOString() };
    database
      .prepare('UPDATE projects SET status = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run(status, json(updated), updated.updatedAt, projectId);
    this.audit.append(projectId, {
      action: status === 'archived' ? 'project.archived' : 'project.reopened',
      objectType: 'project',
      objectId: projectId,
      before: current,
      after: updated,
    });
    return this.summary(updated);
  }

  delete(projectId: string, confirmProjectId: string): { projectId: string; deleted: true } {
    if (projectId !== confirmProjectId) {
      throw new ConflictException({
        code: 'DELETE_CONFIRMATION_MISMATCH',
        message: 'Konfirmasi project ID tidak cocok.',
      });
    }
    const current = this.get(projectId);
    this.audit.append(projectId, {
      action: 'project.deleted',
      objectType: 'project',
      objectId: projectId,
      before: current,
      details: { localDeletionRequested: true },
    });
    this.databases.deleteProjectDirectory(projectId);
    return { projectId, deleted: true };
  }

  workspace(projectId: string): WorkspaceResponse {
    const database = this.databases.get(projectId);
    const latestSnapshot = readJsonRow<EvidenceSnapshotResponse>(
      database,
      'SELECT data_json FROM evidence_snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
      projectId,
    );
    const latestBatch = database
      .prepare(
        'SELECT id FROM simulation_batches WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(projectId) as { id: string } | undefined;
    return {
      project: this.get(projectId),
      documents: this.all<DocumentRecord>(projectId, 'documents'),
      compilerCandidates: this.all<CompilerCandidate>(projectId, 'compiler_candidates'),
      stakeholders: this.all<Stakeholder>(projectId, 'stakeholders'),
      obligations: this.all<Obligation>(projectId, 'obligations'),
      relationships: this.all<Relationship>(projectId, 'relationships'),
      assignments: this.all<StakeholderObligation>(projectId, 'stakeholder_obligations'),
      scenarios: this.all<Scenario>(projectId, 'scenarios'),
      jobs: this.all<JobResponse>(projectId, 'jobs'),
      assumptions: this.all<AssumptionEntry>(projectId, 'assumptions'),
      auditEntries: this.audit.list(projectId),
      evidenceSnapshot: latestSnapshot
        ? (this.evidenceState?.decorate(projectId, latestSnapshot) ??
          normalizeEvidence(latestSnapshot))
        : null,
      latestSimulationBatchId: latestBatch?.id ?? null,
    };
  }

  assertMutable(projectId: string): void {
    if (this.get(projectId).status === 'archived') {
      throw new ConflictException({
        code: 'PROJECT_ARCHIVED',
        message: 'Project diarsipkan dan bersifat read-only. Buka kembali sebelum mengubah data.',
      });
    }
  }

  withIdempotency<T>(
    projectId: string,
    action: string,
    key: string | undefined,
    create: () => { id: string; value: T },
    load: (id: string) => T,
  ): T {
    if (!key) {
      return create().value;
    }
    if (key.length > 200 || !/^[a-zA-Z0-9._:-]+$/.test(key)) {
      throw new ConflictException({
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'Idempotency key tidak valid.',
      });
    }
    const database = this.databases.get(projectId);
    const existing = database
      .prepare('SELECT action, resource_id FROM idempotency_keys WHERE key = ? AND project_id = ?')
      .get(key, projectId) as { action: string; resource_id: string } | undefined;
    if (existing) {
      if (existing.action !== action) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'Idempotency key telah dipakai untuk aksi lain.',
        });
      }
      return load(existing.resource_id);
    }
    return transaction(database, () => {
      const created = create();
      database
        .prepare(
          'INSERT INTO idempotency_keys(key, project_id, action, resource_id, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(key, projectId, action, created.id, new Date().toISOString());
      return created.value;
    });
  }

  private summary(project: Project): ProjectSummary {
    const database = this.databases.get(project.id);
    const count = (table: string, extra = ''): number => {
      const row = database
        .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ? ${extra}`)
        .get(project.id) as { count: number };
      return Number(row.count);
    };
    return {
      ...project,
      counts: {
        documents: count('documents'),
        pendingCandidates: count('compiler_candidates', "AND review_status = 'pending'"),
        stakeholders: count('stakeholders'),
        obligations: count('obligations'),
        scenarios: count('scenarios'),
        simulations: count('simulation_batches'),
      },
    };
  }

  private findIdempotentProjectCreation(key: string): Project | null {
    for (const projectId of this.databases.listProjectIds()) {
      const database = this.databases.get(projectId);
      const existing = database
        .prepare(
          `SELECT resource_id FROM idempotency_keys
           WHERE key = ? AND action = 'project.create' AND project_id = ?`,
        )
        .get(key, projectId) as { resource_id: string } | undefined;
      if (!existing) continue;
      if (existing.resource_id !== projectId) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_LEDGER_INVALID',
          message: 'Ledger idempotency project tidak konsisten.',
        });
      }
      return this.get(projectId);
    }
    return null;
  }

  private all<T>(projectId: string, table: string): T[] {
    return readJsonRows<T>(
      this.databases.get(projectId),
      `SELECT data_json FROM ${table} WHERE project_id = ? ORDER BY created_at`,
      projectId,
    );
  }

  private withBaselineBinding(project: Project): Project {
    if (project.baselineBinding) return project;
    const database = this.databases.get(project.id);
    const stored = readJsonRow<BaselineBinding>(
      database,
      'SELECT data_json FROM project_context_bindings WHERE project_id = ?',
      project.id,
    );
    if (stored) return { ...project, baselineBinding: stored };

    // Legacy projects are bound exactly once when first opened after migration.
    const binding = this.defaultBaselineBinding(new Date().toISOString());
    const updated: Project = {
      ...project,
      baselineBinding: binding,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
    };
    transaction(database, () => {
      database
        .prepare(
          `INSERT INTO project_context_bindings(
             id, project_id, pack_id, pack_version, snapshot_hash, data_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          project.id,
          binding.packId,
          binding.version,
          binding.snapshotHash,
          json(binding),
          binding.boundAt,
        );
      database
        .prepare('UPDATE projects SET data_json = ?, updated_at = ? WHERE id = ?')
        .run(json(updated), updated.updatedAt, project.id);
    });
    return updated;
  }

  private defaultBaselineBinding(boundAt: string): BaselineBinding {
    if (this.contextPacks) return this.contextPacks.defaultBinding(boundAt);
    // Unit-level legacy constructors do not own the global registry; application wiring always does.
    return {
      packId: DEFAULT_BASELINE_PACK_ID,
      version: DEFAULT_BASELINE_VERSION,
      snapshotHash: 'test-only-unresolved-baseline',
      boundAt,
    };
  }
}

function sameProjectInput(project: Project, input: CreateProjectInput): boolean {
  return (
    project.name === input.name &&
    project.description === input.description &&
    project.policyQuestion === input.policyQuestion &&
    project.classification === input.classification &&
    project.retentionDays === input.retentionDays
  );
}

function validateIdempotencyKey(key: string): void {
  if (key.length > 200 || !/^[a-zA-Z0-9._:-]+$/.test(key)) {
    throw new ConflictException({
      code: 'INVALID_IDEMPOTENCY_KEY',
      message: 'Idempotency key tidak valid.',
    });
  }
}

function normalizeEvidence(snapshot: EvidenceSnapshotResponse): EvidenceSnapshotResponse {
  return {
    ...snapshot,
    valid: snapshot.valid ?? true,
    invalidatedAt: snapshot.invalidatedAt ?? null,
    invalidationReason: snapshot.invalidationReason ?? null,
  };
}
