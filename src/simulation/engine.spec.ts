import type { Distribution, ScenarioEvent, StakeholderAttribute } from '../domain/model';
import { runDiscreteEventSimulation } from './engine';
import { StablePriorityQueue } from './priority-queue';
import {
  analystProvenance,
  attribute,
  defaultAttributes,
  fixed,
  makeAssignment,
  makeEvent,
  makeObligation,
  makeRelationship,
  makeSnapshot,
  makeStakeholder,
} from '../../test/fixtures/simulation';

describe('discrete-event simulation replay and sampling', () => {
  it('replays byte-for-byte equivalent results and manifest hashes for one snapshot/seed', () => {
    const snapshot = stochasticSnapshot();
    const first = runDiscreteEventSimulation(snapshot, { runIndex: 7, seed: 91_827 });
    const replay = runDiscreteEventSimulation(structuredClone(snapshot), {
      runIndex: 7,
      seed: 91_827,
    });

    expect(replay).toEqual(first);
    expect(replay.manifestHash).toBe(first.manifestHash);
    expect(replay.manifestHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('changes the replay manifest when the seed changes', () => {
    const snapshot = stochasticSnapshot();
    const first = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 100 });
    const second = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 101 });

    expect(second.manifestHash).not.toBe(first.manifestHash);
  });

  it('samples one stakeholder once per run and reuses one scenario sample across stakeholders', () => {
    const stochasticAttributes: StakeholderAttribute[] = defaultAttributes().map((entry) => ({
      ...entry,
      distribution: { type: 'uniform', min: 0.1, max: 0.9 },
    }));
    const stakeholders = [
      makeStakeholder('stakeholder-1', stochasticAttributes),
      makeStakeholder('stakeholder-2', stochasticAttributes),
    ];
    const obligations = [makeObligation('obligation-1'), makeObligation('obligation-2')];
    const assignments = [
      makeAssignment('assignment-1', 'stakeholder-1', 'obligation-1', 'assessing'),
      makeAssignment('assignment-2', 'stakeholder-1', 'obligation-2', 'assessing'),
      makeAssignment('assignment-3', 'stakeholder-2', 'obligation-1', 'assessing'),
    ];
    const publication = makeEvent('publication-all', 'regulation_published', {
      atDay: 0,
      severity: fixed(0.6),
    });
    const scenarioDistribution: Distribution = { type: 'uniform', min: 0.1, max: 0.9 };
    const snapshot = makeSnapshot({
      stakeholders,
      obligations,
      assignments,
      events: [publication],
      parameters: [
        {
          key: 'enforcement_intensity',
          distribution: scenarioDistribution,
          provenance: analystProvenance,
        },
        {
          key: 'sanction_severity',
          distribution: scenarioDistribution,
          provenance: analystProvenance,
        },
        {
          key: 'peer_pressure',
          distribution: scenarioDistribution,
          provenance: analystProvenance,
        },
        { key: 'guidance_clarity', distribution: fixed(0.6), provenance: analystProvenance },
        {
          key: 'clarity_event_multiplier',
          distribution: fixed(0.1),
          provenance: analystProvenance,
        },
        { key: 'timeline_pressure', distribution: fixed(0.2), provenance: analystProvenance },
      ],
    });

    const run = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 2_024 });
    const publicationTransitions = run.transitions.filter(
      ({ eventId }) => eventId === publication.id,
    );
    const first = publicationTransitions.find(
      ({ obligationId }) => obligationId === 'obligation-1',
    );
    const sameStakeholder = publicationTransitions.find(
      ({ obligationId }) => obligationId === 'obligation-2',
    );
    const otherStakeholder = publicationTransitions.find(
      ({ stakeholderId }) => stakeholderId === 'stakeholder-2',
    );

    expect(publicationTransitions).toHaveLength(3);
    expect(sameStakeholder?.factors).toEqual(first?.factors);
    expect(otherStakeholder?.factors.enforcementIntensity).toBe(
      first?.factors.enforcementIntensity,
    );
    expect(otherStakeholder?.factors.sanctionSeverity).toBe(first?.factors.sanctionSeverity);
    expect(otherStakeholder?.factors.peerPressure).toBe(first?.factors.peerPressure);
    expect(first?.assumptionIds).toContain('scenario:scenario-1:enforcement_intensity');
    expect(first?.assumptionIds).toContain('stakeholder:stakeholder-1:technology_capacity');
  });
});

