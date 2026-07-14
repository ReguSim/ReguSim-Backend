import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { ENTITY_CHAT_PROMPT, renderPrompt } from '../ai/prompts';
import type {
  ChatMessageResponse,
  ChatResponse,
  SimulationResultsResponse,
} from '../contracts/api-contract';
import type { SimulationSnapshot, Stakeholder } from '../domain/model';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRows, transaction } from '../persistence/json-store';
import { RetrievalService } from '../retrieval/retrieval.service';
import type { HybridRetrievalResponse } from '../retrieval/retrieval.types';
import { SimulationsService } from '../simulations/simulations.service';

const explanationSchema = z
  .object({
    answer: z.string().trim().min(1).max(8_000),
    evidenceIds: z.array(z.string().uuid()).max(50),
    limitation: z.string().trim().max(2_000).nullable(),
    whatIfDetected: z.boolean(),
  })
  .strict();

interface Explanation {
  answer: string;
  evidenceIds: string[];
  limitation: string;
  modelManifest: ChatMessageResponse['modelManifest'];
}

@Injectable()
export class ChatsService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly simulations: SimulationsService,
    private readonly retrieval: RetrievalService,
    private readonly model: ModelGatewayService,
    private readonly audit: AuditService,
  ) {}

  get(simulationId: string, stakeholderId: string): ChatResponse {
    const results = this.simulations.getResults(simulationId);
    this.stakeholder(this.simulations.getSnapshot(simulationId), stakeholderId);
    const database = this.databases.get(results.projectId);
    const chat = database
      .prepare(
        `SELECT id FROM chats
         WHERE project_id = ? AND batch_id = ? AND stakeholder_id = ?`,
      )
      .get(results.projectId, simulationId, stakeholderId) as { id: string } | undefined;
    return {
      chatId: chat?.id ?? null,
      simulationBatchId: simulationId,
      stakeholderId,
      messages: chat ? this.messages(results.projectId, chat.id) : [],
    };
  }

  async send(simulationId: string, stakeholderId: string, question: string): Promise<ChatResponse> {
    const results = this.simulations.getResults(simulationId);
    const snapshot = this.simulations.getSnapshot(simulationId);
    const stakeholder = this.stakeholder(snapshot, stakeholderId);
    await this.retrieval.indexProject(results.projectId);
    const retrieval = await this.retrieval.search(results.projectId, {
      text: question,
      filters: {
        documentIds: snapshot.scenario.selectedDocumentIds,
        stakeholderIds: [stakeholderId],
      },
      relationshipExpansionHops: 1,
      semantic: true,
      limit: 12,
      minimumEvidence: 1,
    });
    const current = this.get(simulationId, stakeholderId);
    const explanation = await this.explain(
      question,
      stakeholder,
      results,
      retrieval,
      current.messages.slice(-10),
    );
    const now = Date.now();
    const userMessage: ChatMessageResponse = {
      id: randomUUID(),
      role: 'user',
      content: question,
      evidenceIds: [],
      limitation: null,
      modelManifest: null,
      createdAt: new Date(now).toISOString(),
    };
    const assistantMessage: ChatMessageResponse = {
      id: randomUUID(),
      role: 'assistant',
      content: explanation.answer,
      evidenceIds: explanation.evidenceIds,
      limitation: explanation.limitation,
      modelManifest: explanation.modelManifest,
      createdAt: new Date(now + 1).toISOString(),
    };
    const database = this.databases.get(results.projectId);
    const chatId = transaction(database, () => {
      const existing = database
        .prepare(
          `SELECT id FROM chats
           WHERE project_id = ? AND batch_id = ? AND stakeholder_id = ?`,
        )
        .get(results.projectId, simulationId, stakeholderId) as { id: string } | undefined;
      const id = existing?.id ?? randomUUID();
      if (!existing) {
        database
          .prepare(
            `INSERT INTO chats(id, project_id, batch_id, stakeholder_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(id, results.projectId, simulationId, stakeholderId, userMessage.createdAt, assistantMessage.createdAt);
      }
      const insert = database.prepare(
        `INSERT INTO chat_messages(id, chat_id, role, data_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      insert.run(userMessage.id, id, userMessage.role, json(userMessage), userMessage.createdAt);
      insert.run(
        assistantMessage.id,
        id,
        assistantMessage.role,
        json(assistantMessage),
        assistantMessage.createdAt,
      );
      database
        .prepare('UPDATE chats SET updated_at = ? WHERE id = ?')
        .run(assistantMessage.createdAt, id);
      return id;
    });
    this.audit.append(results.projectId, {
      action: 'entity_chat.message_pair_created',
      objectType: 'chat',
      objectId: chatId,
      details: {
        simulationBatchId: simulationId,
        stakeholderId,
        evidenceCount: assistantMessage.evidenceIds.length,
        provider: assistantMessage.modelManifest?.provider ?? 'deterministic-fallback',
      },
    });
    return this.get(simulationId, stakeholderId);
  }

  private async explain(
    question: string,
    stakeholder: Stakeholder,
    results: SimulationResultsResponse,
    retrieval: HybridRetrievalResponse,
    history: ChatMessageResponse[],
  ): Promise<Explanation> {
    const reaction = results.reactions.find((entry) => entry.stakeholderId === stakeholder.id)!;
    const obligations = results.obligations.filter(
      (entry) => entry.stakeholderId === stakeholder.id,
    );
    const whatIf = isWhatIf(question);
    const context = {
      interfaceRole: 'read_only_explanation',
      stakeholder: { id: stakeholder.id, name: stakeholder.name, roles: stakeholder.roles },
      reaction,
      obligations,
      drivers: results.drivers,
      timeline: results.timeline,
      limitations: results.limitations,
      evidence: retrieval.results.map((hit) => ({
        id: hit.passage.id,
        documentTitle: hit.document.title ?? hit.document.originalName,
        anchor: hit.passage.anchor,
        excerpt: hit.passage.text.slice(0, 1_000),
      })),
      evidenceAnswerability: retrieval.answerability,
      recentHistory: history.map((message) => ({ role: message.role, content: message.content })),
    };
    const generated = await this.model.generateStructured(
      ENTITY_CHAT_PROMPT,
      renderPrompt(ENTITY_CHAT_PROMPT, {
        CONTEXT_JSON: JSON.stringify(context),
        QUESTION: question,
      }),
      explanationSchema,
      results.seedBase,
    );
    const allowedEvidence = new Set(retrieval.evidenceIds);
    if (
      generated &&
      generated.value.evidenceIds.every((id) => allowedEvidence.has(id)) &&
      (!retrieval.answerability.sufficient || generated.value.evidenceIds.length > 0)
    ) {
      return {
        answer: whatIf
          ? `${generated.value.answer}\n\nPermintaan ini tidak dijalankan pada batch lama; buat draft scenario baru untuk mengujinya.`
          : generated.value.answer,
        evidenceIds: unique(generated.value.evidenceIds),
        limitation: whatIf
          ? whatIfLimitation()
          : generated.value.limitation ?? explanationLimitation(),
        modelManifest: generated.manifest,
      };
    }
    return fallbackExplanation(question, stakeholder, results, retrieval, whatIf);
  }

  private messages(projectId: string, chatId: string): ChatMessageResponse[] {
    return readJsonRows<ChatMessageResponse>(
      this.databases.get(projectId),
      `SELECT data_json FROM chat_messages
       WHERE chat_id = ? ORDER BY created_at,
       CASE role WHEN 'user' THEN 0 ELSE 1 END, id`,
      chatId,
    );
  }

  private stakeholder(snapshot: SimulationSnapshot, stakeholderId: string): Stakeholder {
    const stakeholder = snapshot.stakeholders.find((entry) => entry.id === stakeholderId);
    if (!stakeholder) {
      throw new NotFoundException({
        code: 'SIMULATION_STAKEHOLDER_NOT_FOUND',
        message: 'Stakeholder tidak terdapat pada snapshot simulasi ini.',
      });
    }
    return stakeholder;
  }
}

function fallbackExplanation(
  question: string,
  stakeholder: Stakeholder,
  results: SimulationResultsResponse,
  retrieval: HybridRetrievalResponse,
  whatIf: boolean,
): Explanation {
  const reaction = results.reactions.find((entry) => entry.stakeholderId === stakeholder.id)!;
  const obligations = results.obligations.filter(
    (entry) => entry.stakeholderId === stakeholder.id,
  );
  const lines = [
    `${stakeholder.name} memiliki stance modeled **${reaction.stance}** pada batch ini.`,
    `Risiko delayed/non-compliant modeled ${percent(reaction.modeledRisk)} dan readiness modeled ${percent(reaction.modeledReadiness)}.`,
  ];
  for (const obligation of obligations.slice(0, 5)) {
    lines.push(
      `${obligation.obligationName}: state paling sering ${obligation.likelyState} (${percent(obligation.likelyStateFrequency)}).`,
    );
  }
  if (!retrieval.answerability.sufficient) {
    lines.push(`Evidence tambahan belum cukup: ${retrieval.answerability.message}`);
  } else {
    lines.push(
      `Evidence yang ditemukan: ${retrieval.evidenceIds.map((id) => `\`${id}\``).join(', ')}.`,
    );
  }
  if (whatIf) {
    lines.push(
      `Pertanyaan “${question.slice(0, 200)}” adalah what-if. Batch lama tidak diubah; buat draft scenario baru lalu validasi dan jalankan ulang.`,
    );
  }
  return {
    answer: lines.join('\n\n'),
    evidenceIds: retrieval.evidenceIds.slice(0, 50),
    limitation: whatIf ? whatIfLimitation() : explanationLimitation(),
    modelManifest: null,
  };
}

function isWhatIf(question: string): boolean {
  return /(bagaimana\s+jika|what\s+if|seandainya|ubah|naikkan|turunkan|ganti\s+parameter|skenario\s+lain)/i.test(
    question,
  );
}

function whatIfLimitation(): string {
  return 'Chat bersifat read-only. What-if harus dibuat sebagai scenario version baru agar snapshot, seed, dan audit trail tetap utuh.';
}

function explanationLimitation(): string {
  return 'Jawaban menjelaskan state, trace, dan evidence pada batch tersimpan; bukan pernyataan stakeholder nyata atau nasihat kebijakan final.';
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}
