import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ApplicationSliceFixture,
  createApplicationSliceFixture,
  runnableScenarioInput,
} from '../../test/fixtures/application-slice';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { RuntimeConfigService } from '../config/runtime-config.service';
import type { Passage } from '../domain/model';
import { json } from '../persistence/json-store';
import type { EmbeddingProvider } from '../retrieval/embedding-provider';
import { ExactVectorIndex } from '../retrieval/exact-vector-index';
import { RetrievalService } from '../retrieval/retrieval.service';
import { ChatsService } from './chats.service';

describe('ChatsService', () => {
  let fixture: ApplicationSliceFixture;
  let chats: ChatsService;
  let scenarioId: string;
  let simulationId: string;

  beforeEach(async () => {
    fixture = createApplicationSliceFixture();
    scenarioId = randomUUID();
    fixture.scenarios.upsert(
      fixture.ids.projectId,
      scenarioId,
      runnableScenarioInput(fixture, { runCount: 2 }),
    );
    const simulation = fixture.simulations.start(scenarioId, { runCount: 2, seed: 802 });
    await fixture.simulations.waitForIdle(simulation.id);
    simulationId = simulation.id;
    const retrieval = new RetrievalService(
      fixture.databases,
      fixture.projects,
      new ExactVectorIndex(fixture.databases),
      new DisabledEmbeddingProvider(),
    );
    chats = new ChatsService(
      fixture.databases,
      fixture.simulations,
      retrieval,
      new ModelGatewayService(new RuntimeConfigService()),
      fixture.audit,
    );
  });

  afterEach(() => fixture.dispose());

  it('persists explanation history and resumes it after reopening the project database', async () => {
    expect(chats.get(simulationId, fixture.ids.stakeholderId)).toMatchObject({
      chatId: null,
      messages: [],
    });

    const first = await chats.send(
      simulationId,
      fixture.ids.stakeholderId,
      'Jelaskan hasil untuk entitas ini.',
    );
    expect(first.chatId).not.toBeNull();
    expect(first.messages).toHaveLength(2);
    expect(first.messages[1]).toMatchObject({
      role: 'assistant',
      modelManifest: null,
    });
    expect(first.messages[1]?.limitation).toContain('bukan pernyataan stakeholder nyata');

    fixture.databases.close(fixture.ids.projectId);
    expect(chats.get(simulationId, fixture.ids.stakeholderId)).toEqual(first);
  });

  it('persists resolvable non-candidate evidence and bounded rule/seed trace provenance', async () => {
    const passage = seedNonCandidatePassage(fixture);
    const database = fixture.databases.get(fixture.ids.projectId);
    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM compiler_candidates WHERE passage_id = ?')
        .get(passage.id),
    ).toEqual({ count: 0 });

    const scenarioBefore = fixture.scenarios.getLatest(scenarioId);
    const resultsBefore = fixture.simulations.getResults(simulationId);
    const traceBefore = fixture.simulations.getTrace(simulationId, 0);
    const response = await chats.send(
      simulationId,
      fixture.ids.stakeholderId,
      'kesiapan log pelaporan insiden',
    );
    const assistant = response.messages[1]!;

    expect(assistant.evidenceIds).toContain(passage.id);
    expect(assistant.evidenceAnchors).toContainEqual({
      passageId: passage.id,
      documentTitle: 'Ketentuan Pelaporan Insiden Sintetis',
      sourceAnchor: passage.anchor,
    });
    expect(assistant.traceReferences.length).toBeGreaterThan(0);
    expect(assistant.traceReferences.length).toBeLessThanOrEqual(8);
    expect(assistant.traceReferences[0]).toMatchObject({
      runIndex: 0,
      seed: expect.any(Number),
      ruleId: expect.any(String),
    });
    expect(
      assistant.traceReferences[0]!.sampledValue === null ||
        typeof assistant.traceReferences[0]!.sampledValue === 'number',
    ).toBe(true);
    expect(assistant.content).toContain(`\`${assistant.traceReferences[0]!.traceId}\``);
    expect(assistant.content).toContain(`\`${assistant.traceReferences[0]!.ruleId}\``);
    expect(assistant.content).toContain(`seed ${assistant.traceReferences[0]!.seed}`);
    expect(assistant.content).toContain('bukan regulatory evidence');

    expect(fixture.scenarios.getLatest(scenarioId)).toEqual(scenarioBefore);
    expect(fixture.simulations.getResults(simulationId)).toEqual(resultsBefore);
    expect(fixture.simulations.getTrace(simulationId, 0)).toEqual(traceBefore);

    fixture.databases.close(fixture.ids.projectId);
    expect(chats.get(simulationId, fixture.ids.stakeholderId)).toEqual(response);
  });

  it('redirects what-if questions without mutating the frozen scenario', async () => {
    const scenarioBefore = fixture.scenarios.getLatest(scenarioId);
    const resultsBefore = fixture.simulations.getResults(simulationId);
    const traceBefore = fixture.simulations.getTrace(simulationId, 0);
    const response = await chats.send(
      simulationId,
      fixture.ids.stakeholderId,
      'Bagaimana jika enforcement dinaikkan?',
    );

    expect(response.messages[1]?.limitation).toContain('scenario version baru');
    expect(response.messages[1]?.content).toContain('Batch lama tidak diubah');
    expect(fixture.scenarios.getLatest(scenarioId)).toEqual(scenarioBefore);
    expect(fixture.simulations.getResults(simulationId)).toEqual(resultsBefore);
    expect(fixture.simulations.getTrace(simulationId, 0)).toEqual(traceBefore);
  });
});

function seedNonCandidatePassage(fixture: ApplicationSliceFixture): Passage {
  const database = fixture.databases.get(fixture.ids.projectId);
  const nextOrdinal = Number(
    (
      database
        .prepare(
          'SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM passages WHERE document_id = ?',
        )
        .get(fixture.ids.documentId) as { ordinal: number }
    ).ordinal,
  );
  const passage: Passage = {
    id: randomUUID(),
    projectId: fixture.ids.projectId,
    documentId: fixture.ids.documentId,
    ordinal: nextOrdinal,
    text: 'Ketentuan pendukung mewajibkan kesiapan log untuk pelaporan insiden.',
    hierarchy: ['Lampiran', 'Kesiapan operasional'],
    anchor: {
      documentId: fixture.ids.documentId,
      page: null,
      section: 'Lampiran Kesiapan Operasional',
      paragraph: 4,
      startOffset: 0,
      endOffset: 72,
      excerpt: 'Ketentuan pendukung mewajibkan kesiapan log untuk pelaporan insiden.',
    },
  };
  database
    .prepare(
      `INSERT INTO passages(
         id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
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
    .run(passage.id, passage.documentId, passage.text, passage.hierarchy.join(' > '));
  return passage;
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