describe('event ordering, deduplication, and legal guards', () => {
  it('keeps FIFO ordering for equal priorities in the generic stable queue', () => {
    const queue = new StablePriorityQueue<{ priority: number; id: string }>(
      (left, right) => left.priority - right.priority,
    );
    queue.enqueue({ priority: 2, id: 'late' });
    queue.enqueue({ priority: 1, id: 'first-equal' });
    queue.enqueue({ priority: 1, id: 'second-equal' });
    queue.enqueue({ priority: 1, id: 'third-equal' });

    expect(Array.from({ length: 4 }, () => queue.dequeue()?.id)).toEqual([
      'first-equal',
      'second-equal',
      'third-equal',
      'late',
    ]);
    expect(queue.dequeue()).toBeUndefined();
  });

  it('processes effective dates first, then stable normal events, then enforcement on one day', () => {
    const events: ScenarioEvent[] = [
      makeEvent('enforcement', 'enforcement_notice', { atDay: 5 }),
      makeEvent('publication', 'regulation_published', { atDay: 5 }),
      makeEvent('guidance', 'guidance_issued', { atDay: 5 }),
      makeEvent('effective', 'effective_date_reached', { atDay: 5 }),
      makeEvent('deadline', 'deadline_approaching', { atDay: 5 }),
    ];
    const snapshot = makeSnapshot({
      assignments: [
        makeAssignment('assignment-1', 'stakeholder-1', 'obligation-1', 'partially_compliant'),
      ],
      events,
      horizonDays: 5,
    });

    const run = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 12 });

    expect(run.events.map(({ event }) => event.id)).toEqual([
      'effective',
      'publication',
      'guidance',
      'deadline',
      'enforcement',
    ]);
  });

  it('allows same-day enforcement only because effective-date priority runs first', () => {
    const snapshot = makeSnapshot({
      assignments: [makeAssignment('assignment-1', 'stakeholder-1', 'obligation-1', 'delayed')],
      events: [
        makeEvent('enforcement', 'enforcement_notice', { atDay: 10 }),
        makeEvent('publication', 'regulation_published', { atDay: 0 }),
        makeEvent('effective', 'effective_date_reached', { atDay: 10 }),
        makeEvent('deadline', 'deadline_approaching', { atDay: 8 }),
      ],
      horizonDays: 10,
    });

    const run = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 13 });

    expect(run.transitions.find(({ eventId }) => eventId === 'enforcement')).toMatchObject({
      before: 'delayed',
      after: 'non_compliant',
    });
  });

  it('does not collapse independent equal events, but deduplicates the same propagated root', () => {
    const snapshot = makeSnapshot({
      assignments: [makeAssignment('assignment-1', 'stakeholder-1', 'obligation-1', 'objecting')],
      events: [
        makeEvent('independent-1', 'public_concern_signal', { atDay: 2 }),
        makeEvent('independent-2', 'public_concern_signal', { atDay: 2 }),
        makeEvent('duplicate-1', 'peer_adoption_signal', {
          atDay: 3,
          payload: { rootEventId: 'shared-root' },
        }),
        makeEvent('duplicate-2', 'peer_adoption_signal', {
          atDay: 3,
          payload: { rootEventId: 'shared-root' },
        }),
      ],
    });

    const run = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 14 });
    const ids = run.events.map(({ event }) => event.id);

    expect(ids).toContain('independent-1');
    expect(ids).toContain('independent-2');
    expect(ids.filter((id) => id.startsWith('duplicate-'))).toHaveLength(1);
    expect(run.processedEventCount).toBe(run.events.length);
  });

  it('rejects a dangling mandatory prerequisite instead of silently treating it as unmet', () => {
    const snapshot = makeSnapshot({
      assignments: [
        makeAssignment('assignment-1', 'stakeholder-1', 'obligation-1', 'preparing', {
          mandatoryPrerequisiteAssignmentIds: ['missing-assignment'],
        }),
      ],
    });

    expect(() => runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 15 })).toThrow(
      /prerequisite|missing-assignment/i,
    );
  });
});

