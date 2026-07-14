import {
  calculateFactors,
  combineSampledInputs,
  recalculateDerived,
  sampleScenarioParameters,
  sampleStakeholderAttributes,
} from './factors';
import { SeededRandom, deriveSeed } from './seeded-random';
import {
  analystProvenance,
  attribute,
  evidenceProvenance,
  fixed,
  makeRuleSet,
  makeSnapshot,
  makeStakeholder,
  neutralFactors,
} from '../../test/fixtures/simulation';

describe('SeededRandom', () => {
  it('replays an identical sequence for the same seed', () => {
    const first = new SeededRandom(42);
    const second = new SeededRandom(42);

    expect(Array.from({ length: 20 }, () => first.next())).toEqual(
      Array.from({ length: 20 }, () => second.next()),
    );
  });

  it('stays in the half-open unit interval and validates integer bounds', () => {
    const random = new SeededRandom(Number.MAX_SAFE_INTEGER);
    const samples = Array.from({ length: 1_000 }, () => random.next());

    expect(samples.every((value) => value >= 0 && value < 1)).toBe(true);
    expect(() => random.nextInt(0)).toThrow(/integer positif/);
    expect(() => random.nextInt(1.5)).toThrow(/integer positif/);
    expect(() => new SeededRandom(Number.NaN)).toThrow(/safe integer/);
  });

  it('derives stable, run-specific seeds including from a zero base seed', () => {
    const first = Array.from({ length: 50 }, (_, index) => deriveSeed(0, index));
    const replay = Array.from({ length: 50 }, (_, index) => deriveSeed(0, index));

    expect(first).toEqual(replay);
    expect(new Set(first).size).toBe(first.length);
    expect(first.every((seed) => Number.isSafeInteger(seed) && seed > 0)).toBe(true);
  });
});

describe('factor sampling and algebra', () => {
  it('records only non-evidence distributions as assumptions', () => {
    const stakeholder = makeStakeholder('stakeholder-a', [
      attribute('technology_capacity', fixed(0.8), evidenceProvenance),
      attribute('people_capacity', fixed(0.7), analystProvenance),
    ]);
    const snapshot = makeSnapshot({
      stakeholders: [stakeholder],
      parameters: [
        {
          key: 'guidance_clarity',
          distribution: fixed(0.7),
          provenance: evidenceProvenance,
        },
        {
          key: 'timeline_pressure',
          distribution: fixed(0.4),
          provenance: analystProvenance,
        },
      ],
    });
    const random = new SeededRandom(17);

    const stakeholderSample = sampleStakeholderAttributes(stakeholder, random);
    const scenarioSample = sampleScenarioParameters(snapshot.scenario, random);
    const combined = combineSampledInputs(stakeholderSample, scenarioSample, 'rules-v9');

    expect(stakeholderSample.assumptionIds).toEqual(['stakeholder:stakeholder-a:people_capacity']);
    expect(scenarioSample.assumptionIds).toEqual(['scenario:scenario-1:timeline_pressure']);
    expect(combined.assumptionIds).toEqual([
      'stakeholder:stakeholder-a:people_capacity',
      'scenario:scenario-1:timeline_pressure',
      'rule-set:rules-v9:template-defaults',
    ]);
  });

  it('computes weighted pressure, friction, and their signed difference exactly', () => {
    const ruleSet = makeRuleSet();
    const base = neutralFactors({
      legalExposure: 0.8,
      enforcementIntensity: 0.6,
      sanctionSeverity: 0.4,
      incentiveAlignment: 0.7,
      peerPressure: 0.3,
      regulatoryClarity: 0.9,
      complianceCost: 0.5,
      readiness: 0.75,
      dependencyGap: 0.2,
      uncertainty: 0.4,
      timelinePressure: 0.6,
      operationalDisruption: 0.1,
    });

    const result = recalculateDerived(base, ruleSet);
    const expectedPressure =
      0.8 * 0.22 + 0.6 * 0.2 + 0.4 * 0.16 + 0.7 * 0.14 + 0.3 * 0.1 + 0.9 * 0.18;
    const expectedFriction =
      0.5 * 0.18 + 0.25 * 0.24 + 0.2 * 0.18 + 0.4 * 0.14 + 0.6 * 0.14 + 0.1 * 0.12;

    expect(result.compliancePressure).toBeCloseTo(expectedPressure, 12);
    expect(result.implementationFriction).toBeCloseTo(expectedFriction, 12);
    expect(result.netFeasibility).toBeCloseTo(expectedPressure - expectedFriction, 12);
  });

  it('uses weighted readiness, timeline position, and severity without leaving valid bounds', () => {
    const ruleSet = makeRuleSet();
    const result = calculateFactors(
      {
        attributes: {
          technology_capacity: 1,
          people_capacity: 0.8,
          process_maturity: 0.6,
          budget_capacity: 0.4,
          data_readiness: 0.2,
          operational_disruption: 0.95,
        },
        parameters: {
          guidance_clarity: 0.95,
          clarity_event_multiplier: 1,
          timeline_pressure: 0.9,
        },
        assumptionIds: [],
      },
      1,
      365,
      365,
      ruleSet,
    );

    expect(result.readiness).toBeCloseTo(0.7, 12);
    expect(result.regulatoryClarity).toBe(1);
    expect(result.timelinePressure).toBe(1);
    expect(result.operationalDisruption).toBe(1);
    for (const [key, value] of Object.entries(result)) {
      if (key !== 'netFeasibility') {
        expect(value, key).toBeGreaterThanOrEqual(0);
        expect(value, key).toBeLessThanOrEqual(1);
      }
    }
    expect(result.netFeasibility).toBeGreaterThanOrEqual(-1);
    expect(result.netFeasibility).toBeLessThanOrEqual(1);
  });

  it.each([
    { eventSeverity: 0, eventDay: 0, horizonDays: 0 },
    { eventSeverity: 1, eventDay: Number.MAX_SAFE_INTEGER, horizonDays: 1 },
  ])('keeps extreme finite inputs finite: %o', ({ eventSeverity, eventDay, horizonDays }) => {
    const result = calculateFactors(
      { attributes: {}, parameters: {}, assumptionIds: [] },
      eventSeverity,
      eventDay,
      horizonDays,
      makeRuleSet(),
    );

    expect(Object.values(result).every(Number.isFinite)).toBe(true);
  });
});
