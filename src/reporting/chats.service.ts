import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { ENTITY_CHAT_PROMPT, renderPrompt } from '../ai/prompts';
import type {
  ChatEvidenceAnchorResponse,
  ChatMessageResponse,
  ChatResponse,
  ChatTraceReferenceResponse,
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
    traceIds: z.array(z.string().uuid()).max(8),
    limitation: z.string().trim().max(2_000).nullable(),
    whatIfDetected: z.boolean(),
  })
  .strict();

interface Explanation {
  answer: string;
  evidenceIds: string[];
  evidenceAnchors: ChatEvidenceAnchorResponse[];
  traceReferences: ChatTraceReferenceResponse[];
  limitation: string;
  modelManifest: ChatMessageResponse['modelManifest'];
}

interface ExplanationTraceContext {
  runs: Array<{
    runIndex: number;
    seed: number;
    outlier: boolean;
    complete: boolean;
    truncatedReason: string | null;
    delayedCount: number;
    nonCompliantCount: number;
    transitionCount: number;
    transitionTraceIds: string[];
  }>;
  references: ChatTraceReferenceResponse[];
}

const MAX_TRACE_RUNS = 3;
const MAX_TRACE_REFERENCES = 8;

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
      },
      relationshipExpansionHops: 1,
      semantic: true,
      limit: 12,
      minimumEvidence: 1,
    });
    const current = this.get(simulationId, stakeholderId);
    const traceContext = this.traceContext(results, stakeholderId);
    const explanation = await this.explain(
      question,
      stakeholder,
      results,
      retrieval,
      traceContext,
      current.messages.slice(-10),
    );
    const now = Date.now();
    const userMessage: ChatMessageResponse = {
      id: randomUUID(),
      role: 'user',
      content: question,
      evidenceIds: [],
      evidenceAnchors: [],
      traceReferences: [],
      limitation: null,
      modelManifest: null,
      createdAt: new Date(now).toISOString(),
    };
    const assistantMessage: ChatMessageResponse = {
      id: randomUUID(),
      role: 'assistant',
      content: explanation.answer,
      evidenceIds: explanation.evidenceIds,
      evidenceAnchors: explanation.evidenceAnchors,
      traceReferences: explanation.traceReferences,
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
          .run(
            id,
            results.projectId,
            simulationId,
            stakeholderId,
            userMessage.createdAt,
            assistantMessage.createdAt,
          );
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
        traceReferenceCount: assistantMessage.traceReferences.length,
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
    traceContext: ExplanationTraceContext,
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
      traceRuns: traceContext.runs,
      transitionTraceContext: traceContext.references,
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
    const allowedTraceIds = new Set(traceContext.references.map(({ traceId }) => traceId));
    if (
      generated &&
      generated.value.evidenceIds.every((id) => allowedEvidence.has(id)) &&
      generated.value.traceIds.every((id) => allowedTraceIds.has(id)) &&
      (!retrieval.answerability.sufficient || generated.value.evidenceIds.length > 0)
    ) {
      const evidenceIds = unique(generated.value.evidenceIds);
      const traceIds = new Set(unique(generated.value.traceIds));
      return {
        answer: whatIf
          ? `${generated.value.answer}\n\nPermintaan ini tidak dijalankan pada batch lama; buat draft scenario baru untuk mengujinya.`
          : generated.value.answer,
        evidenceIds,
        evidenceAnchors: selectEvidenceAnchors(retrieval, evidenceIds),
        traceReferences: traceContext.references.filter(({ traceId }) => traceIds.has(traceId)),
        limitation: whatIf
          ? whatIfLimitation()
          : (generated.value.limitation ?? explanationLimitation()),
        modelManifest: generated.manifest,
      };
    }
    return fallbackExplanation(question, stakeholder, results, retrieval, traceContext, whatIf);
  }

  private messages(projectId: string, chatId: string): ChatMessageResponse[] {
    return readJsonRows<ChatMessageResponse>(
      this.databases.get(projectId),
      `SELECT data_json FROM chat_messages
       WHERE chat_id = ? ORDER BY created_at,
       CASE role WHEN 'user' THEN 0 ELSE 1 END, id`,
      chatId,
    ).map((message) => ({
      ...message,
      evidenceAnchors: message.evidenceAnchors ?? [],
      traceReferences: message.traceReferences ?? [],
    }));
  }

  private traceContext(
    results: SimulationResultsResponse,
    stakeholderId: string,
  ): ExplanationTraceContext {
    const outlierIndices = new Set(results.traces.outlierRuns.map(({ runIndex }) => runIndex));
    const firstRunIndex = results.traces.runs[0]?.runIndex;
    const runIndices = uniqueNumbers([
      ...(firstRunIndex === undefined ? [] : [firstRunIndex]),
      ...results.traces.outlierRuns.map(({ runIndex }) => runIndex),
    ]).slice(0, MAX_TRACE_RUNS);
    const summaries = new Map(results.traces.runs.map((summary) => [summary.runIndex, summary]));
    const references: ChatTraceReferenceResponse[] = [];
    const runs: ExplanationTraceContext['runs'] = [];
    for (const runIndex of runIndices) {
      const summary = summaries.get(runIndex);
      if (!summary) continue;
      const trace = this.simulations.getTrace(results.id, runIndex);
      const remaining = MAX_TRACE_REFERENCES - references.length;
      const selected = selectStakeholderTransitions(trace.transitions, stakeholderId, remaining);
      const runReferences = selected.map((transition): ChatTraceReferenceResponse => ({
        traceId: transition.id,
        runIndex,
        outlier: outlierIndices.has(runIndex),
        seed: trace.seed,
        stakeholderId: transition.stakeholderId,
        obligationId: transition.obligationId,
        before: transition.before,
        after: transition.after,
        eventId: transition.eventId,
        eventType: transition.eventType,
        simulationDay: transition.simulationDay,
        ruleId: transition.ruleId,
        ruleSetVersion: transition.ruleSetVersion,
        reasonCode: transition.reasonCode,
        sampledValue: transition.sampledValue,
        transitionProbability: transition.transitionProbability,
        regulatoryEvidenceIds: unique(transition.evidenceIds),
        assumptionIds: unique(transition.assumptionIds),
      }));
      references.push(...runReferences);
      runs.push({
        runIndex,
        seed: trace.seed,
        outlier: outlierIndices.has(runIndex),
        complete: trace.complete,
        truncatedReason: trace.truncatedReason,
        delayedCount: summary.delayedCount,
        nonCompliantCount: summary.nonCompliantCount,
        transitionCount: summary.transitionCount,
        transitionTraceIds: runReferences.map(({ traceId }) => traceId),
      });
      if (references.length >= MAX_TRACE_REFERENCES) break;
    }
    return { runs, references };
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
  traceContext: ExplanationTraceContext,
  whatIf: boolean,
): Explanation {
  const reaction = results.reactions.find((entry) => entry.stakeholderId === stakeholder.id)!;
  const obligations = results.obligations.filter((entry) => entry.stakeholderId === stakeholder.id);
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
  const transition = traceContext.references[0];
  if (transition) {
    const sampled =
      transition.sampledValue === null
        ? 'tanpa sampled value (transisi deterministik)'
        : `sampled value ${transition.sampledValue.toFixed(3)}`;
    lines.push(
      `Trace simulasi \`${transition.traceId}\` (run ${transition.runIndex}${transition.outlier ? ', outlier' : ''}, seed ${transition.seed}) menerapkan rule \`${transition.ruleId}\` dari ${transition.before} ke ${transition.after}; ${sampled} pada transition probability ${percent(transition.transitionProbability)}. Trace ID ini adalah provenance simulasi, bukan regulatory evidence.`,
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
    evidenceAnchors: selectEvidenceAnchors(retrieval, retrieval.evidenceIds.slice(0, 50)),
    traceReferences: traceContext.references,
    limitation: whatIf ? whatIfLimitation() : explanationLimitation(),
    modelManifest: null,
  };
}

function selectEvidenceAnchors(
  retrieval: HybridRetrievalResponse,
  evidenceIds: string[],
): ChatEvidenceAnchorResponse[] {
  const selected = new Set(evidenceIds);
  return retrieval.results
    .filter(({ passage }) => selected.has(passage.id))
    .map(({ passage, document }) => ({
      passageId: passage.id,
      documentTitle: document.title ?? document.originalName,
      sourceAnchor: structuredClone(passage.anchor),
    }));
}

function selectStakeholderTransitions<
  T extends { id: string; stakeholderId: string; after: string; simulationDay: number },
>(transitions: T[], stakeholderId: string, limit: number): T[] {
  if (limit <= 0) return [];
  const criticalStates = new Set(['delayed', 'objecting', 'non_compliant']);
  return transitions
    .filter((transition) => transition.stakeholderId === stakeholderId)
    .sort((left, right) => {
      const criticalDifference =
        Number(criticalStates.has(right.after)) - Number(criticalStates.has(left.after));
      return (
        criticalDifference ||
        left.simulationDay - right.simulationDay ||
        left.id.localeCompare(right.id)
      );
    })
    .slice(0, limit);
}

function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)];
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
