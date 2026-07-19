import {
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type {
  EvidenceSnapshotResponse,
  ScenarioValidationResponse,
} from '../contracts/api-contract';
import {
  DEFAULT_RULE_SET,
  type AssumptionEntry,
  type CompilerCandidate,
  type DocumentRecord,
  type Obligation,
  type Relationship,
  type Scenario,
  type SimulationSnapshot,
  type Stakeholder,
  type StakeholderObligation,
  type FocusRegulation,
  type PolicyDelta,
} from '../domain/model';
import type { upsertScenarioSchema } from '../domain/schemas';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { ContextPackRegistryService } from '../persistence/context-pack-registry.service';
import { json, readJsonRow, readJsonRows, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { ExactVectorIndex } from '../retrieval/exact-vector-index';
import { type ScenarioValidationContext, validateScenario } from './scenario-validation';
import { GraphCompositionService } from '../graph/graph-composition.service';

type UpsertScenarioInput = z.infer<typeof upsertScenarioSchema>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class ScenariosService {
  private readonly vectorIndex: ExactVectorIndex;

  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
    private readonly evidenceState: EvidenceStateService,
    @Optional() vectorIndex?: ExactVectorIndex,
    @Optional() private readonly graphComposition?: GraphCompositionService,
    @Optional() private readonly contextPacks?: ContextPackRegistryService,
  ) {
    this.vectorIndex = vectorIndex ?? new ExactVectorIndex(databases);
  }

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

    transaction(database, () => {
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
      this.syncScenarioAssumptions(scenario, latest);
    });
    this.databases.registerResource('scenarios', scenario.id, projectId);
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
    const stakeholders = this.selected<Stakeholder>(
      scenario.projectId,
      'stakeholders',
      scenario.stakeholderIds,
    );
    const obligations = this.selected<Obligation>(
      scenario.projectId,
      'obligations',
      scenario.obligationIds,
    );
    const assignments = this.selected<StakeholderObligation>(
      scenario.projectId,
      'stakeholder_obligations',
      scenario.assignmentIds,
    );
    const relationships = readJsonRows<Relationship>(
      database,
      `SELECT data_json FROM relationships
       WHERE project_id = ?
         AND source_stakeholder_id IN (${placeholders(scenario.stakeholderIds.length)})
         AND target_stakeholder_id IN (${placeholders(scenario.stakeholderIds.length)})
       ORDER BY created_at`,
      scenario.projectId,
      ...scenario.stakeholderIds,
      ...scenario.stakeholderIds,
    );
    const assumptions = this.canonicalSnapshotAssumptions(scenario, stakeholders, relationships);
    const acceptedPassageIds = this.selectedEvidencePassageIds(
      scenario.projectId,
      evidence.acceptedPassageIds ?? [],
      scenario.selectedDocumentIds,
    );
    const manifestLimitations = [...(evidence.limitations ?? [])];
    const compilerManifests = structuredClone(evidence.compilerManifests ?? []);
    const evidenceModelManifest =
      evidence.modelManifest ?? compilerManifests[0]?.modelManifest ?? null;
    const evidencePromptManifest =
      evidence.promptManifest ?? compilerManifests[0]?.promptManifest ?? null;
    const modelManifest =
      compilerManifests.length <= 1 &&
      evidenceModelManifest &&
      exactModelDigest(evidenceModelManifest.version)
        ? structuredClone(evidenceModelManifest)
        : null;
    const promptManifest =
      modelManifest && evidencePromptManifest ? structuredClone(evidencePromptManifest) : null;
    if (evidenceModelManifest && !modelManifest) {
      manifestLimitations.push(
        'Generation model manifest tidak dilampirkan karena digest tidak exact atau lebih dari satu model dipakai.',
      );
    }
    let embeddingManifest = null;
    if (
      evidence.embeddingManifest &&
      exactModelDigest(evidence.embeddingManifest.version) &&
      acceptedPassageIds.length > 0
    ) {
      const coverage = this.vectorIndex.coverageForPassages(
        scenario.projectId,
        acceptedPassageIds,
        evidence.embeddingManifest,
      );
      if (coverage.complete) {
        embeddingManifest = coverage.manifest;
      } else {
        manifestLimitations.push(
          `Embedding manifest dilepas dari run karena coverage passage saat ini tidak cocok (${coverage.reason ?? 'unknown'}).`,
        );
      }
    } else {
      manifestLimitations.push(
        'Embedding manifest tidak dilampirkan: evidence snapshot tidak memiliki coverage exact untuk passage scenario terpilih.',
      );
    }
    const approvedDeltas = readJsonRows<PolicyDelta>(
      database,
      `SELECT data_json FROM policy_deltas
       WHERE project_id = ? AND review_status = 'approved' ORDER BY updated_at, id`,
      scenario.projectId,
    ).filter((delta) => scenario.selectedDocumentIds.includes(delta.documentId));
    const selectedPolicyDeltaIds = approvedDeltas.map((delta) => delta.id).sort();
    const graphComposition = this.graphComposition?.compose(scenario.projectId, {
      approvedPolicyDeltaIds: selectedPolicyDeltaIds,
      stakeholderIds: scenario.stakeholderIds,
      obligationIds: scenario.obligationIds,
      assignmentIds: scenario.assignmentIds,
    });
    const sourceComposition = graphComposition
      ? {
          baseline: structuredClone(graphComposition.baseline),
          approvedOverlayIds: [...graphComposition.approvedOverlayIds],
          approvedPolicyDeltaIds: [...graphComposition.approvedPolicyDeltaIds],
          focusRegulationDocumentIds: [
            ...new Set(approvedDeltas.map((delta) => delta.documentId)),
          ].sort(),
          graphSnapshotHash: graphComposition.snapshotHash,
        }
      : undefined;
    const regulatoryAnalysis =
      graphComposition && this.contextPacks
        ? this.contextPacks.getRegulatoryAnalysis(graphComposition.baseline)
        : undefined;
    return {
      scenario: structuredClone(scenario),
      stakeholders,
      obligations,
      assignments,
      relationships,
      assumptions,
      ruleSet: structuredClone(DEFAULT_RULE_SET),
      documentHashes: documents.map((document) => document.sha256).sort(),
      evidenceSnapshotVersion: evidence.version,
      stakeholderModelVersion: evidence.stakeholderModelVersion,
      compilerVersion: 'regulatory-compiler-v1',
      modelManifest,
      promptManifest,
      compilerManifests,
      embeddingManifest,
      manifestLimitations: [...new Set(manifestLimitations)],
      applicationVersion: '0.1.0',
      locale: 'id-ID',
      timezone: 'Asia/Jakarta',
      ...(graphComposition
        ? {
            graphComposition: structuredClone(graphComposition),
            sourceComposition: sourceComposition!,
          }
        : {}),
      ...(regulatoryAnalysis ? { regulatoryAnalysis: structuredClone(regulatoryAnalysis) } : {}),
    };
  }

  private selectedEvidencePassageIds(
    projectId: string,
    evidencePassageIds: string[],
    documentIds: string[],
  ): string[] {
    if (evidencePassageIds.length === 0 || documentIds.length === 0) return [];
    const rows = this.databases
      .get(projectId)
      .prepare(
        `SELECT id FROM passages WHERE project_id = ?
         AND id IN (${placeholders(evidencePassageIds.length)})
         AND document_id IN (${placeholders(documentIds.length)}) ORDER BY id`,
      )
      .all(projectId, ...evidencePassageIds, ...documentIds) as unknown as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  private syncScenarioAssumptions(scenario: Scenario, previous: Scenario | null): void {
    const database = this.databases.get(scenario.projectId);
    const now = scenario.updatedAt;
    const parameterKeys = new Set(scenario.parameters.map(({ key }) => key));
    for (const parameter of scenario.parameters) {
      this.syncAssumption(
        scenario.projectId,
        'scenario',
        scenario.id,
        parameter.key,
        parameter.distribution,
        parameter.provenance,
        now,
      );
    }
    this.supersedeMissing(scenario.projectId, 'scenario', scenario.id, parameterKeys, now);

    const currentEventIds = new Set(scenario.events.map(({ id }) => id));
    for (const event of scenario.events) {
      this.syncAssumption(
        scenario.projectId,
        'event',
        event.id,
        'severity',
        event.severity,
        event.provenance,
        now,
      );
    }
    for (const event of previous?.events ?? []) {
      if (!currentEventIds.has(event.id)) {
        this.supersedeMissing(scenario.projectId, 'event', event.id, new Set(), now);
      }
    }

    // Force the query now so a corrupted legacy register fails this transaction.
    const active = readJsonRows<AssumptionEntry>(
      database,
      `SELECT data_json FROM assumptions
       WHERE project_id = ? AND status = 'active' ORDER BY created_at, id`,
      scenario.projectId,
    );
    assertUniqueAssumptions(active);
  }

  private syncAssumption(
    projectId: string,
    scopeType: AssumptionEntry['scopeType'],
    scopeId: string,
    key: string,
    distribution: AssumptionEntry['distribution'],
    provenance: AssumptionEntry['provenance'],
    now: string,
  ): void {
    const database = this.databases.get(projectId);
    const rows = readJsonRows<AssumptionEntry>(
      database,
      `SELECT data_json FROM assumptions
       WHERE project_id = ? AND scope_type = ? AND scope_id = ? AND status = 'active'
         AND json_extract(data_json, '$.key') = ?`,
      projectId,
      scopeType,
      scopeId,
      key,
    );
    if (rows.length > 1) throw assumptionRegisterInvalid(scopeType, scopeId, key);
    const existing = rows[0];
    if (provenance.kind === 'evidence') {
      if (existing) this.supersede(database, existing, now);
      return;
    }
    if (existing) {
      const updated: AssumptionEntry = {
        ...existing,
        distribution: structuredClone(distribution),
        provenance: structuredClone(provenance),
        updatedAt: now,
      };
      database
        .prepare('UPDATE assumptions SET data_json = ?, updated_at = ? WHERE id = ?')
        .run(json(updated), now, existing.id);
      return;
    }
    const created: AssumptionEntry = {
      id: randomUUID(),
      projectId,
      scopeType,
      scopeId,
      key,
      distribution: structuredClone(distribution),
      provenance: structuredClone(provenance),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    database
      .prepare(
        `INSERT INTO assumptions(
          id, project_id, scope_type, scope_id, status, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(created.id, projectId, scopeType, scopeId, json(created), now, now);
  }

  private supersedeMissing(
    projectId: string,
    scopeType: AssumptionEntry['scopeType'],
    scopeId: string,
    retainedKeys: Set<string>,
    now: string,
  ): void {
    const database = this.databases.get(projectId);
    const active = readJsonRows<AssumptionEntry>(
      database,
      `SELECT data_json FROM assumptions
       WHERE project_id = ? AND scope_type = ? AND scope_id = ? AND status = 'active'`,
      projectId,
      scopeType,
      scopeId,
    );
    for (const assumption of active) {
      if (!retainedKeys.has(assumption.key)) this.supersede(database, assumption, now);
    }
  }

  private supersede(
    database: ReturnType<DatabaseManagerService['get']>,
    assumption: AssumptionEntry,
    now: string,
  ): void {
    const superseded: AssumptionEntry = { ...assumption, status: 'superseded', updatedAt: now };
    database
      .prepare('UPDATE assumptions SET status = ?, data_json = ?, updated_at = ? WHERE id = ?')
      .run('superseded', json(superseded), now, assumption.id);
  }

  private canonicalSnapshotAssumptions(
    scenario: Scenario,
    stakeholders: Stakeholder[],
    relationships: Relationship[],
  ): AssumptionEntry[] {
    const allActive = readJsonRows<AssumptionEntry>(
      this.databases.get(scenario.projectId),
      `SELECT data_json FROM assumptions
       WHERE project_id = ? AND status = 'active' ORDER BY created_at, id`,
      scenario.projectId,
    );
    assertUniqueAssumptions(allActive);
    const sourceInputs = new Map<
      string,
      { distribution: AssumptionEntry['distribution']; provenance: AssumptionEntry['provenance'] }
    >();
    for (const parameter of scenario.parameters) {
      sourceInputs.set(assumptionKey('scenario', scenario.id, parameter.key), parameter);
    }
    for (const stakeholder of stakeholders) {
      for (const attribute of stakeholder.attributes) {
        if (attribute.distribution !== null) {
          sourceInputs.set(
            assumptionKey('stakeholder', stakeholder.id, attribute.key),
            attribute as {
              distribution: AssumptionEntry['distribution'];
              provenance: AssumptionEntry['provenance'];
            },
          );
        }
      }
    }
    for (const relationship of relationships) {
      sourceInputs.set(assumptionKey('relationship', relationship.id, 'strength'), {
        distribution: relationship.strength,
        provenance: relationship.provenance,
      });
    }
    for (const event of scenario.events) {
      sourceInputs.set(assumptionKey('event', event.id, 'severity'), {
        distribution: event.severity,
        provenance: event.provenance,
      });
    }

    const inScope = new Set<string>([
      assumptionScope('scenario', scenario.id),
      ...stakeholders.map(({ id }) => assumptionScope('stakeholder', id)),
      ...relationships.map(({ id }) => assumptionScope('relationship', id)),
      ...scenario.events.map(({ id }) => assumptionScope('event', id)),
    ]);
    const selected: AssumptionEntry[] = [];
    for (const assumption of allActive) {
      if (assumption.scopeType === 'rule') {
        throw assumptionRegisterInvalid(assumption.scopeType, assumption.scopeId, assumption.key);
      }
      if (!inScope.has(assumptionScope(assumption.scopeType, assumption.scopeId))) continue;
      const source = sourceInputs.get(
        assumptionKey(assumption.scopeType, assumption.scopeId, assumption.key),
      );
      if (
        !source ||
        source.provenance.kind === 'evidence' ||
        JSON.stringify(source.distribution) !== JSON.stringify(assumption.distribution) ||
        JSON.stringify(source.provenance) !== JSON.stringify(assumption.provenance)
      ) {
        throw assumptionRegisterInvalid(assumption.scopeType, assumption.scopeId, assumption.key);
      }
      selected.push(structuredClone(assumption));
    }
    return selected;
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
      focusRegulations: readJsonRows<FocusRegulation>(
        database,
        'SELECT data_json FROM focus_regulations WHERE project_id = ? ORDER BY created_at',
        projectId,
      ),
      policyDeltas: readJsonRows<PolicyDelta>(
        database,
        'SELECT data_json FROM policy_deltas WHERE project_id = ? ORDER BY created_at',
        projectId,
      ),
      compilerCandidates: readJsonRows<CompilerCandidate>(
        database,
        'SELECT data_json FROM compiler_candidates WHERE project_id = ? ORDER BY created_at',
        projectId,
      ),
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

function exactModelDigest(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function assumptionScope(scopeType: string, scopeId: string): string {
  return `${scopeType}:${scopeId}`;
}

function assumptionKey(scopeType: string, scopeId: string, key: string): string {
  return `${assumptionScope(scopeType, scopeId)}:${key}`;
}

function assertUniqueAssumptions(assumptions: AssumptionEntry[]): void {
  const identities = new Set<string>();
  for (const assumption of assumptions) {
    const identity = assumptionKey(assumption.scopeType, assumption.scopeId, assumption.key);
    if (identities.has(identity)) {
      throw assumptionRegisterInvalid(assumption.scopeType, assumption.scopeId, assumption.key);
    }
    identities.add(identity);
  }
}

function assumptionRegisterInvalid(
  scopeType: string,
  scopeId: string,
  key: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: 'ASSUMPTION_REGISTER_INVALID',
    message: `Assumption ${scopeType}/${scopeId}/${key} tidak identik dengan satu input snapshot kanonis.`,
  });
}