describe('propagation and execution bounds', () => {
  it('stops propagation at two hops and marks the terminal trace as limited', () => {
    const stakeholderIds = ['s1', 's2', 's3', 's4'];
    const stakeholders = stakeholderIds.map((id) => makeStakeholder(id));
    const obligation = makeObligation('obligation-1');
    const assignments = stakeholderIds.map((stakeholderId, index) =>
      makeAssignment(`a${index + 1}`, stakeholderId, obligation.id, 'preparing'),
    );
    const snapshot = makeSnapshot({
      stakeholders,
      obligations: [obligation],
      assignments,
      relationships: [
        makeRelationship('r1', 's1', 's2'),
        makeRelationship('r2', 's2', 's3'),
        makeRelationship('r3', 's3', 's4'),
      ],
      events: [
        makeEvent('root-delay', 'vendor_delayed', {
          atDay: 1,
          sourceStakeholderId: 's1',
          targetStakeholderIds: ['s1'],
          targetObligationIds: [obligation.id],
          severity: fixed(1),
        }),
      ],
      horizonDays: 10,
    });

    const run = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 16 });
    const chain = run.events.filter(({ event }) => event.id.startsWith('root-delay'));

    expect(chain.map(({ event }) => event.hop)).toEqual([0, 1, 2]);
    expect(chain.map(({ event }) => event.targetStakeholderIds[0])).toEqual(['s1', 's2', 's3']);
    expect(chain.at(-1)).toMatchObject({
      generatedEventIds: [],
      propagationLimited: true,
    });
    expect(chain.some(({ event }) => event.targetStakeholderIds.includes('s4'))).toBe(false);
  });

  it('keeps the event trace closed when the horizon blocks a generated propagation event', () => {
    const stakeholders = ['s1', 's2', 's3'].map((id) => makeStakeholder(id));
    const obligation = makeObligation('obligation-1');
    const assignments = stakeholders.map((stakeholder, index) =>
      makeAssignment(`a${index + 1}`, stakeholder.id, obligation.id, 'preparing'),
    );
    const snapshot = makeSnapshot({
      stakeholders,
      obligations: [obligation],
      assignments,
      relationships: [makeRelationship('r1', 's1', 's2'), makeRelationship('r2', 's2', 's3')],
      events: [
        makeEvent('horizon-root', 'vendor_delayed', {
          atDay: 1,
          sourceStakeholderId: 's1',
          targetStakeholderIds: ['s1'],
          severity: fixed(1),
        }),
      ],
      horizonDays: 2,
    });

    const run = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 17 });
    const processedIds = new Set(run.events.map(({ event }) => event.id));
    const generatedIds = run.events.flatMap(({ generatedEventIds }) => generatedEventIds);
    const hopAtHorizon = run.events.find(
      ({ event }) => event.id.startsWith('horizon-root') && event.atDay === 2,
    );

    expect(run.events.every(({ event }) => event.atDay <= snapshot.scenario.horizonDays)).toBe(
      true,
    );
    expect(generatedIds.every((id) => processedIds.has(id))).toBe(true);
    expect(hopAtHorizon?.propagationLimited).toBe(true);
    expect(run.complete).toBe(true);
  });

  it('reports a complete, auditable truncation at the configured event cap', () => {
    const snapshot = makeSnapshot({
      events: [
        makeEvent('first-event', 'system_failure', {
          atDay: 0,
          sourceStakeholderId: 'stakeholder-1',
        }),
        makeEvent('publication', 'regulation_published', { atDay: 0 }),
        makeEvent('deadline', 'deadline_approaching', { atDay: 8 }),
        makeEvent('effective', 'effective_date_reached', { atDay: 10 }),
      ],
      horizonDays: 10,
    });

    const run = runDiscreteEventSimulation(snapshot, {
      runIndex: 0,
      seed: 18,
      maxEvents: 1,
    });

    expect(run.processedEventCount).toBe(1);
    expect(run.events).toHaveLength(1);
    expect(run.events[0]).toMatchObject({ generatedEventIds: [], propagationLimited: true });
    expect(run.complete).toBe(false);
    expect(run.truncatedReason).toBe('MAX_EVENT_COUNT_REACHED');
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects invalid maxEvents=%s', (maxEvents) => {
    expect(() =>
      runDiscreteEventSimulation(makeSnapshot(), { runIndex: 0, seed: 19, maxEvents }),
    ).toThrow(/maxEvents|event/i);
  });

  it.each([
    [
      'negative scenario horizon',
      (snapshot: ReturnType<typeof makeSnapshot>) => {
        snapshot.scenario.horizonDays = -1;
      },
    ],
    [
      'negative event day',
      (snapshot: ReturnType<typeof makeSnapshot>) => {
        snapshot.scenario.events.push(makeEvent('invalid', 'guidance_issued', { atDay: -1 }));
      },
    ],
  ])('rejects %s', (_label, mutate) => {
    const snapshot = makeSnapshot();
    mutate(snapshot);
    expect(() => runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 20 })).toThrow(
      /horizon|event|day/i,
    );
  });
});

function stochasticSnapshot() {
  return makeSnapshot({
    stakeholders: [
      makeStakeholder('stakeholder-1', [
        ...defaultAttributes(),
        attribute('uncertainty', { type: 'uniform', min: 0.1, max: 0.9 }),
      ]),
    ],
    parameters: [
      {
        key: 'guidance_clarity',
        distribution: { type: 'triangular', min: 0.2, mode: 0.6, max: 0.9 },
        provenance: analystProvenance,
      },
      {
        key: 'enforcement_intensity',
        distribution: { type: 'uniform', min: 0.2, max: 0.8 },
        provenance: analystProvenance,
      },
    ],
    events: [
      makeEvent('publication', 'regulation_published', {
        atDay: 0,
        severity: { type: 'uniform', min: 0.1, max: 0.9 },
      }),
    ],
  });
}
