import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import { ModelGatewayService } from '../ai/model-gateway.service';
import { CompilerService } from '../compiler/compiler.service';
import type {
  CompilerCandidate,
  DocumentRecord,
  GraphChangeSet,
  ProjectGraphOverlay,
} from '../domain/model';
import { JobsService } from '../jobs/jobs.service';
import { AuditService } from '../persistence/audit.service';
import { ContextPackRegistryService } from '../persistence/context-pack-registry.service';
import { DatabaseManagerService } from '../persistence/database-manager.service';
import { EvidenceStateService } from '../persistence/evidence-state.service';
import { json, readJsonRow } from '../persistence/json-store';
import { ProjectsService } from '../projects/projects.service';
import { GraphCompositionService } from './graph-composition.service';

describe('versioned baseline and reviewed graph composition', () => {
  let dataDirectory: string;
  let databases: DatabaseManagerService;
  let contextPacks: ContextPackRegistryService;
  let projects: ProjectsService;
  let graph: GraphCompositionService;
  let projectId: string;
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-graph-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-token-for-graph-composition';
    const config = new RuntimeConfigService();
    databases = new DatabaseManagerService(config);
    contextPacks = new ContextPackRegistryService(config);
    const audit = new AuditService(databases);
    projects = new ProjectsService(databases, audit, undefined, contextPacks);
    const compiler = compilerReviewStub(databases);
    graph = new GraphCompositionService(databases, projects, contextPacks, compiler, audit);
    projectId = projects.create({
      name: 'Analisis regulasi terbaru',
      description: '',
      policyQuestion: 'Apa dampak aturan terbaru?',
      classification: 'public',
      retentionDays: 180,
    }).id;
  });

  afterEach(() => {
    contextPacks.onModuleDestroy();
    databases.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
    restore('REGUSIM_LOCAL_TOKEN', previous.localToken);
  });

  it('binds an immutable baseline with evidence searchable before any upload', () => {
    const binding = projects.get(projectId).baselineBinding!;

    expect(binding.version).toBe('1.0.1');
    expect(binding.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(contextPacks.listEvidence(binding)).toHaveLength(3);
    expect(contextPacks.searchEvidence(binding, 'simulasi snapshot', 10)).not.toHaveLength(0);

    const composition = graph.compose(projectId);
    expect(composition.baseline).toEqual(binding);
    expect(composition.nodes.length).toBeGreaterThan(0);
    expect(composition.nodes.every((node) => node.origin === 'baseline')).toBe(true);
    expect(composition.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('creates and approves a focus-regulation policy delta without an old regulation upload', () => {
    const document = seedDocumentAndCandidate(databases, projectId, 'focus_regulation');

    const focus = graph.listFocusRegulations(projectId);
    const [delta] = graph.listPolicyDeltas(projectId);
    expect(focus).toMatchObject([{ documentId: document.id, status: 'ready' }]);
    expect(delta).toMatchObject({
      documentId: document.id,
      reviewStatus: 'pending',
      baseline: projects.get(projectId).baselineBinding,
    });
    expect(delta?.operations.length).toBeGreaterThan(0);
    expect(delta?.operations.every((operation) => operation.changeStatus === 'added')).toBe(true);

    const approved = graph.reviewPolicyDelta(projectId, delta!.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Disetujui untuk simulasi fixture.',
    });
    expect(approved.reviewStatus).toBe('approved');
    expect(
      approved.operations.every((operation) => operation.after?.origin === 'focus_regulation'),
    ).toBe(true);

    const composition = graph.compose(projectId);
    expect(composition.approvedPolicyDeltaIds).toContain(delta!.id);
    expect(composition.nodes.some((node) => node.origin === 'focus_regulation')).toBe(true);
    expect(
      composition.nodes
        .filter((node) => node.origin === 'focus_regulation')
        .every((node) => node.provenance[0]?.documentId === document.id),
    ).toBe(true);
  });

  it('classifies a uniquely matched rule with changed terms as modified and keeps provenance', () => {
    const context = seedDocumentAndCandidate(databases, projectId, 'context');
    const [changeSet] = graph.listChangeSets(projectId);
    graph.reviewChangeSet(projectId, changeSet!.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Context fixture disetujui.',
    });
    const focus = seedDocumentAndCandidate(databases, projectId, 'focus_regulation', {
      action: 'melaporkan insiden paling lambat 12 jam',
      deadline: '12 jam',
      excerpt: 'Penyelenggara wajib melaporkan insiden paling lambat 12 jam.',
    });

    const delta = graph.listPolicyDeltas(projectId).find((entry) => entry.documentId === focus.id)!;
    const modified = delta.operations.filter((operation) => operation.changeStatus === 'modified');

    expect(modified.length).toBeGreaterThan(0);
    expect(modified.some((operation) => operation.action === 'modify')).toBe(true);
    expect(modified.every((operation) => operation.provenance[0]?.documentId === focus.id)).toBe(
      true,
    );
    expect(
      modified.some(
        (operation) =>
          operation.after?.provenance.some((entry) => entry.documentId === context.id) &&
          operation.after.provenance.some((entry) => entry.documentId === focus.id),
      ),
    ).toBe(true);
  });

  it('only classifies removal when explicit repeal evidence identifies one rule', () => {
    seedDocumentAndCandidate(databases, projectId, 'context');
    const [changeSet] = graph.listChangeSets(projectId);
    graph.reviewChangeSet(projectId, changeSet!.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Context fixture disetujui.',
    });
    const focus = seedDocumentAndCandidate(databases, projectId, 'focus_regulation', {
      action: 'laporan insiden dicabut',
      excerpt: 'Kewajiban laporan insiden dinyatakan tidak berlaku dan dicabut.',
    });

    const delta = graph.listPolicyDeltas(projectId).find((entry) => entry.documentId === focus.id)!;
    const removed = delta.operations.filter((operation) => operation.changeStatus === 'removed');

    expect(removed.length).toBeGreaterThan(0);
    expect(removed.every((operation) => operation.action === 'remove')).toBe(true);
    expect(removed.every((operation) => operation.after === null)).toBe(true);
    expect(removed.every((operation) => operation.provenance[0]?.documentId === focus.id)).toBe(
      true,
    );
  });

  it('marks ambiguous stable actor identities as conflict and blocks approval', () => {
    seedDocumentAndCandidate(databases, projectId, 'context');
    let changeSet = graph.listChangeSets(projectId).at(-1)!;
    graph.reviewChangeSet(projectId, changeSet.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Context pertama.',
    });
    seedDocumentAndCandidate(databases, projectId, 'context');
    changeSet = graph.listChangeSets(projectId).find((entry) => entry.reviewStatus === 'pending')!;
    graph.reviewChangeSet(projectId, changeSet.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Context kedua.',
    });
    const focus = seedDocumentAndCandidate(databases, projectId, 'focus_regulation', {
      action: 'melaporkan insiden paling lambat 12 jam',
      deadline: '12 jam',
    });

    const delta = graph.listPolicyDeltas(projectId).find((entry) => entry.documentId === focus.id)!;
    expect(delta.operations.every((operation) => operation.changeStatus === 'conflict')).toBe(true);
    expect(() =>
      graph.reviewPolicyDelta(projectId, delta.id, {
        reviewStatus: 'approved',
        reviewerNote: 'Tidak boleh lolos.',
      }),
    ).toThrow(/belum dapat disetujui/iu);
  });

  it('excludes insufficient extraction evidence while approving verified policy-delta candidates', () => {
    const focus = seedDocumentAndCandidate(databases, projectId, 'focus_regulation', {
      extractionConfidence: 0.4,
      validationIssues: ['low_confidence_review_required'],
    });

    const delta = graph.listPolicyDeltas(projectId).find((entry) => entry.documentId === focus.id)!;
    expect(delta.operations.every((operation) => operation.changeStatus === 'unverified')).toBe(
      true,
    );
    expect(delta.operations.every((operation) => operation.diagnostic)).toBe(true);
    const approved = graph.reviewPolicyDelta(projectId, delta.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Evidence tidak cukup dikecualikan dari snapshot.',
    });
    expect(approved.reviewStatus).toBe('approved');
    expect(approved.operations).toEqual([]);
    expect(
      readJsonRow<CompilerCandidate>(
        databases.get(projectId),
        'SELECT data_json FROM compiler_candidates WHERE id = ?',
        delta.candidateIds[0]!,
      ),
    ).toMatchObject({ reviewStatus: 'rejected' });
  });

  it('does not infer removal without explicit repeal evidence', () => {
    seedDocumentAndCandidate(databases, projectId, 'context');
    const [changeSet] = graph.listChangeSets(projectId);
    graph.reviewChangeSet(projectId, changeSet!.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Context fixture disetujui.',
    });
    const focus = seedDocumentAndCandidate(databases, projectId, 'focus_regulation', {
      action: 'laporan insiden',
      excerpt: 'Dokumen hanya menyebut laporan insiden.',
    });

    const delta = graph.listPolicyDeltas(projectId).find((entry) => entry.documentId === focus.id)!;
    expect(delta.operations.some((operation) => operation.changeStatus === 'removed')).toBe(false);
  });

  it('keeps context candidates out of the composed graph when the change set is rejected', () => {
    const document = seedDocumentAndCandidate(databases, projectId, 'context');
    const [changeSet] = graph.listChangeSets(projectId);

    graph.reviewChangeSet(projectId, changeSet!.id, {
      reviewStatus: 'rejected',
      reviewerNote: 'Evidence belum memadai.',
    });

    const composition = graph.compose(projectId);
    expect(composition.approvedOverlayIds).toEqual([]);
    expect(
      composition.nodes.some((node) =>
        node.provenance.some((provenance) => provenance.documentId === document.id),
      ),
    ).toBe(false);
  });

  it('composes a scenario graph from exactly the selected approved policy delta IDs', () => {
    const firstDocument = seedDocumentAndCandidate(databases, projectId, 'focus_regulation');
    const [firstDelta] = graph.listPolicyDeltas(projectId);
    graph.reviewPolicyDelta(projectId, firstDelta!.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Delta pertama disetujui.',
    });

    const secondDocument = seedDocumentAndCandidate(databases, projectId, 'focus_regulation', {
      actorCandidate: 'Penyelenggara Kedua',
    });
    const secondDelta = graph
      .listPolicyDeltas(projectId)
      .find((delta) => delta.documentId === secondDocument.id)!;
    graph.reviewPolicyDelta(projectId, secondDelta.id, {
      reviewStatus: 'approved',
      reviewerNote: 'Delta kedua disetujui.',
    });

    const scope = {
      approvedPolicyDeltaIds: [firstDelta!.id],
      stakeholderIds: [],
      obligationIds: [],
      assignmentIds: [],
    };
    const scoped = graph.compose(projectId, scope);
    const repeated = graph.compose(projectId, scope);
    const allApproved = graph.compose(projectId);

    expect(scoped.approvedPolicyDeltaIds).toEqual([firstDelta!.id]);
    expect(scoped.snapshotHash).toBe(repeated.snapshotHash);
    expect(scoped.snapshotHash).not.toBe(allApproved.snapshotHash);
    expect(
      scoped.nodes.some((node) =>
        node.provenance.some((entry) => entry.documentId === firstDocument.id),
      ),
    ).toBe(true);
    expect(
      [...scoped.nodes, ...scoped.edges].some((element) =>
        element.provenance.some((entry) => entry.documentId === secondDocument.id),
      ),
    ).toBe(false);
  });

  it('rolls candidate materialization and proposal status back when overlay creation fails', () => {
    seedDocumentAndCandidate(databases, projectId, 'context');
    const [changeSet] = graph.listChangeSets(projectId);
    const database = databases.get(projectId);
    const now = new Date().toISOString();
    const collision: ProjectGraphOverlay = {
      id: randomUUID(),
      projectId,
      changeSetId: changeSet!.id,
      version: 999,
      operations: [],
      approvedAt: now,
    };
    database
      .prepare(
        `INSERT INTO project_graph_overlays(
           id, project_id, change_set_id, version, data_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(collision.id, projectId, changeSet!.id, collision.version, json(collision), now);
    const config = new RuntimeConfigService();
    const evidenceState = new EvidenceStateService(databases);
    const realCompiler = new CompilerService(
      databases,
      projects,
      new JobsService(databases),
      new ModelGatewayService(config),
      new AuditService(databases),
      evidenceState,
    );
    const atomicGraph = new GraphCompositionService(
      databases,
      projects,
      contextPacks,
      realCompiler,
      new AuditService(databases),
    );

    expect(() =>
      atomicGraph.reviewChangeSet(projectId, changeSet!.id, {
        reviewStatus: 'approved',
        reviewerNote: 'This must roll back.',
      }),
    ).toThrow();

    expect(
      readJsonRow<GraphChangeSet>(
        database,
        'SELECT data_json FROM graph_change_sets WHERE id = ?',
        changeSet!.id,
      ),
    ).toMatchObject({ reviewStatus: 'pending' });
    expect(
      readJsonRow<CompilerCandidate>(
        database,
        'SELECT data_json FROM compiler_candidates WHERE id = ?',
        changeSet!.candidateIds[0]!,
      ),
    ).toMatchObject({
      reviewStatus: 'pending',
      materializedStakeholderId: null,
      materializedObligationId: null,
    });
    for (const table of ['stakeholders', 'obligations', 'stakeholder_obligations']) {
      expect(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toMatchObject({
        count: 0,
      });
    }
  });
});

function seedDocumentAndCandidate(
  databases: DatabaseManagerService,
  projectId: string,
  role: 'context' | 'focus_regulation',
  overrides: CandidateSeedOverrides = {},
): DocumentRecord {
  const now = new Date().toISOString();
  const document: DocumentRecord = {
    id: randomUUID(),
    projectId,
    originalName: `${role}.md`,
    storedName: `${randomUUID()}.md`,
    kind: 'md',
    role,
    roleDeclared: true,
    sha256: crypto.randomUUID().replaceAll('-', '').padEnd(64, '0'),
    sizeBytes: 256,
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
  const passageId = randomUUID();
  const anchor = {
    documentId: document.id,
    page: null,
    section: 'Pasal 1',
    paragraph: 1,
    startOffset: 0,
    endOffset: 80,
    excerpt: overrides.excerpt ?? 'Penyelenggara wajib melaporkan insiden paling lambat 24 jam.',
  };
  const candidate: CompilerCandidate = {
    id: randomUUID(),
    projectId,
    passageId,
    sourceAnchor: anchor,
    modality: overrides.modality ?? 'obligation',
    actorCandidate: overrides.actorCandidate ?? 'Penyelenggara',
    action: overrides.action ?? 'melaporkan insiden paling lambat 24 jam',
    object: overrides.object === undefined ? 'laporan insiden' : overrides.object,
    trigger: 'insiden material',
    deadline: overrides.deadline === undefined ? '24 jam' : overrides.deadline,
    frequency: null,
    threshold: null,
    exception: null,
    sanctionOrConsequence: null,
    sector: 'keuangan',
    extractionConfidence: overrides.extractionConfidence ?? 0.82,
    provenance: {
      kind: 'derived',
      evidenceIds: [passageId],
      note: 'fixture',
      confidence: overrides.extractionConfidence ?? 0.82,
    },
    reviewStatus: 'pending',
    validationIssues: overrides.validationIssues ?? [],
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
      `INSERT INTO passages(
         id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(passageId, projectId, document.id, 0, anchor.excerpt, json(['Pasal 1']), json(anchor));
  database
    .prepare(
      `INSERT INTO compiler_candidates(
         id, project_id, passage_id, review_status, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(candidate.id, projectId, passageId, candidate.reviewStatus, json(candidate), now, now);
  return document;
}

type CandidateSeedOverrides = {
  modality?: CompilerCandidate['modality'];
  actorCandidate?: string;
  action?: string;
  object?: string | null;
  deadline?: string | null;
  extractionConfidence?: number;
  validationIssues?: string[];
  excerpt?: string;
};

function compilerReviewStub(databases: DatabaseManagerService): CompilerService {
  return {
    review(
      projectId: string,
      candidateId: string,
      input: Parameters<CompilerService['review']>[2],
    ) {
      const database = databases.get(projectId);
      const current = readJsonRow<CompilerCandidate>(
        database,
        'SELECT data_json FROM compiler_candidates WHERE project_id = ? AND id = ?',
        projectId,
        candidateId,
      )!;
      const updated: CompilerCandidate = {
        ...current,
        reviewStatus: input.reviewStatus,
        reviewerNote: input.reviewerNote,
        reviewedAt: new Date().toISOString(),
      };
      database
        .prepare(
          'UPDATE compiler_candidates SET review_status = ?, data_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(updated.reviewStatus, json(updated), updated.reviewedAt, updated.id);
      return updated;
    },
  } as unknown as CompilerService;
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
