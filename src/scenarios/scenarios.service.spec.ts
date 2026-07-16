import { createHash, randomUUID } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EvidenceSnapshotResponse } from '../contracts/api-contract';
import type {
  CompilerCandidate,
  DocumentRecord,
  FocusRegulation,
  Passage,
  PolicyDelta,
  ProjectGraphComposition,
  Scenario,
  StakeholderObligation,
} from '../domain/model';
import { json, readJsonRow, readJsonRows } from '../persistence/json-store';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
  insertEvidenceSnapshot,
  runnableScenarioInput,
} from '../../test/fixtures/application-slice';
import { ExactVectorIndex } from '../retrieval/exact-vector-index';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import type { GraphCompositionService } from '../graph/graph-composition.service';
import { ScenariosService } from './scenarios.service';

describe('ScenariosService', () => {
  let fixture: ApplicationSliceFixture;

  beforeEach(() => {
    fixture = createApplicationSliceFixture();
  });

  afterEach(() => {
    fixture.dispose();
  });

  it('updates an unfrozen draft in place and creates a new version after freeze', () => {
    const scenarioId = randomUUID();
    const first = fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture),
    );
    expect(first).toMatchObject({ version: 1, status: 'ready' });

    const edited = fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture, { name: 'Scenario yang diperbarui' }),
    );
    expect(edited).toMatchObject({ version: 1, status: 'ready', name: 'Scenario yang diperbarui' });

    const frozen = fixture.scenarios.freeze(scenarioId);
    const secondVersion = fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture, { horizonDays: 60 }),
    );

    expect(frozen).toMatchObject({ version: 1, status: 'frozen' });
    expect(secondVersion).toMatchObject({ version: 2, status: 'ready', horizonDays: 60 });
    expect(fixture.scenarios.getVersion(scenarioId, 1)).toEqual(frozen);
    expect(fixture.scenarios.listVersions(fixture.ids.projectId, scenarioId)).toEqual([
      frozen,
      secondVersion,
    ]);
  });

  it('copies exact compiler manifests and gates embedding manifest on current full coverage', () => {
    const database = fixture.databases.get(fixture.ids.projectId);
    const nextOrdinal = Number(
      (
        database
          .prepare(
            'SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM passages WHERE document_id = ?',
          )
          .get(fixture.ids.documentId) as { ordinal: number }
      ).ordinal,
    );
    const passageId = randomUUID();
    const text = 'Penyelenggara wajib menyimpan bukti pelaporan.';
    const passage: Passage = {
      id: passageId,
      projectId: fixture.ids.projectId,
      documentId: fixture.ids.documentId,
      ordinal: nextOrdinal,
      text,
      hierarchy: ['Fixture'],
      anchor: {
        documentId: fixture.ids.documentId,
        page: null,
        section: 'Fixture',
        paragraph: 1,
        startOffset: 0,
        endOffset: text.length,
        excerpt: text,
      },
    };
    database
      .prepare(
        `INSERT INTO passages(id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        passage.id,
        passage.projectId,
        passage.documentId,
        passage.ordinal,
        passage.text,
        JSON.stringify(passage.hierarchy),
        JSON.stringify(passage.anchor),
      );
    const digest = '9'.repeat(64);
    const modelDigest = '8'.repeat(64);
    const embeddingManifest = {
      provider: 'ollama',
      model: 'nomic-embed-text:latest',
      version: digest,
    };
    new ExactVectorIndex(fixture.databases).upsert(
      fixture.ids.projectId,
      [passage],
      embeddingManifest,
      [[0.1, 0.2, 0.3]],
    );
    const evidence = readJsonRow<EvidenceSnapshotResponse>(
      database,
      'SELECT data_json FROM evidence_snapshots WHERE project_id = ? AND version = ?',
      fixture.ids.projectId,
      fixture.ids.evidenceVersion,
    )!;
    const modelManifest = { provider: 'ollama', model: 'qwen3:8b', version: modelDigest };
    const promptManifest = { id: 'regulatory-clause-extraction', version: '1.0.0' };
    const updatedEvidence = {
      ...evidence,
      acceptedPassageIds: [passageId],
      modelManifest,
      promptManifest,
      compilerManifests: [
        { modelManifest, promptManifest, candidateIds: evidence.acceptedCandidateIds },
      ],
      embeddingManifest,
      embeddingCoverage: {
        complete: true,
        coveredPassageIds: [passageId],
        missingPassageIds: [],
        reason: null,
      },
      limitations: [],
    };
    database
      .prepare('UPDATE evidence_snapshots SET data_json = ? WHERE project_id = ? AND version = ?')
      .run(json(updatedEvidence), fixture.ids.projectId, fixture.ids.evidenceVersion);
    const scenario = fixture.scenarios.upsert(
      fixture.ids.projectId,
      randomUUID(),
      runnableScenarioInput(fixture),
    );
    const frozen = fixture.scenarios.freeze(scenario.id);

    const snapshot = fixture.scenarios.buildSnapshot(frozen);

    expect(snapshot.modelManifest).toEqual(modelManifest);
    expect(snapshot.promptManifest).toEqual(promptManifest);
    expect(snapshot.compilerManifests).toEqual(updatedEvidence.compilerManifests);
    expect(snapshot.embeddingManifest).toEqual(embeddingManifest);
    database.prepare('UPDATE passages SET text = ? WHERE id = ?').run('teks berubah', passageId);

    const staleSnapshot = fixture.scenarios.buildSnapshot(frozen);

    expect(staleSnapshot.embeddingManifest).toBeNull();
    expect(staleSnapshot.manifestLimitations).toEqual(
      expect.arrayContaining([expect.stringContaining('coverage passage saat ini tidak cocok')]),
    );
  });

  it('requires an explicit effective-date event for every selected assignment', () => {
    const scenarioId = randomUUID();
    const scenario = fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture, { events: [] }),
    );
    const validation = fixture.scenarios.validateById(scenarioId);

    expect(scenario.status).toBe('draft');
    expect(validation.valid).toBe(false);
    expect(validation.errors).toContainEqual(
      expect.objectContaining({ code: 'EFFECTIVE_DATE_EVENT_REQUIRED' }),
    );
  });

  it('rejects empty selections, invalid bounds, and cyclic assignment prerequisites', () => {
    const emptyScenarioId = randomUUID();
    fixture.scenarios.upsert(
      fixture.ids.projectId,
      emptyScenarioId,
      runnableScenarioInput(fixture, {
        horizonDays: 0,
        runCount: 0,
        selectedDocumentIds: [],
        stakeholderIds: [],
        obligationIds: [],
        assignmentIds: [],
        events: [],
      }),
    );
    const emptyValidation = fixture.scenarios.validateById(emptyScenarioId);
    expect(
      emptyValidation.errors.filter((issue) => issue.code === 'EMPTY_SCENARIO_SELECTION'),
    ).toHaveLength(4);
    expect(emptyValidation.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'INVALID_HORIZON' }),
        expect.objectContaining({ code: 'INVALID_RUN_COUNT' }),
      ]),
    );

    const database = fixture.databases.get(fixture.ids.projectId);
    const assignment = readJsonRow<StakeholderObligation>(
      database,
      'SELECT data_json FROM stakeholder_obligations WHERE id = ?',
      fixture.ids.assignmentId,
    )!;
    const cyclic = {
      ...assignment,
      mandatoryPrerequisiteAssignmentIds: [fixture.ids.assignmentId],
    };
    database
      .prepare('UPDATE stakeholder_obligations SET data_json = ? WHERE id = ?')
      .run(json(cyclic), fixture.ids.assignmentId);
    const cyclicScenarioId = randomUUID();
    fixture.scenarios.upsert(
      fixture.ids.projectId,
      cyclicScenarioId,
      runnableScenarioInput(fixture),
    );
    const cyclicValidation = fixture.scenarios.validateById(cyclicScenarioId);
    expect(cyclicValidation.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'INVALID_ASSIGNMENT_PREREQUISITE' }),
        expect.objectContaining({ code: 'ASSIGNMENT_PREREQUISITE_CYCLE' }),
      ]),
    );
  });

  it('pins the evidence snapshot and warns when a newer snapshot appears', () => {
    const scenarioId = randomUUID();
    const scenario = fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture),
    );
    expect(scenario.evidenceSnapshotVersion).toBe(fixture.ids.evidenceVersion);

    const newer = insertEvidenceSnapshot(fixture);
    const validation = fixture.scenarios.validateById(scenarioId);
    expect(validation.valid).toBe(true);
    expect(validation.evidenceSnapshotVersion).toBe(fixture.ids.evidenceVersion);
    expect(validation.warnings).toContainEqual(
      expect.objectContaining({ code: 'EVIDENCE_SNAPSHOT_STALE' }),
    );

    const stored = readJsonRow<Scenario>(
      fixture.databases.get(fixture.ids.projectId),
      'SELECT data_json FROM scenarios WHERE id = ? AND version = 1',
      scenarioId,
    );
    expect(stored?.evidenceSnapshotVersion).not.toBe(newer.version);
  });

  it('blocks freeze when the pinned evidence snapshot has been invalidated', () => {
    const scenarioId = randomUUID();
    fixture.scenarios.upsert(fixture.ids.projectId, scenarioId, runnableScenarioInput(fixture));
    fixture.databases
      .get(fixture.ids.projectId)
      .prepare(
        `INSERT INTO evidence_snapshot_invalidations(
           id, project_id, snapshot_version, reason, object_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        fixture.ids.projectId,
        fixture.ids.evidenceVersion,
        'stakeholder.updated',
        fixture.ids.stakeholderId,
        new Date().toISOString(),
      );

    const validation = fixture.scenarios.validateById(scenarioId);
    expect(validation.valid).toBe(false);
    expect(validation.errors).toContainEqual(
      expect.objectContaining({ code: 'EVIDENCE_SNAPSHOT_INVALIDATED' }),
    );
    expect(() => fixture.scenarios.freeze(scenarioId)).toThrow(UnprocessableEntityException);
  });

  it('pins sourceComposition and graph hash to only approved deltas selected by the scenario', () => {
    const database = fixture.databases.get(fixture.ids.projectId);
    const selectedDelta = readJsonRows<PolicyDelta>(
      database,
      `SELECT data_json FROM policy_deltas
       WHERE project_id = ? AND document_id = ? AND review_status = 'approved'`,
      fixture.ids.projectId,
      fixture.ids.documentId,
    )[0]!;
    const unselectedDocument = cloneFocusDocument(database, fixture.ids.projectId);
    const unselectedDelta = seedApprovedDeltaForDocument(
      database,
      fixture.ids.projectId,
      unselectedDocument.id,
      fixture.ids.stakeholderId,
      fixture.ids.obligationId,
    );
    const compose = vi.fn(
      (_projectId: string, scope: { approvedPolicyDeltaIds?: readonly string[] }) => {
        const ids = [...(scope.approvedPolicyDeltaIds ?? [])].sort();
        return {
          projectId: fixture.ids.projectId,
          baseline: baselineBinding(),
          approvedOverlayIds: [],
          approvedPolicyDeltaIds: ids,
          nodes: [],
          edges: [],
          pendingChangeSetCount: 0,
          pendingPolicyDeltaCount: 0,
          snapshotHash: createHash('sha256').update(JSON.stringify(ids)).digest('hex'),
          composedAt: '2026-07-16T00:00:00.000Z',
        } satisfies ProjectGraphComposition;
      },
    );
    const scopedScenarios = new ScenariosService(
      fixture.databases,
      fixture.projects,
      fixture.audit,
      new EvidenceStateService(fixture.databases),
      new ExactVectorIndex(fixture.databases),
      { compose } as unknown as GraphCompositionService,
    );
    const scenarioId = randomUUID();
    scopedScenarios.upsert(fixture.ids.projectId, scenarioId, runnableScenarioInput(fixture));
    const frozen = scopedScenarios.freeze(scenarioId);

    const snapshot = scopedScenarios.buildSnapshot(frozen);

    expect(compose).toHaveBeenCalledWith(
      fixture.ids.projectId,
      expect.objectContaining({ approvedPolicyDeltaIds: [selectedDelta.id] }),
    );
    expect(snapshot.graphComposition?.approvedPolicyDeltaIds).toEqual([selectedDelta.id]);
    expect(snapshot.sourceComposition?.approvedPolicyDeltaIds).toEqual([selectedDelta.id]);
    expect(snapshot.sourceComposition?.approvedPolicyDeltaIds).not.toContain(unselectedDelta.id);
    expect(snapshot.sourceComposition?.graphSnapshotHash).toBe(
      snapshot.graphComposition?.snapshotHash,
    );
  });
});

