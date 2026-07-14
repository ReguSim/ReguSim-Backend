import { randomUUID } from 'node:crypto';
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

  it('redirects what-if questions without mutating the frozen scenario', async () => {
    const versionBefore = fixture.scenarios.getLatest(scenarioId).version;
    const response = await chats.send(
      simulationId,
      fixture.ids.stakeholderId,
      'Bagaimana jika enforcement dinaikkan?',
    );

    expect(response.messages[1]?.limitation).toContain('scenario version baru');
    expect(response.messages[1]?.content).toContain('Batch lama tidak diubah');
    expect(fixture.scenarios.getLatest(scenarioId).version).toBe(versionBefore);
  });
});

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
