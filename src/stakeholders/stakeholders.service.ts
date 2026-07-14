import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type {
  AssumptionEntry,
  Obligation,
  Relationship,
  Scenario,
  Stakeholder,
  StakeholderObligation,
} from '../domain/model';
import { DEFAULT_RULE_SET } from '../domain/model';
import type {
  assumptionSchema,
  obligationUpdateSchema,
  relationshipSchema,
  stakeholderObligationSchema,
  stakeholderSchema,
} from '../domain/schemas';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow, readJsonRows, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';

type StakeholderInput = z.infer<typeof stakeholderSchema>;
type RelationshipInput = z.infer<typeof relationshipSchema>;
type AssignmentInput = z.infer<typeof stakeholderObligationSchema>;
type ObligationInput = z.infer<typeof obligationUpdateSchema>;
type AssumptionInput = z.infer<typeof assumptionSchema>;

@Injectable()
export class StakeholdersService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
    private readonly evidenceState: EvidenceStateService,
  ) {}

  createStakeholder(projectId: string, input: StakeholderInput): Stakeholder {
    this.projects.assertMutable(projectId);
    const database = this.databases.get(projectId);
    const now = new Date().toISOString();
    const stakeholder: Stakeholder = {
      id: randomUUID(),
      projectId,
      ...input,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    try {
      transaction(database, () => {
        database
          .prepare(
            `INSERT INTO stakeholders(
              id, project_id, normalized_name, data_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            stakeholder.id,
            projectId,
            normalizeName(stakeholder.name),
            json(stakeholder),
            now,
            now,
          );
        this.syncAttributeAssumptions(stakeholder);
      });
    } catch (error) {
      throw duplicateName(error);
    }
    this.recordMutation(projectId, 'stakeholder.created', 'stakeholder', stakeholder.id, undefined, stakeholder);
    return stakeholder;
  }

  updateStakeholder(
    projectId: string,
    stakeholderId: string,
    input: StakeholderInput,
  ): Stakeholder {
    this.projects.assertMutable(projectId);
    const database = this.databases.get(projectId);
    const current = this.get<Stakeholder>(projectId, 'stakeholders', stakeholderId, 'STAKEHOLDER');
    const updated: Stakeholder = {
      ...current,
      ...input,
      id: current.id,
      projectId,
      version: current.version + 1,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };
    try {
      transaction(database, () => {
        database
          .prepare(
            `UPDATE stakeholders SET normalized_name = ?, data_json = ?, updated_at = ?
             WHERE id = ? AND project_id = ?`,
          )
          .run(normalizeName(updated.name), json(updated), updated.updatedAt, stakeholderId, projectId);
        this.syncAttributeAssumptions(updated);
      });
    } catch (error) {
      throw duplicateName(error);
    }
    this.recordMutation(projectId, 'stakeholder.updated', 'stakeholder', stakeholderId, current, updated);
    return updated;
  }

  createRelationship(projectId: string, input: RelationshipInput): Relationship {
    this.projects.assertMutable(projectId);
    this.get<Stakeholder>(projectId, 'stakeholders', input.sourceStakeholderId, 'STAKEHOLDER');
    this.get<Stakeholder>(projectId, 'stakeholders', input.targetStakeholderId, 'STAKEHOLDER');
    const database = this.databases.get(projectId);
    const now = new Date().toISOString();
    const relationship: Relationship = {
      id: randomUUID(),
      projectId,
      ...input,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    transaction(database, () => {
      database
        .prepare(
          `INSERT INTO relationships(
            id, project_id, source_stakeholder_id, target_stakeholder_id, type,
            data_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          relationship.id,
          projectId,
          relationship.sourceStakeholderId,
          relationship.targetStakeholderId,
          relationship.type,
          json(relationship),
          now,
          now,
        );
      this.syncDistributionAssumption(
        projectId,
        'relationship',
        relationship.id,
        'strength',
        relationship.strength,
        relationship.provenance,
      );
    });
    this.recordMutation(
      projectId,
      'relationship.created',
      'relationship',
      relationship.id,
      undefined,
      relationship,
    );
    return relationship;
  }

  updateRelationship(
    projectId: string,
    relationshipId: string,
    input: RelationshipInput,
  ): Relationship {
    this.projects.assertMutable(projectId);
    this.get<Stakeholder>(projectId, 'stakeholders', input.sourceStakeholderId, 'STAKEHOLDER');
    this.get<Stakeholder>(projectId, 'stakeholders', input.targetStakeholderId, 'STAKEHOLDER');
    const current = this.get<Relationship>(
      projectId,
      'relationships',
      relationshipId,
      'RELATIONSHIP',
    );
    const updated: Relationship = {
      ...current,
      ...input,
      id: current.id,
      projectId,
      version: current.version + 1,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };
    const database = this.databases.get(projectId);
    transaction(database, () => {
      database
        .prepare(
          `UPDATE relationships SET source_stakeholder_id = ?, target_stakeholder_id = ?,
           type = ?, data_json = ?, updated_at = ? WHERE id = ? AND project_id = ?`,
        )
        .run(
          updated.sourceStakeholderId,
          updated.targetStakeholderId,
          updated.type,
          json(updated),
          updated.updatedAt,
          relationshipId,
          projectId,
        );
      this.syncDistributionAssumption(
        projectId,
        'relationship',
        relationshipId,
        'strength',
        updated.strength,
        updated.provenance,
      );
    });
    this.recordMutation(
      projectId,
      'relationship.updated',
      'relationship',
      relationshipId,
      current,
      updated,
    );
    return updated;
  }

  updateObligation(projectId: string, obligationId: string, input: ObligationInput): Obligation {
    this.projects.assertMutable(projectId);
    const current = this.get<Obligation>(projectId, 'obligations', obligationId, 'OBLIGATION');
    const updated: Obligation = {
      ...current,
      ...input,
      id: current.id,
      projectId,
      version: current.version + 1,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };
    this.databases
      .get(projectId)
      .prepare('UPDATE obligations SET data_json = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run(json(updated), updated.updatedAt, obligationId, projectId);
    this.recordMutation(projectId, 'obligation.updated', 'obligation', obligationId, current, updated);
    return updated;
  }

  updateAssignment(projectId: string, assignmentId: string, input: AssignmentInput) {
    this.projects.assertMutable(projectId);
    const current = this.get<StakeholderObligation>(
      projectId,
      'stakeholder_obligations',
      assignmentId,
      'ASSIGNMENT',
    );
    const assignments = readJsonRows<StakeholderObligation>(
      this.databases.get(projectId),
      'SELECT data_json FROM stakeholder_obligations WHERE project_id = ?',
      projectId,
    );
    const available = new Set(assignments.map((assignment) => assignment.id));
    for (const prerequisiteId of input.mandatoryPrerequisiteAssignmentIds) {
      if (!available.has(prerequisiteId) || prerequisiteId === assignmentId) {
        throw new ConflictException({
          code: 'INVALID_ASSIGNMENT_PREREQUISITE',
          message: `Prerequisite assignment ${prerequisiteId} tidak valid.`,
        });
      }
    }
    const updated: StakeholderObligation = { ...current, ...input, id: current.id, projectId };
    const graph = new Map(
      assignments.map((assignment) => [
        assignment.id,
        assignment.id === assignmentId
          ? updated.mandatoryPrerequisiteAssignmentIds
          : assignment.mandatoryPrerequisiteAssignmentIds,
      ]),
    );
    if (hasCycle(graph)) {
      throw new ConflictException({
        code: 'PREREQUISITE_CYCLE',
        message: 'Dependency prerequisite membentuk siklus.',
      });
    }
    this.databases
      .get(projectId)
      .prepare(
        'UPDATE stakeholder_obligations SET data_json = ?, updated_at = ? WHERE id = ? AND project_id = ?',
      )
      .run(json(updated), new Date().toISOString(), assignmentId, projectId);
    this.recordMutation(projectId, 'assignment.updated', 'assignment', assignmentId, current, updated);
    return updated;
  }

  createAssumption(projectId: string, input: AssumptionInput): AssumptionEntry {
    this.projects.assertMutable(projectId);
    this.assertAssumptionScope(projectId, input.scopeType, input.scopeId);
    const now = new Date().toISOString();
    const assumption: AssumptionEntry = {
      id: randomUUID(),
      projectId,
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    this.databases
      .get(projectId)
      .prepare(
        `INSERT INTO assumptions(
          id, project_id, scope_type, scope_id, status, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        assumption.id,
        projectId,
        assumption.scopeType,
        assumption.scopeId,
        assumption.status,
        json(assumption),
        now,
        now,
      );
    this.recordMutation(projectId, 'assumption.created', 'assumption', assumption.id, undefined, assumption);
    return assumption;
  }

  updateAssumption(
    projectId: string,
    assumptionId: string,
    input: AssumptionInput,
  ): AssumptionEntry {
    this.projects.assertMutable(projectId);
    this.assertAssumptionScope(projectId, input.scopeType, input.scopeId);
    const current = this.get<AssumptionEntry>(
      projectId,
      'assumptions',
      assumptionId,
      'ASSUMPTION',
    );
    const updated: AssumptionEntry = {
      ...current,
      ...input,
      id: current.id,
      projectId,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };
    this.databases
      .get(projectId)
      .prepare(
        `UPDATE assumptions SET scope_type = ?, scope_id = ?, status = ?, data_json = ?,
         updated_at = ? WHERE id = ? AND project_id = ?`,
      )
      .run(
        updated.scopeType,
        updated.scopeId,
        updated.status,
        json(updated),
        updated.updatedAt,
        assumptionId,
        projectId,
      );
    this.recordMutation(
      projectId,
      'assumption.updated',
      'assumption',
      assumptionId,
      current,
      updated,
    );
    return updated;
  }

  private syncAttributeAssumptions(stakeholder: Stakeholder): void {
    for (const attribute of stakeholder.attributes) {
      this.syncDistributionAssumption(
        stakeholder.projectId,
        'stakeholder',
        stakeholder.id,
        attribute.key,
        attribute.distribution,
        attribute.provenance,
      );
    }
  }

  private assertAssumptionScope(
    projectId: string,
    scopeType: AssumptionEntry['scopeType'],
    scopeId: string,
  ): void {
    if (scopeType === 'rule') {
      if (scopeId === DEFAULT_RULE_SET.id) return;
      throw invalidAssumptionScope(scopeType, scopeId);
    }
    if (scopeType === 'event') {
      const eventExists = readJsonRows<Scenario>(
        this.databases.get(projectId),
        'SELECT data_json FROM scenarios WHERE project_id = ? ORDER BY version DESC',
        projectId,
      ).some((scenario) => scenario.events.some((event) => event.id === scopeId));
      if (eventExists) return;
      throw invalidAssumptionScope(scopeType, scopeId);
    }
    const table = {
      stakeholder: 'stakeholders',
      relationship: 'relationships',
      scenario: 'scenarios',
    }[scopeType];
    const idColumn = scopeType === 'scenario' ? 'id' : 'id';
    const exists = this.databases
      .get(projectId)
      .prepare(`SELECT 1 FROM ${table} WHERE project_id = ? AND ${idColumn} = ? LIMIT 1`)
      .get(projectId, scopeId);
    if (!exists) throw invalidAssumptionScope(scopeType, scopeId);
  }

  private syncDistributionAssumption(
    projectId: string,
    scopeType: AssumptionEntry['scopeType'],
    scopeId: string,
    key: string,
    distribution: AssumptionEntry['distribution'],
    provenance: AssumptionEntry['provenance'],
  ): void {
    if (provenance.kind === 'evidence') return;
    const database = this.databases.get(projectId);
    const existing = readJsonRow<AssumptionEntry>(
      database,
      `SELECT data_json FROM assumptions
       WHERE project_id = ? AND scope_type = ? AND scope_id = ? AND status = 'active'
         AND json_extract(data_json, '$.key') = ?
       ORDER BY created_at DESC LIMIT 1`,
      projectId,
      scopeType,
      scopeId,
      key,
    );
    const now = new Date().toISOString();
    if (existing) {
      const updated = { ...existing, distribution, provenance, updatedAt: now };
      database
        .prepare('UPDATE assumptions SET data_json = ?, updated_at = ? WHERE id = ?')
        .run(json(updated), now, existing.id);
      return;
    }
    const assumption: AssumptionEntry = {
      id: randomUUID(),
      projectId,
      scopeType,
      scopeId,
      key,
      distribution,
      provenance,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    database
      .prepare(
        `INSERT INTO assumptions(
          id, project_id, scope_type, scope_id, status, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(assumption.id, projectId, scopeType, scopeId, 'active', json(assumption), now, now);
  }

  private get<T>(
    projectId: string,
    table: string,
    id: string,
    resourceName: string,
  ): T {
    const value = readJsonRow<T>(
      this.databases.get(projectId),
      `SELECT data_json FROM ${table} WHERE id = ? AND project_id = ?`,
      id,
      projectId,
    );
    if (!value) {
      throw new NotFoundException({
        code: `${resourceName}_NOT_FOUND`,
        message: `${resourceName.toLowerCase()} tidak ditemukan.`,
      });
    }
    return value;
  }

  private recordMutation(
    projectId: string,
    action: string,
    objectType: string,
    objectId: string,
    before: unknown,
    after: unknown,
  ): void {
    this.audit.append(projectId, { action, objectType, objectId, before, after });
    this.evidenceState.invalidate(projectId, action, objectId);
  }
}

function normalizeName(name: string): string {
  return name.normalize('NFKC').toLocaleLowerCase('id-ID').replace(/\s+/g, ' ').trim();
}

function duplicateName(error: unknown): ConflictException {
  if (
    !(error instanceof Error) ||
    !error.message.includes('UNIQUE constraint failed: stakeholders.project_id')
  ) {
    throw error;
  }
  return new ConflictException({
    code: 'STAKEHOLDER_NAME_CONFLICT',
    message: 'Nama stakeholder sudah digunakan pada project ini.',
    details: error.message.slice(0, 300),
  });
}

function hasCycle(graph: Map<string, string[]>): boolean {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dependency of graph.get(id) ?? []) {
      if (visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return [...graph.keys()].some(visit);
}

function invalidAssumptionScope(scopeType: string, scopeId: string): NotFoundException {
  return new NotFoundException({
    code: 'ASSUMPTION_SCOPE_NOT_FOUND',
    message: `Scope ${scopeType} ${scopeId} tidak ditemukan pada project ini.`,
  });
}
