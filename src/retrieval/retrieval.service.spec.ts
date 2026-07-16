import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeConfigService } from '../config/runtime-config.service';
import type {
  CompilerCandidate,
  Obligation,
  Passage,
  Relationship,
  Stakeholder,
} from '../domain/model';
import { json, readJsonRow } from '../persistence/json-store';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
} from '../../test/fixtures/application-slice';
import type { EmbeddingManifest, EmbeddingProvider } from './embedding-provider';
import { cosineSimilarity, ExactVectorIndex } from './exact-vector-index';
import { RetrievalService } from './retrieval.service';
import { PersistentVectorIndexService } from './persistent-vector-index.service';

const NOW = '2026-07-14T12:00:00.000Z';

describe('RetrievalService', () => {
  let fixture: ApplicationSliceFixture;
  let provider: FixtureEmbeddingProvider;
  let retrieval: RetrievalService;
  let model: RetrievalModelFixture;
  const persistentServices: PersistentVectorIndexService[] = [];

  beforeEach(() => {
    fixture = createApplicationSliceFixture();
    model = seedRetrievalModel(fixture);
    provider = new FixtureEmbeddingProvider();
    retrieval = new RetrievalService(
      fixture.databases,
      fixture.projects,
      new ExactVectorIndex(fixture.databases),
      provider,
    );
  });

  afterEach(() => {
    for (const service of persistentServices.splice(0)) service.onModuleDestroy();
    fixture.dispose();
  });

  it('indexes Float32 vectors once and fuses lexical and exact semantic ranks with configurable RRF', async () => {
    const indexed = await retrieval.indexProject(fixture.ids.projectId);
    const unchanged = await retrieval.indexProject(fixture.ids.projectId);
    expect(indexed).toMatchObject({ status: 'completed', indexed: 4, skippedUnchanged: 0 });
    expect(unchanged).toMatchObject({ status: 'completed', indexed: 0, skippedUnchanged: 4 });
    expect(provider.calls).toBe(1);

    const response = await retrieval.search(fixture.ids.projectId, {
      text: 'pelaporan insiden',
      rrfK: 60,
    });

    expect(response.status).toBe('ok');
    expect(response.evidenceIds[0]).toBe(model.passageA);
    expect(response.evidenceIds).toContain(model.passageA);
    expect(response.results[0]).toMatchObject({
      matchedBy: ['lexical', 'semantic'],
      scores: { lexicalRank: 1, semanticRank: 1, cosine: 1 },
    });
    expect(response.results[0]!.scores.rrf).toBeCloseTo(2 / 61, 12);
    expect(response.embeddingManifest).toEqual(provider.manifest());
    expect(response.answerability.sufficient).toBe(true);
  });

  it('applies structured filters and expands stakeholder context no more than two hops', async () => {
    const baseQuery = {
      text: 'ketentuan',
      semantic: false,
      filters: { stakeholderIds: [fixture.ids.stakeholderId] },
    };
    const direct = await retrieval.search(fixture.ids.projectId, {
      ...baseQuery,
      relationshipExpansionHops: 0,
    });
    const oneHop = await retrieval.search(fixture.ids.projectId, {
      ...baseQuery,
      relationshipExpansionHops: 1,
    });
    const twoHops = await retrieval.search(fixture.ids.projectId, {
      ...baseQuery,
      relationshipExpansionHops: 2,
    });

    expect(direct.evidenceIds).toEqual([model.passageA]);
    expect(new Set(oneHop.evidenceIds)).toEqual(new Set([model.passageA, model.passageB]));
    expect(new Set(twoHops.evidenceIds)).toEqual(
      new Set([model.passageA, model.passageB, model.passageC]),
    );
    expect(twoHops.relationshipExpansion.hopByStakeholderId).toMatchObject({
      [fixture.ids.stakeholderId]: 0,
      [model.stakeholderB]: 1,
      [model.stakeholderC]: 2,
    });

    const filtered = await retrieval.search(fixture.ids.projectId, {
      text: 'ketentuan',
      semantic: false,
      filters: {
        sectors: ['teknologi'],
        obligationIds: [model.obligationB],
        documentIds: [fixture.ids.documentId],
        documentVersions: ['1'],
        documentStatuses: ['ready'],
        officialStatuses: ['official'],
        candidateReviewStatuses: ['accepted'],
        publishedFrom: '2026-06-01',
        publishedTo: '2026-07-31',
        effectiveFrom: '2026-07-01',
        effectiveTo: '2026-08-01',
      },
    });
    expect(filtered.evidenceIds).toEqual([model.passageB]);

    const noEligible = await retrieval.search(fixture.ids.projectId, {
      text: 'ketentuan',
      filters: { publishedFrom: '2027-01-01' },
    });
    expect(noEligible).toMatchObject({
      status: 'no_answer',
      answerability: { reason: 'NO_ELIGIBLE_PASSAGES' },
    });
    await expect(
      retrieval.search(fixture.ids.projectId, {
        text: 'ketentuan',
        relationshipExpansionHops: 3,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never fabricates semantic fallback and reports degraded or no-answer state explicitly', async () => {
    const unavailable = new FixtureEmbeddingProvider(false);
    const lexicalOnly = new RetrievalService(
      fixture.databases,
      fixture.projects,
      new ExactVectorIndex(fixture.databases),
      unavailable,
    );

    const degraded = await lexicalOnly.search(fixture.ids.projectId, {
      text: 'pelaporan insiden',
    });
    expect(degraded.status).toBe('degraded');
    expect(degraded.evidenceIds).toEqual([model.passageA]);
    expect(degraded.degradations).toContainEqual(
      expect.objectContaining({ code: 'SEMANTIC_NOT_CONFIGURED' }),
    );

    const noAnswer = await lexicalOnly.search(fixture.ids.projectId, {
      text: 'frasa nihil yang tidak terdapat pada korpus',
    });
    expect(noAnswer).toMatchObject({
      status: 'no_answer',
      results: [],
      answerability: {
        sufficient: false,
        reason: 'EVIDENCE_INSUFFICIENT',
        message: expect.stringContaining('Evidence tidak cukup'),
      },
    });
    expect(unavailable.calls).toBe(0);
  });

  it('rejects dimension drift instead of comparing vectors from incompatible models', async () => {
    await retrieval.indexProject(fixture.ids.projectId);
    provider.queryDimension = 2;

    const response = await retrieval.search(fixture.ids.projectId, {
      text: 'makna semantik khusus',
    });
    expect(response.status).toBe('no_answer');
    expect(response.results).toEqual([]);
    expect(response.degradations).toContainEqual(
      expect.objectContaining({ code: 'EMBEDDING_DIMENSION_MISMATCH' }),
    );
  });

  it('returns explicit empty-query no-answer without invoking the embedding runtime', async () => {
    const response = await retrieval.search(fixture.ids.projectId, { text: '   ' });
    expect(response).toMatchObject({
      status: 'no_answer',
      answerability: { reason: 'EMPTY_QUERY' },
    });
    expect(provider.calls).toBe(0);
  });

  it('never retrieves stale passages from processing or failed documents', async () => {
    const database = fixture.databases.get(fixture.ids.projectId);
    const document = readJsonRow<{ status: string }>(
      database,
      'SELECT data_json FROM documents WHERE id = ?',
      fixture.ids.documentId,
    )!;
    const failed = { ...document, status: 'failed' };
    database
      .prepare('UPDATE documents SET status = ?, data_json = ? WHERE id = ?')
      .run('failed', json(failed), fixture.ids.documentId);

    const response = await retrieval.search(fixture.ids.projectId, {
      text: 'pelaporan insiden',
    });
    expect(response).toMatchObject({
      status: 'no_answer',
      results: [],
      answerability: { reason: 'NO_ELIGIBLE_PASSAGES' },
    });
  });

  it('migrates legacy JSON embeddings once and never rescans or rebuilds them on the second search', async () => {
    await retrieval.indexProject(fixture.ids.projectId);
    const legacy = new ExactVectorIndex(fixture.databases);
    const persistent = new PersistentVectorIndexService({
      dataDirectory: fixture.dataDirectory,
    } as RuntimeConfigService);
    persistentServices.push(persistent);
    const migratedRetrieval = new RetrievalService(
      fixture.databases,
      fixture.projects,
      legacy,
      provider,
      persistent,
    );
    const legacyReads = vi.spyOn(legacy, 'records');
    const upserts = vi.spyOn(persistent, 'upsert');
    const rebuilds = vi.spyOn(persistent, 'rebuild');

    const first = await migratedRetrieval.search(fixture.ids.projectId, {
      text: 'pelaporan insiden',
    });
    expect(first.evidenceIds).toEqual([model.passageA]);
    expect(legacyReads).toHaveBeenCalledTimes(1);
    expect(upserts).toHaveBeenCalledTimes(1);
    expect(rebuilds).toHaveBeenCalledTimes(1);

    legacyReads.mockClear();
    upserts.mockClear();
    rebuilds.mockClear();
    const second = await migratedRetrieval.search(fixture.ids.projectId, {
      text: 'pelaporan insiden',
    });

    expect(second.evidenceIds).toEqual([model.passageA]);
    expect(legacyReads).not.toHaveBeenCalled();
    expect(upserts).not.toHaveBeenCalled();
    expect(rebuilds).not.toHaveBeenCalled();
  });
});

describe('cosineSimilarity', () => {
  it('computes exact cosine and returns zero for invalid comparison dimensions', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBe(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1], [1, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
  });
});

class FixtureEmbeddingProvider implements EmbeddingProvider {
  calls = 0;
  queryDimension = 3;
  private readonly configured: boolean;

  constructor(configured = true) {
    this.configured = configured;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  manifest(): EmbeddingManifest | null {
    return this.configured
      ? { provider: 'fixture', model: 'multilingual-fixture', version: 'f'.repeat(64) }
      : null;
  }

  async embed(inputs: string[]): Promise<number[][]> {
    this.calls += 1;
    return Promise.resolve(
      inputs.map((input) => {
        if (input === 'makna semantik khusus') {
          return this.queryDimension === 2 ? [1, 0] : [1, 0, 0];
        }
        if (input.includes('pelaporan insiden')) return [1, 0, 0];
        if (input.includes('vendor teknologi')) return [0, 1, 0];
        if (input.includes('kelompok konsumen')) return [0, 0, 1];
        return [0.577, 0.577, 0.577];
      }),
    );
  }
}

interface RetrievalModelFixture {
  passageA: string;
  passageB: string;
  passageC: string;
  stakeholderB: string;
  stakeholderC: string;
  obligationB: string;
}

function seedRetrievalModel(fixture: ApplicationSliceFixture): RetrievalModelFixture {
  const database = fixture.databases.get(fixture.ids.projectId);
  const firstAvailableOrdinal = Number(
    (
      database
        .prepare(
          'SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM passages WHERE document_id = ?',
        )
        .get(fixture.ids.documentId) as { ordinal: number }
    ).ordinal,
  );
  const stakeholderA = readJsonRow<Stakeholder>(
    database,
    'SELECT data_json FROM stakeholders WHERE id = ?',
    fixture.ids.stakeholderId,
  )!;
  const obligationA = readJsonRow<Obligation>(
    database,
    'SELECT data_json FROM obligations WHERE id = ?',
    fixture.ids.obligationId,
  )!;
  const stakeholderB = {
    ...stakeholderA,
    id: randomUUID(),
    name: 'Vendor Teknologi',
    sector: 'teknologi',
  };
  const stakeholderC = {
    ...stakeholderA,
    id: randomUUID(),
    name: 'Kelompok Konsumen',
    sector: 'konsumen',
  };
  const obligationB = {
    ...obligationA,
    id: randomUUID(),
    name: 'Menjaga ketersediaan sistem',
    action: 'menjaga layanan tetap tersedia',
  };
  insertStakeholder(database, stakeholderB);
  insertStakeholder(database, stakeholderC);
  insertObligation(database, obligationB);

  const passageA = insertPassage(
    database,
    fixture,
    'ketentuan pelaporan insiden mewajibkan penyelenggara mengirim laporan',
    firstAvailableOrdinal,
  );
  const passageB = insertPassage(
    database,
    fixture,
    'ketentuan vendor teknologi memastikan sistem pelaporan tersedia',
    firstAvailableOrdinal + 1,
  );
  const passageC = insertPassage(
    database,
    fixture,
    'ketentuan kelompok konsumen menerima layanan setelah gangguan',
    firstAvailableOrdinal + 2,
  );
  insertCandidate(
    database,
    fixture,
    passageA,
    fixture.ids.stakeholderId,
    fixture.ids.obligationId,
    'keuangan',
  );
  insertCandidate(database, fixture, passageB, stakeholderB.id, obligationB.id, 'teknologi');
  insertCandidate(database, fixture, passageC, stakeholderC.id, obligationB.id, 'konsumen');
  insertRelationship(database, fixture.ids.projectId, fixture.ids.stakeholderId, stakeholderB.id);
  insertRelationship(database, fixture.ids.projectId, stakeholderB.id, stakeholderC.id);
  return {
    passageA: passageA.id,
    passageB: passageB.id,
    passageC: passageC.id,
    stakeholderB: stakeholderB.id,
    stakeholderC: stakeholderC.id,
    obligationB: obligationB.id,
  };
}

type ProjectDatabase = DatabaseSync;

function insertPassage(
  database: ProjectDatabase,
  fixture: ApplicationSliceFixture,
  text: string,
  ordinal: number,
): Passage {
  const passage: Passage = {
    id: randomUUID(),
    projectId: fixture.ids.projectId,
    documentId: fixture.ids.documentId,
    ordinal,
    text,
    hierarchy: ['Bab I', `Pasal ${ordinal + 1}`],
    anchor: {
      documentId: fixture.ids.documentId,
      page: null,
      section: `Pasal ${ordinal + 1}`,
      paragraph: 1,
      startOffset: 0,
      endOffset: text.length,
      excerpt: text,
    },
  };
  database
    .prepare(
      `INSERT INTO passages(id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      passage.id,
      passage.projectId,
      passage.documentId,
      passage.ordinal,
      passage.text,
      json(passage.hierarchy),
      json(passage.anchor),
    );
  database
    .prepare(
      'INSERT INTO passages_fts(passage_id, document_id, text, hierarchy) VALUES (?, ?, ?, ?)',
    )
    .run(passage.id, passage.documentId, passage.text, passage.hierarchy.join(' / '));
  return passage;
}

function insertCandidate(
  database: ProjectDatabase,
  fixture: ApplicationSliceFixture,
  passage: Passage,
  stakeholderId: string,
  obligationId: string,
  sector: string,
): void {
  const candidate: CompilerCandidate = {
    id: randomUUID(),
    projectId: fixture.ids.projectId,
    passageId: passage.id,
    sourceAnchor: passage.anchor,
    modality: 'obligation',
    actorCandidate: stakeholderId,
    action: 'memenuhi ketentuan',
    object: null,
    trigger: null,
    deadline: null,
    frequency: null,
    threshold: null,
    exception: null,
    sanctionOrConsequence: null,
    sector,
    extractionConfidence: 0.9,
    provenance: { kind: 'evidence', evidenceIds: [passage.id] },
    reviewStatus: 'accepted',
    validationIssues: [],
    reviewerNote: null,
    materializedStakeholderId: stakeholderId,
    materializedObligationId: obligationId,
    createdAt: NOW,
    reviewedAt: NOW,
  };
  database
    .prepare(
      `INSERT INTO compiler_candidates(
         id, project_id, passage_id, review_status, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      candidate.id,
      candidate.projectId,
      candidate.passageId,
      'accepted',
      json(candidate),
      NOW,
      NOW,
    );
}

function insertStakeholder(database: ProjectDatabase, stakeholder: Stakeholder): void {
  database
    .prepare(
      `INSERT INTO stakeholders(id, project_id, normalized_name, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      stakeholder.id,
      stakeholder.projectId,
      stakeholder.name.toLocaleLowerCase('id-ID'),
      json(stakeholder),
      NOW,
      NOW,
    );
}

function insertObligation(database: ProjectDatabase, obligation: Obligation): void {
  database
    .prepare(
      `INSERT INTO obligations(id, project_id, source_candidate_id, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(obligation.id, obligation.projectId, null, json(obligation), NOW, NOW);
}

function insertRelationship(
  database: ProjectDatabase,
  projectId: string,
  sourceStakeholderId: string,
  targetStakeholderId: string,
): void {
  const relationship: Relationship = {
    id: randomUUID(),
    projectId,
    sourceStakeholderId,
    targetStakeholderId,
    type: 'depends_on',
    strength: { type: 'fixed', value: 0.8 },
    bidirectional: false,
    provenance: { kind: 'analyst', evidenceIds: [] },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
  database
    .prepare(
      `INSERT INTO relationships(
         id, project_id, source_stakeholder_id, target_stakeholder_id, type,
         data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      relationship.id,
      projectId,
      sourceStakeholderId,
      targetStakeholderId,
      relationship.type,
      json(relationship),
      NOW,
      NOW,
    );
}
