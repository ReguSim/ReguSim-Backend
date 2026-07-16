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
  EvidenceSnapshotResponse,
  ProjectSummary,
  RetrievalSearchResponse,
  ScenarioValidationResponse,
  SimulationBatchResponse,
  WorkspaceResponse,
} from '../src/contracts/api-contract';
import type {
  CompilerCandidate,
  DocumentRecord,
  FocusRegulation,
  PolicyDelta,
  ProjectGraphComposition,
  Scenario,
} from '../src/domain/model';
import { DatabaseManagerService } from '../src/persistence/database-manager.service';
import { json } from '../src/persistence/json-store';

const TOKEN = 'regusim-newgen-e2e-token-at-least-32-chars';

describe('NewGen baseline, policy delta, graph, and simulation manifest API', () => {
  let app: NestFastifyApplication;
  let moduleRef: TestingModule;
  let dataDirectory: string;
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
    generationModel: process.env.REGUSIM_OLLAMA_MODEL,
    embeddingModel: process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL,
  };

  beforeAll(async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-newgen-api-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = TOKEN;
    delete process.env.REGUSIM_OLLAMA_MODEL;
    delete process.env.REGUSIM_OLLAMA_EMBEDDING_MODEL;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
    restore('REGUSIM_LOCAL_TOKEN', previous.localToken);
    restore('REGUSIM_OLLAMA_MODEL', previous.generationModel);
    restore('REGUSIM_OLLAMA_EMBEDDING_MODEL', previous.embeddingModel);
  });

  it('uses the prepared baseline and only applies a new focus regulation after review', async () => {
    const created = responseData<ProjectSummary>(
      await authenticated(request(app.getHttpServer()).post('/projects'))
        .send({
          name: 'NewGen policy fixture',
          description: '',
          policyQuestion: 'Apa dampak regulasi terbaru?',
          classification: 'public',
          retentionDays: 180,
        })
        .expect(201),
    );
    expect(created.baselineBinding).toMatchObject({ version: '1.0.1' });

    const baselineRetrieval = responseData<RetrievalSearchResponse>(
      await authenticated(
        request(app.getHttpServer()).post(`/projects/${created.id}/retrieval/search`),
      )
        .send({ text: 'simulasi snapshot', semantic: false })
        .expect(201),
    );
    expect(baselineRetrieval.answerability.sufficient).toBe(true);
    expect(baselineRetrieval.results[0]).toMatchObject({
      origin: 'baseline',
      baselineEvidence: { templateOnly: true },
    });

    const seeded = seedFocusCandidate(app.get(DatabaseManagerService), created.id);
    const focus = responseData<FocusRegulation[]>(
      await authenticated(
        request(app.getHttpServer()).get(`/projects/${created.id}/focus-regulations`),
      ).expect(200),
    );
    expect(focus).toMatchObject([{ documentId: seeded.document.id, status: 'ready' }]);
    const deltas = responseData<PolicyDelta[]>(
      await authenticated(
        request(app.getHttpServer()).get(`/projects/${created.id}/policy-deltas`),
      ).expect(200),
    );
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({
      documentId: seeded.document.id,
      reviewStatus: 'pending',
    });

    const bypass = await authenticated(
      request(app.getHttpServer()).patch(
        `/projects/${created.id}/compiler-candidates/${seeded.candidate.id}`,
      ),
    )
      .send({ reviewStatus: 'accepted', reviewerNote: null })
      .expect(409);
    expect(bypass.body.error.code).toBe('GRAPH_PROPOSAL_REVIEW_REQUIRED');

    const approved = responseData<PolicyDelta>(
      await authenticated(
        request(app.getHttpServer()).patch(
          `/projects/${created.id}/policy-deltas/${deltas[0]!.id}/review`,
        ),
      )
        .send({ reviewStatus: 'approved', reviewerNote: 'Approved by fixture analyst.' })
        .expect(200),
    );
    expect(approved.reviewStatus).toBe('approved');

    const composition = responseData<ProjectGraphComposition>(
      await authenticated(request(app.getHttpServer()).get(`/projects/${created.id}/graph`)).expect(
        200,
      ),
    );
    expect(composition.approvedPolicyDeltaIds).toContain(approved.id);
    expect(composition.nodes.some((node) => node.origin === 'baseline')).toBe(true);
    expect(composition.nodes.some((node) => node.origin === 'focus_regulation')).toBe(true);
    expect(composition.snapshotHash).toMatch(/^[a-f0-9]{64}$/);

    const snapshot = responseData<EvidenceSnapshotResponse>(
      await authenticated(
        request(app.getHttpServer()).post(`/projects/${created.id}/evidence-snapshots`),
      )
        .send({})
        .expect(201),
    );
    expect(snapshot.documentHashes).toEqual([seeded.document.sha256]);
    const workspace = responseData<WorkspaceResponse>(
      await authenticated(
        request(app.getHttpServer()).get(`/projects/${created.id}/workspace`),
      ).expect(200),
    );
    const stakeholder = workspace.stakeholders[0]!;
    const obligation = workspace.obligations[0]!;
    const assignment = workspace.assignments[0]!;
    const scenarioId = randomUUID();
    const scenario = responseData<Scenario>(
      await authenticated(
        request(app.getHttpServer()).put(`/projects/${created.id}/scenarios/${scenarioId}`),
      )
        .send({
          name: 'Focus regulation scenario',
          policyObjective: 'Menguji dampak kewajiban regulasi terbaru.',
          startDate: '2026-07-16',
          horizonDays: 30,
          selectedDocumentIds: [seeded.document.id],
          stakeholderIds: [stakeholder.id],
          obligationIds: [obligation.id],
          assignmentIds: [assignment.id],
          parameters: [],
          events: [
            {
              id: randomUUID(),
              atDay: 1,
              type: 'effective_date_reached',
              sourceStakeholderId: null,
              targetStakeholderIds: [stakeholder.id],
              targetObligationIds: [obligation.id],
              severity: { type: 'fixed', value: 0.8 },
              payload: {},
              provenance: {
                kind: 'analyst',
                evidenceIds: [seeded.passageId],
                note: 'Fixture event.',
                confidence: 0.7,
              },
            },
          ],
          ruleSetVersion: '1.0.0',
          randomSeed: 731,
          runCount: 1,
          author: 'Fixture analyst',
        })
        .expect(200),
    );
    expect(scenario.evidenceSnapshotVersion).toBe(snapshot.version);
    const validation = responseData<ScenarioValidationResponse>(
      await authenticated(request(app.getHttpServer()).post(`/scenarios/${scenarioId}/validate`))
        .send({})
        .expect(201),
    );
    expect(validation.errors).toEqual([]);

    const batch = responseData<SimulationBatchResponse>(
      await authenticated(request(app.getHttpServer()).post(`/scenarios/${scenarioId}/simulations`))
        .set('idempotency-key', 'newgen-focus-simulation')
        .send({ runCount: 1, seed: 731 })
        .expect(201),
    );
    expect(batch.manifest.sourceComposition).toMatchObject({
      baseline: created.baselineBinding,
      approvedPolicyDeltaIds: [approved.id],
      focusRegulationDocumentIds: [seeded.document.id],
      graphSnapshotHash: composition.snapshotHash,
    });
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const progress = responseData<SimulationBatchResponse>(
        await authenticated(
          request(app.getHttpServer()).get(`/simulations/${batch.id}/progress`),
        ).expect(200),
      );
      if (['completed', 'failed', 'cancelled'].includes(progress.status)) {
        expect(progress.status).toBe('completed');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('NewGen simulation did not reach a terminal state.');
  }, 15_000);
});

