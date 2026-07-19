import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { CompilerService } from '../compiler/compiler.service';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { CompilerCandidate, DocumentRecord } from '../domain/model';
import { GraphCompositionService } from '../graph/graph-composition.service';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { ContextPackRegistryService } from '../persistence/context-pack-registry.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { ScenariosService } from '../scenarios/scenarios.service';
import { SimulationBatchExecutor } from '../simulations/simulation-batch.executor';
import { SimulationsService } from '../simulations/simulations.service';
import { QuickSimulationService } from './quick-simulation.service';

describe('QuickSimulationService', () => {
  let directory: string;
  let databases: DatabaseManagerService;
  let contextPacks: ContextPackRegistryService;
  let projects: ProjectsService;
  let graph: GraphCompositionService;
  let quick: QuickSimulationService;
  let projectId: string;
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'regusim-quick-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = directory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-token-for-quick-simulation';
    const config = new RuntimeConfigService();
    databases = new DatabaseManagerService(config);
    contextPacks = new ContextPackRegistryService(config);
    const audit = new AuditService(databases);
    const evidenceState = new EvidenceStateService(databases);
    projects = new ProjectsService(databases, audit, evidenceState, contextPacks);
    const jobs = new JobsService(databases);
    const compiler = new CompilerService(
      databases,
      projects,
      jobs,
      new ModelGatewayService(config),
      audit,
      evidenceState,
    );
    graph = new GraphCompositionService(databases, projects, contextPacks, compiler, audit);
    const scenarios = new ScenariosService(
      databases,
      projects,
      audit,
      evidenceState,
      undefined,
      graph,
      contextPacks,
    );
    const simulations = new SimulationsService(
      databases,
      projects,
      audit,
      jobs,
      scenarios,
      new SimulationBatchExecutor(),
    );
    quick = new QuickSimulationService(
      databases,
      projects,
      compiler,
      graph,
      scenarios,
      simulations,
      audit,
    );
    projectId = projects.create({
      name: 'Quick demo incident reporting',
      description: 'Synthetic test fixture.',
      policyQuestion: 'Bagaimana dampak kewajiban pelaporan insiden?',
      classification: 'public',
      retentionDays: 180,
    }).id;
  });

  afterEach(() => {
    contextPacks.onModuleDestroy();
    databases.onModuleDestroy();
    rmSync(directory, { recursive: true, force: true });
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
    restore('REGUSIM_LOCAL_TOKEN', previous.localToken);
  });

  it('auto-scopes verified focus evidence, excludes unverified extraction, and freezes reproducible events/snapshots', () => {
    const fixture = seedFocusCandidates(databases, projectId);

    const preparation = quick.prepare(projectId);

    expect(preparation).toMatchObject({
      status: 'ready',
      focusDocumentId: fixture.document.id,
      evidenceSnapshotVersion: expect.stringMatching(/^ev-/),
    });
    expect(preparation.scope).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'Penyedia Jasa Keuangan',
        reasons: expect.arrayContaining(['direct_subject']),
      }),
      expect.objectContaining({
        name: 'Pusat Pelaporan dan Analisis Transaksi Keuangan',
        reasons: expect.arrayContaining(['reporting_recipient']),
      }),
    ]));
    expect(preparation.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'UNVERIFIED_CANDIDATE_EXCLUDED' }),
    ]));
    expect(preparation.assumptions).toEqual([]);
    expect(preparation.obligations).toEqual([
      expect.objectContaining({ deadline: '24 jam' }),
    ]);

    const scenario = readJsonRow<{
      events: Array<{ type: string; atDay: number }>;
      evidenceSnapshotVersion: string;
      status: string;
    }>(
      databases.get(projectId),
      'SELECT data_json FROM scenarios WHERE id = ? ORDER BY version DESC LIMIT 1',
      preparation.scenarioId,
    );
    expect(scenario?.evidenceSnapshotVersion).toBe(preparation.evidenceSnapshotVersion);
    expect(scenario?.status).toBe('frozen');
    expect(scenario?.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'regulation_published', atDay: 0 }),
      expect.objectContaining({ type: 'effective_date_reached', atDay: 14 }),
      expect.objectContaining({ type: 'deadline_approaching' }),
    ]));
    expect(graph.compose(projectId).approvedPolicyDeltaIds).toHaveLength(1);
    expect(readJsonRow<CompilerCandidate>(
      databases.get(projectId),
      'SELECT data_json FROM compiler_candidates WHERE id = ?',
      fixture.unverifiedCandidateId,
    )?.reviewStatus).toBe('rejected');
    expect(readJsonRow<{ type: string }>(
      databases.get(projectId),
      "SELECT data_json FROM relationships WHERE project_id = ? AND type = 'reports_to' ORDER BY created_at DESC LIMIT 1",
      projectId,
    )?.type).toBe('reports_to');

    const repeated = quick.prepare(projectId);
    expect(repeated.id).toBe(preparation.id);
    expect(repeated.scenarioId).toBe(preparation.scenarioId);

    const stress = quick.prepare(projectId, {
      runCount: 500,
      horizonDays: 180,
      profile: 'implementation_stress',
    });
    expect(stress).toMatchObject({
      status: 'ready',
      options: { runCount: 500, horizonDays: 180, profile: 'implementation_stress' },
    });
    expect(stress.scenarioId).not.toBe(preparation.scenarioId);
    expect(readJsonRow<{ horizonDays: number; runCount: number }>(
      databases.get(projectId),
      'SELECT data_json FROM scenarios WHERE id = ?',
      stress.scenarioId,
    )).toMatchObject({ horizonDays: 180, runCount: 500 });

    const coverage = quick.prepare(projectId, {
      runCount: 1000,
      horizonDays: 180,
      profile: 'edge_case_coverage',
    });
    const coverageScenario = readJsonRow<{
      runCount: number;
      parameters: Array<{ key: string; distribution: { type: string; min?: number; max?: number } }>;
      events: Array<{ severity: { type: string; min?: number; max?: number } }>;
    }>(
      databases.get(projectId),
      'SELECT data_json FROM scenarios WHERE id = ?',
      coverage.scenarioId,
    );
    expect(coverage).toMatchObject({
      status: 'ready',
      options: { runCount: 1000, horizonDays: 180, profile: 'edge_case_coverage' },
    });
    expect(coverage.assumptions.join(' ')).toContain('sensitivity boundary');
    expect(coverageScenario?.runCount).toBe(1000);
    expect(coverageScenario?.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: 'enforcement_intensity',
        distribution: { type: 'uniform', min: 0.05, max: 1 },
      }),
    ]));
    expect(coverageScenario?.events[0]?.severity.type).toBe('triangular');
  });
});

