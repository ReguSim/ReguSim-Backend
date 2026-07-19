import {
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
  type OnModuleInit,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { z as schema } from 'zod';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { CLAUSE_EXTRACTION_PROMPT, renderPrompt } from '../ai/prompts';
import type { EvidenceSnapshotResponse } from '../contracts/api-contract';
import type {
  ClauseModality,
  CompilerCandidate,
  CompilerGenerationManifest,
  ModelManifest,
  Obligation,
  Passage,
  Stakeholder,
  StakeholderObligation,
  PromptManifest,
} from '../domain/model';
import { DEFAULT_RULE_SET } from '../domain/model';
import { withCanonicalStakeholderFactors } from '../domain/factor-catalog';
import type { reviewCandidateSchema } from '../domain/schemas';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow, readJsonRows, transaction } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { ExactVectorIndex } from '../retrieval/exact-vector-index';

type ReviewCandidateInput = z.infer<typeof reviewCandidateSchema>;

type CompilerCheckpointStage = 'queued' | 'extracting' | 'completed';

interface CompilerJobCheckpoint {
  jobId: string;
  projectId: string;
  stage: CompilerCheckpointStage;
  lastPassageId: string | null;
  processedPassages: number;
  totalPassages: number;
  candidateCount: number;
  createdAt: string;
  updatedAt: string;
}

/** Internal scope used by Quick Simulation. The public evidence endpoint keeps
 * its strict all-candidates-reviewed behaviour. */
export interface EvidenceFreezeOptions {
  candidateIds?: readonly string[];
}

const COMPILER_PASSAGE_BATCH_SIZE = 8;

const llmClauseSchema = schema
  .object({
    clauses: schema
      .array(
        schema
          .object({
            modality: schema.enum([
              'obligation',
              'prohibition',
              'right',
              'authority',
              'definition',
              'exception',
              'sanction',
              'other',
            ]),
            actorCandidate: schema.string().max(500),
            action: schema.string().max(2_000),
            object: schema.string().max(2_000).nullable(),
            trigger: schema.string().max(2_000).nullable(),
            deadline: schema.string().max(500).nullable(),
            frequency: schema.string().max(500).nullable(),
            threshold: schema.string().max(500).nullable(),
            exception: schema.string().max(2_000).nullable(),
            sanctionOrConsequence: schema.string().max(2_000).nullable(),
            sector: schema.string().max(500).nullable(),
            confidence: schema.number().min(0).max(1),
          })
          .strict(),
      )
      .max(30),
  })
  .strict();

@Injectable()
export class CompilerService implements OnModuleInit {
  private readonly vectorIndex: ExactVectorIndex;
  private readonly activeJobs = new Set<string>();

  constructor(
    private readonly databases: DatabaseManagerService,
    private readonly projects: ProjectsService,
    private readonly jobs: JobsService,
    private readonly model: ModelGatewayService,
    private readonly audit: AuditService,
    private readonly evidenceState: EvidenceStateService,
    @Optional() vectorIndex?: ExactVectorIndex,
  ) {
    this.vectorIndex = vectorIndex ?? new ExactVectorIndex(databases);
  }

  onModuleInit(): void {
    for (const recovered of this.jobs.recoverCompilerJobs()) {
      this.schedule(recovered.projectId, recovered.jobId);
    }
  }

  queue(projectId: string, idempotencyKey?: string) {
    this.projects.assertMutable(projectId);
    return this.projects.withIdempotency(
      projectId,
      'compiler.run',
      idempotencyKey,
      () => {
        const job = this.jobs.create(projectId, 'compiler');
        this.createCheckpoint(projectId, job.id);
        this.schedule(projectId, job.id);
        return { id: job.id, value: job };
      },
      (jobId) => this.jobs.get(jobId),
    );
  }

  list(projectId: string): CompilerCandidate[] {
    this.projects.get(projectId);
    return readJsonRows<CompilerCandidate>(
      this.databases.get(projectId),
      'SELECT data_json FROM compiler_candidates WHERE project_id = ? ORDER BY created_at, id',
      projectId,
    );
  }

