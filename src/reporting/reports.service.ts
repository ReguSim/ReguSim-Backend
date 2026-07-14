import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { REPORT_NARRATIVE_PROMPT, renderPrompt } from '../ai/prompts';
import type {
  ReportResponse,
  SimulationResultsResponse,
  StructuredReportResponse,
} from '../contracts/api-contract';
import type { DocumentRecord, Passage, ReportClaim, SimulationSnapshot } from '../domain/model';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRow, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { RetrievalService } from '../retrieval/retrieval.service';
import type { HybridRetrievalResponse } from '../retrieval/retrieval.types';
import { SimulationsService } from '../simulations/simulations.service';

const narrativePlanSchema = z
  .object({
    sections: z
      .array(
        z
          .object({
            sectionId: z.string().min(1).max(100),
            orderedClaimIds: z.array(z.string().uuid()).max(100),
          })
          .strict(),
      )
      .max(10),
  })
  .strict();

const MAX_REPORT_CLAIMS = 250;

interface PersistResult {
  report: ReportResponse;
  created: boolean;
}

@Injectable()
export class ReportsService {
  private readonly active = new Map<string, Promise<ReportResponse>>();

  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly simulations: SimulationsService,
    private readonly retrieval: RetrievalService,
    private readonly model: ModelGatewayService,
    private readonly audit: AuditService,
  ) {}

  async create(simulationId: string, idempotencyKey?: string): Promise<ReportResponse> {
    const results = this.simulations.getResults(simulationId);
    const action = `report.create:${simulationId}`;
    if (idempotencyKey) {
      validateIdempotencyKey(idempotencyKey);
      const existing = this.findIdempotent(results.projectId, action, idempotencyKey);
      if (existing) return existing;
    }
    const lockKey = `${results.projectId}:${action}:${idempotencyKey ?? randomUUID()}`;
    const running = this.active.get(lockKey);
    if (running) return running;
    const task = this.generateAndPersist(results, idempotencyKey, action).finally(() => {
      this.active.delete(lockKey);
    });
    this.active.set(lockKey, task);
    return task;
  }

  latestForBatch(projectId: string, simulationId: string): ReportResponse | null {
    return readJsonRow<ReportResponse>(
      this.databases.get(projectId),
      `SELECT data_json FROM reports
       WHERE project_id = ? AND batch_id = ? ORDER BY created_at DESC LIMIT 1`,
      projectId,
      simulationId,
    );
  }

  getLatest(simulationId: string): ReportResponse {
    const batch = this.simulations.getProgress(simulationId);
    const report = this.latestForBatch(batch.projectId, simulationId);
    if (!report) {
      throw new NotFoundException({
        code: 'REPORT_NOT_FOUND',
        message: 'Draft RIA belum dibuat untuk simulation batch ini.',
      });
    }
    return report;
  }

  private async generateAndPersist(
    results: SimulationResultsResponse,
    idempotencyKey: string | undefined,
    action: string,
  ): Promise<ReportResponse> {
    const snapshot = this.simulations.getSnapshot(results.id);
    await this.retrieval.indexProject(results.projectId);
    const retrieved = await this.retrieval.search(results.projectId, {
      text: `${snapshot.scenario.policyObjective} ${snapshot.obligations
        .map((obligation) => obligation.action)
        .join(' ')}`.slice(0, 5_000),
      filters: {
        documentIds: snapshot.scenario.selectedDocumentIds,
        stakeholderIds: snapshot.scenario.stakeholderIds,
      },
      relationshipExpansionHops: 1,
      semantic: true,
      limit: 30,
      minimumEvidence: 1,
    });
    const claims = buildClaims(results, snapshot).slice(0, MAX_REPORT_CLAIMS);
    const evidenceIndex = this.buildEvidenceIndex(results.projectId, claims, retrieved);
    const structured = buildStructuredReport(results, snapshot, claims, evidenceIndex, retrieved);
    const narrative = await this.planNarrative(structured, results.seedBase);
    structured.sections = applyNarrativePlan(structured.sections, structured.claims, narrative.plan);
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const report: ReportResponse = {
      id,
      simulationBatchId: results.id,
      structured,
      markdown: renderMarkdown(structured, results, retrieved),
      narrativeProvider: narrative.provider,
      modelManifest: narrative.modelManifest,
      promptManifest: {
        id: REPORT_NARRATIVE_PROMPT.id,
        version: REPORT_NARRATIVE_PROMPT.version,
      },
      createdAt,
    };
    const persisted = this.persist(results.projectId, action, idempotencyKey, report);
    if (persisted.created) {
      this.audit.append(results.projectId, {
        action: 'report.created',
        objectType: 'report',
        objectId: report.id,
        after: {
          id: report.id,
          simulationBatchId: report.simulationBatchId,
          narrativeProvider: report.narrativeProvider,
          claimCount: report.structured.claims.length,
        },
        details: {
          claimCount: report.structured.claims.length,
          evidenceCount: report.structured.evidenceIndex.length,
        },
      });
    }
    return persisted.report;
  }

  private async planNarrative(structured: StructuredReportResponse, seed: number) {
    const fallback = {
      provider: 'deterministic-fallback' as const,
      modelManifest: null,
      plan: null as z.infer<typeof narrativePlanSchema> | null,
    };
    const compact = {
      title: structured.title,
      sections: structured.sections.map((section) => ({
        id: section.id,
        allowedClaimIds: section.claimIds,
      })),
      claims: structured.claims.map((claim) => ({
        id: claim.id,
        category: claim.category,
        text: claim.text,
      })),
      instruction:
        'Pilih urutan claim ID per section. Jangan menulis teks, angka, claim, atau ID baru.',
    };
    const generated = await this.model.generateStructured(
      REPORT_NARRATIVE_PROMPT,
      renderPrompt(REPORT_NARRATIVE_PROMPT, { REPORT_JSON: JSON.stringify(compact) }),
      narrativePlanSchema,
      seed,
    );
    if (!generated || !validPlan(generated.value, structured.sections)) return fallback;
    return {
      provider: 'ollama' as const,
      modelManifest: generated.manifest,
      plan: generated.value,
    };
  }

  private buildEvidenceIndex(
    projectId: string,
    claims: ReportClaim[],
    retrieval: HybridRetrievalResponse,
  ): StructuredReportResponse['evidenceIndex'] {
    const evidence = new Map<string, StructuredReportResponse['evidenceIndex'][number]>();
    for (const hit of retrieval.results) {
      evidence.set(hit.passage.id, evidenceEntry(hit.passage, hit.document));
    }
    const missing = [...new Set(claims.flatMap((claim) => claim.evidenceIds))].filter(
      (id) => !evidence.has(id),
    );
    if (missing.length > 0) {
      const placeholders = missing.map(() => '?').join(',');
      const rows = this.databases
        .get(projectId)
        .prepare(
          `SELECT p.id, p.project_id, p.document_id, p.ordinal, p.text,
                  p.hierarchy_json, p.anchor_json, d.data_json AS document_json
           FROM passages p JOIN documents d ON d.id = p.document_id
           WHERE p.project_id = ? AND p.id IN (${placeholders})`,
        )
        .all(projectId, ...missing) as unknown as Array<{
        id: string;
        project_id: string;
        document_id: string;
        ordinal: number;
        text: string;
        hierarchy_json: string;
        anchor_json: string;
        document_json: string;
      }>;
      for (const row of rows) {
        evidence.set(
          row.id,
          evidenceEntry(
            {
              id: row.id,
              projectId: row.project_id,
              documentId: row.document_id,
              ordinal: row.ordinal,
              text: row.text,
              hierarchy: JSON.parse(row.hierarchy_json) as string[],
              anchor: JSON.parse(row.anchor_json) as {
                documentId: string;
                page: number | null;
                section: string | null;
                paragraph: number;
                startOffset: number;
                endOffset: number;
                excerpt: string;
              },
            },
            JSON.parse(row.document_json) as DocumentRecord,
          ),
        );
      }
    }
    return [...evidence.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  private persist(
    projectId: string,
    action: string,
    idempotencyKey: string | undefined,
    report: ReportResponse,
  ): PersistResult {
    const database = this.databases.get(projectId);
    return transaction(database, () => {
      if (idempotencyKey) {
        const existing = this.findIdempotent(projectId, action, idempotencyKey);
        if (existing) return { report: existing, created: false };
      }
      database
        .prepare(
          `INSERT INTO reports(id, project_id, batch_id, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          report.id,
          projectId,
          report.simulationBatchId,
          json(report),
          report.createdAt,
          report.createdAt,
        );
      if (idempotencyKey) {
        database
          .prepare(
            `INSERT INTO idempotency_keys(key, project_id, action, resource_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(idempotencyKey, projectId, action, report.id, report.createdAt);
      }
      return { report, created: true };
    });
  }

  private findIdempotent(
    projectId: string,
    action: string,
    key: string,
  ): ReportResponse | null {
    const database = this.databases.get(projectId);
    const existing = database
      .prepare('SELECT action, resource_id FROM idempotency_keys WHERE key = ? AND project_id = ?')
      .get(key, projectId) as { action: string; resource_id: string } | undefined;
    if (!existing) return null;
    if (existing.action !== action) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency key telah dipakai untuk aksi lain.',
      });
    }
    const report = readJsonRow<ReportResponse>(
      database,
      'SELECT data_json FROM reports WHERE id = ? AND project_id = ?',
      existing.resource_id,
      projectId,
    );
    if (!report) {
      throw new NotFoundException({
        code: 'REPORT_NOT_FOUND',
        message: 'Report idempotent tidak ditemukan.',
      });
    }
    return report;
  }
}

