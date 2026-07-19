import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { CompilerService } from '../compiler/compiler.service';
import type {
  BaselineBinding,
  CompilerCandidate,
  ComposedGraphEdge,
  ComposedGraphNode,
  DocumentRecord,
  FocusRegulation,
  GraphChangeKind,
  GraphChangeOperation,
  GraphChangeSet,
  GraphOrigin,
  GraphReviewStatus,
  GraphSourceProvenance,
  Obligation,
  PolicyDelta,
  ProjectGraphComposition,
  ProjectGraphOverlay,
  Relationship,
  Stakeholder,
  StakeholderObligation,
} from '../domain/model';
import type { reviewGraphProposalSchema } from '../domain/schemas';
import { AuditService } from '../persistence/audit.service';
import { ContextPackRegistryService } from '../persistence/context-pack-registry.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { json, readJsonRow, readJsonRows, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';

type ReviewInput = z.infer<typeof reviewGraphProposalSchema>;

export interface GraphCompositionScope {
  /** Undefined composes every approved delta for the project Graph view. */
  approvedPolicyDeltaIds?: readonly string[];
  /** Domain overlay filters used by a frozen scenario snapshot. */
  stakeholderIds?: readonly string[];
  obligationIds?: readonly string[];
  assignmentIds?: readonly string[];
}

