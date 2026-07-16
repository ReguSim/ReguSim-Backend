import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { EvidenceSnapshotResponse } from '../../src/contracts/api-contract';
import { RuntimeConfigService } from '../../src/config/runtime-config.service';
import type {
  CompilerCandidate,
  Distribution,
  DocumentRecord,
  FocusRegulation,
  Obligation,
  PolicyDelta,
  Project,
  Provenance,
  Stakeholder,
  StakeholderObligation,
} from '../../src/domain/model';
import { JobsService } from '../../src/jobs/jobs.service';
import { AuditService } from '../../src/persistence/audit.service';
import { DatabaseManagerService } from '../../src/persistence/database-manager.service';
import { EvidenceStateService } from '../../src/persistence/evidence-state.service';
import { json, readJsonRow } from '../../src/persistence/json-store';
import { ProjectsService } from '../../src/projects/projects.service';
import { ScenariosService } from '../../src/scenarios/scenarios.service';
import { SimulationBatchExecutor } from '../../src/simulations/simulation-batch.executor';
import { SimulationsService } from '../../src/simulations/simulations.service';

const NOW = '2026-07-14T00:00:00.000Z';
const previousEnvironment = {
  nodeEnv: process.env.NODE_ENV,
  dataDirectory: process.env.REGUSIM_DATA_DIR,
  localToken: process.env.REGUSIM_LOCAL_TOKEN,
};

export interface ApplicationSliceFixture {
  dataDirectory: string;
  databases: DatabaseManagerService;
  audit: AuditService;
  projects: ProjectsService;
  jobs: JobsService;
  scenarios: ScenariosService;
  simulations: SimulationsService;
  ids: {
    projectId: string;
    documentId: string;
    stakeholderId: string;
    obligationId: string;
    assignmentId: string;
    evidenceVersion: string;
  };
  dispose: () => void;
}

export type RunnableScenarioInput = Parameters<ScenariosService['upsert']>[2];

export function createApplicationSliceFixture(): ApplicationSliceFixture {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-simulation-app-'));
  process.env.NODE_ENV = 'test';
  process.env.REGUSIM_DATA_DIR = dataDirectory;
  process.env.REGUSIM_LOCAL_TOKEN = 'test-local-token-for-simulation-app';
  const config = new RuntimeConfigService();
  const databases = new DatabaseManagerService(config);
  const audit = new AuditService(databases);
  const evidenceState = new EvidenceStateService(databases);
  const projects = new ProjectsService(databases, audit, evidenceState);
  const jobs = new JobsService(databases);
  const scenarios = new ScenariosService(databases, projects, audit, evidenceState);
  const simulations = new SimulationsService(
    databases,
    projects,
    audit,
    jobs,
    scenarios,
    new SimulationBatchExecutor(),
  );
  const project = projects.create({
    name: 'Fixture Analisis Pelaporan Insiden',
    description: 'Synthetic application-layer fixture.',
    policyQuestion: 'Bagaimana kesiapan pemenuhan kewajiban pelaporan insiden?',
    classification: 'public',
    retentionDays: 180,
  });
  const ids = seedProjectModel(databases, project.id);
  return {
    dataDirectory,
    databases,
    audit,
    projects,
    jobs,
    scenarios,
    simulations,
    ids: { projectId: project.id, ...ids },
    dispose: () => {
      databases.onModuleDestroy();
      rmSync(dataDirectory, { recursive: true, force: true });
      restoreEnvironment('NODE_ENV', previousEnvironment.nodeEnv);
      restoreEnvironment('REGUSIM_DATA_DIR', previousEnvironment.dataDirectory);
      restoreEnvironment('REGUSIM_LOCAL_TOKEN', previousEnvironment.localToken);
    },
  };
}

export function runnableScenarioInput(
  fixture: ApplicationSliceFixture,
  overrides: Partial<RunnableScenarioInput> = {},
): RunnableScenarioInput {
  const provenance = analystProvenance();
  return {
    name: 'Scenario pelaporan insiden',
    policyObjective: 'Menguji kesiapan pelaporan insiden secara terarah.',
    startDate: '2026-07-14',
    horizonDays: 30,
    selectedDocumentIds: [fixture.ids.documentId],
    stakeholderIds: [fixture.ids.stakeholderId],
    obligationIds: [fixture.ids.obligationId],
    assignmentIds: [fixture.ids.assignmentId],
    parameters: [
      parameter('enforcement_intensity', 0.7, provenance),
      parameter('sanction_severity', 0.6, provenance),
      parameter('guidance_clarity', 0.75, provenance),
      parameter('support_incentive_level', 0.55, provenance),
      parameter('timeline_pressure', 0.35, provenance),
    ],
    events: [
      {
        id: randomUUID(),
        atDay: 1,
        type: 'effective_date_reached',
        sourceStakeholderId: null,
        targetStakeholderIds: [fixture.ids.stakeholderId],
        targetObligationIds: [fixture.ids.obligationId],
        severity: fixed(0.8),
        payload: {},
        provenance,
      },
      {
        id: randomUUID(),
        atDay: 15,
        type: 'deadline_approaching',
        sourceStakeholderId: null,
        targetStakeholderIds: [fixture.ids.stakeholderId],
        targetObligationIds: [fixture.ids.obligationId],
        severity: fixed(0.65),
        payload: {},
        provenance,
      },
    ],
    ruleSetVersion: '1.0.0',
    randomSeed: 7_310_021,
    runCount: 8,
    author: 'Analis Fixture',
    ...structuredClone(overrides),
  };
}