function buildClaims(results: SimulationResultsResponse, snapshot: SimulationSnapshot): ReportClaim[] {
  const claims: ReportClaim[] = [];
  for (const result of results.obligations) {
    if (result.evidenceIds.length > 0) {
      claims.push(
        claim(
          'FACT',
          `Kewajiban terstruktur untuk ${result.stakeholderName}: ${result.obligationAction}.`,
          result.evidenceIds,
          [],
        ),
      );
    }
  }
  for (const assumption of results.assumptions) {
    claims.push(
      claim(
        assumption.provenance.kind === 'template'
          ? 'TEMPLATE_DEFAULT'
          : assumption.provenance.kind === 'derived'
            ? 'DERIVED'
            : 'ANALYST_ASSUMPTION',
        `Asumsi ${assumption.scopeType}/${assumption.key}: ${distributionLabel(assumption.distribution)}.`,
        assumption.provenance.evidenceIds,
        [assumption.key],
      ),
    );
  }
  for (const result of results.obligations) {
    claims.push(
      claim(
        'SIMULATED',
        `${result.stakeholderName} paling sering berada pada state ${result.likelyState} (${percent(result.likelyStateFrequency)}); delayed/non-compliant ${percent(result.delayedOrNonCompliantFrequency)}.`,
        result.evidenceIds,
        results.assumptions.map((assumption) => assumption.key),
      ),
    );
  }
  for (const bottleneck of results.drivers.bottlenecks.slice(0, 10)) {
    claims.push(
      claim(
        'DERIVED',
        `Bottleneck modeled ${bottleneck.key} muncul pada ${percent(bottleneck.frequency)} run.`,
        [],
        results.assumptions.map((assumption) => assumption.key),
      ),
    );
  }
  for (const reaction of results.reactions) {
    claims.push(
      claim(
        'SIMULATED',
        `Stance modeled ${reaction.stakeholderName}: ${reaction.stance}, risiko ${percent(reaction.modeledRisk)}, readiness ${percent(reaction.modeledReadiness)}.`,
        reaction.evidenceIds,
        results.assumptions.map((assumption) => assumption.key),
      ),
    );
  }
  if (results.drivers.sensitivity.performed) {
    for (const effect of results.drivers.sensitivity.effects.slice(0, 10)) {
      claims.push(
        claim(
          'DERIVED',
          `Sensitivity ${effect.factorId}: magnitude ${effect.magnitude.toFixed(4)} terhadap delayed/non-compliant rate (${effect.direction}).`,
          [],
          [effect.scope.key],
        ),
      );
    }
  }
  if (snapshot.ruleSet.status === 'draft') {
    claims.push(
      claim(
        'TEMPLATE_DEFAULT',
        `Rule set ${snapshot.ruleSet.version} masih berstatus draft.`,
        snapshot.ruleSet.provenance.evidenceIds,
        ['rule_set_status'],
      ),
    );
  }
  return claims;
}