@Injectable()
export class GraphCompositionService {
  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly contextPacks: ContextPackRegistryService,
    private readonly compiler: CompilerService,
    private readonly audit: AuditService,
  ) {}

  listChangeSets(projectId: string): GraphChangeSet[] {
    this.ensureProposals(projectId);
    return readJsonRows<GraphChangeSet>(
      this.databases.get(projectId),
      'SELECT data_json FROM graph_change_sets WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
  }

  listFocusRegulations(projectId: string): FocusRegulation[] {
    this.ensureProposals(projectId);
    return readJsonRows<FocusRegulation>(
      this.databases.get(projectId),
      'SELECT data_json FROM focus_regulations WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
  }

  listPolicyDeltas(projectId: string): PolicyDelta[] {
    this.ensureProposals(projectId);
    return readJsonRows<PolicyDelta>(
      this.databases.get(projectId),
      'SELECT data_json FROM policy_deltas WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
  }

  reviewChangeSet(projectId: string, changeSetId: string, input: ReviewInput): GraphChangeSet {
    this.projects.assertMutable(projectId);
    this.ensureProposals(projectId);
    const database = this.databases.get(projectId);
    return transaction(database, () => {
      const current = this.find<GraphChangeSet>('graph_change_sets', projectId, changeSetId);
      this.assertPending(current.reviewStatus);
      const candidates = this.reviewCandidates(projectId, current.candidateIds, input);
      const reviewedAt = new Date().toISOString();
      const updated: GraphChangeSet = {
        ...current,
        reviewStatus: input.reviewStatus,
        reviewerNote: input.reviewerNote,
        operations:
          input.reviewStatus === 'approved'
            ? this.operationsFor(candidates, 'project_context', 'approved')
            : current.operations,
        reviewedAt,
      };
      database
        .prepare(
          'UPDATE graph_change_sets SET review_status = ?, data_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(updated.reviewStatus, json(updated), reviewedAt, updated.id);
      if (updated.reviewStatus === 'approved') {
        const versionRow = database
          .prepare(
            'SELECT COALESCE(MAX(version), 0) + 1 AS version FROM project_graph_overlays WHERE project_id = ?',
          )
          .get(projectId) as { version: number };
        const overlay: ProjectGraphOverlay = {
          id: randomUUID(),
          projectId,
          changeSetId: updated.id,
          version: Number(versionRow.version),
          operations: structuredClone(updated.operations),
          approvedAt: reviewedAt,
        };
        database
          .prepare(
            `INSERT INTO project_graph_overlays(
               id, project_id, change_set_id, version, data_json, created_at
             ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(overlay.id, projectId, updated.id, overlay.version, json(overlay), reviewedAt);
      }
      this.audit.append(projectId, {
        action: `graph_change_set.${input.reviewStatus}`,
        objectType: 'graph_change_set',
        objectId: changeSetId,
        before: current,
        after: updated,
        details: { operationCount: updated.operations.length },
      });
      return updated;
    });
  }

  reviewPolicyDelta(projectId: string, policyDeltaId: string, input: ReviewInput): PolicyDelta {
    this.projects.assertMutable(projectId);
    this.ensureProposals(projectId);
    const database = this.databases.get(projectId);
    return transaction(database, () => {
      const current = this.find<PolicyDelta>('policy_deltas', projectId, policyDeltaId);
      this.assertPending(current.reviewStatus);
      let excludedUnverifiedCandidateIds = new Set<string>();
      let candidates: CompilerCandidate[];
      if (input.reviewStatus === 'approved') {
        const currentCandidates = current.candidateIds.map((candidateId) =>
          this.findCandidate(projectId, candidateId),
        );
        const candidateOperations = currentCandidates.map((candidate) => ({
          candidate,
          operations: this.policyOperationsFor(projectId, [candidate], 'pending'),
        }));
        this.assertPolicyDeltaConflictsResolved(
          candidateOperations.flatMap(({ operations }) => operations),
        );
        excludedUnverifiedCandidateIds = new Set(
          candidateOperations
            .filter(({ operations }) => operations.some(({ changeStatus }) => changeStatus === 'unverified'))
            .map(({ candidate }) => candidate.id),
        );
        candidates = this.reviewCandidates(
          projectId,
          current.candidateIds,
          input,
          excludedUnverifiedCandidateIds,
        );
      } else {
        candidates = this.reviewCandidates(projectId, current.candidateIds, input);
      }
      const acceptedCandidates = candidates.filter(({ reviewStatus }) => reviewStatus === 'accepted');
      const reviewedAt = new Date().toISOString();
      const updated: PolicyDelta = {
        ...current,
        reviewStatus: input.reviewStatus,
        reviewerNote: input.reviewerNote,
        operations:
          input.reviewStatus === 'approved'
            ? this.policyOperationsFor(projectId, acceptedCandidates, 'approved')
            : current.operations,
        reviewedAt,
      };
      database
        .prepare(
          'UPDATE policy_deltas SET review_status = ?, data_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(updated.reviewStatus, json(updated), reviewedAt, updated.id);
      this.audit.append(projectId, {
        action: `policy_delta.${input.reviewStatus}`,
        objectType: 'policy_delta',
        objectId: policyDeltaId,
        before: current,
        after: updated,
        details: {
          operationCount: updated.operations.length,
          acceptedCandidateCount: acceptedCandidates.length,
          excludedUnverifiedCandidateCount: excludedUnverifiedCandidateIds.size,
        },
      });
      return updated;
    });
  }

  /**
   * Applies the conservative Quick Simulation rule: only candidates whose
   * policy operations are both verified and non-ambiguous are materialized.
   * Ambiguous/unverified candidates remain auditable as rejected extraction
   * candidates and are reported to the caller; they never become graph facts.
   */
  approvePolicyDeltaForQuick(projectId: string, policyDeltaId: string): {
    delta: PolicyDelta;
    excluded: Array<{ candidateId: string; code: 'unverified' | 'conflict'; message: string }>;
  } {
    this.projects.assertMutable(projectId);
    this.ensureProposals(projectId);
    const database = this.databases.get(projectId);
    return transaction(database, () => {
      const current = this.find<PolicyDelta>('policy_deltas', projectId, policyDeltaId);
      if (current.reviewStatus === 'approved') return { delta: current, excluded: [] };
      this.assertPending(current.reviewStatus);
      const candidates = current.candidateIds.map((candidateId) =>
        this.findCandidate(projectId, candidateId),
      );
      const proposed = this.policyOperationsFor(projectId, candidates, 'pending');
      const excluded: Array<{
        candidateId: string;
        code: 'unverified' | 'conflict';
        message: string;
      }> = [];
      for (const candidate of candidates) {
        const operations = proposed.filter((operation) => operation.id.includes(candidate.id));
        const conflict = operations.find((operation) => operation.changeStatus === 'conflict');
        const unverified = operations.find((operation) => operation.changeStatus === 'unverified');
        if (conflict) {
          excluded.push({
            candidateId: candidate.id,
            code: 'conflict',
            message: conflict.diagnostic ?? 'Identitas atau aturan tidak dapat dicocokkan secara unik.',
          });
          continue;
        }
        if (unverified || operations.length === 0) {
          excluded.push({
            candidateId: candidate.id,
            code: 'unverified',
            message:
              unverified?.diagnostic ??
              'Evidence kandidat belum cukup untuk membentuk policy delta otomatis.',
          });
        }
      }
      const excludedIds = new Set(excluded.map(({ candidateId }) => candidateId));
      const reviewed = this.reviewCandidates(
        projectId,
        current.candidateIds,
        {
          reviewStatus: 'approved',
          reviewerNote:
            'Quick Simulation otomatis hanya memasukkan evidence terverifikasi dan tidak ambigu; kandidat lain tersedia untuk review analis.',
        },
        excludedIds,
      );
      const accepted = reviewed.filter((candidate) => candidate.reviewStatus === 'accepted');
      const reviewedAt = new Date().toISOString();
      const updated: PolicyDelta = {
        ...current,
        reviewStatus: 'approved',
        reviewerNote:
          'Disiapkan otomatis untuk Quick Simulation; lihat audit untuk kandidat yang dikecualikan.',
        operations: this.policyOperationsFor(projectId, accepted, 'approved'),
        reviewedAt,
      };
      database
        .prepare(
          'UPDATE policy_deltas SET review_status = ?, data_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(updated.reviewStatus, json(updated), reviewedAt, updated.id);
      this.audit.append(projectId, {
        action: 'policy_delta.quick_auto_scoped',
        objectType: 'policy_delta',
        objectId: updated.id,
        before: current,
        after: updated,
        details: {
          acceptedCandidateCount: accepted.length,
          excludedUnverifiedCandidateCount: excluded.filter(({ code }) => code === 'unverified').length,
          excludedConflictCandidateCount: excluded.filter(({ code }) => code === 'conflict').length,
        },
      });
      return { delta: updated, excluded };
    });
  }

  compose(projectId: string, scope?: GraphCompositionScope): ProjectGraphComposition {
    this.ensureProposals(projectId);
    const project = this.projects.get(projectId);
    const baseline = requiredBaseline(project.baselineBinding);
    const graph = this.contextPacks.getGraph(baseline);
    const nodes = new Map(graph.nodes.map((node) => [node.id, structuredClone(node)]));
    const edges = new Map(graph.edges.map((edge) => [edge.id, structuredClone(edge)]));
    const database = this.databases.get(projectId);
    const overlays = readJsonRows<ProjectGraphOverlay>(
      database,
      'SELECT data_json FROM project_graph_overlays WHERE project_id = ? ORDER BY version, id',
      projectId,
    );
    const allApprovedDeltas = readJsonRows<PolicyDelta>(
      database,
      `SELECT data_json FROM policy_deltas
       WHERE project_id = ? AND review_status = 'approved' ORDER BY updated_at, id`,
      projectId,
    );
    const selectedDeltaIds =
      scope?.approvedPolicyDeltaIds === undefined ? null : new Set(scope.approvedPolicyDeltaIds);
    const deltas = (
      selectedDeltaIds
        ? allApprovedDeltas.filter((entry) => selectedDeltaIds.has(entry.id))
        : allApprovedDeltas
    ).sort((left, right) => left.id.localeCompare(right.id));
    if (selectedDeltaIds) {
      const composedIds = new Set(deltas.map((entry) => entry.id));
      const unavailable = [...selectedDeltaIds].filter((id) => !composedIds.has(id));
      if (unavailable.length > 0) {
        throw new ConflictException({
          code: 'POLICY_DELTA_SCOPE_INVALID',
          message: 'Scope graph memuat policy delta yang tidak tersedia atau belum disetujui.',
          details: { policyDeltaIds: unavailable.sort() },
        });
      }
    }
    for (const operation of [
      ...overlays.flatMap((entry) => entry.operations),
      ...deltas.flatMap((entry) => entry.operations),
    ]) {
      applyOperation(nodes, edges, operation);
    }
    this.appendManualDomainGraph(projectId, nodes, edges, scope);
    const approvedOverlayIds = overlays.map((entry) => entry.id);
    const approvedPolicyDeltaIds = deltas.map((entry) => entry.id);
    const sortedNodes = [...nodes.values()].sort((left, right) => left.id.localeCompare(right.id));
    const sortedEdges = [...edges.values()].sort((left, right) => left.id.localeCompare(right.id));
    const snapshotHash = createHash('sha256')
      .update(
        json({
          baseline,
          approvedOverlayIds,
          approvedPolicyDeltaIds,
          nodes: sortedNodes,
          edges: sortedEdges,
        }),
      )
      .digest('hex');
    const pendingChangeSetCount = countPending(database, 'graph_change_sets', projectId);
    const pendingPolicyDeltaCount = countPending(database, 'policy_deltas', projectId);
    const timestamps = [
      baseline.boundAt,
      ...overlays.map((entry) => entry.approvedAt),
      ...deltas.map((entry) => entry.reviewedAt ?? entry.createdAt),
    ].sort();
    return {
      projectId,
      baseline,
      approvedOverlayIds,
      approvedPolicyDeltaIds,
      nodes: sortedNodes,
      edges: sortedEdges,
      pendingChangeSetCount,
      pendingPolicyDeltaCount,
      snapshotHash,
      composedAt: timestamps.at(-1) ?? baseline.boundAt,
    };
  }

  private ensureProposals(projectId: string): void {
    const project = this.projects.get(projectId);
    const baseline = requiredBaseline(project.baselineBinding);
    const database = this.databases.get(projectId);
    const documents = new Map(
      readJsonRows<DocumentRecord>(
        database,
        'SELECT data_json FROM documents WHERE project_id = ? ORDER BY created_at',
        projectId,
      ).map((document) => [document.id, document]),
    );
    for (const document of documents.values()) {
      if ((document.role ?? 'context') !== 'focus_regulation') continue;
      const existing = readJsonRow<FocusRegulation>(
        database,
        'SELECT data_json FROM focus_regulations WHERE project_id = ? AND document_id = ?',
        projectId,
        document.id,
      );
      if (!existing) {
        const now = new Date().toISOString();
        const focus: FocusRegulation = {
          id: randomUUID(),
          projectId,
          documentId: document.id,
          baseline,
          status:
            document.status === 'failed'
              ? 'failed'
              : document.status === 'ready' || document.status === 'needs_review'
                ? 'ready'
                : 'processing',
          createdAt: now,
          updatedAt: now,
        };
        database
          .prepare(
            `INSERT INTO focus_regulations(
               id, project_id, document_id, status, data_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(focus.id, projectId, document.id, focus.status, json(focus), now, now);
      }
    }

    const consumed = new Set<string>();
    for (const entry of [
      ...readJsonRows<GraphChangeSet>(
        database,
        'SELECT data_json FROM graph_change_sets WHERE project_id = ?',
        projectId,
      ),
      ...readJsonRows<PolicyDelta>(
        database,
        'SELECT data_json FROM policy_deltas WHERE project_id = ?',
        projectId,
      ),
    ]) {
      for (const candidateId of entry.candidateIds) consumed.add(candidateId);
    }
    const pending = readJsonRows<CompilerCandidate>(
      database,
      `SELECT data_json FROM compiler_candidates
       WHERE project_id = ? AND review_status = 'pending' ORDER BY created_at, id`,
      projectId,
    ).filter((candidate) => !consumed.has(candidate.id));
    const byDocument = new Map<string, CompilerCandidate[]>();
    for (const candidate of pending) {
      const list = byDocument.get(candidate.sourceAnchor.documentId) ?? [];
      list.push(candidate);
      byDocument.set(candidate.sourceAnchor.documentId, list);
    }
    for (const [documentId, candidates] of byDocument) {
      const document = documents.get(documentId);
      if (!document) continue;
      const now = new Date().toISOString();
      if ((document.role ?? 'context') === 'focus_regulation') {
        const focus = readJsonRow<FocusRegulation>(
          database,
          'SELECT data_json FROM focus_regulations WHERE project_id = ? AND document_id = ?',
          projectId,
          documentId,
        );
        if (!focus) continue;
        const delta: PolicyDelta = {
          id: randomUUID(),
          projectId,
          focusRegulationId: focus.id,
          documentId,
          baseline,
          candidateIds: candidates.map((candidate) => candidate.id),
          reviewStatus: 'pending',
          reviewerNote: null,
          operations: this.policyOperationsFor(projectId, candidates, 'pending'),
          createdAt: now,
          reviewedAt: null,
        };
        database
          .prepare(
            `INSERT INTO policy_deltas(
               id, project_id, focus_regulation_id, document_id, review_status,
               data_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            delta.id,
            projectId,
            focus.id,
            documentId,
            delta.reviewStatus,
            json(delta),
            now,
            now,
          );
      } else {
        const changeSet: GraphChangeSet = {
          id: randomUUID(),
          projectId,
          documentId,
          baseline,
          candidateIds: candidates.map((candidate) => candidate.id),
          reviewStatus: 'pending',
          reviewerNote: null,
          operations: this.operationsFor(candidates, 'project_context', 'pending'),
          createdAt: now,
          reviewedAt: null,
        };
        database
          .prepare(
            `INSERT INTO graph_change_sets(
               id, project_id, document_id, review_status, data_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            changeSet.id,
            projectId,
            documentId,
            changeSet.reviewStatus,
            json(changeSet),
            now,
            now,
          );
      }
    }
  }

  private reviewCandidates(
    projectId: string,
    candidateIds: string[],
    input: ReviewInput,
    rejectedCandidateIds = new Set<string>(),
  ): CompilerCandidate[] {
    const result: CompilerCandidate[] = [];
    for (const candidateId of candidateIds) {
      const current = this.findCandidate(projectId, candidateId);
      const desired =
        input.reviewStatus === 'approved' && !rejectedCandidateIds.has(candidateId)
          ? 'accepted'
          : 'rejected';
      if (current.reviewStatus === 'pending') {
        result.push(
          this.compiler.review(
            projectId,
            candidateId,
            {
              reviewStatus: desired,
              reviewerNote: input.reviewerNote,
            },
            'graph_proposal',
            'caller',
          ),
        );
      } else if (current.reviewStatus === desired) {
        result.push(current);
      } else {
        throw new ConflictException({
          code: 'PROPOSAL_CANDIDATE_REVIEW_CONFLICT',
          message: 'Status candidate tidak konsisten dengan review proposal.',
        });
      }
    }
    return result;
  }

  private findCandidate(projectId: string, candidateId: string): CompilerCandidate {
    const current = readJsonRow<CompilerCandidate>(
      this.databases.get(projectId),
      'SELECT data_json FROM compiler_candidates WHERE project_id = ? AND id = ?',
      projectId,
      candidateId,
    );
    if (!current) {
      throw new ConflictException({
        code: 'PROPOSAL_CANDIDATE_MISSING',
        message: 'Candidate yang dirujuk proposal tidak lagi tersedia.',
      });
    }
    return current;
  }

  private operationsFor(
    candidates: CompilerCandidate[],
    origin: Extract<GraphOrigin, 'project_context' | 'focus_regulation'>,
    reviewStatus: GraphReviewStatus,
  ): GraphChangeOperation[] {
    const documents = new Map<string, DocumentRecord>();
    if (candidates[0]) {
      for (const document of readJsonRows<DocumentRecord>(
        this.databases.get(candidates[0].projectId),
        'SELECT data_json FROM documents WHERE project_id = ?',
        candidates[0].projectId,
      )) {
        documents.set(document.id, document);
      }
    }
    const operations: GraphChangeOperation[] = [];
    for (const candidate of candidates) {
      const document = documents.get(candidate.sourceAnchor.documentId);
      if (!document) continue;
      const provenance = graphProvenance(candidate, document, reviewStatus);
      const entityId = candidate.materializedStakeholderId
        ? `stakeholder:${candidate.materializedStakeholderId}`
        : `candidate:${candidate.id}:entity`;
      const entity: ComposedGraphNode = {
        id: entityId,
        kind: 'entity',
        label: candidate.actorCandidate,
        data: { modality: candidate.modality, sector: candidate.sector },
        origin,
        changeStatus: 'added',
        provenance: [structuredClone(provenance)],
      };
      operations.push(addNodeOperation(candidate, entity));
      const obligationLike = ['obligation', 'prohibition', 'right', 'authority'].includes(
        candidate.modality,
      );
      const targetId = candidate.materializedObligationId
        ? `obligation:${candidate.materializedObligationId}`
        : `candidate:${candidate.id}:${obligationLike ? 'obligation' : 'concept'}`;
      const target: ComposedGraphNode = {
        id: targetId,
        kind: obligationLike ? 'obligation' : 'concept',
        label: candidate.action,
        data: {
          modality: candidate.modality,
          object: candidate.object,
          trigger: candidate.trigger,
          deadline: candidate.deadline,
          exception: candidate.exception,
          sanctionOrConsequence: candidate.sanctionOrConsequence,
        },
        origin,
        changeStatus: 'added',
        provenance: [structuredClone(provenance)],
      };
      operations.push(addNodeOperation(candidate, target));
      const edge: ComposedGraphEdge = {
        id: `candidate:${candidate.id}:edge`,
        sourceNodeId: entityId,
        targetNodeId: targetId,
        type: obligationLike ? 'subject_to' : 'describes',
        data: { modality: candidate.modality },
        origin,
        changeStatus: 'added',
        provenance: [structuredClone(provenance)],
      };
      operations.push({
        id: `operation:${edge.id}`,
        action: 'add',
        elementType: 'edge',
        elementId: edge.id,
        before: null,
        after: edge,
        changeStatus: 'added',
        sourcePassageId: candidate.passageId,
        provenance: [structuredClone(provenance)],
        diagnostic: null,
      });
    }
    return operations;
  }

  private policyOperationsFor(
    projectId: string,
    candidates: CompilerCandidate[],
    reviewStatus: GraphReviewStatus,
  ): GraphChangeOperation[] {
    const database = this.databases.get(projectId);
    const documents = new Map(
      readJsonRows<DocumentRecord>(
        database,
        'SELECT data_json FROM documents WHERE project_id = ?',
        projectId,
      ).map((document) => [document.id, document]),
    );
    const reference = this.policyReferenceGraph(projectId);
    const operations: GraphChangeOperation[] = [];

    for (const candidate of candidates) {
      const document = documents.get(candidate.sourceAnchor.documentId);
      if (!document) continue;
      const provenance = graphProvenance(candidate, document, reviewStatus);
      const classified = classifyPolicyCandidate(
        candidate,
        provenance,
        reference.nodes,
        reference.edges,
      );
      operations.push(...classified);
      if (!classified.some((operation) => isUnresolved(operation.changeStatus))) {
        for (const operation of classified)
          applyOperation(reference.nodes, reference.edges, operation);
      }
    }

    return operations;
  }

  private policyReferenceGraph(projectId: string): {
    nodes: Map<string, ComposedGraphNode>;
    edges: Map<string, ComposedGraphEdge>;
  } {
    const baseline = requiredBaseline(this.projects.get(projectId).baselineBinding);
    const graph = this.contextPacks.getGraph(baseline);
    const nodes = new Map(graph.nodes.map((node) => [node.id, structuredClone(node)]));
    const edges = new Map(graph.edges.map((edge) => [edge.id, structuredClone(edge)]));
    const database = this.databases.get(projectId);
    const approvedOperations = [
      ...readJsonRows<ProjectGraphOverlay>(
        database,
        'SELECT data_json FROM project_graph_overlays WHERE project_id = ? ORDER BY version, id',
        projectId,
      ).flatMap((entry) => entry.operations),
      ...readJsonRows<PolicyDelta>(
        database,
        `SELECT data_json FROM policy_deltas
         WHERE project_id = ? AND review_status = 'approved' ORDER BY updated_at, id`,
        projectId,
      ).flatMap((entry) => entry.operations),
    ];
    for (const operation of approvedOperations) applyOperation(nodes, edges, operation);
    return { nodes, edges };
  }

  private assertPolicyDeltaConflictsResolved(operations: GraphChangeOperation[]): void {
    const conflicts = operations.filter(({ changeStatus }) => changeStatus === 'conflict');
    if (conflicts.length === 0) return;
    throw new ConflictException({
      code: 'POLICY_DELTA_REQUIRES_RESOLUTION',
      message:
        'Policy delta belum dapat disetujui karena masih memiliki conflict identitas atau aturan yang ambigu.',
      details: {
        operations: conflicts.map((operation) => ({
          operationId: operation.id,
          changeStatus: operation.changeStatus,
          sourcePassageId: operation.sourcePassageId,
          diagnostic: operation.diagnostic,
        })),
      },
    });
  }

  private appendManualDomainGraph(
    projectId: string,
    nodes: Map<string, ComposedGraphNode>,
    edges: Map<string, ComposedGraphEdge>,
    scope?: GraphCompositionScope,
  ): void {
    const database = this.databases.get(projectId);
    const allowedStakeholders = scope?.stakeholderIds ? new Set(scope.stakeholderIds) : null;
    const allowedObligations = scope?.obligationIds ? new Set(scope.obligationIds) : null;
    const allowedAssignments = scope?.assignmentIds ? new Set(scope.assignmentIds) : null;
    for (const stakeholder of readJsonRows<Stakeholder>(
      database,
      'SELECT data_json FROM stakeholders WHERE project_id = ?',
      projectId,
    )) {
      if (allowedStakeholders && !allowedStakeholders.has(stakeholder.id)) continue;
      const id = `stakeholder:${stakeholder.id}`;
      if (!nodes.has(id)) {
        nodes.set(id, domainNode(id, stakeholder.name, 'entity', stakeholder, 'project_overlay'));
      }
    }
    for (const obligation of readJsonRows<Obligation>(
      database,
      'SELECT data_json FROM obligations WHERE project_id = ?',
      projectId,
    )) {
      if (allowedObligations && !allowedObligations.has(obligation.id)) continue;
      const id = `obligation:${obligation.id}`;
      if (!nodes.has(id)) {
        nodes.set(id, domainNode(id, obligation.name, 'obligation', obligation, 'project_overlay'));
      }
    }
    for (const relationship of readJsonRows<Relationship>(
      database,
      'SELECT data_json FROM relationships WHERE project_id = ?',
      projectId,
    )) {
      if (
        allowedStakeholders &&
        (!allowedStakeholders.has(relationship.sourceStakeholderId) ||
          !allowedStakeholders.has(relationship.targetStakeholderId))
      ) {
        continue;
      }
      const id = `relationship:${relationship.id}`;
      if (!edges.has(id)) {
        edges.set(id, {
          id,
          sourceNodeId: `stakeholder:${relationship.sourceStakeholderId}`,
          targetNodeId: `stakeholder:${relationship.targetStakeholderId}`,
          type: relationship.type,
          data: { bidirectional: relationship.bidirectional, strength: relationship.strength },
          origin: 'project_overlay',
          changeStatus: null,
          provenance: [],
        });
      }
    }
    for (const assignment of readJsonRows<StakeholderObligation>(
      database,
      'SELECT data_json FROM stakeholder_obligations WHERE project_id = ?',
      projectId,
    )) {
      if (allowedAssignments && !allowedAssignments.has(assignment.id)) continue;
      if (allowedStakeholders && !allowedStakeholders.has(assignment.stakeholderId)) continue;
      if (allowedObligations && !allowedObligations.has(assignment.obligationId)) continue;
      const id = `assignment:${assignment.id}`;
      if (!edges.has(id)) {
        edges.set(id, {
          id,
          sourceNodeId: `stakeholder:${assignment.stakeholderId}`,
          targetNodeId: `obligation:${assignment.obligationId}`,
          type: 'subject_to',
          data: { initialState: assignment.initialState },
          origin: 'project_overlay',
          changeStatus: null,
          provenance: [],
        });
      }
    }
  }

  private find<T>(table: 'graph_change_sets' | 'policy_deltas', projectId: string, id: string): T {
    const value = readJsonRow<T>(
      this.databases.get(projectId),
      `SELECT data_json FROM ${table} WHERE project_id = ? AND id = ?`,
      projectId,
      id,
    );
    if (!value) {
      throw new NotFoundException({
        code: table === 'policy_deltas' ? 'POLICY_DELTA_NOT_FOUND' : 'GRAPH_CHANGE_SET_NOT_FOUND',
        message:
          table === 'policy_deltas'
            ? 'Policy delta tidak ditemukan.'
            : 'Graph change set tidak ditemukan.',
      });
    }
    return value;
  }

  private assertPending(status: GraphReviewStatus): void {
    if (status !== 'pending') {
      throw new ConflictException({
        code: 'GRAPH_PROPOSAL_ALREADY_REVIEWED',
        message: 'Proposal graph sudah direview dan bersifat immutable.',
      });
    }
  }
}

function requiredBaseline(binding: BaselineBinding | undefined): BaselineBinding {
  if (!binding) throw new Error('Project belum memiliki baseline binding.');
  return structuredClone(binding);
}

function graphProvenance(
  candidate: CompilerCandidate,
  document: DocumentRecord,
  reviewStatus: GraphReviewStatus,
): GraphSourceProvenance {
  return {
    sourceType: 'document',
    sourceId: document.id,
    documentId: document.id,
    passageId: candidate.passageId,
    sourceLocator: structuredClone(candidate.sourceAnchor),
    confidence: candidate.extractionConfidence,
    issuer: document.issuer,
    jurisdiction: null,
    effectiveDate: document.effectiveAt,
    validFrom: document.effectiveAt,
    validTo: null,
    version: document.version,
    reviewStatus,
  };
}

function addNodeOperation(
  candidate: CompilerCandidate,
  node: ComposedGraphNode,
): GraphChangeOperation {
  return {
    id: `operation:${node.id}:${candidate.id}`,
    action: 'add',
    elementType: 'node',
    elementId: node.id,
    before: null,
    after: node,
    changeStatus: 'added',
    sourcePassageId: candidate.passageId,
    provenance: structuredClone(node.provenance),
    diagnostic: null,
  };
}

function classifyPolicyCandidate(
  candidate: CompilerCandidate,
  provenance: GraphSourceProvenance,
  nodes: Map<string, ComposedGraphNode>,
  edges: Map<string, ComposedGraphEdge>,
): GraphChangeOperation[] {
  const lowConfidence =
    candidate.extractionConfidence < 0.65 ||
    candidate.validationIssues.length > 0 ||
    normalizeIdentity(candidate.actorCandidate).includes('aktor perlu ditentukan analis');
  if (lowConfidence) {
    return unresolvedCandidateOperations(
      candidate,
      provenance,
      'unverified',
      'Evidence atau identitas hasil ekstraksi belum cukup kuat untuk menentukan policy delta.',
    );
  }

  const actorMatches = [...nodes.values()].filter(
    (node) =>
      node.kind === 'entity' &&
      nodeIdentityValues(node).includes(normalizeIdentity(candidate.actorCandidate)),
  );
  if (actorMatches.length > 1) {
    return unresolvedCandidateOperations(
      candidate,
      provenance,
      'conflict',
      'Identitas aktor cocok dengan lebih dari satu node graph.',
    );
  }

  const explicitRemoval = hasExplicitRemovalEvidence(candidate);
  if (explicitRemoval && actorMatches.length === 0) {
    return unresolvedCandidateOperations(
      candidate,
      provenance,
      'unverified',
      'Evidence menyatakan pencabutan, tetapi aktor target tidak ditemukan secara unik.',
    );
  }

  if (actorMatches.length === 0) {
    return addedCandidateOperations(candidate, provenance, null);
  }

  const actor = actorMatches[0]!;
  const related = relatedTargets(actor.id, nodes, edges);
  const targetMatches = matchRuleTargets(candidate, related.targets, explicitRemoval);
  if (targetMatches.length > 1) {
    return unresolvedCandidateOperations(
      candidate,
      provenance,
      'conflict',
      'Identitas aturan cocok dengan lebih dari satu node pada aktor yang sama.',
      actor.id,
    );
  }

  if (explicitRemoval) {
    if (targetMatches.length === 0) {
      return unresolvedCandidateOperations(
        candidate,
        provenance,
        'unverified',
        'Evidence menyatakan pencabutan, tetapi aturan target tidak ditemukan secara unik.',
        actor.id,
      );
    }
    return removedCandidateOperations(
      candidate,
      provenance,
      targetMatches[0]!,
      related.edges,
      edges,
    );
  }

  if (targetMatches.length === 0) {
    return addedCandidateOperations(candidate, provenance, actor.id);
  }

  const target = targetMatches[0]!;
  if (!candidateChangesTarget(candidate, target)) {
    return unresolvedCandidateOperations(
      candidate,
      provenance,
      'unverified',
      'Aturan cocok dengan graph saat ini, tetapi tidak ada perubahan substantif yang dapat diverifikasi.',
      actor.id,
    );
  }
  const connecting = related.edges.filter(
    (edge) => edge.sourceNodeId === target.id || edge.targetNodeId === target.id,
  );
  return modifiedCandidateOperations(candidate, provenance, target, connecting);
}

function addedCandidateOperations(
  candidate: CompilerCandidate,
  provenance: GraphSourceProvenance,
  existingActorId: string | null,
): GraphChangeOperation[] {
  const actorId = existingActorId ?? `candidate:${candidate.id}:entity`;
  const targetId = `candidate:${candidate.id}:${isObligationLike(candidate) ? 'obligation' : 'concept'}`;
  const output: GraphChangeOperation[] = [];
  if (!existingActorId) {
    output.push(
      operationForElement(candidate, {
        id: actorId,
        kind: 'entity',
        label: candidate.actorCandidate,
        data: { modality: candidate.modality, sector: candidate.sector },
        origin: 'focus_regulation',
        changeStatus: 'added',
        provenance: [structuredClone(provenance)],
      }),
    );
  }
  const target: ComposedGraphNode = {
    id: targetId,
    kind: isObligationLike(candidate) ? 'obligation' : 'concept',
    label: candidate.action,
    data: candidateTargetData(candidate),
    origin: 'focus_regulation',
    changeStatus: 'added',
    provenance: [structuredClone(provenance)],
  };
  output.push(operationForElement(candidate, target));
  output.push(
    operationForElement(candidate, {
      id: `candidate:${candidate.id}:edge`,
      sourceNodeId: actorId,
      targetNodeId: targetId,
      type: isObligationLike(candidate) ? 'subject_to' : 'describes',
      data: { modality: candidate.modality },
      origin: 'focus_regulation',
      changeStatus: 'added',
      provenance: [structuredClone(provenance)],
    }),
  );
  return output;
}

function modifiedCandidateOperations(
  candidate: CompilerCandidate,
  provenance: GraphSourceProvenance,
  target: ComposedGraphNode,
  connectingEdges: ComposedGraphEdge[],
): GraphChangeOperation[] {
  const after: ComposedGraphNode = {
    ...structuredClone(target),
    label: candidate.action,
    data: { ...structuredClone(target.data), ...candidateTargetData(candidate) },
    origin: 'focus_regulation',
    changeStatus: 'modified',
    provenance: mergeProvenance(target.provenance, provenance),
  };
  const operations: GraphChangeOperation[] = [
    operationForElement(candidate, after, target, 'modify', 'modified'),
  ];
  for (const edge of connectingEdges) {
    const updated: ComposedGraphEdge = {
      ...structuredClone(edge),
      data: { ...structuredClone(edge.data), modality: candidate.modality },
      origin: 'focus_regulation',
      changeStatus: 'modified',
      provenance: mergeProvenance(edge.provenance, provenance),
    };
    operations.push(operationForElement(candidate, updated, edge, 'modify', 'modified'));
  }
  return operations;
}

function removedCandidateOperations(
  candidate: CompilerCandidate,
  provenance: GraphSourceProvenance,
  target: ComposedGraphNode,
  actorRelatedEdges: ComposedGraphEdge[],
  allEdges: Map<string, ComposedGraphEdge>,
): GraphChangeOperation[] {
  const matchedEdges = actorRelatedEdges.filter(
    (edge) => edge.sourceNodeId === target.id || edge.targetNodeId === target.id,
  );
  const operations = matchedEdges.map((edge) => removalOperation(candidate, provenance, edge));
  const matchedEdgeIds = new Set(matchedEdges.map((edge) => edge.id));
  const sharedElsewhere = [...allEdges.values()].some(
    (edge) =>
      !matchedEdgeIds.has(edge.id) &&
      (edge.sourceNodeId === target.id || edge.targetNodeId === target.id),
  );
  if (!sharedElsewhere) operations.push(removalOperation(candidate, provenance, target));
  return operations;
}

function unresolvedCandidateOperations(
  candidate: CompilerCandidate,
  provenance: GraphSourceProvenance,
  status: Extract<GraphChangeKind, 'conflict' | 'unverified'>,
  diagnostic: string,
  existingActorId: string | null = null,
): GraphChangeOperation[] {
  return addedCandidateOperations(candidate, provenance, existingActorId).map((operation) => ({
    ...operation,
    after: operation.after ? { ...operation.after, changeStatus: status } : null,
    changeStatus: status,
    diagnostic,
  }));
}

function operationForElement(
  candidate: CompilerCandidate,
  after: ComposedGraphNode | ComposedGraphEdge,
  before: ComposedGraphNode | ComposedGraphEdge | null = null,
  action: GraphChangeOperation['action'] = 'add',
  changeStatus: GraphChangeKind = 'added',
): GraphChangeOperation {
  return {
    id: `operation:${after.id}:${candidate.id}:${action}`,
    action,
    elementType: isGraphNode(after) ? 'node' : 'edge',
    elementId: after.id,
    before: before ? structuredClone(before) : null,
    after,
    changeStatus,
    sourcePassageId: candidate.passageId,
    provenance: after.provenance.filter((entry) => entry.passageId === candidate.passageId),
    diagnostic: null,
  };
}

function removalOperation(
  candidate: CompilerCandidate,
  provenance: GraphSourceProvenance,
  before: ComposedGraphNode | ComposedGraphEdge,
): GraphChangeOperation {
  return {
    id: `operation:${before.id}:${candidate.id}:remove`,
    action: 'remove',
    elementType: isGraphNode(before) ? 'node' : 'edge',
    elementId: before.id,
    before: structuredClone(before),
    after: null,
    changeStatus: 'removed',
    sourcePassageId: candidate.passageId,
    provenance: [structuredClone(provenance)],
    diagnostic: null,
  };
}

function relatedTargets(
  actorId: string,
  nodes: Map<string, ComposedGraphNode>,
  edges: Map<string, ComposedGraphEdge>,
): { targets: ComposedGraphNode[]; edges: ComposedGraphEdge[] } {
  const connectedEdges = [...edges.values()].filter(
    (edge) => edge.sourceNodeId === actorId || edge.targetNodeId === actorId,
  );
  const targets = connectedEdges
    .map((edge) => nodes.get(edge.sourceNodeId === actorId ? edge.targetNodeId : edge.sourceNodeId))
    .filter((node): node is ComposedGraphNode => Boolean(node && node.kind !== 'entity'));
  return { targets: uniqueById(targets), edges: connectedEdges };
}

function matchRuleTargets(
  candidate: CompilerCandidate,
  targets: ComposedGraphNode[],
  explicitRemoval: boolean,
): ComposedGraphNode[] {
  const actionIdentity = normalizeIdentity(candidate.action);
  const exactAction = targets.filter((target) =>
    nodeIdentityValues(target).includes(actionIdentity),
  );
  if (exactAction.length > 0) return exactAction;

  const objectIdentity = normalizeIdentity(candidate.object ?? '');
  if (objectIdentity) {
    const objectMatches = targets.filter((target) => {
      const targetObject = normalizeIdentity(stringData(target.data.object));
      return targetObject === objectIdentity || nodeIdentityValues(target).includes(objectIdentity);
    });
    if (objectMatches.length > 0) return objectMatches;
  }

  if (!explicitRemoval) return [];
  const repealIdentity = removalTargetIdentity(candidate.action);
  if (!repealIdentity) return [];
  return targets.filter((target) => nodeIdentityValues(target).includes(repealIdentity));
}

function candidateChangesTarget(candidate: CompilerCandidate, target: ComposedGraphNode): boolean {
  if (normalizeIdentity(target.label) !== normalizeIdentity(candidate.action)) return true;
  const proposed = candidateTargetData(candidate);
  return Object.entries(proposed).some(
    ([key, value]) => normalizeComparable(target.data[key]) !== normalizeComparable(value),
  );
}

function candidateTargetData(candidate: CompilerCandidate): Record<string, unknown> {
  return {
    modality: candidate.modality,
    object: candidate.object,
    trigger: candidate.trigger,
    deadline: candidate.deadline,
    exception: candidate.exception,
    sanctionOrConsequence: candidate.sanctionOrConsequence,
  };
}

function hasExplicitRemovalEvidence(candidate: CompilerCandidate): boolean {
  const evidence = `${candidate.action} ${candidate.object ?? ''} ${candidate.sourceAnchor.excerpt}`;
  if (
    /\b(tanpa\s+(?:pernyataan\s+)?(?:pencabutan|penghapusan)|tidak\s+(?:akan\s+)?(?:dicabut|dihapus)|not\s+(?:repealed|revoked|removed))\b/iu.test(
      evidence,
    )
  ) {
    return false;
  }
  return /\b(dicabut|mencabut|pencabutan|dihapus|menghapus|penghapusan|tidak\s+lagi\s+berlaku|dinyatakan\s+tidak\s+berlaku|repeal(?:ed|s|ing)?|revok(?:e|ed|es|ing)|removed?|abolish(?:ed|es|ing)?)\b/iu.test(
    evidence,
  );
}

function removalTargetIdentity(action: string): string {
  return normalizeIdentity(
    action.replace(
      /\b(dicabut|mencabut|pencabutan|dihapus|menghapus|penghapusan|tidak\s+lagi\s+berlaku|dinyatakan\s+tidak\s+berlaku|repeal(?:ed|s|ing)?|revok(?:e|ed|es|ing)|removed?|abolish(?:ed|es|ing)?)\b/giu,
      ' ',
    ),
  );
}

function nodeIdentityValues(node: ComposedGraphNode): string[] {
  const values = [node.label, stringData(node.data.stableIdentity)];
  const aliases = node.data.aliases;
  if (Array.isArray(aliases)) {
    for (const alias of aliases) if (typeof alias === 'string') values.push(alias);
  }
  return [...new Set(values.map(normalizeIdentity).filter(Boolean))];
}

function normalizeIdentity(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('id-ID')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeComparable(value: unknown): string {
  return typeof value === 'string' ? normalizeIdentity(value) : JSON.stringify(value ?? null);
}

function stringData(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function mergeProvenance(
  existing: GraphSourceProvenance[],
  added: GraphSourceProvenance,
): GraphSourceProvenance[] {
  return [...existing.map((entry) => structuredClone(entry)), structuredClone(added)];
}

function isObligationLike(candidate: CompilerCandidate): boolean {
  return ['obligation', 'prohibition', 'right', 'authority'].includes(candidate.modality);
}

function isGraphNode(value: ComposedGraphNode | ComposedGraphEdge): value is ComposedGraphNode {
  return 'kind' in value;
}

function isUnresolved(status: GraphChangeKind): boolean {
  return status === 'conflict' || status === 'unverified';
}

function uniqueById(nodes: ComposedGraphNode[]): ComposedGraphNode[] {
  return [...new Map(nodes.map((node) => [node.id, node])).values()];
}

function applyOperation(
  nodes: Map<string, ComposedGraphNode>,
  edges: Map<string, ComposedGraphEdge>,
  operation: GraphChangeOperation,
): void {
  const collection = operation.elementType === 'node' ? nodes : edges;
  if (operation.action === 'remove') {
    collection.delete(operation.elementId);
    return;
  }
  if (operation.after) {
    if (operation.elementType === 'node') {
      nodes.set(operation.elementId, structuredClone(operation.after as ComposedGraphNode));
    } else {
      edges.set(operation.elementId, structuredClone(operation.after as ComposedGraphEdge));
    }
  }
}

function domainNode(
  id: string,
  label: string,
  kind: ComposedGraphNode['kind'],
  value: Stakeholder | Obligation,
  origin: GraphOrigin,
): ComposedGraphNode {
  return {
    id,
    kind,
    label,
    data: { domainId: value.id, version: value.version },
    origin,
    changeStatus: null,
    provenance: [],
  };
}

function countPending(
  database: ReturnType<DatabaseManagerService['get']>,
  table: 'graph_change_sets' | 'policy_deltas',
  projectId: string,
): number {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ? AND review_status = 'pending'`,
    )
    .get(projectId) as { count: number };
  return Number(row.count);
}
