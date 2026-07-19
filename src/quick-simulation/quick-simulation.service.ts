import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { QuickSimulationPreparationResponse, SimulationBatchResponse } from '../contracts/api-contract';
import type {
  CompilerCandidate,
  DocumentRecord,
  Distribution,
  QuickPreparationIssue,
  QuickSimulationOptions,
  QuickScopeReason,
  QuickSimulationPreparation,
  QuickSimulationScopeEntity,
  Relationship,
  ScenarioParameter,
  ScenarioEvent,
  Stakeholder,
  StakeholderObligation,
} from '../domain/model';
import { isLikelyEntityActorLabel } from '../domain/entity-projection';
import { GraphCompositionService } from '../graph/graph-composition.service';
import { CompilerService } from '../compiler/compiler.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRow, readJsonRows } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { ScenariosService } from '../scenarios/scenarios.service';
import { SimulationsService } from '../simulations/simulations.service';

const RELATED_EDGE_TYPES = new Set([
  'regulates',
  'supervises',
  'must_report_to',
  'reports_to',
  'shares_data_with',
  'depends_on',
  'delegated_authority',
]);

const RELATIONSHIP_TYPE_MAP: Record<string, Relationship['type'] | undefined> = {
  regulates: 'regulates',
  supervises: 'supervises',
  must_report_to: 'reports_to',
  reports_to: 'reports_to',
  depends_on: 'depends_on',
  shares_data_with: 'shares_infrastructure_with',
  delegated_authority: 'affects',
};

const AUTHORITY_ALIASES: Record<string, string[]> = {
  'Otoritas Jasa Keuangan': ['ojk'],
  'Bank Indonesia': ['bi', 'bank indonesia'],
  'Pusat Pelaporan dan Analisis Transaksi Keuangan': ['ppatk'],
  'Lembaga Penjamin Simpanan': ['lps'],
  'Kementerian Komunikasi dan Informatika': ['komdigi', 'kominfo'],
};

const DEFAULT_QUICK_OPTIONS: QuickSimulationOptions = {
  runCount: 200,
  horizonDays: 90,
  profile: 'balanced',
};