function buildStructuredReport(
  results: SimulationResultsResponse,
  snapshot: SimulationSnapshot,
  claims: ReportClaim[],
  evidenceIndex: StructuredReportResponse['evidenceIndex'],
  retrieval: HybridRetrievalResponse,
): StructuredReportResponse {
  const ids = (categories: ReportClaim['category'][]) =>
    claims.filter((claim) => categories.includes(claim.category)).map((claim) => claim.id);
  const derived = ids(['DERIVED']);
  const simulated = ids(['SIMULATED']);
  const assumptions = ids(['ANALYST_ASSUMPTION', 'TEMPLATE_DEFAULT']);
  const facts = ids(['FACT']);
  const limitations = [...results.limitations];
  if (retrieval.status !== 'ok') {
    limitations.push(
      `Evidence retrieval berstatus ${retrieval.status}: ${retrieval.answerability.message}`,
    );
  }
  if (claims.length >= MAX_REPORT_CLAIMS) {
    limitations.push(`Report membatasi claim pada ${MAX_REPORT_CLAIMS} item.`);
  }
  return {
    version: 'regusim-ria/1.0',
    title: `Draft RIA — ${snapshot.scenario.name}`,
    projectId: results.projectId,
    simulationBatchId: results.id,
    scenario: {
      id: snapshot.scenario.id,
      name: snapshot.scenario.name,
      version: snapshot.scenario.version,
      policyObjective: snapshot.scenario.policyObjective,
    },
    claims,
    sections: [
      section('evidence', 'Evidence dan kewajiban', facts),
      section('assumptions', 'Assumption register', assumptions),
      section('outcomes', 'Hasil simulasi', simulated),
      section('drivers', 'Driver, bottleneck, dan sensitivity', derived),
      section('limitations', 'Batas interpretasi', []),
    ],
    evidenceIndex,
    metrics: {
      runCount: results.runCount,
      completedRuns: results.completedRuns,
      stateDistribution: structuredClone(results.stateDistribution),
      bottlenecks: structuredClone(results.drivers.bottlenecks),
      sensitivity: structuredClone(results.drivers.sensitivity),
    },
    reactions: structuredClone(results.reactions),
    assumptions: structuredClone(results.assumptions),
    manifest: structuredClone(results.manifest),
    limitations,
  };
}