function seedApprovedDeltaForDocument(
  database: ReturnType<ApplicationSliceFixture['databases']['get']>,
  projectId: string,
  documentId: string,
  stakeholderId: string,
  obligationId: string,
): PolicyDelta {
  const row = readJsonRow<DocumentRecord>(
    database,
    'SELECT data_json FROM documents WHERE id = ?',
    documentId,
  )!;
  const document = { ...row, role: 'focus_regulation' as const, roleDeclared: true };
  database
    .prepare('UPDATE documents SET data_json = ? WHERE id = ?')
    .run(json(document), documentId);
  const focus: FocusRegulation = {
    id: randomUUID(),
    projectId,
    documentId,
    baseline: baselineBinding(),
    status: 'ready',
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
  };
  database
    .prepare(
      `INSERT INTO focus_regulations(
         id, project_id, document_id, status, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      focus.id,
      projectId,
      documentId,
      focus.status,
      json(focus),
      focus.createdAt,
      focus.updatedAt,
    );
  const passageId = randomUUID();
  const candidate: CompilerCandidate = {
    id: randomUUID(),
    projectId,
    passageId,
    sourceAnchor: {
      documentId,
      page: null,
      section: 'Pasal 1',
      paragraph: 1,
      startOffset: 0,
      endOffset: 10,
      excerpt: 'Wajib melapor.',
    },
    modality: 'obligation',
    actorCandidate: 'Penyelenggara Sintetis',
    action: 'melapor',
    object: 'insiden',
    trigger: null,
    deadline: null,
    frequency: null,
    threshold: null,
    exception: null,
    sanctionOrConsequence: null,
    sector: 'keuangan',
    extractionConfidence: 0.9,
    provenance: { kind: 'evidence', evidenceIds: [passageId] },
    reviewStatus: 'accepted',
    validationIssues: [],
    reviewerNote: 'Approved fixture.',
    materializedStakeholderId: stakeholderId,
    materializedObligationId: obligationId,
    extractionModelManifest: null,
    extractionPromptManifest: null,
    createdAt: focus.createdAt,
    reviewedAt: focus.updatedAt,
  };
  database
    .prepare(
      `INSERT INTO passages(
         id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      passageId,
      projectId,
      documentId,
      99,
      candidate.sourceAnchor.excerpt,
      json(['Pasal 1']),
      json(candidate.sourceAnchor),
    );
  database
    .prepare(
      `INSERT INTO compiler_candidates(
         id, project_id, passage_id, review_status, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      candidate.id,
      projectId,
      passageId,
      candidate.reviewStatus,
      json(candidate),
      candidate.createdAt,
      candidate.reviewedAt,
    );
  const delta: PolicyDelta = {
    id: randomUUID(),
    projectId,
    focusRegulationId: focus.id,
    documentId,
    baseline: baselineBinding(),
    candidateIds: [candidate.id],
    reviewStatus: 'approved',
    reviewerNote: 'Approved fixture.',
    operations: [],
    createdAt: focus.createdAt,
    reviewedAt: focus.updatedAt,
  };
  database
    .prepare(
      `INSERT INTO policy_deltas(
         id, project_id, focus_regulation_id, document_id, review_status,
         data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      delta.id,
      projectId,
      focus.id,
      documentId,
      delta.reviewStatus,
      json(delta),
      delta.createdAt,
      delta.reviewedAt,
    );
  return delta;
}

function cloneFocusDocument(
  database: ReturnType<ApplicationSliceFixture['databases']['get']>,
  projectId: string,
): DocumentRecord {
  const source = readJsonRow<DocumentRecord>(
    database,
    'SELECT data_json FROM documents WHERE project_id = ? LIMIT 1',
    projectId,
  )!;
  const document = {
    ...source,
    id: randomUUID(),
    storedName: `${randomUUID()}.md`,
    sha256: 'c'.repeat(64),
    role: 'focus_regulation' as const,
    roleDeclared: true,
  };
  database
    .prepare(
      `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      document.id,
      projectId,
      document.sha256,
      document.status,
      json(document),
      '2026-07-16T00:00:00.000Z',
      '2026-07-16T00:00:00.000Z',
    );
  return document;
}

function baselineBinding() {
  return {
    packId: 'baseline-fixture',
    version: '1.0.0',
    snapshotHash: 'b'.repeat(64),
    boundAt: '2026-07-16T00:00:00.000Z',
  };
}
