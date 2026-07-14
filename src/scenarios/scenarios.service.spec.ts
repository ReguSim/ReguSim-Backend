import { randomUUID } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EvidenceSnapshotResponse } from '../contracts/api-contract';
import type { Passage, Scenario, StakeholderObligation } from '../domain/model';
import { json, readJsonRow } from '../persistence/json-store';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
  insertEvidenceSnapshot,
  runnableScenarioInput,
} from '../../test/fixtures/application-slice';
import { ExactVectorIndex } from '../retrieval/exact-vector-index';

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
    const passageId = randomUUID();
    const text = 'Penyelenggara wajib menyimpan bukti pelaporan.';
    const passage: Passage = {
      id: passageId,
      projectId: fixture.ids.projectId,
      documentId: fixture.ids.documentId,
      ordinal: 0,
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
});
