import { z } from 'zod';

const modalitySchema = z.enum([
  'obligation',
  'prohibition',
  'right',
  'authority',
  'definition',
  'exception',
  'sanction',
  'other',
]);

const expectedClauseSchema = z
  .object({
    modality: modalitySchema,
    actor: z.string().min(1),
    actionContains: z.string().min(1),
    triggerContains: z.string().min(1).optional(),
    deadlineContains: z.string().min(1).optional(),
    sanctionContains: z.string().min(1).optional(),
    anchorContains: z.string().min(1),
  })
  .strict();

const relationshipSchema = z
  .object({
    source: z.string().min(1),
    target: z.string().min(1),
    type: z.string().min(1),
  })
  .strict();

const aliasResolutionSchema = z
  .object({
    alias: z.string().min(1),
    canonical: z.string().min(1),
  })
  .strict();

export const expectedGoldSetSchema = z
  .object({
    fixtureVersion: z.string().min(1),
    source: z.string().min(1),
    disclaimer: z.string().min(1),
    requiredActors: z.array(z.string().min(1)),
    requiredClauses: z.array(expectedClauseSchema),
    requiredRelationships: z.array(relationshipSchema),
    aliasCases: z.array(aliasResolutionSchema).optional(),
    simulationInvariants: z.array(z.string().min(1)).optional(),
  })
  .strict();

const observedClauseSchema = z
  .object({
    modality: modalitySchema,
    actor: z.string().min(1),
    action: z.string().min(1),
    trigger: z.string().nullable().optional(),
    deadline: z.string().nullable().optional(),
    sanctionOrConsequence: z.string().nullable().optional(),
    anchor: z.string().min(1),
  })
  .strict();