  review(
    projectId: string,
    candidateId: string,
    input: ReviewCandidateInput,
    reviewOrigin: 'legacy' | 'graph_proposal' = 'legacy',
    transactionMode: 'self' | 'caller' = 'self',
  ): CompilerCandidate {
    this.projects.assertMutable(projectId);
    const database = this.databases.get(projectId);
    const current = readJsonRow<CompilerCandidate>(
      database,
      'SELECT data_json FROM compiler_candidates WHERE id = ? AND project_id = ?',
      candidateId,
      projectId,
    );
    if (!current) {
      throw new NotFoundException({
        code: 'COMPILER_CANDIDATE_NOT_FOUND',
        message: 'Candidate compiler tidak ditemukan.',
      });
    }
    if (current.reviewStatus !== 'pending') {
      throw new ConflictException({
        code: 'CANDIDATE_ALREADY_REVIEWED',
        message:
          'Candidate sudah direview. Ubah model domain hasil materialisasi jika perlu revisi.',
      });
    }
    const baselineBound = this.projects.get(projectId).baselineBinding !== undefined;
    if (baselineBound && reviewOrigin !== 'graph_proposal') {
      throw new ConflictException({
        code: 'GRAPH_PROPOSAL_REVIEW_REQUIRED',
        message:
          'Candidate pada project baseline wajib direview melalui graph change set atau policy delta.',
      });
    }
    const editedFields = candidateEdits(current, input);
    const edited = {
      ...current,
      ...input,
      id: current.id,
      projectId,
      reviewStatus: input.reviewStatus,
      reviewerNote: input.reviewerNote,
      reviewedAt: new Date().toISOString(),
      provenance:
        editedFields.length === 0
          ? current.provenance
          : {
              kind: 'analyst' as const,
              evidenceIds: [...current.provenance.evidenceIds],
              confidence: current.provenance.confidence,
              note: `Analyst edited compiler fields: ${editedFields.join(', ')}. Evidence remains linked but the materialized object is not a pure extraction.`,
            },
    } satisfies CompilerCandidate;
    edited.validationIssues = validateCandidate(edited);
    const blockingIssues = edited.validationIssues.filter(
      (issue) => issue !== 'low_confidence_review_required',
    );
    if (input.reviewStatus === 'accepted' && blockingIssues.length > 0) {
      throw new ConflictException({
        code: 'CANDIDATE_VALIDATION_FAILED',
        message: 'Candidate belum dapat diterima karena field wajib belum lengkap.',
        details: blockingIssues,
      });
    }

    const persist = () => {
      const materialized =
        input.reviewStatus === 'accepted' ? this.materialize(database, edited) : edited;
      database
        .prepare(
          'UPDATE compiler_candidates SET review_status = ?, data_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(materialized.reviewStatus, json(materialized), materialized.reviewedAt, candidateId);
      return materialized;
    };
    const updated = transactionMode === 'caller' ? persist() : transaction(database, persist);
    this.audit.append(projectId, {
      action: `compiler_candidate.${input.reviewStatus}`,
      objectType: 'compiler_candidate',
      objectId: candidateId,
      before: current,
      after: updated,
      details: { modality: updated.modality },
    });
    this.evidenceState.invalidate(projectId, 'compiler_candidate_reviewed', candidateId);
    return updated;
  }

  freezeEvidence(
    projectId: string,
    options: EvidenceFreezeOptions = {},
  ): EvidenceSnapshotResponse {
    this.projects.assertMutable(projectId);
    const database = this.databases.get(projectId);
    const candidates = this.list(projectId);
    const selectedIds = options.candidateIds ? new Set(options.candidateIds) : null;
    if (selectedIds && selectedIds.size === 0) {
      throw new ConflictException({
        code: 'NO_ACCEPTED_EVIDENCE',
        message: 'Quick Simulation belum memiliki candidate evidence terverifikasi.',
      });
    }
    const selected = selectedIds
      ? candidates.filter((candidate) => selectedIds.has(candidate.id))
      : candidates;
    if (selectedIds && selected.length !== selectedIds.size) {
      throw new ConflictException({
        code: 'QUICK_EVIDENCE_CANDIDATE_NOT_FOUND',
        message: 'Candidate evidence Quick Simulation tidak lagi tersedia.',
      });
    }
    const pending = selected.filter((candidate) => candidate.reviewStatus === 'pending');
    if (pending.length > 0) {
      throw new ConflictException({
        code: 'COMPILER_REVIEW_INCOMPLETE',
        message: `${pending.length} candidate masih menunggu review.`,
      });
    }
    const accepted = selected.filter((candidate) => candidate.reviewStatus === 'accepted');
    if (accepted.length === 0) {
      throw new ConflictException({
        code: 'NO_ACCEPTED_EVIDENCE',
        message: 'Belum ada candidate yang diterima.',
      });
    }
    const documents = database
      .prepare(
        `SELECT sha256, status, data_json FROM documents
         WHERE project_id = ? ORDER BY sha256, id`,
      )
      .all(projectId) as unknown as Array<{
      sha256: string;
      status: string;
      data_json: string;
    }>;
    const documentHashes = documents
      .filter((document) => document.status === 'ready' || document.status === 'needs_review')
      .map((document) => document.sha256);
    if (documentHashes.length === 0) {
      throw new ConflictException({
        code: 'NO_PARSED_DOCUMENT',
        message: 'Belum ada dokumen yang selesai diparsing.',
      });
    }
    const acceptedPassageIds = [
      ...new Set(accepted.map((candidate) => candidate.passageId)),
    ].sort();
    const compilerManifests = buildCompilerManifests(accepted);
    const incompleteCompilerManifest = accepted.some(
      (candidate) =>
        (candidate.extractionModelManifest && !candidate.extractionPromptManifest) ||
        (!candidate.extractionModelManifest && candidate.extractionPromptManifest),
    );
    const embeddingCoverage = this.vectorIndex.coverageForPassages(projectId, acceptedPassageIds);
    const modelManifest =
      compilerManifests.length === 1 ? structuredClone(compilerManifests[0]!.modelManifest) : null;
    const promptManifest =
      compilerManifests.length === 1 ? structuredClone(compilerManifests[0]!.promptManifest) : null;
    const limitations: string[] = [];
    if (incompleteCompilerManifest) {
      limitations.push(
        'Sebagian candidate mempunyai provenance model/prompt yang tidak lengkap; manifest generasi tunggal tidak diterbitkan.',
      );
    }
    if (compilerManifests.length > 1) {
      limitations.push(
        'Evidence dibuat oleh lebih dari satu pasangan model/prompt; lihat compilerManifests per candidate.',
      );
    }
    if (!embeddingCoverage.complete) {
      limitations.push(
        `Embedding manifest tidak dibekukan karena coverage evidence belum lengkap (${embeddingCoverage.reason ?? 'unknown'}).`,
      );
    }
    const domainTables = [
      'stakeholders',
      'obligations',
      'relationships',
      'stakeholder_obligations',
      'assumptions',
    ] as const;
    const modelData = Object.fromEntries(
      domainTables.map((table) => [
        table,
        (
          database
            .prepare(`SELECT data_json FROM ${table} WHERE project_id = ? ORDER BY id`)
            .all(projectId) as unknown as Array<{ data_json: string }>
        ).map((row) => row.data_json),
      ]),
    );
    const digest = createHash('sha256')
      .update(
        json({
          documentHashes,
          documents: documents
            .filter((document) => document.status === 'ready' || document.status === 'needs_review')
            .map((document) => document.data_json),
          acceptedCandidates: accepted
            .map((candidate) => ({
              ...candidate,
              reviewerNote: candidate.reviewerNote ?? null,
            }))
            .sort((left, right) => left.id.localeCompare(right.id)),
          modelData,
          baselineRuleSet: DEFAULT_RULE_SET,
          compilerVersion: 'regusim-regulatory-compiler/1.0.0',
          acceptedPassageIds,
          compilerManifests,
          embeddingManifest: embeddingCoverage.manifest,
          embeddingCoverage,
          limitations,
        }),
      )
      .digest('hex');
    const version = `ev-${digest.slice(0, 20)}`;
    const existing = readJsonRow<EvidenceSnapshotResponse>(
      database,
      'SELECT data_json FROM evidence_snapshots WHERE project_id = ? AND version = ?',
      projectId,
      version,
    );
    if (existing) {
      return this.evidenceState.decorate(projectId, existing);
    }
    const snapshot: EvidenceSnapshotResponse = {
      version,
      projectId,
      documentHashes,
      acceptedCandidateIds: accepted.map((candidate) => candidate.id).sort(),
      acceptedPassageIds,
      stakeholderModelVersion: `sm-${digest.slice(20, 40)}`,
      compilerManifests,
      modelManifest,
      promptManifest,
      embeddingManifest: embeddingCoverage.complete ? embeddingCoverage.manifest : null,
      embeddingCoverage: {
        complete: embeddingCoverage.complete,
        coveredPassageIds: embeddingCoverage.coveredPassageIds,
        missingPassageIds: embeddingCoverage.missingPassageIds,
        reason: embeddingCoverage.reason,
      },
      limitations,
      createdAt: new Date().toISOString(),
      valid: true,
      invalidatedAt: null,
      invalidationReason: null,
    };
    database
      .prepare(
        'INSERT INTO evidence_snapshots(id, project_id, version, data_json, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(randomUUID(), projectId, version, json(snapshot), snapshot.createdAt);
    this.audit.append(projectId, {
      action: 'evidence_snapshot.frozen',
      objectType: 'evidence_snapshot',
      objectId: version,
      after: snapshot,
      details: {
        acceptedCandidateCount: accepted.length,
        documentCount: documentHashes.length,
        scope: selectedIds ? 'quick_simulation' : 'all_reviewed_candidates',
      },
    });
    return snapshot;
  }

  private schedule(projectId: string, jobId: string): void {
    setImmediate(() => {
      void this.process(projectId, jobId);
    });
  }

  private async process(projectId: string, jobId: string): Promise<void> {
    if (this.activeJobs.has(jobId)) return;
    this.activeJobs.add(jobId);
    try {
      let checkpoint = this.getCheckpoint(projectId, jobId);
      const wasResumed = checkpoint.lastPassageId !== null;
      if (checkpoint.stage === 'completed') {
        this.jobs.complete(jobId, projectId);
        return;
      }
      const totalPassages = checkpoint.totalPassages || this.countPassages(projectId);
      if (totalPassages === 0) {
        throw new Error('Tidak ada passage yang dapat dikompilasi.');
      }
      checkpoint = this.updateCheckpoint(checkpoint, {
        stage: 'extracting',
        totalPassages,
      });
      this.jobs.start(jobId, 'extracting_candidates');
      while (true) {
        if (this.jobs.isCancellationRequested(jobId)) {
          this.jobs.cancel(jobId);
          return;
        }
        const passages = this.readPassageBatch(projectId, checkpoint.lastPassageId);
        if (passages.length === 0) break;
        for (const passage of passages) {
          if (this.jobs.isCancellationRequested(jobId)) {
            this.jobs.cancel(jobId);
            return;
          }
          const extracted = await this.extractPassage(passage);
          checkpoint = this.persistPassageResult(projectId, checkpoint, passage, extracted);
          this.jobs.progress(
            jobId,
            Math.min(0.99, checkpoint.processedPassages / checkpoint.totalPassages),
            `extracting_candidates:${checkpoint.processedPassages}/${checkpoint.totalPassages}`,
          );
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      checkpoint = this.updateCheckpoint(checkpoint, { stage: 'completed' });
      this.audit.append(projectId, {
        action: 'compiler.completed',
        objectType: 'compiler_job',
        objectId: jobId,
        details: {
          passageCount: checkpoint.processedPassages,
          candidateCount: checkpoint.candidateCount,
          resumed: wasResumed,
        },
      });
      this.jobs.complete(jobId, projectId);
    } catch (error) {
      this.jobs.fail(
        jobId,
        'COMPILER_FAILED',
        error instanceof Error ? error.message : 'Compiler gagal.',
      );
    } finally {
      this.activeJobs.delete(jobId);
    }
  }

  private async extractPassage(passage: Passage): Promise<CandidateDraft[]> {
    const deterministic = deterministicExtract(passage.text);
    if (
      !this.model.configured ||
      deterministic.every((candidate) => candidate.confidence >= 0.78)
    ) {
      return deterministic;
    }
    const generated = await this.model.generateStructured(
      CLAUSE_EXTRACTION_PROMPT,
      renderPrompt(CLAUSE_EXTRACTION_PROMPT, { PASSAGE_TEXT: promptExcerpt(passage.text) }),
      llmClauseSchema,
      Number.parseInt(createHash('sha256').update(passage.id).digest('hex').slice(0, 8), 16),
    );
    if (!generated) {
      return deterministic;
    }
    const llmDrafts = generated.value.clauses.map((clause) => ({
      ...clause,
      provenanceNote: `Candidate lokal ${generated.manifest.model}; prompt ${generated.prompt.id}@${generated.prompt.version}.`,
      modelManifest: structuredClone(generated.manifest),
      promptManifest: structuredClone(generated.prompt),
    }));
    return mergeDrafts(deterministic, llmDrafts);
  }

  private createCheckpoint(projectId: string, jobId: string): CompilerJobCheckpoint {
    const now = new Date().toISOString();
    const checkpoint: CompilerJobCheckpoint = {
      jobId,
      projectId,
      stage: 'queued',
      lastPassageId: null,
      processedPassages: 0,
      totalPassages: 0,
      candidateCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.databases
      .get(projectId)
      .prepare(
        `INSERT INTO compiler_job_checkpoints(
          job_id, project_id, stage, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(jobId, projectId, checkpoint.stage, json(checkpoint), now, now);
    return checkpoint;
  }

  private getCheckpoint(projectId: string, jobId: string): CompilerJobCheckpoint {
    const checkpoint = readJsonRow<CompilerJobCheckpoint>(
      this.databases.get(projectId),
      'SELECT data_json FROM compiler_job_checkpoints WHERE job_id = ? AND project_id = ?',
      jobId,
      projectId,
    );
    if (!checkpoint) throw new Error('Checkpoint compiler tidak ditemukan.');
    return checkpoint;
  }

  private updateCheckpoint(
    current: CompilerJobCheckpoint,
    patch: Partial<
      Pick<
        CompilerJobCheckpoint,
        'stage' | 'lastPassageId' | 'processedPassages' | 'totalPassages' | 'candidateCount'
      >
    >,
  ): CompilerJobCheckpoint {
    const updated: CompilerJobCheckpoint = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.databases
      .get(current.projectId)
      .prepare(
        `UPDATE compiler_job_checkpoints
         SET stage = ?, data_json = ?, updated_at = ? WHERE job_id = ?`,
      )
      .run(updated.stage, json(updated), updated.updatedAt, updated.jobId);
    return updated;
  }

  private persistPassageResult(
    projectId: string,
    current: CompilerJobCheckpoint,
    passage: Passage,
    drafts: CandidateDraft[],
  ): CompilerJobCheckpoint {
    const database = this.databases.get(projectId);
    return transaction(database, () => {
      const existing = new Set(
        readJsonRows<CompilerCandidate>(
          database,
          'SELECT data_json FROM compiler_candidates WHERE project_id = ? AND passage_id = ?',
          projectId,
          passage.id,
        ).map(candidateFingerprint),
      );
      let created = 0;
      const insert = database.prepare(
        `INSERT INTO compiler_candidates(
          id, project_id, passage_id, review_status, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const draft of drafts) {
        const candidate = createCandidate(projectId, passage, draft);
        const fingerprint = candidateFingerprint(candidate);
        if (existing.has(fingerprint)) continue;
        existing.add(fingerprint);
        insert.run(
          candidate.id,
          projectId,
          passage.id,
          candidate.reviewStatus,
          json(candidate),
          candidate.createdAt,
          candidate.createdAt,
        );
        created += 1;
      }
      return this.updateCheckpoint(current, {
        lastPassageId: passage.id,
        processedPassages: current.processedPassages + 1,
        candidateCount: current.candidateCount + created,
      });
    });
  }

  private countPassages(projectId: string): number {
    const row = this.databases
      .get(projectId)
      .prepare(
        `SELECT COUNT(*) AS count FROM passages p JOIN documents d ON d.id = p.document_id
         WHERE p.project_id = ? AND d.status IN ('ready', 'needs_review')`,
      )
      .get(projectId) as { count: number };
    return Number(row.count);
  }

  private readPassageBatch(projectId: string, afterId: string | null): Passage[] {
    const rows = this.databases
      .get(projectId)
      .prepare(
        `SELECT p.id, p.project_id, p.document_id, p.ordinal, p.text, p.hierarchy_json, p.anchor_json
         FROM passages p JOIN documents d ON d.id = p.document_id
         WHERE p.project_id = ? AND d.status IN ('ready', 'needs_review')
           AND (? IS NULL OR p.id > ?)
         ORDER BY p.id LIMIT ?`,
      )
      .all(projectId, afterId, afterId, COMPILER_PASSAGE_BATCH_SIZE) as unknown as PassageRow[];
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      documentId: row.document_id,
      ordinal: Number(row.ordinal),
      text: row.text,
      hierarchy: JSON.parse(row.hierarchy_json) as string[],
      anchor: JSON.parse(row.anchor_json) as Passage['anchor'],
    }));
  }

  private materialize(
    database: ReturnType<DatabaseManagerService['get']>,
    candidate: CompilerCandidate,
  ): CompilerCandidate {
    const now = new Date().toISOString();
    const normalizedName = normalizeActor(candidate.actorCandidate);
    let stakeholder = readJsonRow<Stakeholder>(
      database,
      'SELECT data_json FROM stakeholders WHERE project_id = ? AND normalized_name = ?',
      candidate.projectId,
      normalizedName,
    );
    if (!stakeholder) {
      stakeholder = {
        id: randomUUID(),
        projectId: candidate.projectId,
        name: candidate.actorCandidate,
        aliases: [],
        type: 'entitas_regulasi',
        sector: candidate.sector,
        jurisdiction: null,
        roles: rolesFor(candidate.modality),
        attributes: withCanonicalStakeholderFactors([]),
        provenance: {
          ...structuredClone(candidate.provenance),
          note:
            candidate.provenance.kind === 'evidence'
              ? 'Materialized from an analyst-accepted compiler candidate without field edits.'
              : candidate.provenance.note,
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
        .run(stakeholder.id, candidate.projectId, normalizedName, json(stakeholder), now, now);
    }

    if (!['obligation', 'prohibition', 'right', 'authority'].includes(candidate.modality)) {
      return { ...candidate, materializedStakeholderId: stakeholder.id };
    }
    const obligation: Obligation = {
      id: randomUUID(),
      projectId: candidate.projectId,
      name: `${candidate.modality}: ${candidate.action}`.slice(0, 500),
      modality: candidate.modality,
      action: candidate.action,
      object: candidate.object,
      trigger: candidate.trigger,
      deadline: candidate.deadline,
      frequency: candidate.frequency,
      threshold: candidate.threshold,
      sector: candidate.sector,
      exception: candidate.exception,
      sanctionOrConsequence: candidate.sanctionOrConsequence,
      sourceCandidateId: candidate.id,
      provenance: structuredClone(candidate.provenance),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    database
      .prepare(
        `INSERT INTO obligations(id, project_id, source_candidate_id, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(obligation.id, candidate.projectId, candidate.id, json(obligation), now, now);
    const assignment: StakeholderObligation = {
      id: randomUUID(),
      projectId: candidate.projectId,
      stakeholderId: stakeholder.id,
      obligationId: obligation.id,
      initialState: 'not_assessed',
      mandatoryPrerequisiteAssignmentIds: [],
      exemptionConfirmed: false,
      provenance: structuredClone(candidate.provenance),
    };
    database
      .prepare(
        `INSERT INTO stakeholder_obligations(
          id, project_id, stakeholder_id, obligation_id, data_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        assignment.id,
        candidate.projectId,
        stakeholder.id,
        obligation.id,
        json(assignment),
        now,
        now,
      );
    return {
      ...candidate,
      materializedStakeholderId: stakeholder.id,
      materializedObligationId: obligation.id,
    };
  }
}

interface CandidateDraft {
  modality: ClauseModality;
  actorCandidate: string;
  action: string;
  object: string | null;
  trigger: string | null;
  deadline: string | null;
  frequency: string | null;
  threshold: string | null;
  exception: string | null;
  sanctionOrConsequence: string | null;
  sector: string | null;
  confidence: number;
  provenanceNote: string;
  modelManifest: ModelManifest | null;
  promptManifest: PromptManifest | null;
}

interface PassageRow {
  id: string;
  project_id: string;
  document_id: string;
  ordinal: number;
  text: string;
  hierarchy_json: string;
  anchor_json: string;
}

function deterministicExtract(text: string): CandidateDraft[] {
  const sentences = text
    .split(/(?<=[.!?;])\s+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 8);
  const result: CandidateDraft[] = [];
  const patterns: Array<{ modality: ClauseModality; expression: RegExp; marker: string }> = [
    {
      modality: 'obligation',
      expression: /^(.{2,220}?)\s+(wajib|harus)\s+(.+)$/iu,
      marker: 'wajib',
    },
    {
      modality: 'prohibition',
      expression: /^(.{2,220}?)\s+dilarang\s+(.+)$/iu,
      marker: 'dilarang',
    },
    { modality: 'right', expression: /^(.{2,220}?)\s+berhak\s+(.+)$/iu, marker: 'berhak' },
    {
      modality: 'authority',
      expression: /^(.{2,220}?)\s+berwenang\s+(.+)$/iu,
      marker: 'berwenang',
    },
    { modality: 'definition', expression: /^(.{2,160}?)\s+adalah\s+(.+)$/iu, marker: 'adalah' },
  ];
  for (const sentence of sentences) {
    for (const pattern of patterns) {
      const match = pattern.expression.exec(sentence);
      if (!match) continue;
      const actor = cleanActor(match[1]!);
      const action = (match[3] ?? match[2] ?? '').trim().slice(0, 2_000);
      result.push({
        modality: pattern.modality,
        actorCandidate: actor,
        action,
        object: null,
        trigger: extract(sentence, /(?:apabila|jika|dalam hal)\s+([^.;]+)/iu),
        deadline: extract(
          sentence,
          /((?:paling lambat|dalam waktu)\s+[^.;]{1,120}(?:jam|hari|bulan|tahun))/iu,
        ),
        frequency: extract(sentence, /((?:setiap|secara)\s+[^.;]{1,100})/iu),
        threshold: extract(
          sentence,
          /((?:sekurang-kurangnya|paling sedikit|paling banyak|minimal|maksimal)\s+[^.;]{1,100}|\d+(?:[,.]\d+)?%)/iu,
        ),
        exception: extract(sentence, /(kecuali\s+[^.;]+)/iu),
        sanctionOrConsequence: extract(sentence, /((?:dikenai|dapat dikenai)\s+sanksi[^.;]*)/iu),
        sector: null,
        confidence: actor.length >= 3 && action.length >= 3 ? 0.76 : 0.45,
        provenanceNote: `Deterministic Indonesian modality rule: ${pattern.marker}.`,
        modelManifest: null,
        promptManifest: null,
      });
      break;
    }
    if (/\bkecuali\b/iu.test(sentence) && !result.some((entry) => entry.action === sentence)) {
      result.push(fallbackDraft('exception', sentence, 0.58));
    }
    if (/\bsanksi\b/iu.test(sentence) && !result.some((entry) => entry.action === sentence)) {
      result.push(fallbackDraft('sanction', sentence, 0.58));
    }
  }
  return result.slice(0, 30);
}

function fallbackDraft(
  modality: ClauseModality,
  sentence: string,
  confidence: number,
): CandidateDraft {
  return {
    modality,
    actorCandidate: 'Aktor perlu ditentukan analis',
    action: sentence.slice(0, 2_000),
    object: null,
    trigger: null,
    deadline: null,
    frequency: null,
    threshold: null,
    exception: modality === 'exception' ? sentence.slice(0, 2_000) : null,
    sanctionOrConsequence: modality === 'sanction' ? sentence.slice(0, 2_000) : null,
    sector: null,
    confidence,
    provenanceNote: 'Deterministic keyword candidate; actor requires analyst review.',
    modelManifest: null,
    promptManifest: null,
  };
}

function createCandidate(
  projectId: string,
  passage: Passage,
  draft: CandidateDraft,
): CompilerCandidate {
  const createdAt = new Date().toISOString();
  const candidate: CompilerCandidate = {
    id: randomUUID(),
    projectId,
    passageId: passage.id,
    sourceAnchor: passage.anchor,
    modality: draft.modality,
    actorCandidate: draft.actorCandidate.trim(),
    action: draft.action.trim(),
    object: draft.object,
    trigger: draft.trigger,
    deadline: draft.deadline,
    frequency: draft.frequency,
    threshold: draft.threshold,
    exception: draft.exception,
    sanctionOrConsequence: draft.sanctionOrConsequence,
    sector: draft.sector,
    extractionConfidence: draft.confidence,
    provenance: {
      kind: 'derived',
      evidenceIds: [passage.id],
      confidence: draft.confidence,
      note: draft.provenanceNote,
    },
    reviewStatus: 'pending',
    validationIssues: [],
    reviewerNote: null,
    materializedStakeholderId: null,
    materializedObligationId: null,
    extractionModelManifest: draft.modelManifest ? structuredClone(draft.modelManifest) : null,
    extractionPromptManifest: draft.promptManifest ? structuredClone(draft.promptManifest) : null,
    createdAt,
    reviewedAt: null,
  };
  candidate.validationIssues = validateCandidate(candidate);
  return candidate;
}

function validateCandidate(candidate: CompilerCandidate): string[] {
  const issues: string[] = [];
  if (!candidate.actorCandidate.trim()) issues.push('actor_candidate_required');
  if (!candidate.action.trim()) issues.push('action_required');
  if (!candidate.passageId || !candidate.sourceAnchor.documentId)
    issues.push('source_anchor_required');
  if (candidate.extractionConfidence < 0.65) issues.push('low_confidence_review_required');
  return issues;
}

function mergeDrafts(primary: CandidateDraft[], secondary: CandidateDraft[]): CandidateDraft[] {
  const output = [...primary];
  const seen = new Set(primary.map(draftFingerprint));
  for (const draft of secondary) {
    const fingerprint = draftFingerprint(draft);
    if (!seen.has(fingerprint)) {
      seen.add(fingerprint);
      output.push(draft);
    }
  }
  return output.slice(0, 30);
}

function draftFingerprint(
  candidate: Pick<CandidateDraft, 'modality' | 'actorCandidate' | 'action'>,
) {
  return `${candidate.modality}|${normalizeActor(candidate.actorCandidate)}|${candidate.action.toLowerCase()}`;
}

function candidateFingerprint(candidate: CompilerCandidate): string {
  return `${candidate.passageId}|${draftFingerprint(candidate)}`;
}

function promptExcerpt(text: string, maxTokens = 3_000): string {
  const tokenLikeSegments = text.match(/\S+\s*/gu) ?? [];
  if (tokenLikeSegments.length <= maxTokens) return text;
  const headCount = Math.floor(maxTokens * 0.76);
  const tailCount = maxTokens - headCount;
  return `${tokenLikeSegments.slice(0, headCount).join('')}\n\n[... bagian tengah passage dipotong untuk batas konteks model ...]\n\n${tokenLikeSegments.slice(-tailCount).join('')}`;
}

function cleanActor(value: string): string {
  return value
    .replace(/^(?:pasal\s+\d+[a-z]?\s*)/iu, '')
    .replace(/^(?:setiap|para)\s+/iu, '')
    .replace(/^[,;:\s]+|[,;:\s]+$/g, '')
    .slice(0, 500);
}

function normalizeActor(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('id-ID').replace(/\s+/g, ' ').trim();
}

function extract(value: string, expression: RegExp): string | null {
  return expression.exec(value)?.[1]?.trim().slice(0, 2_000) ?? null;
}

function rolesFor(modality: ClauseModality): Stakeholder['roles'] {
  if (modality === 'authority') return ['regulator'];
  if (modality === 'right') return ['affected_group'];
  return ['regulated_entity'];
}

const REVIEW_EDITABLE_FIELDS = [
  'actorCandidate',
  'action',
  'object',
  'trigger',
  'deadline',
  'frequency',
  'threshold',
  'exception',
  'sanctionOrConsequence',
  'sector',
] as const;

function candidateEdits(current: CompilerCandidate, input: ReviewCandidateInput): string[] {
  return REVIEW_EDITABLE_FIELDS.filter(
    (field) => input[field] !== undefined && input[field] !== current[field],
  );
}

function buildCompilerManifests(accepted: CompilerCandidate[]): CompilerGenerationManifest[] {
  const groups = new Map<string, CompilerGenerationManifest>();
  for (const candidate of accepted) {
    const modelManifest = candidate.extractionModelManifest;
    const promptManifest = candidate.extractionPromptManifest;
    if (!modelManifest || !promptManifest) continue;
    const key = JSON.stringify([modelManifest, promptManifest]);
    const current = groups.get(key) ?? {
      modelManifest: structuredClone(modelManifest),
      promptManifest: structuredClone(promptManifest),
      candidateIds: [],
    };
    current.candidateIds.push(candidate.id);
    groups.set(key, current);
  }
  return [...groups.values()]
    .map((entry) => ({ ...entry, candidateIds: entry.candidateIds.sort() }))
    .sort((left, right) =>
      JSON.stringify([left.modelManifest, left.promptManifest]).localeCompare(
        JSON.stringify([right.modelManifest, right.promptManifest]),
      ),
    );
}
