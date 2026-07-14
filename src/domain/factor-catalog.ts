import type { Provenance, StakeholderAttribute } from './model';

/**
 * Inputs that the deterministic engine or the derived stakeholder result consumes.
 * Keep this list explicit so an analyst-facing field can never become a silent no-op.
 */
export const CANONICAL_STAKEHOLDER_FACTOR_KEYS = [
  'technology_capacity',
  'people_capacity',
  'process_maturity',
  'budget_capacity',
  'data_readiness',
  'legal_exposure',
  'sanction_exposure',
  'incentive_alignment',
  'compliance_cost',
  'dependency_gap',
  'uncertainty',
  'operational_disruption',
  'influence',
] as const;

export const CANONICAL_SCENARIO_PARAMETER_KEYS = [
  'enforcement_intensity',
  'sanction_severity',
  'guidance_clarity',
  'support_incentive_level',
  'peer_pressure',
  'clarity_event_multiplier',
  'timeline_pressure',
] as const;

export type CanonicalStakeholderFactorKey = (typeof CANONICAL_STAKEHOLDER_FACTOR_KEYS)[number];
export type CanonicalScenarioParameterKey = (typeof CANONICAL_SCENARIO_PARAMETER_KEYS)[number];

const stakeholderFactorKeys = new Set<string>(CANONICAL_STAKEHOLDER_FACTOR_KEYS);
const scenarioParameterKeys = new Set<string>(CANONICAL_SCENARIO_PARAMETER_KEYS);

export function isCanonicalStakeholderFactorKey(key: string): key is CanonicalStakeholderFactorKey {
  return stakeholderFactorKeys.has(key);
}

export function isCanonicalScenarioParameterKey(key: string): key is CanonicalScenarioParameterKey {
  return scenarioParameterKeys.has(key);
}

/**
 * Missing factors stay explicitly unknown. The engine therefore applies the
 * versioned rule-set fallback until an analyst records a reviewed distribution.
 */
export function withCanonicalStakeholderFactors(
  attributes: StakeholderAttribute[],
): StakeholderAttribute[] {
  const byKey = new Map(attributes.map((attribute) => [attribute.key, attribute]));
  const unknownProvenance: Provenance = {
    kind: 'template',
    evidenceIds: [],
    confidence: 0,
    note: 'Nilai belum diketahui dan wajib direview; engine memakai fallback rule-set yang tercatat sampai distribusi diisi.',
  };
  return [
    ...CANONICAL_STAKEHOLDER_FACTOR_KEYS.map((key) =>
      structuredClone(
        byKey.get(key) ?? {
          key,
          distribution: null,
          provenance: unknownProvenance,
        },
      ),
    ),
    ...attributes
      .filter(({ key }) => !stakeholderFactorKeys.has(key))
      .map((attribute) => structuredClone(attribute)),
  ];
}
