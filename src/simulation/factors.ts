import { clamp01, sampleDistribution } from '../domain/distribution';
import type {
  FactorSnapshot,
  RuleSet,
  Scenario,
  Stakeholder,
  StakeholderAttribute,
} from '../domain/model';
import type { SeededRandom } from './seeded-random';

const READINESS_WEIGHTS: Record<string, number> = {
  technology_capacity: 0.3,
  people_capacity: 0.25,
  process_maturity: 0.2,
  budget_capacity: 0.15,
  data_readiness: 0.1,
};

export interface SampledInputs {
  attributes: Record<string, number>;
  parameters: Record<string, number>;
  assumptionIds: string[];
}

export function sampleInputs(
  stakeholder: Stakeholder,
  scenario: Scenario,
  random: SeededRandom,
): SampledInputs {
  const attributes: Record<string, number> = {};
  const parameters: Record<string, number> = {};
  const assumptionIds: string[] = [];

  for (const attribute of stakeholder.attributes) {
    attributes[attribute.key] = sampleDistribution(attribute.distribution, random);
    recordAssumption(assumptionIds, `stakeholder:${stakeholder.id}:${attribute.key}`, attribute);
  }
  for (const parameter of scenario.parameters) {
    parameters[parameter.key] = sampleDistribution(parameter.distribution, random);
    if (parameter.provenance.kind !== 'evidence') {
      assumptionIds.push(`scenario:${scenario.id}:${parameter.key}`);
    }
  }

  return { attributes, parameters, assumptionIds };
}

export function calculateFactors(
  sampled: SampledInputs,
  eventSeverity: number,
  eventDay: number,
  horizonDays: number,
  ruleSet: RuleSet,
): FactorSnapshot {
  const attribute = (key: string, fallback = 0.5): number => sampled.attributes[key] ?? fallback;
  const parameter = (key: string, fallback = 0.5): number => sampled.parameters[key] ?? fallback;

  const readiness = clamp01(
    Object.entries(READINESS_WEIGHTS).reduce(
      (total, [key, weight]) => total + attribute(key) * weight,
      0,
    ),
  );
  const legalExposure = attribute('legal_exposure', 0.6);
  const enforcementIntensity = parameter('enforcement_intensity', 0.5);
  const sanctionSeverity = parameter('sanction_severity', attribute('sanction_exposure', 0.5));
  const incentiveAlignment = attribute(
    'incentive_alignment',
    parameter('support_incentive_level', 0.5),
  );
  const peerPressure = parameter('peer_pressure', 0.35);
  const regulatoryClarity = clamp01(
    parameter('guidance_clarity', 0.5) + eventSeverity * parameter('clarity_event_multiplier', 0.15),
  );
  const complianceCost = attribute('compliance_cost', 0.5);
  const dependencyGap = attribute('dependency_gap', 0.4);
  const uncertainty = attribute('uncertainty', 0.5);
  const timelinePressure = clamp01(
    parameter('timeline_pressure', 0.35) + (eventDay / Math.max(1, horizonDays)) * 0.45,
  );
  const operationalDisruption = clamp01(
    attribute('operational_disruption', 0.35) + eventSeverity * 0.2,
  );

  const pressure = ruleSet.weights.pressure;
  const friction = ruleSet.weights.friction;
  const compliancePressure = clamp01(
    legalExposure * (pressure.legalExposure ?? 0) +
      enforcementIntensity * (pressure.enforcementIntensity ?? 0) +
      sanctionSeverity * (pressure.sanctionSeverity ?? 0) +
      incentiveAlignment * (pressure.incentiveAlignment ?? 0) +
      peerPressure * (pressure.peerPressure ?? 0) +
      regulatoryClarity * (pressure.regulatoryClarity ?? 0),
  );
  const implementationFriction = clamp01(
    complianceCost * (friction.complianceCost ?? 0) +
      (1 - readiness) * (friction.readinessGap ?? 0) +
      dependencyGap * (friction.dependencyGap ?? 0) +
      uncertainty * (friction.uncertainty ?? 0) +
      timelinePressure * (friction.timelinePressure ?? 0) +
      operationalDisruption * (friction.operationalDisruption ?? 0),
  );

  return {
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
    compliancePressure,
    implementationFriction,
    netFeasibility: compliancePressure - implementationFriction,
  };
}

function recordAssumption(
  target: string[],
  id: string,
  attribute: StakeholderAttribute,
): void {
  if (attribute.provenance.kind !== 'evidence') {
    target.push(id);
  }
}
