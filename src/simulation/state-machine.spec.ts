import type { ObligationState, ScenarioEvent } from '../domain/model';
import { SeededRandom } from './seeded-random';
import { decideTransition, isTransitionAllowed } from './state-machine';
import {
  makeAssignment,
  makeEvent,
  makeRuleSet,
  neutralFactors,
} from '../../test/fixtures/simulation';

const states: ObligationState[] = [
  'not_assessed',
  'assessing',
  'clarification_requested',
  'preparing',
  'compliant',
  'partially_compliant',
  'delayed',
  'objecting',
  'non_compliant',
  'exempt',
];

const events: ScenarioEvent['type'][] = [
  'regulation_published',
  'consultation_opened',
  'guidance_issued',
  'deadline_approaching',
  'effective_date_reached',
  'enforcement_notice',
  'sanction_applied',
  'budget_approved',
  'vendor_ready',
  'vendor_delayed',
  'system_failure',
  'peer_adoption_signal',
  'public_concern_signal',
  'exemption_granted',
  'external_shock',
];

const expectedAllowed: Record<ObligationState, ObligationState[]> = {
  not_assessed: ['assessing', 'exempt'],
  assessing: ['clarification_requested', 'preparing', 'objecting', 'exempt'],
  clarification_requested: ['assessing', 'preparing', 'objecting', 'exempt'],
  preparing: ['assessing', 'compliant', 'partially_compliant', 'delayed', 'objecting', 'exempt'],
  compliant: ['assessing', 'preparing', 'partially_compliant', 'exempt'],
  partially_compliant: ['preparing', 'compliant', 'delayed', 'non_compliant', 'exempt'],
  delayed: [
    'preparing',
    'partially_compliant',
    'compliant',
    'non_compliant',
    'objecting',
    'exempt',
  ],
  objecting: ['assessing', 'clarification_requested', 'preparing', 'exempt'],
  non_compliant: ['assessing', 'preparing', 'partially_compliant', 'compliant', 'exempt'],
  exempt: ['assessing'],
};

describe('obligation state machine', () => {
  it('exposes the complete legal-transition matrix and rejects every other edge', () => {
    for (const before of states) {
      for (const after of states) {
        expect(isTransitionAllowed(before, after), `${before} -> ${after}`).toBe(
          expectedAllowed[before].includes(after),
        );
      }
    }
  });

  it('never returns an illegal transition for any state/event combination', () => {
    const assignment = makeAssignment();
    const ruleSet = makeRuleSet();
    for (const before of states) {
      for (const type of events) {
        for (const effectiveDateReached of [false, true]) {
          const decision = decideTransition(
            before,
            assignment,
            makeEvent(`event-${before}-${type}`, type),
            neutralFactors(),
            ruleSet,
            new SeededRandom(99),
            { prerequisitesMet: true, effectiveDateReached },
          );
          if (decision) {
            expect(
              isTransitionAllowed(before, decision.nextState),
              `${before} -> ${decision.nextState} for ${type}`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it('only starts an unassessed obligation after publication', () => {
    const args = {
      assignment: makeAssignment(),
      factors: neutralFactors(),
      ruleSet: makeRuleSet(),
      random: new SeededRandom(1),
      context: { prerequisitesMet: true, effectiveDateReached: false },
    };

    expect(
      decideTransition(
        'not_assessed',
        args.assignment,
        makeEvent('guidance', 'guidance_issued'),
        args.factors,
        args.ruleSet,
        args.random,
        args.context,
      ),
    ).toBeNull();
    expect(
      decideTransition(
        'not_assessed',
        args.assignment,
        makeEvent('publication', 'regulation_published'),
        args.factors,
        args.ruleSet,
        new SeededRandom(1),
        args.context,
      ),
    ).toMatchObject({
      nextState: 'assessing',
      transitionProbability: 1,
      sampledValue: null,
    });
  });

  it('makes a confirmed exemption deterministic and terminal until explicitly reassessed', () => {
    const confirmed = makeAssignment('assignment-1', 'stakeholder-1', 'obligation-1', 'preparing', {
      exemptionConfirmed: true,
    });
    const decision = decideTransition(
      'preparing',
      confirmed,
      makeEvent('unrelated', 'public_concern_signal'),
      neutralFactors(),
      makeRuleSet(),
      new SeededRandom(2),
      { prerequisitesMet: false, effectiveDateReached: false },
    );

    expect(decision).toMatchObject({
      nextState: 'exempt',
      ruleId: 'guard.valid_exemption',
      transitionProbability: 1,
    });
    expect(
      decideTransition(
        'exempt',
        confirmed,
        makeEvent('repeat', 'exemption_granted'),
        neutralFactors(),
        makeRuleSet(),
        new SeededRandom(2),
        { prerequisitesMet: true, effectiveDateReached: true },
      ),
    ).toBeNull();
  });

  it('does not declare compliance while a mandatory prerequisite remains open', () => {
    const factors = neutralFactors({ readiness: 0.95, netFeasibility: 0.5 });
    const assignment = makeAssignment('dependent', 'stakeholder-1', 'obligation-1', 'preparing', {
      mandatoryPrerequisiteAssignmentIds: ['prerequisite'],
    });
    const event = makeEvent('deadline', 'deadline_approaching');

    const blocked = decideTransition(
      'preparing',
      assignment,
      event,
      factors,
      makeRuleSet(),
      new SeededRandom(3),
      { prerequisitesMet: false, effectiveDateReached: false },
    );
    const allowed = decideTransition(
      'preparing',
      assignment,
      event,
      factors,
      makeRuleSet(),
      new SeededRandom(3),
      { prerequisitesMet: true, effectiveDateReached: false },
    );

    expect(blocked?.nextState).toBe('partially_compliant');
    expect(allowed?.nextState).toBe('compliant');
  });

  it('blocks enforcement effects until the effective date has been reached', () => {
    const event = makeEvent('enforcement', 'enforcement_notice');
    const assignment = makeAssignment(
      'assignment-1',
      'stakeholder-1',
      'obligation-1',
      'partially_compliant',
    );

    const beforeEffectiveDate = decideTransition(
      'partially_compliant',
      assignment,
      event,
      neutralFactors(),
      makeRuleSet(),
      new SeededRandom(4),
      { prerequisitesMet: true, effectiveDateReached: false },
    );
    const afterEffectiveDate = decideTransition(
      'partially_compliant',
      assignment,
      event,
      neutralFactors(),
      makeRuleSet(),
      new SeededRandom(4),
      { prerequisitesMet: true, effectiveDateReached: true },
    );

    expect(beforeEffectiveDate).toBeNull();
    expect(afterEffectiveDate?.nextState).toBe('delayed');
  });
});
