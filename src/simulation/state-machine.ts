import type {
  FactorSnapshot,
  ObligationState,
  ScenarioEvent,
  StakeholderObligation,
  RuleSet,
} from '../domain/model';
import type { SeededRandom } from './seeded-random';

export interface TransitionDecision {
  nextState: ObligationState;
  ruleId: string;
  reasonCode: string;
  transitionProbability: number;
  sampledValue: number | null;
}

export interface TransitionContext {
  prerequisitesMet: boolean;
  effectiveDateReached: boolean;
}

const ALLOWED_TRANSITIONS: Record<ObligationState, ReadonlySet<ObligationState>> = {
  not_assessed: new Set(['assessing', 'exempt']),
  assessing: new Set(['clarification_requested', 'preparing', 'objecting', 'exempt']),
  clarification_requested: new Set(['assessing', 'preparing', 'objecting', 'exempt']),
  preparing: new Set([
    'assessing',
    'compliant',
    'partially_compliant',
    'delayed',
    'objecting',
    'exempt',
  ]),
  compliant: new Set(['assessing', 'preparing', 'partially_compliant', 'exempt']),
  partially_compliant: new Set(['preparing', 'compliant', 'delayed', 'non_compliant', 'exempt']),
  delayed: new Set([
    'preparing',
    'partially_compliant',
    'compliant',
    'non_compliant',
    'objecting',
    'exempt',
  ]),
  objecting: new Set(['assessing', 'clarification_requested', 'preparing', 'exempt']),
  non_compliant: new Set(['assessing', 'preparing', 'partially_compliant', 'compliant', 'exempt']),
  exempt: new Set(['assessing']),
};

export function decideTransition(
  current: ObligationState,
  assignment: StakeholderObligation,
  event: ScenarioEvent,
  factors: FactorSnapshot,
  ruleSet: RuleSet,
  random: SeededRandom,
  context: TransitionContext,
): TransitionDecision | null {
  if (assignment.exemptionConfirmed || event.type === 'exemption_granted') {
    return current === 'exempt'
      ? null
      : guarded(current, {
          nextState: 'exempt',
          ruleId: 'guard.valid_exemption',
          reasonCode: 'VALID_EXEMPTION_CONFIRMED',
          transitionProbability: 1,
          sampledValue: null,
        });
  }

  if (current === 'not_assessed') {
    return event.type === 'regulation_published'
      ? guarded(
          current,
          deterministic('assessing', 'publication.starts_assessment', 'REGULATION_PUBLISHED'),
        )
      : null;
  }

  if (current === 'exempt') {
    return null;
  }

  if (
    (event.type === 'enforcement_notice' || event.type === 'sanction_applied') &&
    !context.effectiveDateReached
  ) {
    return null;
  }

  if (current === 'compliant') {
    if (event.type === 'system_failure' || event.type === 'external_shock') {
      return guarded(
        current,
        deterministic(
          'preparing',
          'disruption.reopens_preparation',
          'DISRUPTION_REQUIRES_REMEDIATION',
        ),
      );
    }
    return null;
  }

  if (current === 'clarification_requested') {
    if (event.type === 'guidance_issued') {
      const state = factors.regulatoryClarity >= 0.45 ? 'preparing' : 'objecting';
      return guarded(
        current,
        deterministic(state, 'guidance.resolves_clarification', 'GUIDANCE_REVIEWED'),
      );
    }
    if (event.type === 'consultation_opened') {
      return guarded(
        current,
        deterministic('assessing', 'consultation.reopens_assessment', 'CONSULTATION_OPENED'),
      );
    }
  }

  if (current === 'objecting') {
    if (event.type === 'guidance_issued' || event.type === 'consultation_opened') {
      return guarded(
        current,
        deterministic('assessing', 'clarity.reopens_assessment', 'NEW_INFORMATION_AVAILABLE'),
      );
    }
    return null;
  }

  if (current === 'assessing') {
    if (event.type === 'guidance_issued' && factors.regulatoryClarity < 0.42) {
      return guarded(
        current,
        deterministic(
          'clarification_requested',
          'clarity.insufficient',
          'GUIDANCE_REMAINS_UNCLEAR',
        ),
      );
    }
    return guarded(current, chooseAssessmentAction(factors, ruleSet, random));
  }

  if (current === 'preparing') {
    if (event.type === 'system_failure' || event.type === 'vendor_delayed') {
      if (factors.dependencyGap + factors.operationalDisruption > 1.15) {
        return guarded(
          current,
          deterministic('delayed', 'dependency.causes_delay', 'DEPENDENCY_OR_SYSTEM_DELAY'),
        );
      }
      return null;
    }
    if (event.type === 'deadline_approaching' || event.type === 'effective_date_reached') {
      return guarded(current, decideDeadlineState(context.prerequisitesMet, factors, ruleSet));
    }
    if (
      event.type === 'vendor_ready' ||
      event.type === 'budget_approved' ||
      event.type === 'guidance_issued'
    ) {
      if (
        context.prerequisitesMet &&
        factors.readiness >= ruleSet.thresholds.readinessForCompliance &&
        factors.netFeasibility >= 0
      ) {
        return guarded(
          current,
          deterministic('compliant', 'support.completes_preparation', 'REQUIREMENTS_MET'),
        );
      }
    }
    return null;
  }

  if (current === 'partially_compliant') {
    if (
      (event.type === 'vendor_ready' ||
        event.type === 'budget_approved' ||
        event.type === 'guidance_issued') &&
      factors.readiness >= ruleSet.thresholds.readinessForCompliance
    ) {
      return guarded(
        current,
        deterministic('compliant', 'support.closes_partial_gap', 'REMAINING_GAP_CLOSED'),
      );
    }
    if (event.type === 'enforcement_notice' || event.type === 'sanction_applied') {
      return guarded(
        current,
        factors.netFeasibility >= -0.05
          ? deterministic('delayed', 'deadline.partial_delay', 'PARTIAL_GAP_AFTER_DEADLINE')
          : deterministic(
              'non_compliant',
              'enforcement.partial_failure',
              'ENFORCEMENT_WITH_OPEN_GAP',
            ),
      );
    }
    return null;
  }

  if (current === 'delayed') {
    if (event.type === 'vendor_ready' || event.type === 'budget_approved') {
      return guarded(
        current,
        deterministic('preparing', 'support.restarts_preparation', 'BLOCKER_RESOLVED'),
      );
    }
    if (event.type === 'enforcement_notice' || event.type === 'sanction_applied') {
      return guarded(
        current,
        deterministic('non_compliant', 'enforcement.after_delay', 'ENFORCEMENT_AFTER_DELAY'),
      );
    }
  }

  if (current === 'non_compliant') {
    if (event.type === 'guidance_issued' || event.type === 'budget_approved') {
      return guarded(
        current,
        deterministic('preparing', 'remediation.starts', 'REMEDIATION_STARTED'),
      );
    }
  }

  return null;
}

