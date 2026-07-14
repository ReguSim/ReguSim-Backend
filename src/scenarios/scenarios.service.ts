import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type {
  EvidenceSnapshotResponse,
  ScenarioValidationResponse,
} from '../contracts/api-contract';
import {
  DEFAULT_RULE_SET,
  type AssumptionEntry,
  type DocumentRecord,
  type Obligation,
  type Relationship,
  type Scenario,
  type SimulationSnapshot,
  type Stakeholder,
  type StakeholderObligation,
} from '../domain/model';
import type { upsertScenarioSchema } from '../domain/schemas';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow, readJsonRows } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { type ScenarioValidationContext, validateScenario } from './scenario-validation';

type UpsertScenarioInput = z.infer<typeof upsertScenarioSchema>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class ScenariosService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
    private readonly evidenceState: EvidenceStateService,
  ) {}

  upsert(projectId: string, scenarioId: string, input: UpsertScenarioInput): Scenario {
    this.assertScenarioId(scenarioId);
    this.projects.assertMutable(projectId);
    const database = this.databases.get(projectId);
    const latest = this.findLatest(projectId, scenarioId);
    const now = new Date().toISOString();
    const version = latest?.status === 'frozen' ? latest.version + 1 : (latest?.version ?? 1);
    const latestSnapshot = readJsonRow<EvidenceSnapshotResponse>(
      database,
      'SELECT data_json FROM evidence_snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
      projectId,
    );
    const scenario: Scenario = {
      id: scenarioId,
      projectId,
      name: input.name,
      version,
      status: 'draft',
      policyObjective: input.policyObjective,
      startDate: input.startDate,
      horizonDays: input.horizonDays,
      selectedDocumentIds: [...input.selectedDocumentIds],
      stakeholderIds: [...input.stakeholderIds],
      obligationIds: [...input.obligationIds],
      assignmentIds: [...input.assignmentIds],
      parameters: structuredClone(input.parameters),
      events: input.events.map((event) => ({
        ...structuredClone(event),
        id: event.id ?? randomUUID(),
        parentEventId: null,
        hop: 0,
      })),
      evidenceSnapshotVersion: latestSnapshot?.version ?? null,
      ruleSetVersion: input.ruleSetVersion,
      randomSeed: input.randomSeed,
      runCount: input.runCount,
      author: input.author,
      createdAt: latest && latest.status !== 'frozen' ? latest.createdAt : now,
      updatedAt: now,
    };
    const validation = validateScenario(scenario, this.validationContext(projectId));
    scenario.status = validation.valid ? 'ready' : 'draft';

    if (latest && latest.status !== 'frozen') {
      database
        .prepare(
          `UPDATE scenarios SET status = ?, data_json = ?, updated_at = ?
           WHERE project_id = ? AND id = ? AND version = ?`,
        )
        .run(scenario.status, json(scenario), now, projectId, scenarioId, version);
    } else {
      database
        .prepare(
          `INSERT INTO scenarios(row_id, id, project_id, version, status, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          scenario.id,
          projectId,
          scenario.version,
          scenario.status,
          json(scenario),
          scenario.createdAt,
          scenario.updatedAt,
        );
    }
    this.audit.append(projectId, {
      action:
        latest && latest.status !== 'frozen' ? 'scenario.updated' : 'scenario.version_created',
      objectType: 'scenario',
      objectId: scenario.id,
      before: latest && latest.status !== 'frozen' ? latest : undefined,
      after: scenario,
      details: { version: scenario.version, status: scenario.status },
    });
    return scenario;
  }

  validateById(scenarioId: string): ScenarioValidationResponse {
    const scenario = this.getLatest(scenarioId);
    return validateScenario(scenario, this.validationContext(scenario.projectId));
  }

  freeze(scenarioId: string): Scenario {
    const current = this.getLatest(scenarioId);
    this.projects.assertMutable(current.projectId);
    const validation = validateScenario(current, this.validationContext(current.projectId));
    if (!validation.valid) {
      throw new UnprocessableEntityException({
        code: 'SCENARIO_NOT_RUNNABLE',
        message: 'Scenario belum memenuhi invariant untuk simulasi.',
        details: validation,
      });
    }
    if (current.status === 'frozen') {
      return current;
    }
    const frozen: Scenario = {
      ...current,
      status: 'frozen',
      updatedAt: new Date().toISOString(),
    };
    this.databases
      .get(current.projectId)
      .prepare(
        `UPDATE scenarios SET status = ?, data_json = ?, updated_at = ?
         WHERE project_id = ? AND id = ? AND version = ?`,
      )
      .run(
        frozen.status,
        json(frozen),
        frozen.updatedAt,
        frozen.projectId,
        frozen.id,
        frozen.version,
      );
    this.audit.append(current.projectId, {
      action: 'scenario.frozen',
      objectType: 'scenario',
      objectId: current.id,
      before: current,
      after: frozen,
      details: { version: frozen.version },
    });
    return frozen;
  }

  getLatest(scenarioId: string): Scenario {
    this.assertScenarioId(scenarioId);
    const projectId = this.databases.locateProjectContaining('scenarios', scenarioId);
    const scenario = this.findLatest(projectId, scenarioId);
    if (!scenario) {
      throw this.notFound();
    }
    return scenario;
  }

  getVersion(scenarioId: string, version: number): Scenario {
    this.assertScenarioId(scenarioId);
    const projectId = this.databases.locateProjectContaining('scenarios', scenarioId);
    const scenario = readJsonRow<Scenario>(
      this.databases.get(projectId),
      'SELECT data_json FROM scenarios WHERE project_id = ? AND id = ? AND version = ?',
      projectId,
      scenarioId,
      version,
    );
    if (!scenario) {
      throw this.notFound();
    }
    return scenario;
  }

  listVersions(projectId: string, scenarioId: string): Scenario[] {
    this.assertScenarioId(scenarioId);
    return readJsonRows<Scenario>(
      this.databases.get(projectId),
      'SELECT data_json FROM scenarios WHERE project_id = ? AND id = ? ORDER BY version',
      projectId,
      scenarioId,
    );
  }

  buildSnapshot(scenario: Scenario): SimulationSnapshot {
    if (scenario.status !== 'frozen' || !scenario.evidenceSnapshotVersion) {
      throw new UnprocessableEntityException({
        code: 'SCENARIO_NOT_FROZEN',
        message: 'Snapshot simulasi hanya dapat dibuat dari scenario dan evidence yang dibekukan.',
      });
    }
    const database = this.databases.get(scenario.projectId);
    const storedEvidence = readJsonRow<EvidenceSnapshotResponse>(
      database,
      'SELECT data_json FROM evidence_snapshots WHERE project_id = ? AND version = ?',
      scenario.projectId,
      scenario.evidenceSnapshotVersion,
    );
    if (!storedEvidence) {
      throw new UnprocessableEntityException({
        code: 'EVIDENCE_SNAPSHOT_NOT_FOUND',
        message: 'Evidence snapshot scenario tidak lagi tersedia.',
      });
    }
    const evidence = this.evidenceState.decorate(scenario.projectId, storedEvidence);
    if (!evidence.valid) {
      throw new UnprocessableEntityException({
        code: 'EVIDENCE_SNAPSHOT_INVALIDATED',
        message: 'Evidence snapshot scenario sudah diinvalidasi oleh perubahan model input.',
        details: {
          evidenceSnapshotVersion: evidence.version,
          invalidatedAt: evidence.invalidatedAt,
          invalidationReason: evidence.invalidationReason,
        },
      });
    }
    const documents = this.selected<DocumentRecord>(
      scenario.projectId,
      'documents',
      scenario.selectedDocumentIds,
    );
    return {
      scenario: structuredClone(scenario),
      stakeholders: this.selected<Stakeholder>(
        scenario.projectId,
        'stakeholders',
        scenario.stakeholderIds,
      ),
      obligations: this.selected<Obligation>(
        scenario.projectId,
        'obligations',
        scenario.obligationIds,
      ),
      assignments: this.selected<StakeholderObligation>(
        scenario.projectId,
        'stakeholder_obligations',
        scenario.assignmentIds,
      ),
      relationships: readJsonRows<Relationship>(
        database,
        `SELECT data_json FROM relationships
         WHERE project_id = ?
           AND source_stakeholder_id IN (${placeholders(scenario.stakeholderIds.length)})
           AND target_stakeholder_id IN (${placeholders(scenario.stakeholderIds.length)})
         ORDER BY created_at`,
        scenario.projectId,
        ...scenario.stakeholderIds,
        ...scenario.stakeholderIds,
      ),
      assumptions: readJsonRows<AssumptionEntry>(
        database,
        `SELECT data_json FROM assumptions
         WHERE project_id = ? AND status = 'active' ORDER BY created_at, id`,
        scenario.projectId,
      ),
      ruleSet: structuredClone(DEFAULT_RULE_SET),
      documentHashes: documents.map((document) => document.sha256).sort(),
      evidenceSnapshotVersion: evidence.version,
      stakeholderModelVersion: evidence.stakeholderModelVersion,
      compilerVersion: 'regulatory-compiler-v1',
      modelManifest: null,
      embeddingManifest: null,
      applicationVersion: '0.1.0',
      locale: 'id-ID',
      timezone: 'Asia/Jakarta',
    };
  }

  private validationContext(projectId: string): ScenarioValidationContext {
    const database = this.databases.get(projectId);
    return {
      documents: readJsonRows<DocumentRecord>(
        database,
        'SELECT data_json FROM documents WHERE project_id = ? ORDER BY created_at',
        projectId,
      ),
      stakeholders: readJsonRows<Stakeholder>(
        database,
        'SELECT data_json FROM stakeholders WHERE project_id = ? ORDER BY created_at',
        projectId,
      ),
      obligations: readJsonRows<Obligation>(
        database,
        'SELECT data_json FROM obligations WHERE project_id = ? ORDER BY created_at',
        projectId,
      ),
      assignments: readJsonRows<StakeholderObligation>(
        database,
        'SELECT data_json FROM stakeholder_obligations WHERE project_id = ? ORDER BY created_at',
        projectId,
      ),
      evidenceSnapshots: readJsonRows<EvidenceSnapshotResponse>(
        database,
        'SELECT data_json FROM evidence_snapshots WHERE project_id = ? ORDER BY created_at',
        projectId,
      ).map((snapshot) => this.evidenceState.decorate(projectId, snapshot)),
      ruleSet: structuredClone(DEFAULT_RULE_SET),
    };
  }

  private selected<T>(projectId: string, table: string, ids: string[]): T[] {
    if (ids.length === 0) {
      return [];
    }
    return readJsonRows<T>(
      this.databases.get(projectId),
      `SELECT data_json FROM ${table} WHERE project_id = ? AND id IN (${placeholders(ids.length)}) ORDER BY created_at`,
      projectId,
      ...ids,
    );
  }

  private findLatest(projectId: string, scenarioId: string): Scenario | null {
    return readJsonRow<Scenario>(
      this.databases.get(projectId),
      `SELECT data_json FROM scenarios
       WHERE project_id = ? AND id = ? ORDER BY version DESC LIMIT 1`,
      projectId,
      scenarioId,
    );
  }

  private assertScenarioId(scenarioId: string): void {
    if (!UUID_PATTERN.test(scenarioId)) {
      throw this.notFound();
    }
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'SCENARIO_NOT_FOUND',
      message: 'Scenario tidak ditemukan.',
    });
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}