function applyNarrativePlan(
  sections: StructuredReportResponse['sections'],
  claims: ReportClaim[],
  plan: z.infer<typeof narrativePlanSchema> | null,
): StructuredReportResponse['sections'] {
  const claimById = new Map(claims.map((claim) => [claim.id, claim]));
  const planBySection = new Map(plan?.sections.map((entry) => [entry.sectionId, entry]) ?? []);
  return sections.map((section) => {
    const ordered = planBySection.get(section.id)?.orderedClaimIds ?? section.claimIds;
    const claimIds = ordered.filter((id) => section.claimIds.includes(id));
    return {
      ...section,
      claimIds,
      narrative:
        claimIds.length === 0
          ? 'Tidak ada claim terstruktur untuk bagian ini; lihat limitations.'
          : claimIds
              .map((id) => claimById.get(id))
              .filter((value): value is ReportClaim => value !== undefined)
              .map((claim) => `[${claim.category}] ${claim.text}`)
              .join(' '),
    };
  });
}

function renderMarkdown(
  report: StructuredReportResponse,
  results: SimulationResultsResponse,
  retrieval: HybridRetrievalResponse,
): string {
  const claims = new Map(report.claims.map((claim) => [claim.id, claim]));
  const lines = [
    `# ${report.title}`,
    '',
    `- Status: **DRAFT — human review required**`,
    `- Simulation batch: \`${report.simulationBatchId}\``,
    `- Scenario version: ${report.scenario.version}`,
    `- Run selesai: ${report.metrics.completedRuns}/${report.metrics.runCount}`,
    `- Evidence snapshot: \`${report.manifest.evidenceSnapshotVersion}\``,
    `- Retrieval: ${retrieval.status}`,
    '',
    '## Tujuan kebijakan',
    '',
    report.scenario.policyObjective,
    '',
  ];
  for (const section of report.sections) {
    lines.push(`## ${section.title}`, '', section.narrative, '');
    for (const claimId of section.claimIds) {
      const current = claims.get(claimId);
      if (!current) continue;
      lines.push(`- **${current.category}** — ${current.text}`);
      if (current.evidenceIds.length > 0) {
        lines.push(`  - Evidence: ${current.evidenceIds.map((id) => `\`${id}\``).join(', ')}`);
      }
      if (current.assumptionKeys.length > 0) {
        lines.push(`  - Assumptions: ${[...new Set(current.assumptionKeys)].join(', ')}`);
      }
    }
    lines.push('');
  }
  lines.push('## Reaksi stakeholder (simulated)', '');
  for (const reaction of report.reactions) {
    lines.push(
      `### ${reaction.stakeholderName}`,
      '',
      `- Stance modeled: ${reaction.stance}`,
      `- Risk/readiness: ${percent(reaction.modeledRisk)} / ${percent(reaction.modeledReadiness)}`,
      `- ${reaction.simulatedQuote}`,
      `- Limitation: ${reaction.limitation}`,
      '',
    );
  }
  lines.push('## Limitations', '');
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  lines.push('', '## Evidence appendix', '');
  for (const evidence of report.evidenceIndex) {
    lines.push(
      `### ${evidence.id}`,
      '',
      `- Dokumen: ${evidence.documentTitle}`,
      `- Anchor: page ${evidence.page ?? 'n/a'}, section ${evidence.section ?? 'n/a'}, paragraph ${evidence.paragraph ?? 'n/a'}`,
      `- Excerpt: ${evidence.excerpt}`,
      '',
    );
  }
  lines.push(
    '## Provenance manifest',
    '',
    '```json',
    JSON.stringify(results.manifest, null, 2),
    '```',
    '',
  );
  return lines.join('\n');
}