function seedFocusCandidate(databases: DatabaseManagerService, projectId: string) {
  const now = new Date().toISOString();
  const passageId = randomUUID();
  const text = 'Penyelenggara wajib melaporkan insiden paling lambat 24 jam.';
  const document: DocumentRecord = {
    id: randomUUID(),
    projectId,
    originalName: 'regulasi-terbaru.md',
    storedName: 'focus-regulation.md',
    kind: 'md',
    role: 'focus_regulation',
    roleDeclared: true,
    sha256: '9'.repeat(64),
    sizeBytes: text.length,
    issuer: 'Regulator Fixture',
    title: 'Regulasi Terbaru Fixture',
    number: 'FIX/2026',
    publishedAt: '2026-07-16',
    effectiveAt: '2026-08-01',
    officialStatus: 'official',
    version: '1',
    language: 'id',
    parserVersion: 'fixture',
    status: 'ready',
    warnings: [],
    passageCount: 1,
    pageCount: null,
    hasTextLayer: true,
    ocrGenerated: false,
    importedAt: now,
  };
  const anchor = {
    documentId: document.id,
    page: null,
    section: 'Pasal 1',
    paragraph: 1,
    startOffset: 0,
    endOffset: text.length,
    excerpt: text,
  };
  const candidate: CompilerCandidate = {
    id: randomUUID(),
    projectId,
    passageId,
    sourceAnchor: anchor,
    modality: 'obligation',
    actorCandidate: 'Penyelenggara',
    action: 'melaporkan insiden paling lambat 24 jam',
    object: 'laporan insiden',
    trigger: 'insiden material',
    deadline: '24 jam',
    frequency: null,
    threshold: null,
    exception: null,
    sanctionOrConsequence: null,
    sector: 'keuangan',
    extractionConfidence: 0.88,
    provenance: { kind: 'derived', evidenceIds: [passageId], note: 'fixture', confidence: 0.88 },
    reviewStatus: 'pending',
    validationIssues: [],
    reviewerNote: null,
    materializedStakeholderId: null,
    materializedObligationId: null,
    extractionModelManifest: null,
    extractionPromptManifest: null,
    createdAt: now,
    reviewedAt: null,
  };
  const database = databases.get(projectId);
  database
    .prepare(
      `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(document.id, projectId, document.sha256, document.status, json(document), now, now);
  database
    .prepare(
      `INSERT INTO passages(id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(passageId, projectId, document.id, 0, text, json(['Pasal 1']), json(anchor));
  database
    .prepare(
      `INSERT INTO passages_fts(passage_id, document_id, text, hierarchy)
       VALUES (?, ?, ?, ?)`,
    )
    .run(passageId, document.id, text, 'Pasal 1');
  database
    .prepare(
      `INSERT INTO compiler_candidates(
         id, project_id, passage_id, review_status, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(candidate.id, projectId, passageId, candidate.reviewStatus, json(candidate), now, now);
  return { document, candidate, passageId };
}

function authenticated(test: request.Test): request.Test {
  return test.set('x-regusim-token', TOKEN);
}

function responseData<T>(response: Response): T {
  return (response.body as { data: T }).data;
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
