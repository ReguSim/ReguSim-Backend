import multipart from '@fastify/multipart';
import { Test, type TestingModule } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { ApiExceptionFilter } from '../src/common/api-exception.filter';
import type {
  BackupResponse,
  ChatResponse,
  DiagnosticBundleResponse,
  EvidenceSnapshotResponse,
  ExportArtifactResponse,
  JobResponse,
  ProjectSummary,
  ReportResponse,
  RetrievalSearchResponse,
  ScenarioValidationResponse,
  SimulationBatchResponse,
  SimulationResultsResponse,
  WorkspaceResponse,
} from '../src/contracts/api-contract';
import type {
  AssumptionEntry,
  Obligation,
  Relationship,
  Scenario,
  Stakeholder,
  StakeholderObligation,
} from '../src/domain/model';
import { DatabaseManagerService } from '../src/persistence/database-manager.service';

const TOKEN = 'regusim-test-token-at-least-32-characters';
const previousEnvironment = {
  nodeEnv: process.env.NODE_ENV,
  dataDirectory: process.env.REGUSIM_DATA_DIR,
  localToken: process.env.REGUSIM_LOCAL_TOKEN,
  generationModel: process.env.REGUSIM_OLLAMA_MODEL,
  embeddingModel: process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL,
};

describe('B2G MVP local API', () => {
  let app: NestFastifyApplication;
  let moduleRef: TestingModule;
  let dataDirectory: string;
  let projectId: string;

  beforeAll(async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-api-e2e-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = TOKEN;
    delete process.env.REGUSIM_OLLAMA_MODEL;
    delete process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL;

    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.register(multipart, {
      limits: { fileSize: 2 * 1024 * 1024, files: 5, fields: 20, parts: 25 },
    });
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
    restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
    restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
    restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
    restoreEnvironment('REGUSIM_OLLAMA_MODEL', previousEnvironment.generationModel);
    restoreEnvironment('REGUSIM_OLLAMA_EMBEDDING_MODEL', previousEnvironment.embeddingModel);
  });

  it('runs intake, review, model editing, immutable scenario, simulation, and reopen end to end', async () => {
    await request(app.getHttpServer()).get('/health').expect(200);
    await request(app.getHttpServer()).get('/runtime').expect(401);

    const projectPayload = {
      name: 'Uji E2E Pelaporan Insiden',
      description: 'Fixture publik sintetis untuk acceptance software.',
      policyQuestion: 'Bagaimana kesiapan penerapan pelaporan insiden dalam 24 jam?',
      classification: 'public',
      retentionDays: 180,
    };
    const createdResponse = await authenticated(request(app.getHttpServer()).post('/projects'))
      .set('idempotency-key', 'e2e-project-create')
      .send(projectPayload)
      .expect(201);
    const created = responseData<ProjectSummary>(createdResponse);
    projectId = created.id;

    const replayedCreate = await authenticated(request(app.getHttpServer()).post('/projects'))
      .set('idempotency-key', 'e2e-project-create')
      .send(projectPayload)
      .expect(201);
    expect(responseData<ProjectSummary>(replayedCreate).id).toBe(projectId);
    const listedProjects = await authenticated(
      request(app.getHttpServer()).get('/projects'),
    ).expect(200);
    expect(responseData<ProjectSummary[]>(listedProjects)).toHaveLength(1);

    await authenticated(request(app.getHttpServer()).post('/projects'))
      .set('idempotency-key', 'e2e-project-create')
      .send({
        ...projectPayload,
        name: 'Payload Berbeda',
      })
      .expect(409);

    const filename = 'ketentuan-pelaporan-sintetis.md';
    const source = [
      '# Ketentuan Pelaporan Insiden Sintetis',
      '',
      'Penyelenggara wajib menyampaikan laporan insiden material dalam waktu 24 jam apabila terjadi insiden material.',
    ].join('\n');
    const manifest = {
      documents: [
        {
          filename,
          role: 'focus_regulation',
          metadata: {
            issuer: 'Regulator Sintetis',
            title: 'Ketentuan Pelaporan Insiden Sintetis',
            number: 'SYN-1/2026',
            publishedAt: '2026-07-01',
            effectiveAt: '2026-08-01',
            officialStatus: 'official',
            version: '1',
            language: 'id',
          },
        },
      ],
    };
    const importResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/documents`),
    )
      .set('idempotency-key', 'e2e-document-import')
      .field('manifest', JSON.stringify(manifest))
      .attach('files', Buffer.from(source, 'utf8'), { filename, contentType: 'text/markdown' })
      .expect(201);
    const importBatch = responseData<{ jobs: JobResponse[] }>(importResponse);
    expect(importBatch.jobs).toHaveLength(1);
    expect((await waitForJob(importBatch.jobs[0]!.id)).status).toBe('completed');

    const compilerResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/compiler-jobs`),
    )
      .set('idempotency-key', 'e2e-compiler')
      .send({})
      .expect(201);
    const compilerJob = responseData<JobResponse>(compilerResponse);
    expect((await waitForJob(compilerJob.id)).status).toBe('completed');

    let workspace = await getWorkspace();
    expect(workspace.documents[0]?.status).toBe('ready');
    expect(workspace.compilerCandidates).toHaveLength(1);
    const policyDeltasResponse = await authenticated(
      request(app.getHttpServer()).get(`/projects/${projectId}/policy-deltas`),
    ).expect(200);
    const [policyDelta] = responseData<Array<{ id: string }>>(policyDeltasResponse);
    expect(policyDelta).toBeDefined();
    await authenticated(
      request(app.getHttpServer()).patch(
        `/projects/${projectId}/policy-deltas/${policyDelta!.id}/review`,
      ),
    )
      .send({
        reviewStatus: 'approved',
        reviewerNote: 'Policy delta fixture sintetis disetujui.',
      })
      .expect(200);

    const retrievalResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/retrieval/search`),
    )
      .send({
        text: 'laporan insiden material',
        filters: { documentStatuses: ['ready'], candidateReviewStatuses: ['accepted'] },
        semantic: true,
        minimumEvidence: 1,
      })
      .expect(201);
    const retrieval = responseData<RetrievalSearchResponse>(retrievalResponse);
    expect(retrieval.answerability.sufficient).toBe(true);
    expect(retrieval.results[0]?.passage.text).toContain('laporan insiden material');
    expect(retrieval.degradations.map(({ code }) => code)).toContain('SEMANTIC_NOT_CONFIGURED');

    const noAnswerResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/retrieval/search`),
    )
      .send({ text: 'frasa bukti yang sama sekali tidak tersedia', semantic: false })
      .expect(201);
    expect(responseData<RetrievalSearchResponse>(noAnswerResponse).status).toBe('no_answer');

    workspace = await getWorkspace();
    const regulated = workspace.stakeholders[0]!;
    const obligation = workspace.obligations[0]!;
    const assignment = workspace.assignments[0]!;
    expect(regulated.name).toBe('Penyelenggara');
    expect(regulated.provenance).toMatchObject({
      kind: 'derived',
      evidenceIds: [expect.any(String)],
    });
    expect(obligation.provenance.kind).toBe('derived');
    expect(regulated.attributes.map(({ key }) => key)).toEqual(
      expect.arrayContaining([
        'legal_exposure',
        'compliance_cost',
        'dependency_gap',
        'uncertainty',
        'operational_disruption',
        'sanction_exposure',
        'incentive_alignment',
        'influence',
      ]),
    );
    expect(regulated.attributes.every(({ distribution }) => distribution === null)).toBe(true);

    const updatedStakeholder = await authenticated(
      request(app.getHttpServer()).put(`/projects/${projectId}/stakeholders/${regulated.id}`),
    )
      .send({
        name: regulated.name,
        aliases: regulated.aliases,
        type: regulated.type,
        sector: 'jasa-keuangan-digital',
        jurisdiction: 'Indonesia',
        roles: regulated.roles,
        attributes: readinessAttributes(),
        provenance: regulated.provenance,
      })
      .expect(200);
    expect(responseData<Stakeholder>(updatedStakeholder).version).toBe(2);

    const vendorResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/stakeholders`),
    )
      .send({
        name: 'Vendor Infrastruktur Sintetis',
        aliases: [],
        type: 'penyedia_dependency',
        sector: 'teknologi',
        jurisdiction: 'Indonesia',
        roles: ['dependency_provider'],
        attributes: readinessAttributes(0.65),
        provenance: analystProvenance('Ditambahkan untuk stress test dependency.'),
      })
      .expect(201);
    const vendor = responseData<Stakeholder>(vendorResponse);

    const relationshipResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/relationships`),
    )
      .send({
        sourceStakeholderId: regulated.id,
        targetStakeholderId: vendor.id,
        type: 'depends_on',
        strength: { type: 'triangular', min: 0.55, mode: 0.7, max: 0.85 },
        bidirectional: false,
        provenance: analystProvenance('Dependency operasional untuk scenario sintetis.'),
      })
      .expect(201);
    expect(responseData<Relationship>(relationshipResponse).type).toBe('depends_on');

    const obligationResponse = await authenticated(
      request(app.getHttpServer()).put(`/projects/${projectId}/obligations/${obligation.id}`),
    )
      .send({
        name: obligation.name,
        action: obligation.action,
        object: 'laporan insiden material',
        trigger: obligation.trigger,
        deadline: obligation.deadline,
        exception: obligation.exception,
        sanctionOrConsequence: obligation.sanctionOrConsequence,
        provenance: obligation.provenance,
      })
      .expect(200);
    expect(responseData<Obligation>(obligationResponse).version).toBe(2);

    const assignmentResponse = await authenticated(
      request(app.getHttpServer()).put(`/projects/${projectId}/assignments/${assignment.id}`),
    )
      .send({
        initialState: 'assessing',
        mandatoryPrerequisiteAssignmentIds: [],
        exemptionConfirmed: false,
        provenance: analystProvenance('State awal untuk fixture software.'),
      })
      .expect(200);
    expect(responseData<StakeholderObligation>(assignmentResponse).initialState).toBe('assessing');

    const assumptionResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/assumptions`),
    )
      .send({
        scopeType: 'stakeholder',
        scopeId: regulated.id,
        key: 'uncertainty',
        distribution: { type: 'triangular', min: 0.55, mode: 0.7, max: 0.8 },
        provenance: analystProvenance('Belum dikalibrasi; wajib domain review.'),
        status: 'active',
      })
      .expect(201);
    expect(responseData<AssumptionEntry>(assumptionResponse).status).toBe('active');

    const snapshotResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/evidence-snapshots`),
    )
      .send({})
      .expect(201);
    const snapshot = responseData<EvidenceSnapshotResponse>(snapshotResponse);
    expect(snapshot.valid).toBe(true);

    workspace = await getWorkspace();
    const scenarioId = randomUUID();
    const scenarioResponse = await authenticated(
      request(app.getHttpServer()).put(`/projects/${projectId}/scenarios/${scenarioId}`),
    )
      .send({
        name: 'Skenario implementasi utama',
        policyObjective: 'Menguji kesiapan dan dependency pelaporan insiden.',
        startDate: '2026-07-15',
        horizonDays: 45,
        selectedDocumentIds: workspace.documents.map(({ id }) => id),
        stakeholderIds: workspace.stakeholders.map(({ id }) => id),
        obligationIds: workspace.obligations.map(({ id }) => id),
        assignmentIds: workspace.assignments.map(({ id }) => id),
        parameters: scenarioParameters(),
        events: [
          {
            id: randomUUID(),
            atDay: 17,
            type: 'effective_date_reached',
            sourceStakeholderId: null,
            targetStakeholderIds: [regulated.id],
            targetObligationIds: [obligation.id],
            severity: { type: 'fixed', value: 0.8 },
            payload: {},
            provenance: analystProvenance('Tanggal berlaku dari metadata dokumen.'),
          },
          {
            id: randomUUID(),
            atDay: 20,
            type: 'vendor_delayed',
            sourceStakeholderId: vendor.id,
            targetStakeholderIds: [regulated.id],
            targetObligationIds: [obligation.id],
            severity: { type: 'triangular', min: 0.45, mode: 0.65, max: 0.8 },
            payload: { note: 'fixture-sintetis' },
            provenance: analystProvenance('Stress event sintetis.'),
          },
        ],
        ruleSetVersion: '1.0.0',
        randomSeed: 73_100_21,
        runCount: 6,
        author: 'Analis E2E',
      })
      .expect(200);
    const scenario = responseData<Scenario>(scenarioResponse);
    expect(scenario.version).toBe(1);

    const validationResponse = await authenticated(
      request(app.getHttpServer()).post(`/scenarios/${scenarioId}/validate`),
    )
      .send({})
      .expect(201);
    const validation = responseData<ScenarioValidationResponse>(validationResponse);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);

    const simulationResponse = await authenticated(
      request(app.getHttpServer()).post(`/scenarios/${scenarioId}/simulations`),
    )
      .set('idempotency-key', 'e2e-simulation')
      .send({ runCount: 6, seed: 7_310_021 })
      .expect(201);
    const started = responseData<SimulationBatchResponse>(simulationResponse);
    const completed = await waitForSimulation(started.id);
    expect(completed.status).toBe('completed');
    expect(completed.completedRuns).toBe(6);
    expect(completed.aggregate?.runCount).toBe(6);

    const traceResponse = await authenticated(
      request(app.getHttpServer()).get(`/simulations/${started.id}/traces?runIndex=0`),
    ).expect(200);
    const trace = responseData<{
      seed: number;
      manifestHash: string;
      source: 'persisted' | 'regenerated';
      persisted: boolean;
      transitions: Array<{
        factors: { uncertainty: number };
        assumptionIds: string[];
      }>;
    }>(traceResponse);
    expect(trace.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(trace).toMatchObject({ source: 'persisted', persisted: true });
    expect(
      trace.transitions.some(
        ({ factors }) => factors.uncertainty >= 0.55 && factors.uncertainty <= 0.8,
      ),
    ).toBe(true);
    expect(
      trace.transitions.some(({ assumptionIds }) =>
        assumptionIds.includes(responseData<AssumptionEntry>(assumptionResponse).id),
      ),
    ).toBe(true);

    const debugTraceResponse = await authenticated(
      request(app.getHttpServer()).post(`/simulations/${started.id}/traces/1/regenerate`),
    ).expect(201);
    expect(
      responseData<{ source: string; persisted: boolean; regenerationVerified: boolean }>(
        debugTraceResponse,
      ),
    ).toMatchObject({ source: 'persisted', persisted: true, regenerationVerified: true });

    const resultsResponse = await authenticated(
      request(app.getHttpServer()).get(`/simulations/${started.id}/results`),
    ).expect(200);
    const results = responseData<SimulationResultsResponse>(resultsResponse);
    expect(results.traces.persistedFullTraceCount).toBeGreaterThanOrEqual(2);
    expect(results.traces.persistedFullTraceCount + results.traces.regenerableRunCount).toBe(
      results.traces.availableRunCount,
    );
    expect(results.timeline).toHaveLength(2);
    expect(results.obligations).toHaveLength(1);
    expect(
      results.reactions.find(({ stakeholderId }) => stakeholderId === regulated.id),
    ).toMatchObject({
      stakeholderName: 'Penyelenggara',
    });
    expect(results.impactMap).toMatchObject({
      methodologyVersion: 'regusim-rule-impact/1.0',
      stakeholders: expect.arrayContaining([
        expect.objectContaining({ stakeholderId: regulated.id, simulationCoverage: 'modeled' }),
      ]),
    });
    expect(results.drivers.sensitivity.commonSeedSequence).toBe(true);
    expect(results.drivers.sensitivity.totalAdditionalRuns).toBeLessThanOrEqual(
      results.drivers.sensitivity.maximumAdditionalRuns,
    );
    expect(
      results.assumptions.find(
        ({ scopeType, scopeId, key }) =>
          scopeType === 'stakeholder' && scopeId === regulated.id && key === 'uncertainty',
      ),
    ).toMatchObject({
      id: responseData<AssumptionEntry>(assumptionResponse).id,
      distribution: { type: 'triangular', min: 0.55, mode: 0.7, max: 0.8 },
      source: 'stakeholder_snapshot',
    });
    for (const outlier of results.traces.outlierRuns) {
      expect(results.traces.runs).toContainEqual(outlier);
      expect(Number.isSafeInteger(outlier.seed)).toBe(true);
    }

    await authenticated(
      request(app.getHttpServer()).get(`/simulations/${started.id}/reports`),
    ).expect(404);
    const reportResponse = await authenticated(
      request(app.getHttpServer()).post(`/simulations/${started.id}/reports`),
    )
      .set('idempotency-key', 'e2e-report')
      .send({})
      .expect(201);
    const report = responseData<ReportResponse>(reportResponse);
    expect(report.structured.claims.some(({ category }) => category === 'SIMULATED')).toBe(true);
    expect(report.structured.limitations.length).toBeGreaterThan(0);
    expect(report.markdown).toContain('# Draft RIA');
    expect(report.markdown).toContain('## Limitations');
    const latestReportResponse = await authenticated(
      request(app.getHttpServer()).get(`/simulations/${started.id}/reports`),
    ).expect(200);
    expect(responseData<ReportResponse>(latestReportResponse).id).toBe(report.id);

    const exportedResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/export`),
    )
      .send({ simulationBatchId: started.id, formats: ['markdown', 'pdf'] })
      .expect(201);
    const exported = responseData<ExportArtifactResponse[]>(exportedResponse);
    expect(exported.map(({ kind }) => kind).sort()).toEqual(['markdown', 'pdf']);
    for (const artifact of exported) {
      const download = await authenticated(request(app.getHttpServer()).get(artifact.downloadPath))
        .buffer(true)
        .parse((response, callback) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(download.headers['x-content-sha256']).toBe(artifact.sha256);
      const downloadedBytes = download.body as Buffer;
      expect(downloadedBytes.length).toBe(artifact.sizeBytes);
      if (artifact.kind === 'pdf') {
        expect(downloadedBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      }
    }

    const initialChatResponse = await authenticated(
      request(app.getHttpServer()).get(`/simulations/${started.id}/entities/${regulated.id}/chat`),
    ).expect(200);
    expect(responseData<ChatResponse>(initialChatResponse).messages).toEqual([]);
    const chatResponse = await authenticated(
      request(app.getHttpServer()).post(`/simulations/${started.id}/entities/${regulated.id}/chat`),
    )
      .send({ message: 'Mengapa kesiapan pelaporan insiden masih berisiko?' })
      .expect(201);
    const chat = responseData<ChatResponse>(chatResponse);
    expect(chat.messages.map(({ role }) => role)).toEqual(['user', 'assistant']);
    expect(chat.messages[1]?.limitation).toContain('bukan pernyataan stakeholder nyata');

    const diagnosticResponse = await authenticated(
      request(app.getHttpServer()).post('/diagnostics'),
    )
      .send({ projectId, includeRawContent: false, consent: false })
      .expect(201);
    const diagnostic = responseData<DiagnosticBundleResponse>(diagnosticResponse);
    expect(diagnostic).toMatchObject({
      projectId,
      rawContentIncluded: false,
    });
    const diagnosticDownload = await authenticated(
      request(app.getHttpServer()).get(diagnostic.downloadPath),
    )
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const diagnosticBytes = diagnosticDownload.body as Buffer;
    expect(diagnosticDownload.headers['x-content-sha256']).toBe(diagnostic.sha256);
    expect(diagnosticBytes.length).toBe(diagnostic.sizeBytes);
    expect(JSON.parse(diagnosticBytes.toString('utf8'))).toMatchObject({
      privacy: { rawContentIncluded: false, explicitConsentRecorded: false },
    });

    const backupResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/backup`),
    )
      .send({ includeSourceDocuments: true })
      .expect(201);
    const backup = responseData<BackupResponse>(backupResponse);
    expect(backup.includesSourceDocuments).toBe(true);
    expect(backup.sizeBytes).toBeGreaterThan(0);
    const backupDownload = await authenticated(
      request(app.getHttpServer()).get(backup.downloadPath),
    )
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const backupPackageBytes = backupDownload.body as Buffer;
    expect(backupDownload.headers['x-content-sha256']).toBe(backup.sha256);
    expect(backupPackageBytes.length).toBe(backup.sizeBytes);

    const archivedResponse = await authenticated(
      request(app.getHttpServer()).post(`/projects/${projectId}/status`),
    )
      .send({ status: 'archived' })
      .expect(201);
    expect(responseData<ProjectSummary>(archivedResponse).status).toBe('archived');
    await authenticated(request(app.getHttpServer()).post(`/projects/${projectId}/compiler-jobs`))
      .set('idempotency-key', 'e2e-archived-mutation')
      .send({})
      .expect(409);
    await authenticated(request(app.getHttpServer()).post(`/projects/${projectId}/status`))
      .send({ status: 'active' })
      .expect(201);

    app.get(DatabaseManagerService).close(projectId);
    const reopened = await getWorkspace();
    expect(reopened.latestSimulationBatchId).toBe(started.id);
    expect(reopened.auditEntries.length).toBeGreaterThan(10);
    expect(reopened.evidenceSnapshot?.version).toBe(snapshot.version);
    const reopenedChatResponse = await authenticated(
      request(app.getHttpServer()).get(`/simulations/${started.id}/entities/${regulated.id}/chat`),
    ).expect(200);
    expect(responseData<ChatResponse>(reopenedChatResponse).messages).toHaveLength(2);

    await authenticated(request(app.getHttpServer()).delete(`/projects/${projectId}`))
      .send({ confirmProjectId: projectId })
      .expect(200);
    await authenticated(
      request(app.getHttpServer()).get(`/projects/${projectId}/workspace`),
    ).expect(404);
    const importedResponse = await authenticated(
      request(app.getHttpServer()).post('/backups/import'),
    )
      .set('x-content-sha256', backup.sha256)
      .attach('backup', backupPackageBytes, {
        filename: backup.filename,
        contentType: backup.contentType,
      })
      .expect(201);
    expect(responseData<ProjectSummary>(importedResponse).id).toBe(projectId);
    const recovered = await getWorkspace();
    expect(recovered.documents[0]?.originalName).toBe(filename);
    expect(recovered.latestSimulationBatchId).toBe(started.id);
    expect(recovered.auditEntries.some(({ action }) => action === 'project.backup_imported')).toBe(
      true,
    );
    const recoveredChatResponse = await authenticated(
      request(app.getHttpServer()).get(`/simulations/${started.id}/entities/${regulated.id}/chat`),
    ).expect(200);
    expect(responseData<ChatResponse>(recoveredChatResponse).messages).toHaveLength(2);
  }, 30_000);

  async function getWorkspace(): Promise<WorkspaceResponse> {
    const response = await authenticated(
      request(app.getHttpServer()).get(`/projects/${projectId}/workspace`),
    ).expect(200);
    return responseData<WorkspaceResponse>(response);
  }

  async function waitForJob(jobId: string): Promise<JobResponse> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const response = await authenticated(
        request(app.getHttpServer()).get(`/jobs/${jobId}`),
      ).expect(200);
      const job = responseData<JobResponse>(response);
      if (['completed', 'failed', 'cancelled'].includes(job.status)) return job;
      await delay(10);
    }
    throw new Error(`Job ${jobId} tidak mencapai status terminal.`);
  }

  async function waitForSimulation(simulationId: string): Promise<SimulationBatchResponse> {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const response = await authenticated(
        request(app.getHttpServer()).get(`/simulations/${simulationId}/progress`),
      ).expect(200);
      const batch = responseData<SimulationBatchResponse>(response);
      if (['completed', 'failed', 'cancelled'].includes(batch.status)) return batch;
      await delay(10);
    }
    throw new Error(`Simulation ${simulationId} tidak mencapai status terminal.`);
  }
});

function authenticated(test: request.Test): request.Test {
  return test.set('x-regusim-token', TOKEN);
}

function responseData<T>(response: Response): T {
  return (response.body as { data: T }).data;
}

function analystProvenance(note: string) {
  return { kind: 'analyst' as const, evidenceIds: [], note, confidence: 0.6 };
}

function readinessAttributes(value = 0.72) {
  return [
    'technology_capacity',
    'people_capacity',
    'process_maturity',
    'budget_capacity',
    'data_readiness',
  ].map((key) => ({
    key,
    distribution: { type: 'fixed' as const, value },
    provenance: analystProvenance('Rentang fixture; belum dikalibrasi.'),
  }));
}

function scenarioParameters() {
  const parameters = [
    ['enforcement_intensity', 0.7],
    ['sanction_severity', 0.6],
    ['guidance_clarity', 0.65],
    ['support_incentive_level', 0.5],
    ['timeline_pressure', 0.45],
  ] as const;
  return parameters.map(([key, value]) => ({
    key,
    distribution: { type: 'fixed' as const, value },
    provenance: analystProvenance('Scenario fixture; bukan nilai kebijakan aktual.'),
  }));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