function evidenceEntry(
  passage: Passage,
  document: DocumentRecord,
): StructuredReportResponse['evidenceIndex'][number] {
  return {
    id: passage.id,
    documentId: passage.documentId,
    documentTitle: document.title ?? document.originalName,
    page: passage.anchor.page,
    section: passage.anchor.section,
    paragraph: passage.anchor.paragraph,
    excerpt: (passage.anchor.excerpt || passage.text).slice(0, 1_000),
  };
}

function section(id: string, title: string, claimIds: string[]) {
  return { id, title, narrative: '', claimIds };
}

function claim(
  category: ReportClaim['category'],
  text: string,
  evidenceIds: string[],
  assumptionKeys: string[],
): ReportClaim {
  return {
    id: randomUUID(),
    category,
    text,
    evidenceIds: [...new Set(evidenceIds)].sort(),
    assumptionKeys: [...new Set(assumptionKeys)].sort(),
  };
}

function validPlan(
  plan: z.infer<typeof narrativePlanSchema>,
  sections: StructuredReportResponse['sections'],
): boolean {
  const allowed = new Map(sections.map((section) => [section.id, new Set(section.claimIds)]));
  const seen = new Set<string>();
  for (const entry of plan.sections) {
    const sectionClaims = allowed.get(entry.sectionId);
    if (!sectionClaims || seen.has(entry.sectionId)) return false;
    seen.add(entry.sectionId);
    if (
      new Set(entry.orderedClaimIds).size !== entry.orderedClaimIds.length ||
      entry.orderedClaimIds.some((id) => !sectionClaims.has(id))
    ) {
      return false;
    }
  }
  return true;
}

function distributionLabel(value: SimulationResultsResponse['assumptions'][number]['distribution']) {
  if (value.type === 'fixed') return `fixed ${value.value}`;
  if (value.type === 'uniform') return `uniform ${value.min}–${value.max}`;
  if (value.type === 'triangular') return `triangular ${value.min}/${value.mode}/${value.max}`;
  return `categorical ${value.values.map((entry) => `${entry.value}:${entry.probability}`).join(', ')}`;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function validateIdempotencyKey(key: string): void {
  if (key.length > 200 || !/^[a-zA-Z0-9._:-]+$/.test(key)) {
    throw new ConflictException({
      code: 'INVALID_IDEMPOTENCY_KEY',
      message: 'Idempotency key tidak valid.',
    });
  }
}
