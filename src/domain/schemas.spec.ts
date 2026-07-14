import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assumptionSchema } from './schemas';

const base = {
  key: 'enforcement_intensity',
  distribution: { type: 'fixed' as const, value: 0.7 },
  provenance: { kind: 'analyst' as const, evidenceIds: [], note: 'Asumsi uji.' },
  status: 'active' as const,
};

describe('assumptionSchema scope identifiers', () => {
  it('accepts the allowlisted non-UUID baseline rule set', () => {
    expect(
      assumptionSchema.parse({
        ...base,
        scopeType: 'rule',
        scopeId: 'regusim-baseline-v1',
      }).scopeId,
    ).toBe('regusim-baseline-v1');
  });

  it('requires UUID identifiers for project-owned scope types', () => {
    expect(
      assumptionSchema.safeParse({
        ...base,
        scopeType: 'stakeholder',
        scopeId: randomUUID(),
      }).success,
    ).toBe(true);
    expect(
      assumptionSchema.safeParse({
        ...base,
        scopeType: 'stakeholder',
        scopeId: 'regusim-baseline-v1',
      }).success,
    ).toBe(false);
  });

  it('rejects rule identifiers outside the runtime allowlist', () => {
    expect(
      assumptionSchema.safeParse({
        ...base,
        scopeType: 'rule',
        scopeId: 'custom-unapproved-rule',
      }).success,
    ).toBe(false);
  });
});