@Injectable()
export class QuickSimulationService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly compiler: CompilerService,
    private readonly graph: GraphCompositionService,
    private readonly scenarios: ScenariosService,
    private readonly simulations: SimulationsService,
    private readonly audit: AuditService,
  ) {}

  prepare(
    projectId: string,
    options: QuickSimulationOptions = DEFAULT_QUICK_OPTIONS,
  ): QuickSimulationPreparationResponse {
    this.projects.assertMutable(projectId);
    const project = this.projects.get(projectId);
    const documents = this.documents(projectId);
    const focus = documents.filter((document) => document.role === 'focus_regulation');
    if (focus.length === 0) {
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'awaiting_documents',
        inputHash: this.hash({ projectId, focus: [], options }),
        options,
        warnings: [],
        blockers: [{
          code: 'FOCUS_REGULATION_REQUIRED',
          message: 'Unggah satu PDF regulasi fokus untuk memulai simulasi.',
        }],
      }));
    }
    const focusDocument = focus.at(-1)!;
    if (focusDocument.status === 'processing') {
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'awaiting_documents',
        focusDocument,
        inputHash: this.hash({ projectId, focus: focusDocument.sha256, status: focusDocument.status, options }),
        options,
        warnings: [],
        blockers: [],
      }));
    }
    if (focusDocument.status === 'failed') {
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'blocked',
        focusDocument,
        inputHash: this.hash({ projectId, focus: focusDocument.sha256, status: focusDocument.status, options }),
        options,
        warnings: [],
        blockers: [{
          code: 'FOCUS_PARSE_FAILED',
          message: 'Regulasi fokus tidak dapat diparsing. Periksa file PDF atau gunakan PDF dengan text layer.',
        }],
      }));
    }

    const candidates = this.candidates(projectId);
    const focusCandidates = candidates.filter(
      (candidate) => candidate.sourceAnchor.documentId === focusDocument.id,
    );
    const runningCompiler = this.runningCompilerJob(projectId);
    if (focusCandidates.length === 0) {
      if (!runningCompiler && this.completedCompilerJobSince(projectId, focusDocument.importedAt)) {
        return this.store(projectId, this.basePreparation(projectId, {
          status: 'blocked',
          focusDocument,
          inputHash: this.inputHash(projectId, focusDocument, options),
          options,
          warnings: [],
          blockers: [{
            code: 'NO_USABLE_VERIFIED_EVIDENCE',
            message: 'Regulasi fokus berhasil diproses, tetapi belum menghasilkan aturan yang dapat diverifikasi untuk simulasi.',
            detail: 'Periksa hasil ekstraksi pada detail analis atau unggah dokumen dengan teks yang lebih lengkap.',
          }],
        }));
      }
      if (!runningCompiler) this.compiler.queue(projectId, `quick-compiler:${focusDocument.sha256}`);
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'compiling',
        focusDocument,
        inputHash: this.hash({ projectId, focus: focusDocument.sha256, compiler: 'queued', options }),
        options,
        warnings: [],
        blockers: [],
      }));
    }
    if (runningCompiler) {
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'compiling',
        focusDocument,
        inputHash: this.hash({ projectId, focus: focusDocument.sha256, compiler: runningCompiler.id, options }),
        options,
        warnings: [],
        blockers: [],
      }));
    }

    const autoReview = this.approveFocusDeltas(projectId, focusDocument.id);
    const materializedCandidates = this.candidates(projectId).filter(
      (candidate) =>
        candidate.sourceAnchor.documentId === focusDocument.id &&
        candidate.reviewStatus === 'accepted' &&
        candidate.materializedStakeholderId &&
        candidate.materializedObligationId,
    );
    const excludedNonActors = materializedCandidates.filter(
      ({ actorCandidate }) => !isLikelyEntityActorLabel(actorCandidate),
    );
    const reviewedCandidates = materializedCandidates.filter(
      ({ actorCandidate }) => isLikelyEntityActorLabel(actorCandidate),
    );
    const warnings = [...autoReview.warnings];
    if (excludedNonActors.length > 0) {
      warnings.push({
        code: 'NON_ACTOR_CANDIDATE_EXCLUDED',
        message: `${excludedNonActors.length} kandidat non-aktor dikeluarkan dari scope otomatis.`,
        detail: excludedNonActors
          .map(({ actorCandidate }) => actorCandidate)
          .filter((label, index, values) => values.indexOf(label) === index)
          .slice(0, 5)
          .join('; '),
      });
    }
    if (reviewedCandidates.length === 0) {
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'blocked',
        focusDocument,
          inputHash: this.inputHash(projectId, focusDocument, options),
          options,
        warnings,
        blockers: [{
          code: 'NO_VERIFIED_SCOPE',
          message: 'Belum ada aturan fokus terverifikasi yang dapat membentuk scope simulasi reproducible.',
          detail: 'Kandidat dengan evidence kurang atau identitas/aturan ambigu tetap tersedia pada detail analis.',
        }],
      }));
    }

    const evidence = this.compiler.freezeEvidence(projectId, {
      candidateIds: reviewedCandidates.map((candidate) => candidate.id),
    });
    const scope = this.selectScope(projectId, reviewedCandidates, focusDocument);
    if (scope.entities.length === 0 || scope.assignments.length === 0) {
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'blocked',
        focusDocument,
        inputHash: this.inputHash(projectId, focusDocument, options),
        options,
        warnings,
        blockers: [{
          code: 'NO_VERIFIED_SCOPE',
          message: 'Aturan terverifikasi belum menghasilkan entitas dan kewajiban yang dapat disimulasikan.',
        }],
      }));
    }

    const assumptions: string[] = [];
    const events = this.eventsFor(focusDocument, scope, reviewedCandidates, assumptions, options);
    const inputHash = this.inputHash(projectId, focusDocument, options);
    const existing = this.existing(projectId, inputHash);
    if (existing?.status === 'ready') return existing;
    const scenarioId = existing?.scenarioId ?? randomUUID();
    const policyQuestion = project.policyQuestion.trim() || `Apa dampak ${focusDocument.title ?? focusDocument.originalName}?`;
    const scenario = this.scenarios.upsert(projectId, scenarioId, {
      name: `Quick Simulation · ${focusDocument.title ?? focusDocument.originalName}`.slice(0, 500),
      policyObjective: policyQuestion,
      startDate: (focusDocument.publishedAt ?? focusDocument.importedAt).slice(0, 10),
      horizonDays: options.horizonDays,
      selectedDocumentIds: documents
        .filter((document) => document.status === 'ready' || document.status === 'needs_review')
        .map((document) => document.id),
      stakeholderIds: scope.entities.map((entity) => entity.stakeholderId),
      obligationIds: scope.obligations.map((obligation) => obligation.id),
      assignmentIds: scope.assignments.map((assignment) => assignment.id),
      parameters: this.parametersFor(options, assumptions),
      events,
      ruleSetVersion: '1.0.0',
      randomSeed: this.seed(inputHash),
      runCount: options.runCount,
      author: 'quick-simulation-orchestrator',
    });
    const validation = this.scenarios.validateById(scenario.id);
    if (!validation.valid) {
      return this.store(projectId, this.basePreparation(projectId, {
        status: 'blocked',
        focusDocument,
        inputHash,
        options,
        scope: scope.entities,
        obligations: scope.obligations.map(({ id, name, deadline }) => ({ id, label: name, deadline })),
        warnings,
        assumptions,
        evidenceCoverage: this.coverage(reviewedCandidates),
        evidenceSnapshotVersion: evidence.version,
        policyDeltaIds: autoReview.policyDeltaIds,
        blockers: validation.errors.map((error) => ({ code: error.code, message: error.message })),
      }));
    }
    // A Quick run is always bound to a frozen scenario. This keeps the automatic
    // path subject to the same reproducibility invariant as the analyst flow.
    const frozenScenario = this.scenarios.freeze(scenario.id);
    const preparation = this.basePreparation(projectId, {
      status: 'ready',
      focusDocument,
      inputHash,
      options,
      scope: scope.entities,
      obligations: scope.obligations.map(({ id, name, deadline }) => ({ id, label: name, deadline })),
      coordinationSignals: scope.coordinationSignals,
      assumptions,
      evidenceCoverage: this.coverage(reviewedCandidates),
      warnings,
      blockers: [],
      scenarioId: frozenScenario.id,
      evidenceSnapshotVersion: evidence.version,
      policyDeltaIds: autoReview.policyDeltaIds,
    });
    const stored = this.store(projectId, preparation);
    this.audit.append(projectId, {
      action: 'quick_simulation.prepared',
      objectType: 'quick_simulation_preparation',
      objectId: stored.id,
      after: stored,
      details: {
        verifiedCandidateCount: reviewedCandidates.length,
        selectedEntityCount: scope.entities.length,
        assignmentCount: scope.assignments.length,
        eventCount: events.length,
        runCount: options.runCount,
        horizonDays: options.horizonDays,
        profile: options.profile,
      },
    });
    return stored;
  }

  run(
    projectId: string,
    preparationId: string,
    idempotencyKey?: string,
  ): SimulationBatchResponse {
    const preparation = this.readyPreparation(projectId, preparationId);
    if (!preparation.scenarioId) {
      throw new UnprocessableEntityException({
        code: 'QUICK_PREPARATION_NOT_READY',
        message: 'Siapkan simulasi sebelum menjalankannya.',
      });
    }
    return this.simulations.start(
      preparation.scenarioId,
      { runCount: preparation.options.runCount },
      idempotencyKey ?? `quick-run:${preparation.id}`,
    );
  }

  private approveFocusDeltas(projectId: string, documentId: string): {
    warnings: QuickPreparationIssue[];
    policyDeltaIds: string[];
  } {
    const deltas = this.graph.listPolicyDeltas(projectId).filter(
      (delta) => delta.documentId === documentId,
    );
    const warnings: QuickPreparationIssue[] = [];
    const policyDeltaIds: string[] = [];
    for (const delta of deltas) {
      if (delta.reviewStatus === 'rejected') continue;
      const result = this.graph.approvePolicyDeltaForQuick(projectId, delta.id);
      policyDeltaIds.push(result.delta.id);
      for (const excluded of result.excluded) {
        warnings.push({
          code:
            excluded.code === 'conflict'
              ? 'AMBIGUOUS_RULE_OR_IDENTITY_EXCLUDED'
              : 'UNVERIFIED_CANDIDATE_EXCLUDED',
          message:
            excluded.code === 'conflict'
              ? 'Satu kandidat memiliki identitas atau aturan ambigu dan tidak dimasukkan ke simulasi otomatis.'
              : 'Satu kandidat belum memiliki evidence cukup dan tidak dimasukkan ke simulasi otomatis.',
          detail: excluded.message,
        });
      }
    }
    return { warnings: uniqueIssues(warnings), policyDeltaIds: policyDeltaIds.sort() };
  }

  private selectScope(
    projectId: string,
    candidates: CompilerCandidate[],
    focusDocument: DocumentRecord,
  ): {
    entities: QuickSimulationScopeEntity[];
    obligations: Array<{ id: string; name: string; deadline: string | null }>;
    assignments: StakeholderObligation[];
    coordinationSignals: string[];
  } {
    const database = this.databases.get(projectId);
    const stakeholders = readJsonRows<Stakeholder>(
      database,
      'SELECT data_json FROM stakeholders WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
    const obligations = readJsonRows<{ id: string; name: string; deadline: string | null }>(
      database,
      'SELECT data_json FROM obligations WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
    const assignments = readJsonRows<StakeholderObligation>(
      database,
      'SELECT data_json FROM stakeholder_obligations WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
    const directIds = new Set(candidates.map((candidate) => candidate.materializedStakeholderId!));
    const obligationIds = new Set(candidates.map((candidate) => candidate.materializedObligationId!));
    const selected = new Map<string, { stakeholder: Stakeholder; reasons: Set<QuickScopeReason> }>();
    for (const stakeholder of stakeholders) {
      if (!directIds.has(stakeholder.id)) continue;
      selected.set(stakeholder.id, { stakeholder, reasons: new Set(['direct_subject']) });
    }

    const composition = this.graph.compose(projectId);
    const graphEntities = composition.nodes.filter((node) => node.kind === 'entity');
    const graphById = new Map(graphEntities.map((node) => [node.id, node]));
    const focusText = this.focusText(projectId, focusDocument.id, candidates);
    const mentioned = graphEntities.filter((node) => mentionsEntity(focusText, node.label));
    const selectedGraphIds = new Set(mentioned.map((node) => node.id));
    for (const node of mentioned) {
      const isDirectActor = candidates.some((candidate) => sameEntity(candidate.actorCandidate, node.label));
      const isReportingRecipient = candidates.some(
        (candidate) =>
          !sameEntity(candidate.actorCandidate, node.label) &&
          mentionsEntity(`${candidate.action} ${candidate.object ?? ''} ${candidate.sourceAnchor.excerpt}`.toLocaleLowerCase('id-ID'), node.label),
      );
      const reason: QuickScopeReason =
        isReportingRecipient
          ? 'reporting_recipient'
          : isDirectActor
            ? 'direct_subject'
          : node.data.entityType === 'regulator'
            ? 'supervisory_authority'
            : 'sector_dependency';
      const stakeholder = this.ensureBaselineProjection(projectId, node.id, node.label, node.data, stakeholders);
      this.addScope(selected, stakeholder, reason);
    }
    // A focus regulation may name a reporting authority that is not present in
    // an older/smaller baseline projection. It is still a verified recipient
    // from the focus passage, so model it as a local scope projection rather
    // than silently widening the baseline graph.
    for (const [label] of Object.entries(AUTHORITY_ALIASES)) {
      if (!mentionsEntity(focusText, label) || graphEntities.some((node) => sameEntity(node.label, label))) continue;
      const stakeholder = this.ensureFocusNamedProjection(projectId, label, candidates, stakeholders);
      this.addScope(selected, stakeholder, 'reporting_recipient');
    }
    for (const edge of composition.edges) {
      if (!RELATED_EDGE_TYPES.has(edge.type)) continue;
      const sourceSelected = selectedGraphIds.has(edge.sourceNodeId);
      const targetSelected = selectedGraphIds.has(edge.targetNodeId);
      if (!sourceSelected && !targetSelected) continue;
      const neighbourId = sourceSelected ? edge.targetNodeId : edge.sourceNodeId;
      const neighbour = graphById.get(neighbourId);
      if (!neighbour) continue;
      selectedGraphIds.add(neighbour.id);
      const stakeholder = this.ensureBaselineProjection(
        projectId,
        neighbour.id,
        neighbour.label,
        neighbour.data,
        stakeholders,
      );
      this.addScope(selected, stakeholder, 'baseline_relation');
    }

    const selectedEntities = [...selected.values()];
    const entityIds = new Set(selectedEntities.map(({ stakeholder }) => stakeholder.id));
    this.ensureQuickRelationships(projectId, composition, selectedGraphIds, stakeholders);
    this.ensureFocusReportingRelationships(projectId, candidates, selectedEntities);
    const directAssignments = assignments.filter(
      (assignment) =>
        entityIds.has(assignment.stakeholderId) && obligationIds.has(assignment.obligationId),
    );
    const selectedObligations = obligations.filter((obligation) => obligationIds.has(obligation.id));
    const coordinationSignals = composition.edges
      .filter(
        (edge) =>
          selectedGraphIds.has(edge.sourceNodeId) &&
          selectedGraphIds.has(edge.targetNodeId) &&
          RELATED_EDGE_TYPES.has(edge.type),
      )
      .map((edge) => `${edge.type.replaceAll('_', ' ')}: ${graphById.get(edge.sourceNodeId)?.label ?? edge.sourceNodeId} → ${graphById.get(edge.targetNodeId)?.label ?? edge.targetNodeId}`)
      .slice(0, 8);
    return {
      entities: selectedEntities
        .map(({ stakeholder, reasons }) => ({
          stakeholderId: stakeholder.id,
          name: stakeholder.name,
          type: stakeholder.type,
          reasons: [...reasons].sort(),
          confidence: stakeholder.provenance.confidence ?? 0.75,
        }))
        .sort((left, right) => left.name.localeCompare(right.name, 'id-ID')),
      obligations: selectedObligations,
      assignments: directAssignments,
      coordinationSignals,
    };
  }

  private ensureBaselineProjection(
    projectId: string,
    graphId: string,
    label: string,
    data: Record<string, unknown>,
    initial: Stakeholder[],
  ): Stakeholder {
    const database = this.databases.get(projectId);
    const existing = initial.find((stakeholder) => sameEntity(stakeholder.name, label));
    if (existing) return existing;
    const now = new Date().toISOString();
    const stakeholder: Stakeholder = {
      id: randomUUID(),
      projectId,
      name: label,
      aliases: [graphId],
      type: typeof data.entityType === 'string' ? data.entityType : 'regulated_entity',
      sector: null,
      jurisdiction: 'Indonesia',
      roles: typeof data.entityType === 'string' && data.entityType === 'regulator'
        ? ['regulator']
        : ['regulated_entity'],
      attributes: [],
      provenance: {
        kind: 'derived',
        evidenceIds: [],
        confidence: 0.9,
        note: `Quick Simulation projection from immutable baseline entity ${graphId}.`,
      },
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    try {
      database
        .prepare(
          `INSERT INTO stakeholders(id, project_id, normalized_name, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(stakeholder.id, projectId, normalize(stakeholder.name), json(stakeholder), now, now);
      initial.push(stakeholder);
      this.audit.append(projectId, {
        action: 'quick_simulation.baseline_entity_projected',
        objectType: 'stakeholder',
        objectId: stakeholder.id,
        after: stakeholder,
        details: { graphId },
      });
      return stakeholder;
    } catch {
      const recovered = readJsonRows<Stakeholder>(
        database,
        'SELECT data_json FROM stakeholders WHERE project_id = ? ORDER BY created_at, id',
        projectId,
      ).find((entry) => sameEntity(entry.name, label));
      if (recovered) return recovered;
      throw new ConflictException({
        code: 'QUICK_SCOPE_PROJECTION_FAILED',
        message: `Entity baseline ${label} tidak dapat diproyeksikan ke scope simulasi.`,
      });
    }
  }

  private ensureFocusNamedProjection(
    projectId: string,
    label: string,
    candidates: CompilerCandidate[],
    initial: Stakeholder[],
  ): Stakeholder {
    const existing = initial.find((stakeholder) => sameEntity(stakeholder.name, label));
    if (existing) return existing;
    const database = this.databases.get(projectId);
    const now = new Date().toISOString();
    const evidenceIds = candidates
      .filter((candidate) => mentionsEntity(`${candidate.action} ${candidate.object ?? ''} ${candidate.sourceAnchor.excerpt}`.toLocaleLowerCase('id-ID'), label))
      .map((candidate) => candidate.passageId);
    const stakeholder: Stakeholder = {
      id: randomUUID(),
      projectId,
      name: label,
      aliases: AUTHORITY_ALIASES[label] ?? [],
      type: 'regulator',
      sector: 'keuangan',
      jurisdiction: 'Indonesia',
      roles: ['regulator'],
      attributes: [],
      provenance: {
        kind: 'derived',
        evidenceIds,
        confidence: 0.8,
        note: 'Quick Simulation reporting-recipient projection from verified focus evidence.',
      },
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    database
      .prepare(
        `INSERT INTO stakeholders(id, project_id, normalized_name, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(stakeholder.id, projectId, normalize(stakeholder.name), json(stakeholder), now, now);
    initial.push(stakeholder);
    this.audit.append(projectId, {
      action: 'quick_simulation.reporting_recipient_projected',
      objectType: 'stakeholder',
      objectId: stakeholder.id,
      after: stakeholder,
      details: { label, evidenceCount: evidenceIds.length },
    });
    return stakeholder;
  }

  private ensureQuickRelationships(
    projectId: string,
    composition: ReturnType<GraphCompositionService['compose']>,
    selectedGraphIds: Set<string>,
    stakeholders: Stakeholder[],
  ): void {
    const database = this.databases.get(projectId);
    const byGraphId = new Map<string, Stakeholder>();
    for (const node of composition.nodes.filter((node) => node.kind === 'entity')) {
      const stakeholder = stakeholders.find((entry) => sameEntity(entry.name, node.label));
      if (stakeholder) byGraphId.set(node.id, stakeholder);
    }
    const existing = readJsonRows<Relationship>(
      database,
      'SELECT data_json FROM relationships WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
    for (const edge of composition.edges) {
      const type = RELATIONSHIP_TYPE_MAP[edge.type];
      if (!type || !selectedGraphIds.has(edge.sourceNodeId) || !selectedGraphIds.has(edge.targetNodeId)) continue;
      const source = byGraphId.get(edge.sourceNodeId);
      const target = byGraphId.get(edge.targetNodeId);
      if (!source || !target || source.id === target.id) continue;
      if (existing.some((relation) => relation.sourceStakeholderId === source.id && relation.targetStakeholderId === target.id && relation.type === type)) continue;
      const now = new Date().toISOString();
      const relationship: Relationship = {
        id: randomUUID(),
        projectId,
        sourceStakeholderId: source.id,
        targetStakeholderId: target.id,
        type,
        strength: { type: 'fixed', value: 0.7 },
        bidirectional: false,
        provenance: {
          kind: 'derived',
          evidenceIds: [],
          confidence: 0.85,
          note: `Quick Simulation relation projected from immutable baseline edge ${edge.id}.`,
        },
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      database
        .prepare(
          `INSERT INTO relationships(
            id, project_id, source_stakeholder_id, target_stakeholder_id, type, data_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          relationship.id,
          projectId,
          relationship.sourceStakeholderId,
          relationship.targetStakeholderId,
          relationship.type,
          json(relationship),
          now,
          now,
        );
      existing.push(relationship);
      this.audit.append(projectId, {
        action: 'quick_simulation.baseline_relation_projected',
        objectType: 'relationship',
        objectId: relationship.id,
        after: relationship,
        details: { graphEdgeId: edge.id },
      });
    }
  }

  /**
   * Keep a directly evidenced reporting path visible on the entity map even
   * when the immutable baseline has no matching edge for a named recipient.
   */
  private ensureFocusReportingRelationships(
    projectId: string,
    candidates: CompilerCandidate[],
    selected: Array<{ stakeholder: Stakeholder; reasons: Set<QuickScopeReason> }>,
  ): void {
    const recipients = selected.filter(({ reasons }) => reasons.has('reporting_recipient'));
    if (recipients.length === 0) return;
    const database = this.databases.get(projectId);
    const existing = readJsonRows<Relationship>(
      database,
      'SELECT data_json FROM relationships WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
    for (const candidate of candidates) {
      if (!/lapor|report/iu.test(`${candidate.action} ${candidate.object ?? ''} ${candidate.sourceAnchor.excerpt}`)) continue;
      const source = selected.find(({ stakeholder }) => stakeholder.id === candidate.materializedStakeholderId)?.stakeholder;
      if (!source) continue;
      for (const { stakeholder: target } of recipients) {
        if (source.id === target.id) continue;
        const candidateText = `${candidate.actorCandidate} ${candidate.action} ${candidate.object ?? ''} ${candidate.sourceAnchor.excerpt}`;
        if (!mentionsEntity(candidateText.toLocaleLowerCase('id-ID'), target.name)) continue;
        if (existing.some((relation) =>
          relation.sourceStakeholderId === source.id &&
          relation.targetStakeholderId === target.id &&
          relation.type === 'reports_to',
        )) continue;
        const now = new Date().toISOString();
        const relationship: Relationship = {
          id: randomUUID(),
          projectId,
          sourceStakeholderId: source.id,
          targetStakeholderId: target.id,
          type: 'reports_to',
          strength: { type: 'fixed', value: 0.8 },
          bidirectional: false,
          provenance: {
            kind: 'derived',
            evidenceIds: [candidate.passageId],
            confidence: candidate.extractionConfidence,
            note: 'Quick Simulation reporting relation derived from verified focus evidence.',
          },
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        database
          .prepare(
            `INSERT INTO relationships(
              id, project_id, source_stakeholder_id, target_stakeholder_id, type, data_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            relationship.id,
            projectId,
            relationship.sourceStakeholderId,
            relationship.targetStakeholderId,
            relationship.type,
            json(relationship),
            now,
            now,
          );
        existing.push(relationship);
        this.audit.append(projectId, {
          action: 'quick_simulation.focus_reporting_relation_projected',
          objectType: 'relationship',
          objectId: relationship.id,
          after: relationship,
          details: { candidateId: candidate.id, source: source.name, target: target.name },
        });
      }
    }
  }

  private addScope(
    selected: Map<string, { stakeholder: Stakeholder; reasons: Set<QuickScopeReason> }>,
    stakeholder: Stakeholder,
    reason: QuickScopeReason,
  ): void {
    const current = selected.get(stakeholder.id);
    if (current) {
      current.reasons.add(reason);
      return;
    }
    selected.set(stakeholder.id, { stakeholder, reasons: new Set([reason]) });
  }

  private eventsFor(
    focus: DocumentRecord,
    scope: ReturnType<QuickSimulationService['selectScope']>,
    candidates: CompilerCandidate[],
    assumptions: string[],
    options: QuickSimulationOptions,
  ): ScenarioEvent[] {
    const stakeholderIds = scope.entities.map((entry) => entry.stakeholderId);
    const obligationIds = scope.obligations.map((entry) => entry.id);
    const evidenceIds = candidates.map((candidate) => candidate.passageId);
    const provenance = { kind: 'derived' as const, evidenceIds, confidence: 0.8 };
    const events: ScenarioEvent[] = [{
      id: randomUUID(),
      atDay: 0,
      type: 'regulation_published',
      sourceStakeholderId: null,
      targetStakeholderIds: stakeholderIds,
      targetObligationIds: obligationIds,
      severity: profileEventSeverity(options.profile, 0.45),
      payload: { source: 'focus_regulation' },
      provenance,
      parentEventId: null,
      hop: 0,
    }];
    const effectiveDay = focus.effectiveAt
      ? Math.max(1, daysBetween(focus.publishedAt ?? focus.importedAt, focus.effectiveAt))
      : 1;
    if (!focus.effectiveAt) assumptions.push('Tanggal berlaku tidak ditemukan; model memakai hari ke-1 setelah publikasi sebagai asumsi eksplisit.');
    events.push({
      id: randomUUID(),
      atDay: effectiveDay,
      type: 'effective_date_reached',
      sourceStakeholderId: null,
      targetStakeholderIds: stakeholderIds,
      targetObligationIds: obligationIds,
      severity: profileEventSeverity(options.profile, 0.75),
      payload: { assumed: !focus.effectiveAt, effectiveDate: focus.effectiveAt ?? null },
      provenance,
      parentEventId: null,
      hop: 0,
    });
    for (const obligation of scope.obligations) {
      const candidate = candidates.find((entry) => entry.materializedObligationId === obligation.id);
      const deadlineDays = parseDeadlineDays(obligation.deadline ?? candidate?.deadline ?? null);
      if (!deadlineDays) continue;
      events.push({
        id: randomUUID(),
        atDay: Math.min(options.horizonDays, Math.max(effectiveDay + 1, effectiveDay + deadlineDays - 1)),
        type: 'deadline_approaching',
        sourceStakeholderId: null,
        targetStakeholderIds: stakeholderIds,
        targetObligationIds: [obligation.id],
        severity: profileEventSeverity(options.profile, 0.7),
        payload: { deadline: obligation.deadline ?? candidate?.deadline ?? 'unknown' },
        provenance: {
          kind: 'derived',
          evidenceIds: candidate ? [candidate.passageId] : evidenceIds,
          confidence: candidate?.extractionConfidence ?? 0.7,
        },
        parentEventId: null,
        hop: 0,
      });
    }
    return events.sort((left, right) => left.atDay - right.atDay || left.id.localeCompare(right.id));
  }

  private parametersFor(
    options: QuickSimulationOptions,
    assumptions: string[],
  ): ScenarioParameter[] {
    const values = profileParameterDistributions(options.profile);
    if (options.profile !== 'balanced') {
      assumptions.push(`Profil skenario “${profileLabel(options.profile)}” diterapkan secara eksplisit pada tekanan waktu, intensitas pengawasan, dan kejelasan panduan.`);
    }
    if (options.profile === 'edge_case_coverage') {
      assumptions.push('Mode cakupan tinggi memperlebar distribusi parameter dan menjalankan sensitivity boundary; hasil tetap tidak menjamin seluruh edge case dunia nyata tercakup.');
    }
    return (Object.entries(values) as Array<[keyof typeof values, Distribution]>).map(([key, distribution]) => ({
      key,
      distribution,
      provenance: {
        kind: 'derived',
        evidenceIds: [],
        confidence: 0.7,
        note: `Quick Simulation profile ${options.profile}; nilai dapat diperiksa pada snapshot skenario.`,
      },
    }));
  }

  private coverage(candidates: CompilerCandidate[]) {
    const confidence = candidates.length === 0
      ? 0
      : candidates.reduce((sum, candidate) => sum + candidate.extractionConfidence, 0) / candidates.length;
    return {
      acceptedCandidateCount: candidates.length,
      confidence,
      summary: `${candidates.length} aturan fokus terverifikasi dengan confidence rata-rata ${Math.round(confidence * 100)}%.`,
    };
  }

  private focusText(projectId: string, documentId: string, candidates: CompilerCandidate[]): string {
    const passages = this.databases.get(projectId).prepare(
      'SELECT text FROM passages WHERE project_id = ? AND document_id = ? ORDER BY ordinal',
    ).all(projectId, documentId) as unknown as Array<{ text: string }>;
    return [
      ...passages.map(({ text }) => text),
      ...candidates.map((candidate) => `${candidate.actorCandidate} ${candidate.action} ${candidate.object ?? ''} ${candidate.sourceAnchor.excerpt}`),
    ].join('\n').toLocaleLowerCase('id-ID');
  }

  private documents(projectId: string): DocumentRecord[] {
    return readJsonRows<DocumentRecord>(
      this.databases.get(projectId),
      'SELECT data_json FROM documents WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
  }

  private candidates(projectId: string): CompilerCandidate[] {
    return readJsonRows<CompilerCandidate>(
      this.databases.get(projectId),
      'SELECT data_json FROM compiler_candidates WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
  }

  private runningCompilerJob(projectId: string): { id: string } | null {
    const job = this.databases.get(projectId).prepare(
      `SELECT id FROM jobs WHERE project_id = ? AND type = 'compiler' AND status IN ('queued', 'running')
       ORDER BY created_at DESC LIMIT 1`,
    ).get(projectId) as { id: string } | undefined;
    return job ?? null;
  }

  private completedCompilerJobSince(projectId: string, since: string): boolean {
    // Job lifecycle timestamps are part of the immutable job payload rather
    // than denormalized SQL columns. Reading the payload keeps this compatible
    // with the existing SQLite schema.
    return readJsonRows<{ type: string; status: string; completedAt: string | null }>(
      this.databases.get(projectId),
      "SELECT data_json FROM jobs WHERE project_id = ? AND type = 'compiler' AND status = 'completed'",
      projectId,
    ).some((job) => Boolean(job.completedAt && job.completedAt >= since));
  }

  private inputHash(projectId: string, focus: DocumentRecord, options: QuickSimulationOptions): string {
    return this.hash({
      orchestratorVersion: 'quick-simulation/2.0',
      projectId,
      focus: focus.sha256,
      documents: this.documents(projectId).map((document) => [document.id, document.sha256, document.role, document.status]),
      candidates: this.candidates(projectId)
        .filter((candidate) => candidate.sourceAnchor.documentId === focus.id)
        .map((candidate) => [candidate.id, candidate.reviewStatus, candidate.materializedStakeholderId, candidate.materializedObligationId]),
      baseline: this.projects.get(projectId).baselineBinding,
      options,
    });
  }

  private basePreparation(
    projectId: string,
    patch: Partial<QuickSimulationPreparation> & {
      status: QuickSimulationPreparation['status'];
      inputHash: string;
      focusDocument?: DocumentRecord;
    },
  ): QuickSimulationPreparation {
    const now = new Date().toISOString();
    return {
      id: randomUUID(),
      projectId,
      status: patch.status,
      focusDocumentId: patch.focusDocument?.id ?? patch.focusDocumentId ?? null,
      focusDocumentTitle: patch.focusDocument?.title ?? patch.focusDocument?.originalName ?? patch.focusDocumentTitle ?? null,
      policyQuestion: patch.policyQuestion ?? this.projects.get(projectId).policyQuestion,
      options: patch.options ?? DEFAULT_QUICK_OPTIONS,
      scope: patch.scope ?? [],
      obligations: patch.obligations ?? [],
      coordinationSignals: patch.coordinationSignals ?? [],
      assumptions: patch.assumptions ?? [],
      evidenceCoverage: patch.evidenceCoverage ?? { acceptedCandidateCount: 0, confidence: 0, summary: 'Evidence belum siap.' },
      warnings: patch.warnings ?? [],
      blockers: patch.blockers ?? [],
      scenarioId: patch.scenarioId ?? null,
      evidenceSnapshotVersion: patch.evidenceSnapshotVersion ?? null,
      policyDeltaIds: patch.policyDeltaIds ?? [],
      inputHash: patch.inputHash,
      createdAt: now,
      updatedAt: now,
    };
  }

  private store(projectId: string, preparation: QuickSimulationPreparation): QuickSimulationPreparation {
    const database = this.databases.get(projectId);
    const existing = this.existing(projectId, preparation.inputHash);
    if (existing?.status === 'ready') return existing;
    const value: QuickSimulationPreparation = existing
      ? { ...preparation, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date().toISOString() }
      : preparation;
    if (existing) {
      database
        .prepare('UPDATE quick_simulation_preparations SET status = ?, data_json = ?, updated_at = ? WHERE id = ?')
        .run(value.status, json(value), value.updatedAt, value.id);
    } else {
      database
        .prepare(
          `INSERT INTO quick_simulation_preparations(
            id, project_id, input_hash, status, data_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(value.id, projectId, value.inputHash, value.status, json(value), value.createdAt, value.updatedAt);
    }
    return value;
  }

  private existing(projectId: string, inputHash: string): QuickSimulationPreparation | null {
    return readJsonRow<QuickSimulationPreparation>(
      this.databases.get(projectId),
      'SELECT data_json FROM quick_simulation_preparations WHERE project_id = ? AND input_hash = ?',
      projectId,
      inputHash,
    );
  }

  private readyPreparation(projectId: string, preparationId: string): QuickSimulationPreparation {
    const preparation = readJsonRow<QuickSimulationPreparation>(
      this.databases.get(projectId),
      `SELECT data_json FROM quick_simulation_preparations
       WHERE project_id = ? AND id = ? AND status = 'ready' LIMIT 1`,
      projectId,
      preparationId,
    );
    if (!preparation) {
      throw new UnprocessableEntityException({
        code: 'QUICK_PREPARATION_NOT_READY',
        message: 'Persiapan Quick Simulation belum selesai.',
      });
    }
    // Prepared snapshots created before scenario controls existed remain
    // runnable with the historical Quick defaults.
    return { ...preparation, options: preparation.options ?? DEFAULT_QUICK_OPTIONS };
  }

  private hash(value: unknown): string {
    return createHash('sha256').update(json(value)).digest('hex');
  }

  private seed(inputHash: string): number {
    return Number.parseInt(inputHash.slice(0, 8), 16) % 2_147_483_647;
  }
}

function normalize(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('id-ID')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function sameEntity(left: string, right: string): boolean {
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  if (normalizedLeft === normalizedRight) return true;
  return (AUTHORITY_ALIASES[right] ?? []).some((alias) => normalizedLeft === normalize(alias)) ||
    (AUTHORITY_ALIASES[left] ?? []).some((alias) => normalizedRight === normalize(alias));
}

function mentionsEntity(text: string, label: string): boolean {
  const name = normalize(label);
  if (name.length > 3 && text.includes(name)) return true;
  return (AUTHORITY_ALIASES[label] ?? []).some((alias) => text.includes(normalize(alias)));
}

function profileParameterDistributions(profile: QuickSimulationOptions['profile']): {
  timeline_pressure: Distribution;
  enforcement_intensity: Distribution;
  guidance_clarity: Distribution;
} {
  if (profile === 'edge_case_coverage') {
    return {
      timeline_pressure: { type: 'triangular', min: 0.05, mode: 0.65, max: 1 },
      enforcement_intensity: { type: 'uniform', min: 0.05, max: 1 },
      guidance_clarity: { type: 'triangular', min: 0.05, mode: 0.5, max: 1 },
    };
  }
  if (profile === 'deadline_pressure') {
    return {
      timeline_pressure: { type: 'fixed', value: 0.72 },
      enforcement_intensity: { type: 'fixed', value: 0.68 },
      guidance_clarity: { type: 'fixed', value: 0.56 },
    };
  }
  if (profile === 'implementation_stress') {
    return {
      timeline_pressure: { type: 'fixed', value: 0.82 },
      enforcement_intensity: { type: 'fixed', value: 0.6 },
      guidance_clarity: { type: 'fixed', value: 0.42 },
    };
  }
  return {
    timeline_pressure: { type: 'fixed', value: 0.5 },
    enforcement_intensity: { type: 'fixed', value: 0.5 },
    guidance_clarity: { type: 'fixed', value: 0.65 },
  };
}

function profileEventSeverity(
  profile: QuickSimulationOptions['profile'],
  value: number,
): Distribution {
  if (profile === 'edge_case_coverage') {
    return {
      type: 'triangular',
      min: Math.max(0.05, value - 0.4),
      mode: Math.min(1, value),
      max: 1,
    };
  }
  if (profile === 'deadline_pressure') return { type: 'fixed', value: Math.min(1, value + 0.1) };
  if (profile === 'implementation_stress') return { type: 'fixed', value: Math.min(1, value + 0.15) };
  return { type: 'fixed', value };
}

function profileLabel(profile: QuickSimulationOptions['profile']): string {
  if (profile === 'deadline_pressure') return 'Tekanan tenggat';
  if (profile === 'implementation_stress') return 'Kesiapan implementasi rendah';
  if (profile === 'edge_case_coverage') return 'Cakupan edge case tinggi';
  return 'Standar';
}

function daysBetween(start: string, end: string): number {
  const startMs = Date.parse(start.slice(0, 10));
  const endMs = Date.parse(end.slice(0, 10));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 1;
  return Math.max(1, Math.round((endMs - startMs) / 86_400_000));
}

function parseDeadlineDays(deadline: string | null): number | null {
  if (!deadline) return null;
  const match = /(?:paling\s+lambat|dalam\s+waktu)?\s*(\d+)\s*(jam|hari|minggu|bulan)/iu.exec(deadline);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2]?.toLocaleLowerCase('id-ID');
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (unit === 'jam') return Math.max(1, Math.ceil(amount / 24));
  if (unit === 'minggu') return amount * 7;
  if (unit === 'bulan') return amount * 30;
  return amount;
}

function uniqueIssues(issues: QuickPreparationIssue[]): QuickPreparationIssue[] {
  return [...new Map(issues.map((issue) => [`${issue.code}:${issue.detail ?? issue.message}`, issue])).values()];
}
