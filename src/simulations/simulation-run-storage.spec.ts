import { describe, expect, it } from 'vitest';
import { makeSnapshot } from '../../test/fixtures/simulation';
import { runDiscreteEventSimulation } from '../simulation/engine';
import { aggregateRuns } from '../simulation/monte-carlo';
import {
  compactSimulationRun,
  isCompactSimulationRun,
  runEventCount,
  runTransitionCount,
  toAggregateRun,
  transitionEvidenceForAssignment,
} from './simulation-run-storage';

describe('simulation run storage', () => {
  it('drops heavy trace arrays while preserving aggregate inputs, counts, and evidence links', () => {
    const snapshot = makeSnapshot({ runCount: 1 });
    const run = runDiscreteEventSimulation(snapshot, { runIndex: 0, seed: 77 });
    const compact = compactSimulationRun(snapshot, run);

    expect(isCompactSimulationRun(compact)).toBe(true);
    expect(compact).not.toHaveProperty('transitions');
    expect(compact).not.toHaveProperty('events');
    expect(runTransitionCount(compact)).toBe(run.transitions.length);
    expect(runEventCount(compact)).toBe(run.events.length);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(run).length);
    const aggregateReady = toAggregateRun(compact);
    expect(aggregateReady.transitions).toEqual([]);
    expect(aggregateReady.events).toEqual([]);
    const assignment = snapshot.assignments[0]!;
    expect(
      transitionEvidenceForAssignment(
        compact,
        assignment.id,
        assignment.stakeholderId,
        assignment.obligationId,
      ),
    ).toEqual(
      [
        ...new Set(
          run.transitions
            .filter(
              (transition) =>
                transition.stakeholderId === assignment.stakeholderId &&
                transition.obligationId === assignment.obligationId,
            )
            .flatMap((transition) => transition.evidenceIds),
        ),
      ].sort(),
    );

    const now = '2026-07-16T00:00:00.000Z';
    expect(aggregateRuns(snapshot, [aggregateReady], 77, now)).toEqual(
      aggregateRuns(snapshot, [run], 77, now),
    );
  });
});
