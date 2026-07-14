import { randomUUID } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Scenario, StakeholderObligation } from '../domain/model';
import { json, readJsonRow } from '../persistence/json-store';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
  insertEvidenceSnapshot,
  runnableScenarioInput,
} from '../../test/fixtures/application-slice';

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