export function isTransitionAllowed(before: ObligationState, after: ObligationState): boolean {
  return ALLOWED_TRANSITIONS[before].has(after);
}

function decideDeadlineState(
  prerequisitesMet: boolean,
  factors: FactorSnapshot,
  ruleSet: RuleSet,
): TransitionDecision {
  if (
    prerequisitesMet &&
    factors.readiness >= ruleSet.thresholds.readinessForCompliance &&
    factors.netFeasibility >= 0
  ) {
    return deterministic('compliant', 'deadline.requirements_met', 'COMPLIANT_BY_DEADLINE');
  }
  if (factors.readiness >= 0.48 || factors.netFeasibility >= ruleSet.thresholds.lowFeasibility) {
    return deterministic(
      'partially_compliant',
      'deadline.partial_progress',
      'PARTIAL_PROGRESS_BY_DEADLINE',
    );
  }
  return deterministic('delayed', 'deadline.gap_remains', 'IMPLEMENTATION_GAP_AT_DEADLINE');
}

function chooseAssessmentAction(
  factors: FactorSnapshot,
  ruleSet: RuleSet,
  random: SeededRandom,
): TransitionDecision {
  if (factors.netFeasibility >= ruleSet.thresholds.highFeasibility) {
    return deterministic('preparing', 'assessment.high_feasibility', 'IMPLEMENTATION_FEASIBLE');
  }
  if (
    factors.netFeasibility <= ruleSet.thresholds.lowFeasibility &&
    factors.complianceCost + factors.operationalDisruption > 1.1
  ) {
    return deterministic('objecting', 'assessment.high_friction', 'COST_OR_CONFLICT_HIGH');
  }
  if (factors.regulatoryClarity < 0.38) {
    return deterministic(
      'clarification_requested',
      'assessment.low_clarity',
      'CLARIFICATION_REQUIRED',
    );
  }

  const scores = [
    { state: 'preparing' as const, score: 1 + factors.netFeasibility * 2.5 },
    {
      state: 'clarification_requested' as const,
      score: 0.6 + factors.uncertainty * 1.5 + (1 - factors.regulatoryClarity),
    },
    {
      state: 'objecting' as const,
      score: 0.3 + Math.max(0, -factors.netFeasibility) * 2 + factors.complianceCost * 0.5,
    },
  ];
  const max = Math.max(...scores.map((entry) => entry.score));
  const exponentials = scores.map((entry) => Math.exp(entry.score - max));
  const denominator = exponentials.reduce((sum, value) => sum + value, 0);
  const probabilities = exponentials.map((value) => value / denominator);
  const sampled = random.next();
  let cumulative = 0;
  for (let index = 0; index < scores.length; index += 1) {
    cumulative += probabilities[index]!;
    if (sampled <= cumulative) {
      const selected = scores[index]!;
      return {
        nextState: selected.state,
        ruleId: 'assessment.seeded_softmax',
        reasonCode: `ASSESSMENT_${selected.state.toUpperCase()}`,
        transitionProbability: probabilities[index]!,
        sampledValue: sampled,
      };
    }
  }
  return deterministic('preparing', 'assessment.softmax_fallback', 'IMPLEMENTATION_SELECTED');
}

function deterministic(
  nextState: ObligationState,
  ruleId: string,
  reasonCode: string,
): TransitionDecision {
  return { nextState, ruleId, reasonCode, transitionProbability: 1, sampledValue: null };
}

function guarded(before: ObligationState, decision: TransitionDecision): TransitionDecision | null {
  if (before === decision.nextState) {
    return null;
  }
  if (!isTransitionAllowed(before, decision.nextState)) {
    throw new Error(`Transisi ilegal ${before} -> ${decision.nextState} diblokir.`);
  }
  return decision;
}
