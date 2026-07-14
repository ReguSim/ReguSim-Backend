import { describe, expect, it } from 'vitest';
import type { ExpectedGoldSet, ObservedEvaluation } from './gold-set-evaluator';
import { evaluateGoldSet } from './gold-set-evaluator';

const expected: ExpectedGoldSet = {
  fixtureVersion: '1.0.0',
  source: 'fixture.md',
  disclaimer: 'Synthetic fixture; not an actual regulation.',
  requiredActors: ['Penyelenggara', 'Regulator'],
  requiredClauses: [
    {
      modality: 'obligation',
      actor: 'Penyelenggara',
      actionContains: 'laporan awal',
      deadlineContains: '24 jam',
      anchorContains: 'Pasal 2',
    },
    {
      modality: 'sanction',
      actor: 'Penyelenggara',
      actionContains: 'teguran tertulis',
      anchorContains: 'Pasal 6',
    },
  ],
  requiredRelationships: [
    { source: 'Regulator', target: 'Penyelenggara', type: 'supervises' },
  ],
  aliasCases: [{ alias: 'Penyelenggara Layanan', canonical: 'Penyelenggara' }],
};

const observed: ObservedEvaluation = {
  systemVersion: 'commit-abc123',
  generatedAt: '2026-07-14T12:00:00.000Z',
  sourceSha256: 'a'.repeat(64),
  actors: ['penyelenggara', 'Regulator'],
  clauses: [
    {
      modality: 'obligation',
      actor: 'Penyelenggara',
      action: 'menyampaikan laporan awal',
      deadline: 'paling lambat 24 jam',
      anchor: 'BAB II / Pasal 2 / ayat 1',
    },
    {
      modality: 'sanction',
      actor: 'Penyelenggara',
      action: 'dapat dikenai teguran tertulis',
      anchor: 'Pasal 6 ayat 1',
    },
  ],
  relationships: [{ source: 'Regulator', target: 'Penyelenggara', type: 'supervises' }],
  aliasResolutions: [{ alias: 'Penyelenggara Layanan', canonical: 'Penyelenggara' }],
  reviewDurationSeconds: 300,
  correctionCount: 1,
};

describe('evaluateGoldSet', () => {
  it('produces reproducible baseline metrics and labels a synthetic fixture honestly', () => {
    const report = evaluateGoldSet(expected, observed, '2026-07-14T13:00:00.000Z');

    expect(report.scope).toBe('synthetic-engineering-smoke');
    expect(report.actorExtraction).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(report.clauseExtraction).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(report.obligationExtraction).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(report.relationshipExtraction).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(report.deadlineAccuracy.value).toBe(1);
    expect(report.sourceAnchorAccuracy.value).toBe(1);
    expect(report.aliasResolutionAccuracy.value).toBe(1);
    expect(report.hallucinationRate).toEqual({ count: 0, total: 2, value: 0 });
    expect(report.review.correctionRate).toBe(0.5);
  });

  it('counts duplicate observations once and exposes unmatched output as hallucination', () => {
    const withDuplicate: ObservedEvaluation = {
      ...observed,
      clauses: [...observed.clauses, structuredClone(observed.clauses[0]!)],
    };

    const report = evaluateGoldSet(expected, withDuplicate);

    expect(report.clauseExtraction).toMatchObject({
      truePositive: 2,
      falsePositive: 1,
      falseNegative: 0,
      precision: 2 / 3,
      recall: 1,
      f1: 0.8,
    });
    expect(report.hallucinationRate.value).toBeCloseTo(1 / 3);
  });

  it('returns null for a field that the gold-set does not annotate', () => {
    const withoutAliases: ExpectedGoldSet = { ...expected, aliasCases: undefined };
    const report = evaluateGoldSet(withoutAliases, { ...observed, aliasResolutions: undefined });

    expect(report.triggerAccuracy).toEqual({ correct: 0, total: 0, value: null });
    expect(report.aliasResolutionAccuracy).toEqual({ correct: 0, total: 0, value: null });
  });
});
