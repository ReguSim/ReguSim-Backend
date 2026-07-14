import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Stakeholder } from '../domain/model';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { readJsonRow } from '../persistence/json-store';
import { runDiscreteEventSimulation } from '../simulation/engine';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
  insertEvidenceSnapshot,
  runnableScenarioInput,
} from '../../test/fixtures/application-slice';
import { StakeholdersService } from './stakeholders.service';

const analyst = (note: string) => ({
  kind: 'analyst' as const,
  evidenceIds: [],
  confidence: 0.7,
  note,
});

describe('StakeholdersService canonical assumptions', () => {
  let fixture: ApplicationSliceFixture;
  let service: StakeholdersService;

  beforeEach(() => {
    fixture = createApplicationSliceFixture();
    service = new StakeholdersService(
      fixture.databases,
      fixture.projects,
      fixture.audit,
      new EvidenceStateService(fixture.databases),
    );
  });

  afterEach(() => fixture.dispose());

  it('seeds explicit unknown canonical factors for manually created stakeholders', () => {
    const stakeholder = service.createStakeholder(fixture.ids.projectId, {
      name: 'Penyedia Baru',
      aliases: [],
      type: 'dependency_provider',
      sector: null,
      jurisdiction: null,
      roles: ['dependency_provider'],
      attributes: [],
      provenance: analyst('Manual test stakeholder.'),
    });

    expect(stakeholder.attributes.map(({ key }) => key)).toEqual(
      expect.arrayContaining([
        'legal_exposure',
        'sanction_exposure',
        'incentive_alignment',
        'compliance_cost',
        'dependency_gap',
        'uncertainty',
        'operational_disruption',
        'influence',
      ]),
    );
    expect(stakeholder.attributes.every(({ distribution }) => distribution === null)).toBe(true);
    expect(stakeholder.attributes.every(({ provenance }) => provenance.kind === 'template')).toBe(
      true,
    );
  });

  it('binds an edited assumption to the sampled attribute and result register', async () => {
    const low = service.createAssumption(fixture.ids.projectId, {
      scopeType: 'stakeholder',
      scopeId: fixture.ids.stakeholderId,
      key: 'uncertainty',
      distribution: { type: 'fixed', value: 0.05 },
      provenance: analyst('Low uncertainty arm.'),
      status: 'active',
    });
    expect(() =>
      service.createAssumption(fixture.ids.projectId, {
        scopeType: 'stakeholder',
        scopeId: fixture.ids.stakeholderId,
        key: 'uncertainty',
        distribution: { type: 'fixed', value: 0.4 },
        provenance: analyst('Conflicting duplicate.'),
        status: 'active',
      }),
    ).toThrow(/sudah ada atau ambigu/);

    insertEvidenceSnapshot(fixture, `evidence-low-${randomUUID()}`);
    const scenarioId = randomUUID();
    const first = fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture),
    );
    const lowSnapshot = fixture.scenarios.buildSnapshot(fixture.scenarios.freeze(first.id));
    const lowRun = runDiscreteEventSimulation(lowSnapshot, { runIndex: 0, seed: 84_221 });
    expect(lowSnapshot.assumptions?.find(({ id }) => id === low.id)?.distribution).toEqual({
      type: 'fixed',
      value: 0.05,
    });

    const high = service.updateAssumption(fixture.ids.projectId, low.id, {
      scopeType: 'stakeholder',
      scopeId: fixture.ids.stakeholderId,
      key: 'uncertainty',
      distribution: { type: 'fixed', value: 0.95 },
      provenance: analyst('Reviewed high uncertainty arm.'),
      status: 'active',
    });
    const storedStakeholder = readJsonRow<Stakeholder>(
      fixture.databases.get(fixture.ids.projectId),
      'SELECT data_json FROM stakeholders WHERE id = ?',
      fixture.ids.stakeholderId,
    );
    expect(
      storedStakeholder?.attributes.find(({ key }) => key === 'uncertainty')?.distribution,
    ).toEqual({ type: 'fixed', value: 0.95 });

    insertEvidenceSnapshot(fixture, `evidence-high-${randomUUID()}`);
    const second = fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture),
    );
    const highSnapshot = fixture.scenarios.buildSnapshot(fixture.scenarios.freeze(second.id));
    const highRun = runDiscreteEventSimulation(highSnapshot, { runIndex: 0, seed: 84_221 });
    const lowTransition = lowRun.transitions[0];
    const highTransition = highRun.transitions[0];
    expect(lowTransition?.factors.uncertainty).toBe(0.05);
    expect(highTransition?.factors.uncertainty).toBe(0.95);
    expect(highTransition?.factors.implementationFriction).toBeGreaterThan(
      lowTransition?.factors.implementationFriction ?? 1,
    );
    expect(highTransition?.assumptionIds).toContain(high.id);

    const started = fixture.simulations.start(scenarioId, { runCount: 3, seed: 84_221 });
    await fixture.simulations.waitForIdle(started.id);
    const results = fixture.simulations.getResults(started.id);
    const reported = results.assumptions.find(({ id }) => id === high.id);
    expect(reported).toMatchObject({
      scopeType: 'stakeholder',
      scopeId: fixture.ids.stakeholderId,
      key: 'uncertainty',
      distribution: { type: 'fixed', value: 0.95 },
      source: 'stakeholder_snapshot',
    });
  });

  it('rejects an active key that cannot affect a canonical engine input', () => {
    expect(() =>
      service.createAssumption(fixture.ids.projectId, {
        scopeType: 'stakeholder',
        scopeId: fixture.ids.stakeholderId,
        key: 'decorative_score',
        distribution: { type: 'fixed', value: 0.5 },
        provenance: analyst('Must fail closed.'),
        status: 'active',
      }),
    ).toThrow(/tidak memetakan input/);
  });
});
