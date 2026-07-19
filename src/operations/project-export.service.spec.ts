import { createHash, randomUUID } from 'node:crypto';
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
import { ReportsService } from '../reporting/reports.service';
import { ProjectExportService } from './project-export.service';

describe('ProjectExportService', () => {
  let fixture: ApplicationSliceFixture;
  let exportsService: ProjectExportService;

  beforeEach(() => {
    fixture = createApplicationSliceFixture();
    const retrieval = new RetrievalService(
      fixture.databases,
      fixture.projects,
      new ExactVectorIndex(fixture.databases),
      new DisabledEmbeddingProvider(),
    );
    const reports = new ReportsService(
      fixture.databases,
      fixture.projects,
      fixture.simulations,
      retrieval,
      new ModelGatewayService(new RuntimeConfigService()),
      fixture.audit,
    );
    exportsService = new ProjectExportService(
      fixture.databases,
      fixture.projects,
      reports,
      fixture.audit,
    );
  });

  afterEach(() => fixture.dispose());

  it('persists downloadable Markdown and valid PDF artifacts with verified checksums', async () => {
    const scenarioId = randomUUID();
    fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture, { runCount: 2 }),
    );
    const batch = fixture.simulations.start(scenarioId, { runCount: 2, seed: 810 });
    await fixture.simulations.waitForIdle(batch.id);

    const first = await exportsService.export(fixture.ids.projectId, batch.id, ['markdown', 'pdf']);
    expect(first).toHaveLength(2);
    expect(new Set(first.map((artifact) => artifact.filename)).size).toBe(2);

    const markdown = exportsService.download(
      fixture.ids.projectId,
      first.find((artifact) => artifact.kind === 'markdown')!.id,
    );
    expect(markdown.content.toString('utf8')).toContain('human review required');
    expect(checksum(markdown.content)).toBe(markdown.artifact.sha256);

    const pdfArtifact = first.find((artifact) => artifact.kind === 'pdf')!;
    const pdf = exportsService.download(fixture.ids.projectId, pdfArtifact.id);
    expect(pdf.content.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdf.content.includes(Buffer.from('%%EOF'))).toBe(true);
    expect(checksum(pdf.content)).toBe(pdf.artifact.sha256);
    const pdfText = await extractPdfText(pdf.content);
    expect(pdfText).toContain('Analisis Dampak Regulasi (RIA)');
    expect(pdfText).toContain('Apa yang perlu ditinjau lebih dahulu?');
    expect(pdfText).toContain('Mengapa setiap entitas mendukung atau keberatan?');
    expect(pdfText).toContain('Evidence Register');
    expect(pdfText).toContain('Batas interpretasi dan reproduksibilitas');

    fixture.databases.close(fixture.ids.projectId);
    expect(
      exportsService.download(fixture.ids.projectId, pdfArtifact.id).content.equals(pdf.content),
    ).toBe(true);

    const repeated = await exportsService.export(fixture.ids.projectId, batch.id, ['markdown']);
    expect(repeated[0]?.filename).not.toBe(markdown.artifact.filename);
  });
});

function checksum(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function extractPdfText(content: Buffer): Promise<string> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await getDocument({ data: new Uint8Array(content) }).promise;
  const pages: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const text = await page.getTextContent();
    pages.push(text.items.flatMap((item) => ('str' in item ? [item.str] : [])).join(' '));
  }
  return pages.join('\n');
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