export const observedEvaluationSchema = z
  .object({
    systemVersion: z.string().min(1),
    generatedAt: z.string().datetime({ offset: true }),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    actors: z.array(z.string().min(1)),
    clauses: z.array(observedClauseSchema),
    relationships: z.array(relationshipSchema),
    aliasResolutions: z.array(aliasResolutionSchema).optional(),
    reviewDurationSeconds: z.number().nonnegative().optional(),
    correctionCount: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ExpectedGoldSet = z.infer<typeof expectedGoldSetSchema>;
export type ObservedEvaluation = z.infer<typeof observedEvaluationSchema>;

export interface PrecisionRecallF1 {
  truePositive: number;
  falsePositive: number;
  falseNegative: number;
  precision: number;
  recall: number;
  f1: number;
}

export interface AccuracyMetric {
  correct: number;
  total: number;
  value: number | null;
}

export interface RateMetric {
  count: number;
  total: number;
  value: number | null;
}

export interface GoldSetEvaluationReport {
  reportVersion: 'regusim-gold-evaluation/1.0';
  fixtureVersion: string;
  source: string;
  sourceSha256: string;
  systemVersion: string;
  evaluatedAt: string;
  scope: 'synthetic-engineering-smoke' | 'domain-annotated-gold-set';
  actorExtraction: PrecisionRecallF1;
  clauseExtraction: PrecisionRecallF1;
  obligationExtraction: PrecisionRecallF1;
  actorObligationLinkAccuracy: AccuracyMetric;
  relationshipExtraction: PrecisionRecallF1;
  triggerAccuracy: AccuracyMetric;
  deadlineAccuracy: AccuracyMetric;
  sanctionAccuracy: AccuracyMetric;
  sourceAnchorAccuracy: AccuracyMetric;
  aliasResolutionAccuracy: AccuracyMetric;
  hallucinationRate: RateMetric;
  review: {
    durationSeconds: number | null;
    correctionCount: number | null;
    correctionRate: number | null;
  };
  limitations: string[];
}

export function evaluateGoldSet(
  expectedInput: ExpectedGoldSet,
  observedInput: ObservedEvaluation,
  evaluatedAt = new Date().toISOString(),
): GoldSetEvaluationReport {
  const expected = expectedGoldSetSchema.parse(expectedInput);
  const observed = observedEvaluationSchema.parse(observedInput);
  const clauseMatches = matchOneToOne(
    expected.requiredClauses,
    observed.clauses,
    clauseCoreMatches,
  );
  const expectedObligations = expected.requiredClauses.filter(
    (clause) => clause.modality === 'obligation',
  );
  const observedObligations = observed.clauses.filter((clause) => clause.modality === 'obligation');
  const obligationMatches = matchOneToOne(
    expectedObligations,
    observedObligations,
    clauseCoreMatches,
  );
  const actorMetrics = setMetrics(expected.requiredActors, observed.actors, (value) =>
    normalize(value),
  );
  const relationshipMatches = matchOneToOne(
    expected.requiredRelationships,
    observed.relationships,
    (required, actual) =>
      normalize(required.source) === normalize(actual.source) &&
      normalize(required.target) === normalize(actual.target) &&
      normalize(required.type) === normalize(actual.type),
  );
  const aliasCases = expected.aliasCases ?? [];
  const aliasMatches = matchOneToOne(
    aliasCases,
    observed.aliasResolutions ?? [],
    (required, actual) =>
      normalize(required.alias) === normalize(actual.alias) &&
      normalize(required.canonical) === normalize(actual.canonical),
  );
  const synthetic = /synthetic|sintetis|not an actual regulation|bukan peraturan/iu.test(
    expected.disclaimer,
  );
  const correctionRate =
    observed.correctionCount === undefined || observed.clauses.length === 0
      ? null
      : observed.correctionCount / observed.clauses.length;

  return {
    reportVersion: 'regusim-gold-evaluation/1.0',
    fixtureVersion: expected.fixtureVersion,
    source: expected.source,
    sourceSha256: observed.sourceSha256,
    systemVersion: observed.systemVersion,
    evaluatedAt,
    scope: synthetic ? 'synthetic-engineering-smoke' : 'domain-annotated-gold-set',
    actorExtraction: actorMetrics,
    clauseExtraction: metrics(
      clauseMatches.length,
      observed.clauses.length,
      expected.requiredClauses.length,
    ),
    obligationExtraction: metrics(
      obligationMatches.length,
      observedObligations.length,
      expectedObligations.length,
    ),
    actorObligationLinkAccuracy: accuracy(obligationMatches.length, expectedObligations.length),
    relationshipExtraction: metrics(
      relationshipMatches.length,
      observed.relationships.length,
      expected.requiredRelationships.length,
    ),
    triggerAccuracy: fieldAccuracy(
      expected.requiredClauses,
      clauseMatches,
      'triggerContains',
      'trigger',
    ),
    deadlineAccuracy: fieldAccuracy(
      expected.requiredClauses,
      clauseMatches,
      'deadlineContains',
      'deadline',
    ),
    sanctionAccuracy: sanctionAccuracy(expected.requiredClauses, clauseMatches),
    sourceAnchorAccuracy: fieldAccuracy(
      expected.requiredClauses,
      clauseMatches,
      'anchorContains',
      'anchor',
    ),
    aliasResolutionAccuracy: accuracy(aliasMatches.length, aliasCases.length),
    hallucinationRate: rate(
      observed.clauses.length - clauseMatches.length,
      observed.clauses.length,
    ),
    review: {
      durationSeconds: observed.reviewDurationSeconds ?? null,
      correctionCount: observed.correctionCount ?? null,
      correctionRate,
    },
    limitations: [
      synthetic
        ? 'Fixture sintetis hanya menguji mekanisme evaluasi dan bukan validasi akurasi pada regulasi nyata.'
        : 'Gold-set harus memiliki annotation dan adjudication domain reviewer yang terdokumentasi.',
      'Exact normalized matching adalah baseline; perubahan aturan matching wajib menaikkan versi report.',
      'Skor extraction tidak membuktikan validitas arah simulasi, dampak kebijakan, atau causal prediction.',
    ],
  };
}

type ExpectedClause = z.infer<typeof expectedClauseSchema>;
type ObservedClause = z.infer<typeof observedClauseSchema>;
type ClauseMatch = { expected: ExpectedClause; observed: ObservedClause };

function clauseCoreMatches(expected: ExpectedClause, observed: ObservedClause): boolean {
  return (
    expected.modality === observed.modality &&
    normalize(expected.actor) === normalize(observed.actor) &&
    containsNormalized(observed.action, expected.actionContains)
  );
}

function fieldAccuracy(
  expectedClauses: ExpectedClause[],
  pairs: ClauseMatch[],
  expectedField: 'triggerContains' | 'deadlineContains' | 'sanctionContains' | 'anchorContains',
  observedField: 'trigger' | 'deadline' | 'sanctionOrConsequence' | 'anchor',
): AccuracyMetric {
  const expectedWithField = expectedClauses.filter(
    (clause) => typeof clause[expectedField] === 'string',
  );
  const correct = pairs.filter((pair) => {
    const expectedValue = pair.expected[expectedField];
    if (typeof expectedValue !== 'string') return false;
    const actual = pair.observed[observedField];
    return typeof actual === 'string' && containsNormalized(actual, expectedValue);
  }).length;
  return accuracy(correct, expectedWithField.length);
}

function sanctionAccuracy(expectedClauses: ExpectedClause[], pairs: ClauseMatch[]): AccuracyMetric {
  const expectedSanctions = expectedClauses.filter((clause) => clause.modality === 'sanction');
  const correct = pairs.filter((pair) => {
    if (pair.expected.modality !== 'sanction') return false;
    if (!pair.expected.sanctionContains) return true;
    return containsNormalized(
      pair.observed.sanctionOrConsequence ?? pair.observed.action,
      pair.expected.sanctionContains,
    );
  }).length;
  return accuracy(correct, expectedSanctions.length);
}

function setMetrics<T>(
  expected: T[],
  observed: T[],
  keyOf: (value: T) => string,
): PrecisionRecallF1 {
  const expectedKeys = new Set(expected.map(keyOf));
  const observedKeys = new Set(observed.map(keyOf));
  const truePositive = [...expectedKeys].filter((key) => observedKeys.has(key)).length;
  return metrics(truePositive, observedKeys.size, expectedKeys.size);
}

function metrics(
  truePositive: number,
  observedCount: number,
  expectedCount: number,
): PrecisionRecallF1 {
  const falsePositive = Math.max(0, observedCount - truePositive);
  const falseNegative = Math.max(0, expectedCount - truePositive);
  const precision =
    observedCount === 0 ? (expectedCount === 0 ? 1 : 0) : truePositive / observedCount;
  const recall = expectedCount === 0 ? 1 : truePositive / expectedCount;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { truePositive, falsePositive, falseNegative, precision, recall, f1 };
}

function accuracy(correct: number, total: number): AccuracyMetric {
  return { correct, total, value: total === 0 ? null : correct / total };
}

function rate(count: number, total: number): RateMetric {
  return { count, total, value: total === 0 ? null : count / total };
}

function matchOneToOne<Expected, Observed>(
  expected: Expected[],
  observed: Observed[],
  matches: (required: Expected, actual: Observed) => boolean,
): Array<{ expected: Expected; observed: Observed }> {
  const used = new Set<number>();
  const output: Array<{ expected: Expected; observed: Observed }> = [];
  for (const required of expected) {
    const index = observed.findIndex((actual, candidateIndex) => {
      return !used.has(candidateIndex) && matches(required, actual);
    });
    if (index >= 0) {
      used.add(index);
      output.push({ expected: required, observed: observed[index]! });
    }
  }
  return output;
}

function containsNormalized(value: string, fragment: string): boolean {
  return normalize(value).includes(normalize(fragment));
}

function normalize(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('id-ID')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