function seedFocusCandidates(databases: DatabaseManagerService, projectId: string): {
  document: DocumentRecord;
  unverifiedCandidateId: string;
} {
  const database = databases.get(projectId);
  const now = '2026-07-01T00:00:00.000Z';
  const document: DocumentRecord = {
    id: randomUUID(),
    projectId,
    originalName: 'focus-incident-reporting.pdf',
    storedName: 'focus-incident-reporting.pdf',
    kind: 'pdf',
    role: 'focus_regulation',
    roleDeclared: true,
    sha256: 'a'.repeat(64),
    sizeBytes: 1_024,
    issuer: 'Regulator Sintetis',
    title: 'Draft Pelaporan Insiden Siber',
    number: 'SYN-QUICK/2026',
    publishedAt: '2026-07-01',
    effectiveAt: '2026-07-15',
    officialStatus: 'draft',
    version: '1',
    language: 'id',
    parserVersion: 'fixture-parser-v1',
    status: 'ready',
    warnings: [],
    passageCount: 1,
    pageCount: 1,
    hasTextLayer: true,
    ocrGenerated: false,
    importedAt: now,
  };
  const passageId = randomUUID();
  const sourceAnchor = {
    documentId: document.id,
    page: 1,
    section: 'Pasal 4',
    paragraph: 1,
    startOffset: 0,
    endOffset: 120,
    excerpt: 'Penyedia Jasa Keuangan wajib melaporkan insiden siber kepada PPATK paling lambat 24 jam.',
  };
  const verified: CompilerCandidate = {
    id: randomUUID(), projectId, passageId, sourceAnchor,
    modality: 'obligation', actorCandidate: 'Penyedia Jasa Keuangan',
    action: 'melaporkan insiden siber kepada PPATK', object: 'laporan insiden siber',
    trigger: 'setelah insiden diketahui', deadline: '24 jam', frequency: null, threshold: null,
    exception: null, sanctionOrConsequence: null, sector: 'keuangan', extractionConfidence: 0.92,
    provenance: { kind: 'derived', evidenceIds: [passageId], confidence: 0.92, note: 'Synthetic verified candidate.' },
    reviewStatus: 'pending', validationIssues: [], reviewerNote: null,
    materializedStakeholderId: null, materializedObligationId: null,
    extractionModelManifest: null, extractionPromptManifest: null, createdAt: now, reviewedAt: null,
  };
  const unverified: CompilerCandidate = {
    ...verified,
    id: randomUUID(),
    actorCandidate: 'Aktor perlu ditentukan analis',
    action: 'menyampaikan laporan tambahan',
    extractionConfidence: 0.4,
    validationIssues: ['low_confidence_review_required'],
    provenance: { kind: 'derived', evidenceIds: [passageId], confidence: 0.4, note: 'Synthetic low-confidence candidate.' },
  };
  database.prepare(
    `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(document.id, projectId, document.sha256, document.status, json(document), now, now);
  database.prepare(
    `INSERT INTO passages(id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(passageId, projectId, document.id, 0, sourceAnchor.excerpt, json(['Pasal 4']), json(sourceAnchor));
  for (const candidate of [verified, unverified]) {
    database.prepare(
      `INSERT INTO compiler_candidates(id, project_id, passage_id, review_status, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(candidate.id, projectId, passageId, candidate.reviewStatus, json(candidate), now, now);
  }
  return { document, unverifiedCandidateId: unverified.id };
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
