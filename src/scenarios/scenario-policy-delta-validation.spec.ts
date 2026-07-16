import { describe, expect, it } from 'vitest';
import type { EvidenceSnapshotResponse } from '../contracts/api-contract';
import type {
  CompilerCandidate,
  DocumentRecord,
  FocusRegulation,
  PolicyDelta,
} from '../domain/model';
import {
  makeAssignment,
  makeObligation,
  makeSnapshot,
  makeStakeholder,
} from '../../test/fixtures/simulation';
import { validateScenario, type ScenarioValidationContext } from './scenario-validation';

const NOW = '2026-07-16T12:00:00.000Z';

describe('focus policy delta scenario invariants', () => {
  it('rejects an approved focus delta that has no materialized obligation/assignment', () => {
    const fixture = policyDeltaFixture({ materialized: false, selected: false });

    const validation = validateScenario(fixture.scenario, fixture.context);

    expect(validation.valid).toBe(false);
    expect(validation.errors).toContainEqual(
      expect.objectContaining({ code: 'POLICY_DELTA_MATERIALIZATION_REQUIRED' }),
    );
  });

  it('rejects a materialized delta when its obligation and assignment are not selected', () => {
    const fixture = policyDeltaFixture({ materialized: true, selected: false });

    const validation = validateScenario(fixture.scenario, fixture.context);

    expect(validation.valid).toBe(false);
    expect(validation.errors).toContainEqual(
      expect.objectContaining({ code: 'POLICY_DELTA_INPUT_REQUIRED', path: 'assignmentIds' }),
    );
  });

  it('accepts a focus delta only when its materialized obligation and matching assignment are selected', () => {
    const fixture = policyDeltaFixture({ materialized: true, selected: true });

    const validation = validateScenario(fixture.scenario, fixture.context);

    expect(validation.errors).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'POLICY_DELTA_MATERIALIZATION_REQUIRED' }),
        expect.objectContaining({ code: 'POLICY_DELTA_INPUT_REQUIRED' }),
      ]),
    );
    expect(validation.valid).toBe(true);
  });
});

function policyDeltaFixture(options: { materialized: boolean; selected: boolean }) {
  const stakeholder = makeStakeholder('stakeholder-delta');
  const obligation = makeObligation('obligation-delta');
  const assignment = makeAssignment('assignment-delta', stakeholder.id, obligation.id);
  const unrelatedStakeholder = makeStakeholder('stakeholder-unrelated');
  const unrelatedObligation = makeObligation('obligation-unrelated');
  const unrelatedAssignment = makeAssignment(
    'assignment-unrelated',
    unrelatedStakeholder.id,
    unrelatedObligation.id,
  );
  const selectedStakeholder = options.selected ? stakeholder : unrelatedStakeholder;
  const selectedObligation = options.selected ? obligation : unrelatedObligation;
  const selectedAssignment = options.selected ? assignment : unrelatedAssignment;
  const snapshot = makeSnapshot({
    stakeholders: [selectedStakeholder],
    obligations: [selectedObligation],
    assignments: [selectedAssignment],
  });
  const document = focusDocument();
  snapshot.scenario.selectedDocumentIds = [document.id];
  snapshot.scenario.evidenceSnapshotVersion = 'evidence-focus-v1';
  const candidate = compilerCandidate(
    document.id,
    options.materialized ? stakeholder.id : null,
    options.materialized ? obligation.id : null,
  );
  const focus: FocusRegulation = {
    id: 'focus-1',
    projectId: snapshot.scenario.projectId,
    documentId: document.id,
    baseline: baseline(),
    status: 'ready',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const delta: PolicyDelta = {
    id: 'delta-1',
    projectId: snapshot.scenario.projectId,
    focusRegulationId: focus.id,
    documentId: document.id,
    baseline: baseline(),
    candidateIds: [candidate.id],
    reviewStatus: 'approved',
    reviewerNote: 'Approved fixture.',
    operations: [],
    createdAt: NOW,
    reviewedAt: NOW,
  };
  const evidence: EvidenceSnapshotResponse = {
    version: 'evidence-focus-v1',
    projectId: snapshot.scenario.projectId,
    documentHashes: [document.sha256],
    acceptedCandidateIds: [candidate.id],
    stakeholderModelVersion: 'stakeholders-v1',
    createdAt: NOW,
    valid: true,
    invalidatedAt: null,
    invalidationReason: null,
  };
  const context: ScenarioValidationContext = {
    documents: [document],
    stakeholders: [selectedStakeholder],
    obligations: [selectedObligation],
    assignments: [selectedAssignment],
    evidenceSnapshots: [evidence],
    focusRegulations: [focus],
    policyDeltas: [delta],
    compilerCandidates: [candidate],
    ruleSet: snapshot.ruleSet,
  };
  return { scenario: snapshot.scenario, context };
}

function focusDocument(): DocumentRecord {
  return {
    id: 'document-focus',
    projectId: 'project-1',
    originalName: 'regulasi-baru.md',
    storedName: 'document-focus.md',
    kind: 'md',
    role: 'focus_regulation',
    roleDeclared: true,
    sha256: 'a'.repeat(64),
    sizeBytes: 128,
    issuer: 'Regulator Fixture',
    title: 'Regulasi Baru',
    number: 'FIX/1/2026',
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
    importedAt: NOW,
  };
}

function compilerCandidate(
  documentId: string,
  materializedStakeholderId: string | null,
  materializedObligationId: string | null,
): CompilerCandidate {
  return {
    id: 'candidate-focus',
    projectId: 'project-1',
    passageId: 'passage-focus',
    sourceAnchor: {
      documentId,
      page: null,
      section: 'Pasal 1',
      paragraph: 1,
      startOffset: 0,
      endOffset: 20,
      excerpt: 'Penyelenggara wajib melapor.',
    },
    modality: 'obligation',
    actorCandidate: 'Penyelenggara',
    action: 'melapor',
    object: 'insiden',
    trigger: null,
    deadline: null,
    frequency: null,
    threshold: null,
    exception: null,
    sanctionOrConsequence: null,
    sector: 'keuangan',
    extractionConfidence: 0.9,
    provenance: { kind: 'evidence', evidenceIds: ['passage-focus'] },
    reviewStatus: 'accepted',
    validationIssues: [],
    reviewerNote: 'Approved fixture.',
    materializedStakeholderId,
    materializedObligationId,
    extractionModelManifest: null,
    extractionPromptManifest: null,
    createdAt: NOW,
    reviewedAt: NOW,
  };
}

function baseline() {
  return {
    packId: 'baseline-fixture',
    version: '1.0.0',
    snapshotHash: 'b'.repeat(64),
    boundAt: NOW,
  };
}
