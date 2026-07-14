import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
  runnableScenarioInput,
} from '../../test/fixtures/application-slice';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { EmbeddingProvider } from '../retrieval/embedding-provider';
import { ExactVectorIndex } from '../retrieval/exact-vector-index';
import { RetrievalService } from '../retrieval/retrieval.service';
import { ReportsService } from './reports.service';

describe('ReportsService', () => {
  let fixture: ApplicationSliceFixture;
  let reports: ReportsService;

  beforeEach(() => {
    fixture = createApplicationSliceFixture();
    const retrieval = new RetrievalService(
      fixture.databases,
      fixture.projects,
      new ExactVectorIndex(fixture.databases),
      new DisabledEmbeddingProvider(),
    );
    reports = new ReportsService(
      fixture.databases,
      fixture.projects,
      fixture.simulations,
      retrieval,
      new ModelGatewayService(new RuntimeConfigService()),
      fixture.audit,
    );
  });

  afterEach(() => fixture.dispose());

  it('persists an idempotent labeled RIA without allowing LLM-authored metrics', async () => {
    const scenarioId = randomUUID();
    fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture, { runCount: 2 }),
    );
    const batch = fixture.simulations.start(scenarioId, { runCount: 2, seed: 710 });
    await fixture.simulations.waitForIdle(batch.id);

    const first = await reports.create(batch.id, 'report-idempotency-1');
    const replay = await reports.create(batch.id, 'report-idempotency-1');

    expect(replay.id).toBe(first.id);
    expect(first.narrativeProvider).toBe('deterministic-fallback');
    expect(first.modelManifest).toBeNull();
    expect(first.structured.version).toBe('regusim-ria/1.0');
    expect(first.structured.claims.some((claim) => claim.category === 'SIMULATED')).toBe(true);
    expect(
      first.structured.claims.some(
        (claim) => claim.category === 'ANALYST_ASSUMPTION' || claim.category === 'TEMPLATE_DEFAULT',
      ),
    ).toBe(true);
    expect(first.markdown).toContain('DRAFT — human review required');
    expect(first.structured.sections.map(({ id }) => id)).toEqual([
      'executive-summary',
      'problem-objective',
      'scope-documents',
      'stakeholder-obligation-map',
      'scenario-assumptions',
      'benefit-cost-burden',
      'state-timeline',
      'bottleneck-dependency',
      'entity-reactions',
      'scenario-comparison',
      'sensitivity-uncertainty',
      'validation-questions',
      'monitoring-metrics',
      'limitations',
      'evidence-manifest',
    ]);
    const claimsById = new Map(first.structured.claims.map((claim) => [claim.id, claim]));
    expect(
      first.structured.sections.every((section) =>
        section.claimIds.every((claimId) => claimsById.has(claimId)),
      ),
    ).toBe(true);
    expect(
      first.structured.claims
        .filter(({ category }) => category === 'FACT')
        .every(({ evidenceIds }) => evidenceIds.length > 0),
    ).toBe(true);
    expect(sectionText(first, 'benefit-cost-burden')).toContain('ROI aktual');
    expect(sectionText(first, 'scenario-comparison')).toContain('Perbandingan A/B tidak tersedia');
    expect(sectionText(first, 'validation-questions')).toMatch(/FGD|expert review|sandbox/);
    expect(sectionText(first, 'monitoring-metrics')).toContain('monitoring');
    expect(sectionText(first, 'evidence-manifest')).toContain('Run manifest');
    expect(first.markdown).toContain('## Limitations');
    expect(first.markdown).toContain('## Scenario comparison');
    expect(first.markdown).toContain('Provenance manifest');

    fixture.databases.close(fixture.ids.projectId);
    expect(reports.latestForBatch(fixture.ids.projectId, batch.id)?.id).toBe(first.id);
  });

  it('loads only the latest persisted report without creating one implicitly', async () => {
    const scenarioId = randomUUID();
    fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture, { runCount: 2 }),
    );
    const batch = fixture.simulations.start(scenarioId, { runCount: 2, seed: 711 });
    await fixture.simulations.waitForIdle(batch.id);

    expect(() => reports.getLatest(batch.id)).toThrow(NotFoundException);
    const first = await reports.create(batch.id, 'report-latest-1');
    const second = await reports.create(batch.id, 'report-latest-2');

    expect(second.id).not.toBe(first.id);
    expect(reports.getLatest(batch.id).id).toBe(second.id);
  });
});

function sectionText(report: Awaited<ReturnType<ReportsService['create']>>, sectionId: string) {
  const claims = new Map(report.structured.claims.map((claim) => [claim.id, claim.text]));
  const current = report.structured.sections.find(({ id }) => id === sectionId);
  return current?.claimIds.map((claimId) => claims.get(claimId) ?? '').join(' ') ?? '';
}

class DisabledEmbeddingProvider implements EmbeddingProvider {
  isConfigured(): boolean {
    return false;
  }

  manifest(): null {
    return null;
  }

  embed(): Promise<number[][]> {
    throw new Error('Embedding provider harus degraded sebelum embed dipanggil.');
  }
}
