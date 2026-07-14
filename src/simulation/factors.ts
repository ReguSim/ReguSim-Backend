import { clamp01, sampleDistribution } from '../domain/distribution';
import type {
  AssumptionEntry,
  FactorSnapshot,
  RuleSet,
  Scenario,
  Stakeholder,
  StakeholderAttribute,
} from '../domain/model';
import type { SeededRandom } from './seeded-random';

export interface SampledInputs {
  attributes: Record<string, number>;
  parameters: Record<string, number>;
  assumptionIds: string[];
}

export interface SampledScenarioParameters {
  parameters: Record<string, number>;
  assumptionIds: string[];
}

export interface SampledStakeholderAttributes {
  attributes: Record<string, number>;
  assumptionIds: string[];
}

export function sampleScenarioParameters(
  scenario: Scenario,
  random: SeededRandom,
  assumptions: AssumptionEntry[] = [],
): SampledScenarioParameters {
  const parameters: Record<string, number> = {};
  const assumptionIds: string[] = [];
  for (const parameter of scenario.parameters) {
    parameters[parameter.key] = sampleDistribution(parameter.distribution, random);
    if (parameter.provenance.kind !== 'evidence') {
      assumptionIds.push(assumptionId(assumptions, 'scenario', scenario.id, parameter.key));
    }
  }
  return { parameters, assumptionIds };
}

export function sampleStakeholderAttributes(
  stakeholder: Stakeholder,
  random: SeededRandom,
  assumptions: AssumptionEntry[] = [],
): SampledStakeholderAttributes {
  const attributes: Record<string, number> = {};
  const assumptionIds: string[] = [];

  for (const attribute of stakeholder.attributes) {
    if (attribute.distribution === null) continue;
    attributes[attribute.key] = sampleDistribution(attribute.distribution, random);
    recordAssumption(
      assumptionIds,
      assumptionId(assumptions, 'stakeholder', stakeholder.id, attribute.key),
      attribute,
    );
  }
  return { attributes, assumptionIds };
}

export function combineSampledInputs(
  stakeholder: SampledStakeholderAttributes,
  scenario: SampledScenarioParameters,
  ruleSetVersion: string,
): SampledInputs {
  return {
    attributes: stakeholder.attributes,
    parameters: scenario.parameters,
    assumptionIds: [
      ...stakeholder.assumptionIds,
      ...scenario.assumptionIds,
      `rule-set:${ruleSetVersion}:template-defaults`,
    ],
  };
}

export function calculateFactors(
  sampled: SampledInputs,
  eventSeverity: number,
  eventDay: number,
  horizonDays: number,
  ruleSet: RuleSet,
): FactorSnapshot {
  const defaultValue = (key: string, fallback = 0.5): number =>
    ruleSet.defaultFactors[key] ?? fallback;
  const attribute = (key: string): number => sampled.attributes[key] ?? defaultValue(key);
  const parameter = (key: string): number => sampled.parameters[key] ?? defaultValue(key);

  const readiness = clamp01(
    Object.entries(ruleSet.readinessWeights).reduce(
      (total, [key, weight]) => total + attribute(key) * weight,
      0,
    ),
  );
  const legalExposure = attribute('legal_exposure');
  const enforcementIntensity = parameter('enforcement_intensity');
  const sanctionSeverity =
    sampled.parameters.sanction_severity ??
    sampled.attributes.sanction_exposure ??
    defaultValue('sanction_severity');
  const incentiveAlignment =
    sampled.attributes.incentive_alignment ??
    sampled.parameters.support_incentive_level ??
    defaultValue('incentive_alignment');
  const peerPressure = parameter('peer_pressure');
  const regulatoryClarity = clamp01(
    parameter('guidance_clarity') + eventSeverity * parameter('clarity_event_multiplier'),
  );
  const complianceCost = attribute('compliance_cost');
  const dependencyGap = attribute('dependency_gap');
  const uncertainty = attribute('uncertainty');
  const timelinePressure = clamp01(
    parameter('timeline_pressure') + (eventDay / Math.max(1, horizonDays)) * 0.45,
  );
  const operationalDisruption = clamp01(attribute('operational_disruption') + eventSeverity * 0.2);

  return recalculateDerived(
    {
      legalExposure,
      enforcementIntensity,
      sanctionSeverity,
      incentiveAlignment,
      peerPressure,
      regulatoryClarity,
      complianceCost,
      readiness,
      dependencyGap,
      uncertainty,
      timelinePressure,
      operationalDisruption,
      compliancePressure: 0,
      implementationFriction: 0,
      netFeasibility: 0,
    },
    ruleSet,
  );
}

export function recalculateDerived(factors: FactorSnapshot, ruleSet: RuleSet): FactorSnapshot {
  const pressure = ruleSet.weights.pressure;
  const friction = ruleSet.weights.friction;
  const compliancePressure = clamp01(
    factors.legalExposure * (pressure.legalExposure ?? 0) +
      factors.enforcementIntensity * (pressure.enforcementIntensity ?? 0) +
      factors.sanctionSeverity * (pressure.sanctionSeverity ?? 0) +
      factors.incentiveAlignment * (pressure.incentiveAlignment ?? 0) +
      factors.peerPressure * (pressure.peerPressure ?? 0) +
      factors.regulatoryClarity * (pressure.regulatoryClarity ?? 0),
  );
  const implementationFriction = clamp01(
    factors.complianceCost * (friction.complianceCost ?? 0) +
      (1 - factors.readiness) * (friction.readinessGap ?? 0) +
      factors.dependencyGap * (friction.dependencyGap ?? 0) +
      factors.uncertainty * (friction.uncertainty ?? 0) +
      factors.timelinePressure * (friction.timelinePressure ?? 0) +
      factors.operationalDisruption * (friction.operationalDisruption ?? 0),
  );
  return {
    ...factors,
    compliancePressure,
    implementationFriction,
    netFeasibility: compliancePressure - implementationFriction,
  };
}

function recordAssumption(target: string[], id: string, attribute: StakeholderAttribute): void {
  if (attribute.provenance.kind !== 'evidence') {
    target.push(id);
  }
}

function assumptionId(
  assumptions: AssumptionEntry[],
  scopeType: AssumptionEntry['scopeType'],
  scopeId: string,
  key: string,
): string {
  return (
    assumptions.find(
      (entry) =>
        entry.status === 'active' &&
        entry.scopeType === scopeType &&
        entry.scopeId === scopeId &&
        entry.key === key,
    )?.id ?? `${scopeType}:${scopeId}:${key}`
  );
}