export function insertEvidenceSnapshot(
  fixture: ApplicationSliceFixture,
  version = `evidence-${randomUUID()}`,
  createdAt = new Date(Date.now() + 1_000).toISOString(),
): EvidenceSnapshotResponse {
  const snapshot: EvidenceSnapshotResponse = {
    version,
    projectId: fixture.ids.projectId,
    documentHashes: ['a'.repeat(64)],
    acceptedCandidateIds: [randomUUID()],
    stakeholderModelVersion: `stakeholders-${version}`,
    createdAt,
    valid: true,
    invalidatedAt: null,
    invalidationReason: null,
  };
  fixture.databases
    .get(fixture.ids.projectId)
    .prepare(
      `INSERT INTO evidence_snapshots(id, project_id, version, data_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), fixture.ids.projectId, snapshot.version, json(snapshot), createdAt);
  return snapshot;
}

function seedProjectModel(databases: DatabaseManagerService, projectId: string) {
  const database = databases.get(projectId);
  const baseline = readJsonRow<Project>(
    database,
    'SELECT data_json FROM projects WHERE id = ?',
    projectId,
  )?.baselineBinding;
  if (!baseline) throw new Error('Application fixture requires a baseline binding.');
  const documentId = randomUUID();
  const passageId = randomUUID();
  const candidateId = randomUUID();
  const stakeholderId = randomUUID();
  const obligationId = randomUUID();
  const assignmentId = randomUUID();
  const evidenceVersion = `evidence-${randomUUID()}`;
  const provenance = analystProvenance();
  const document: DocumentRecord = {
    id: documentId,
    projectId,
    originalName: 'regulasi-sintetis.md',
    storedName: `${documentId}.md`,
    kind: 'md',
    role: 'focus_regulation',
    roleDeclared: true,
    sha256: 'a'.repeat(64),
    sizeBytes: 1_024,
    issuer: 'Regulator Sintetis',
    title: 'Ketentuan Pelaporan Insiden Sintetis',
    number: 'SYN-1/2026',
    publishedAt: '2026-07-01',
    effectiveAt: '2026-07-15',
    officialStatus: 'official',
    version: '1',
    language: 'id',
    parserVersion: 'fixture-parser-v1',
    status: 'ready',
    warnings: [],
    passageCount: 1,
    pageCount: null,
    hasTextLayer: true,
    ocrGenerated: false,
    importedAt: NOW,
  };
  const stakeholder: Stakeholder = {
    id: stakeholderId,
    projectId,
    name: 'Penyelenggara Sintetis',
    aliases: [],
    type: 'penyelenggara',
    sector: 'keuangan',
    jurisdiction: 'Indonesia',
    roles: ['regulated_entity'],
    attributes: [
      attribute('technology_capacity', 0.75, provenance),
      attribute('people_capacity', 0.7, provenance),
      attribute('process_maturity', 0.72, provenance),
      attribute('budget_capacity', 0.68, provenance),
      attribute('data_readiness', 0.74, provenance),
      attribute('legal_exposure', 0.8, provenance),
      attribute('sanction_exposure', 0.7, provenance),
      attribute('incentive_alignment', 0.6, provenance),
      attribute('compliance_cost', 0.35, provenance),
      attribute('dependency_gap', 0.2, provenance),
      attribute('uncertainty', 0.25, provenance),
      attribute('operational_disruption', 0.2, provenance),
    ],
    provenance,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const obligation: Obligation = {
    id: obligationId,
    projectId,
    name: 'Pelaporan insiden',
    action: 'menyampaikan laporan insiden',
    object: 'laporan insiden',
    trigger: 'insiden material',
    deadline: '24 jam',
    exception: null,
    sanctionOrConsequence: 'teguran tertulis',
    sourceCandidateId: candidateId,
    provenance,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const assignment: StakeholderObligation = {
    id: assignmentId,
    projectId,
    stakeholderId,
    obligationId,
    initialState: 'not_assessed',
    mandatoryPrerequisiteAssignmentIds: [],
    exemptionConfirmed: false,
    provenance,
  };
  const evidence: EvidenceSnapshotResponse = {
    version: evidenceVersion,
    projectId,
    documentHashes: [document.sha256],
    acceptedCandidateIds: [candidateId],
    stakeholderModelVersion: 'stakeholder-model-v1',
    createdAt: NOW,
    valid: true,
    invalidatedAt: null,
    invalidationReason: null,
  };
  const focus: FocusRegulation = {
    id: randomUUID(),
    projectId,
    documentId,
    baseline,
    status: 'ready',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const sourceAnchor = {
    documentId,
    page: null,
    section: 'Pasal 1',
    paragraph: 1,
    startOffset: 0,
    endOffset: 57,
    excerpt: 'Penyelenggara Sintetis wajib menyampaikan laporan insiden.',
  };
  const candidate: CompilerCandidate = {
    id: candidateId,
    projectId,
    passageId,
    sourceAnchor,
    modality: 'obligation',
    actorCandidate: stakeholder.name,
    action: obligation.action,
    object: obligation.object,
    trigger: obligation.trigger,
    deadline: obligation.deadline,
    frequency: null,
    threshold: null,
    exception: obligation.exception,
    sanctionOrConsequence: obligation.sanctionOrConsequence,
    sector: stakeholder.sector,
    extractionConfidence: 0.9,
    provenance: {
      kind: 'derived',
      evidenceIds: [passageId],
      note: 'Synthetic materialized policy-delta fixture.',
      confidence: 0.9,
    },
    reviewStatus: 'accepted',
    validationIssues: [],
    reviewerNote: 'Synthetic approved policy-delta fixture.',
    materializedStakeholderId: stakeholderId,
    materializedObligationId: obligationId,
    extractionModelManifest: null,
    extractionPromptManifest: null,
    createdAt: NOW,
    reviewedAt: NOW,
  };
  const delta: PolicyDelta = {
    id: randomUUID(),
    projectId,
    focusRegulationId: focus.id,
    documentId,
    baseline,
    candidateIds: [candidateId],
    reviewStatus: 'approved',
    reviewerNote: 'Synthetic approved policy delta fixture.',
    operations: [],
    createdAt: NOW,
    reviewedAt: NOW,
  };

  database
    .prepare(
      `INSERT INTO documents(id, project_id, sha256, status, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(document.id, projectId, document.sha256, document.status, json(document), NOW, NOW);
  database
    .prepare(
      `INSERT INTO passages(
         id, project_id, document_id, ordinal, text, hierarchy_json, anchor_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      passageId,
      projectId,
      document.id,
      0,
      sourceAnchor.excerpt,
      json(['Pasal 1']),
      json(sourceAnchor),
    );
  database
    .prepare(
      `INSERT INTO compiler_candidates(
         id, project_id, passage_id, review_status, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(candidate.id, projectId, passageId, 'accepted', json(candidate), NOW, NOW);
  database
    .prepare(
      `INSERT INTO focus_regulations(
         id, project_id, document_id, status, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(focus.id, projectId, document.id, focus.status, json(focus), NOW, NOW);
  database
    .prepare(
      `INSERT INTO policy_deltas(
         id, project_id, focus_regulation_id, document_id, review_status,
         data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(delta.id, projectId, focus.id, document.id, 'approved', json(delta), NOW, NOW);
  database
    .prepare(
      `INSERT INTO stakeholders(id, project_id, normalized_name, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(stakeholder.id, projectId, 'penyelenggara sintetis', json(stakeholder), NOW, NOW);
  database
    .prepare(
      `INSERT INTO obligations(id, project_id, source_candidate_id, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(obligation.id, projectId, null, json(obligation), NOW, NOW);
  database
    .prepare(
      `INSERT INTO stakeholder_obligations(
         id, project_id, stakeholder_id, obligation_id, data_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(assignment.id, projectId, stakeholderId, obligationId, json(assignment), NOW, NOW);
  database
    .prepare(
      `INSERT INTO evidence_snapshots(id, project_id, version, data_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), projectId, evidence.version, json(evidence), NOW);
  return { documentId, stakeholderId, obligationId, assignmentId, evidenceVersion };
}

function analystProvenance(): Provenance {
  return {
    kind: 'analyst',
    evidenceIds: [],
    note: 'Synthetic application-layer test fixture.',
    confidence: 0.7,
  };
}

function fixed(value: number): Distribution {
  return { type: 'fixed', value };
}

function attribute(key: string, value: number, provenance: Provenance) {
  return { key, distribution: fixed(value), provenance: structuredClone(provenance) };
}

function parameter(key: string, value: number, provenance: Provenance) {
  return { key, distribution: fixed(value), provenance: structuredClone(provenance) };
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
