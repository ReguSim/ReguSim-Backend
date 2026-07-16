import type {
  EvidenceSnapshotResponse,
  ScenarioValidationResponse,
} from '../contracts/api-contract';
import type {
  CompilerCandidate,
  DocumentRecord,
  Obligation,
  RuleSet,
  Scenario,
  ScenarioEvent,
  Stakeholder,
  StakeholderObligation,
  FocusRegulation,
  PolicyDelta,
} from '../domain/model';

export interface ScenarioValidationContext {
  documents: DocumentRecord[];
  stakeholders: Stakeholder[];
  obligations: Obligation[];
  assignments: StakeholderObligation[];
  evidenceSnapshots: EvidenceSnapshotResponse[];
  focusRegulations?: FocusRegulation[];
  policyDeltas?: PolicyDelta[];
  compilerCandidates?: CompilerCandidate[];
  ruleSet: RuleSet;
}

const EXPECTED_PARAMETER_KEYS = [
  'enforcement_intensity',
  'sanction_severity',
  'guidance_clarity',
  'support_incentive_level',
] as const;

export function validateScenario(
  scenario: Scenario,
  context: ScenarioValidationContext,
): ScenarioValidationResponse {
  const errors: ScenarioValidationResponse['errors'] = [];
  const warnings: ScenarioValidationResponse['warnings'] = [];
  const addError = (code: string, message: string, path: string): void => {
    errors.push({ code, message, path });
  };
  const addWarning = (code: string, message: string, path: string): void => {
    warnings.push({ code, message, path });
  };

  validateBounds(scenario, addError);
  validateNonEmpty('selectedDocumentIds', scenario.selectedDocumentIds, addError);
  validateNonEmpty('stakeholderIds', scenario.stakeholderIds, addError);
  validateNonEmpty('obligationIds', scenario.obligationIds, addError);
  validateNonEmpty('assignmentIds', scenario.assignmentIds, addError);
  validateUniqueIds('selectedDocumentIds', scenario.selectedDocumentIds, addError);
  validateUniqueIds('stakeholderIds', scenario.stakeholderIds, addError);
  validateUniqueIds('obligationIds', scenario.obligationIds, addError);
  validateUniqueIds('assignmentIds', scenario.assignmentIds, addError);
  validateUniqueIds(
    'parameters',
    scenario.parameters.map((parameter) => parameter.key),
    addError,
  );
  validateUniqueIds(
    'events',
    scenario.events.map((event) => event.id),
    addError,
  );

  const documents = new Map(context.documents.map((entry) => [entry.id, entry]));
  const stakeholders = new Map(context.stakeholders.map((entry) => [entry.id, entry]));
  const obligations = new Map(context.obligations.map((entry) => [entry.id, entry]));
  const assignments = new Map(context.assignments.map((entry) => [entry.id, entry]));
  validateSelectedRecords(
    scenario.selectedDocumentIds,
    documents,
    'selectedDocumentIds',
    'DOCUMENT_NOT_FOUND',
    addError,
  );
  validateSelectedRecords(
    scenario.stakeholderIds,
    stakeholders,
    'stakeholderIds',
    'STAKEHOLDER_NOT_FOUND',
    addError,
  );
  validateSelectedRecords(
    scenario.obligationIds,
    obligations,
    'obligationIds',
    'OBLIGATION_NOT_FOUND',
    addError,
  );
  validateSelectedRecords(
    scenario.assignmentIds,
    assignments,
    'assignmentIds',
    'ASSIGNMENT_NOT_FOUND',
    addError,
  );

  for (const [index, documentId] of scenario.selectedDocumentIds.entries()) {
    const document = documents.get(documentId);
    if (document && document.status !== 'ready') {
      addError(
        'DOCUMENT_NOT_READY',
        `Dokumen ${documentId} belum berstatus ready.`,
        `selectedDocumentIds.${index}`,
      );
    }
  }

  const selectedStakeholders = new Set(scenario.stakeholderIds);
  const selectedObligations = new Set(scenario.obligationIds);
  const selectedAssignments = new Set(scenario.assignmentIds);
  for (const [index, assignmentId] of scenario.assignmentIds.entries()) {
    const assignment = assignments.get(assignmentId);
    if (!assignment) {
      continue;
    }
    if (!selectedStakeholders.has(assignment.stakeholderId)) {
      addError(
        'ASSIGNMENT_STAKEHOLDER_OUTSIDE_SCENARIO',
        `Stakeholder untuk assignment ${assignmentId} tidak dipilih.`,
        `assignmentIds.${index}`,
      );
    }
    if (!selectedObligations.has(assignment.obligationId)) {
      addError(
        'ASSIGNMENT_OBLIGATION_OUTSIDE_SCENARIO',
        `Obligation untuk assignment ${assignmentId} tidak dipilih.`,
        `assignmentIds.${index}`,
      );
    }
    for (const prerequisiteId of assignment.mandatoryPrerequisiteAssignmentIds) {
      if (prerequisiteId === assignment.id || !selectedAssignments.has(prerequisiteId)) {
        addError(
          'INVALID_ASSIGNMENT_PREREQUISITE',
          `Prerequisite ${prerequisiteId} untuk assignment ${assignmentId} tidak valid.`,
          `assignmentIds.${index}`,
        );
      }
    }
  }
  if (hasPrerequisiteCycle(scenario.assignmentIds, assignments)) {
    addError(
      'ASSIGNMENT_PREREQUISITE_CYCLE',
      'Rantai prerequisite assignment mengandung siklus.',
      'assignmentIds',
    );
  }

  validateEvents(scenario, selectedStakeholders, selectedObligations, assignments, addError);
  validateSnapshot(scenario, context, documents, addError, addWarning);
  validateSourceComposition(scenario, context, documents, addError);

  if (scenario.ruleSetVersion !== context.ruleSet.version) {
    addError(
      'RULE_SET_NOT_AVAILABLE',
      `Rule set ${scenario.ruleSetVersion} tidak tersedia pada runtime ini.`,
      'ruleSetVersion',
    );
  } else if (context.ruleSet.status !== 'approved') {
    addWarning(
      'RULE_SET_REQUIRES_DOMAIN_APPROVAL',
      'Rule set baseline masih berstatus draft dan harus ditinjau domain expert.',
      'ruleSetVersion',
    );
  }

  const parameterKeys = new Set(scenario.parameters.map((parameter) => parameter.key));
  for (const expectedKey of EXPECTED_PARAMETER_KEYS) {
    if (!parameterKeys.has(expectedKey)) {
      addWarning(
        'PARAMETER_DEFAULT_APPLIED',
        `Parameter ${expectedKey} tidak diisi; engine akan memakai default rule set yang tercatat.`,
        'parameters',
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    evidenceSnapshotVersion: scenario.evidenceSnapshotVersion,
  };
}

function validateSourceComposition(
  scenario: Scenario,
  context: ScenarioValidationContext,
  documents: Map<string, DocumentRecord>,
  addError: AddIssue,
): void {
  const selected = scenario.selectedDocumentIds
    .map((id) => documents.get(id))
    .filter((entry): entry is DocumentRecord => entry !== undefined);
  const focusDocuments = selected.filter(
    (document) => (document.role ?? 'context') === 'focus_regulation',
  );
  if (focusDocuments.length === 0) {
    addError(
      'FOCUS_REGULATION_REQUIRED',
      'Pilih sedikitnya satu focus regulation untuk menentukan policy delta simulasi.',
      'selectedDocumentIds',
    );
    return;
  }
  const focusRows = new Map(
    (context.focusRegulations ?? []).map((entry) => [entry.documentId, entry]),
  );
  const approvedDeltasByDocument = new Map<string, PolicyDelta[]>();
  for (const delta of context.policyDeltas ?? []) {
    if (delta.reviewStatus !== 'approved') continue;
    approvedDeltasByDocument.set(delta.documentId, [
      ...(approvedDeltasByDocument.get(delta.documentId) ?? []),
      delta,
    ]);
  }
  const candidates = new Map(
    (context.compilerCandidates ?? []).map((candidate) => [candidate.id, candidate]),
  );
  const selectedObligations = new Set(scenario.obligationIds);
  const selectedAssignments = new Set(scenario.assignmentIds);
  const selectedStakeholders = new Set(scenario.stakeholderIds);
  const assignments = new Map(context.assignments.map((assignment) => [assignment.id, assignment]));
  for (const document of focusDocuments) {
    const focus = focusRows.get(document.id);
    if (!focus || focus.status !== 'ready') {
      addError(
        'FOCUS_REGULATION_NOT_READY',
        `Focus regulation ${document.id} belum selesai diproses.`,
        'selectedDocumentIds',
      );
    }
    const approvedDeltas = approvedDeltasByDocument.get(document.id) ?? [];
    if (approvedDeltas.length === 0) {
      addError(
        'POLICY_DELTA_APPROVAL_REQUIRED',
        `Policy delta untuk focus regulation ${document.id} belum disetujui.`,
        'selectedDocumentIds',
      );
      continue;
    }
    for (const delta of approvedDeltas) {
      const materializedPairs = delta.candidateIds
        .map((candidateId) => candidates.get(candidateId))
        .filter(
          (candidate): candidate is CompilerCandidate =>
            candidate?.reviewStatus === 'accepted' &&
            candidate.materializedStakeholderId !== null &&
            candidate.materializedObligationId !== null,
        )
        .map((candidate) => ({
          stakeholderId: candidate.materializedStakeholderId!,
          obligationId: candidate.materializedObligationId!,
        }));
      if (materializedPairs.length === 0) {
        addError(
          'POLICY_DELTA_MATERIALIZATION_REQUIRED',
          `Policy delta ${delta.id} disetujui tetapi belum menghasilkan obligation dan assignment yang dapat disimulasikan.`,
          'selectedDocumentIds',
        );
        continue;
      }
      const included = materializedPairs.some((pair) => {
        if (
          !selectedStakeholders.has(pair.stakeholderId) ||
          !selectedObligations.has(pair.obligationId)
        ) {
          return false;
        }
        return [...selectedAssignments].some((assignmentId) => {
          const assignment = assignments.get(assignmentId);
          return (
            assignment?.stakeholderId === pair.stakeholderId &&
            assignment.obligationId === pair.obligationId
          );
        });
      });
      if (!included) {
        addError(
          'POLICY_DELTA_INPUT_REQUIRED',
          `Scenario wajib memilih obligation dan assignment hasil materialisasi policy delta ${delta.id}.`,
          'assignmentIds',
        );
      }
    }
  }
}

type AddIssue = (code: string, message: string, path: string) => void;

function validateNonEmpty(path: string, values: string[], addError: AddIssue): void {
  if (values.length === 0) {
    addError('EMPTY_SCENARIO_SELECTION', `${path} wajib memuat sedikitnya satu object.`, path);
  }
}

function validateBounds(scenario: Scenario, addError: AddIssue): void {
  if (
    !Number.isInteger(scenario.horizonDays) ||
    scenario.horizonDays < 1 ||
    scenario.horizonDays > 3_650
  ) {
    addError(
      'INVALID_HORIZON',
      'Horizon harus berupa integer antara 1 dan 3.650 hari.',
      'horizonDays',
    );
  }
  if (!Number.isInteger(scenario.runCount) || scenario.runCount < 1 || scenario.runCount > 1_000) {
    addError(
      'INVALID_RUN_COUNT',
      'Jumlah run harus berupa integer antara 1 dan 1.000.',
      'runCount',
    );
  }
  if (
    !Number.isInteger(scenario.randomSeed) ||
    scenario.randomSeed < 0 ||
    scenario.randomSeed > 2_147_483_647
  ) {
    addError(
      'INVALID_RANDOM_SEED',
      'Seed harus berupa integer antara 0 dan 2.147.483.647.',
      'randomSeed',
    );
  }
}

function validateUniqueIds(path: string, values: string[], addError: AddIssue): void {
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (seen.has(value)) {
      addError(
        'DUPLICATE_SCENARIO_REFERENCE',
        `Nilai ${value} muncul lebih dari sekali.`,
        `${path}.${index}`,
      );
    }
    seen.add(value);
  }
}

function validateSelectedRecords<T>(
  ids: string[],
  records: Map<string, T>,
  path: string,
  code: string,
  addError: AddIssue,
): void {
  for (const [index, id] of ids.entries()) {
    if (!records.has(id)) {
      addError(code, `Object ${id} tidak ditemukan di project ini.`, `${path}.${index}`);
    }
  }
}

function validateEvents(
  scenario: Scenario,
  selectedStakeholders: Set<string>,
  selectedObligations: Set<string>,
  assignments: Map<string, StakeholderObligation>,
  addError: AddIssue,
): void {
  for (const [index, event] of scenario.events.entries()) {
    if (!Number.isInteger(event.atDay) || event.atDay < 0 || event.atDay > scenario.horizonDays) {
      addError(
        'EVENT_OUTSIDE_HORIZON',
        `Event ${event.id} berada di luar horizon scenario.`,
        `events.${index}.atDay`,
      );
    }
    if (event.sourceStakeholderId && !selectedStakeholders.has(event.sourceStakeholderId)) {
      addError(
        'EVENT_SOURCE_OUTSIDE_SCENARIO',
        `Source stakeholder event ${event.id} tidak dipilih.`,
        `events.${index}.sourceStakeholderId`,
      );
    }
    validateEventTargets(event, index, 'targetStakeholderIds', selectedStakeholders, addError);
    validateEventTargets(event, index, 'targetObligationIds', selectedObligations, addError);
    if (event.parentEventId !== null || event.hop !== 0) {
      addError(
        'ROOT_EVENT_HAS_PROPAGATION_METADATA',
        `Event awal ${event.id} tidak boleh memiliki parent atau hop propagasi.`,
        `events.${index}`,
      );
    }
  }

  for (const [index, assignmentId] of scenario.assignmentIds.entries()) {
    const assignment = assignments.get(assignmentId);
    if (!assignment) {
      continue;
    }
    const covered = scenario.events.some(
      (event) =>
        event.type === 'effective_date_reached' &&
        event.atDay <= scenario.horizonDays &&
        targets(event.targetStakeholderIds, assignment.stakeholderId) &&
        targets(event.targetObligationIds, assignment.obligationId),
    );
    if (!covered) {
      addError(
        'EFFECTIVE_DATE_EVENT_REQUIRED',
        `Assignment ${assignmentId} tidak memiliki event effective_date_reached yang eksplisit.`,
        `assignmentIds.${index}`,
      );
    }
  }
}

function validateEventTargets(
  event: ScenarioEvent,
  eventIndex: number,
  key: 'targetStakeholderIds' | 'targetObligationIds',
  selected: Set<string>,
  addError: AddIssue,
): void {
  for (const [targetIndex, targetId] of event[key].entries()) {
    if (!selected.has(targetId)) {
      addError(
        'EVENT_TARGET_OUTSIDE_SCENARIO',
        `Target ${targetId} pada event ${event.id} tidak dipilih.`,
        `events.${eventIndex}.${key}.${targetIndex}`,
      );
    }
  }
}

function validateSnapshot(
  scenario: Scenario,
  context: ScenarioValidationContext,
  documents: Map<string, DocumentRecord>,
  addError: AddIssue,
  addWarning: AddIssue,
): void {
  if (!scenario.evidenceSnapshotVersion) {
    addError(
      'EVIDENCE_SNAPSHOT_REQUIRED',
      'Evidence snapshot harus dibuat sebelum scenario dijalankan.',
      'evidenceSnapshotVersion',
    );
    return;
  }
  const snapshot = context.evidenceSnapshots.find(
    (entry) => entry.version === scenario.evidenceSnapshotVersion,
  );
  if (!snapshot) {
    addError(
      'EVIDENCE_SNAPSHOT_NOT_FOUND',
      `Evidence snapshot ${scenario.evidenceSnapshotVersion} tidak ditemukan.`,
      'evidenceSnapshotVersion',
    );
    return;
  }
  if (!snapshot.valid) {
    addError(
      'EVIDENCE_SNAPSHOT_INVALIDATED',
      `Evidence snapshot ${snapshot.version} sudah diinvalidasi${snapshot.invalidationReason ? `: ${snapshot.invalidationReason}` : '.'}`,
      'evidenceSnapshotVersion',
    );
  }
  const snapshotHashes = new Set(snapshot.documentHashes);
  for (const [index, documentId] of scenario.selectedDocumentIds.entries()) {
    const document = documents.get(documentId);
    if (document && !snapshotHashes.has(document.sha256)) {
      addError(
        'DOCUMENT_OUTSIDE_EVIDENCE_SNAPSHOT',
        `Hash dokumen ${documentId} tidak tercakup pada evidence snapshot.`,
        `selectedDocumentIds.${index}`,
      );
    }
  }
  const latestSnapshot = [...context.evidenceSnapshots].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  )[0];
  if (latestSnapshot && latestSnapshot.version !== snapshot.version) {
    addWarning(
      'EVIDENCE_SNAPSHOT_STALE',
      `Scenario memakai ${snapshot.version}; snapshot terbaru adalah ${latestSnapshot.version}.`,
      'evidenceSnapshotVersion',
    );
  }
  if (snapshot.acceptedCandidateIds.length === 0) {
    addWarning(
      'EMPTY_ACCEPTED_CANDIDATE_SNAPSHOT',
      'Evidence snapshot belum mencatat compiler candidate yang diterima.',
      'evidenceSnapshotVersion',
    );
  }
}

function targets(targetIds: string[], id: string): boolean {
  return targetIds.length === 0 || targetIds.includes(id);
}

function hasPrerequisiteCycle(
  assignmentIds: string[],
  assignments: Map<string, StakeholderObligation>,
): boolean {
  const selected = new Set(assignmentIds);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) {
      return true;
    }
    if (visited.has(id)) {
      return false;
    }
    visiting.add(id);
    const assignment = assignments.get(id);
    for (const prerequisiteId of assignment?.mandatoryPrerequisiteAssignmentIds ?? []) {
      if (selected.has(prerequisiteId) && visit(prerequisiteId)) {
        return true;
      }
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return assignmentIds.some(visit);
}
