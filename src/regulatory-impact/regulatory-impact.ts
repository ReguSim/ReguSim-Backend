import { createHash } from 'node:crypto';
import type { SimulationAssignmentResultResponse } from '../contracts/api-contract';
import { isLikelyEntityActorLabel } from '../domain/entity-projection';
import type {
  ClauseModality,
  ComposedGraphEdge,
  ComposedGraphNode,
  RegulatoryConflictCandidate,
  RegulatoryConflictPatternId,
  RegulatoryImpactClassification,
  RegulatoryImpactMap,
  RegulatoryRuleAtom,
  SimulationSnapshot,
  Stakeholder,
  StakeholderImpactAssessment,
  StakeholderRegulatoryProfile,
  StakeholderStanceReason,
} from '../domain/model';

const STOP_WORDS = new Set([
  'yang',
  'dan',
  'atau',
  'dengan',
  'untuk',
  'dalam',
  'atas',
  'pada',
  'kepada',
  'oleh',
  'dari',
  'sesuai',
  'sebagaimana',
  'dimaksud',
  'setiap',
  'suatu',
  'dapat',
  'wajib',
  'harus',
  'dilarang',
]);

const REPORT_TOKENS = new Set(['lapor', 'sampaikan', 'notifikasi', 'beritahu']);
const CONFLICT_PATTERNS = new Set<RegulatoryConflictPatternId>([
  'obligation_vs_prohibition',
  'incompatible_obligations',
]);
const HARMONIZATION_PATTERNS = new Set<RegulatoryConflictPatternId>([
  'authority_overlap',
  'definition_inconsistency',
  'deadline_incompatibility',
  'implementation_dependency_gap',
]);

export function buildRegulatoryImpactMap(
  snapshot: SimulationSnapshot,
  assignmentResults: SimulationAssignmentResultResponse[],
  runCount: number,
): RegulatoryImpactMap {
  const graphAtoms = atomsFromGraph(snapshot);
  const runtimeAtoms = atomsFromAssignments(snapshot);
  const corpusAtoms = (snapshot.regulatoryAnalysis?.normativeAtoms ?? []).map((atom) =>
    normalizeAtom(atom, 'baseline'),
  );
  const atoms = uniqueById([...corpusAtoms, ...graphAtoms, ...runtimeAtoms]);
  const focusAtoms = atoms.filter((atom) => atom.source === 'focus_regulation');
  const baselineAtoms = atoms.filter(
    (atom) => atom.source === 'baseline' || atom.source === 'project_context',
  );
  const profiles = snapshot.regulatoryAnalysis?.stakeholderProfiles ?? [];
  const modeled = snapshot.stakeholders
    .filter(({ name }) => isLikelyEntityActorLabel(name))
    .map((stakeholder) => ({
      stakeholder,
      profile: bestProfile(stakeholder, profiles),
    }));
  const modeledProfileIds = new Set(
    modeled.flatMap(({ profile }) => (profile ? [profile.id] : [])),
  );
  const virtual = profiles
    .filter((profile) => !modeledProfileIds.has(profile.id))
    .filter((profile) => focusAtoms.some((atom) => atomMatchesProfile(atom, profile)))
    .map((profile) => ({ stakeholder: null, profile }));
  const entries = [...modeled, ...virtual];
  const candidates: RegulatoryConflictCandidate[] = [];
  const assessments: StakeholderImpactAssessment[] = [];

  for (const entry of entries) {
    const stakeholderId = entry.stakeholder?.id ?? `profile:${entry.profile!.id}`;
    const relevantFocus = focusAtoms.filter((atom) =>
      atomMatchesStakeholder(atom, entry.stakeholder, entry.profile),
    );
    const relevantBaseline = baselineAtoms.filter((atom) =>
      atomMatchesStakeholder(atom, entry.stakeholder, entry.profile),
    );
    const stakeholderCandidates = compareAtoms(stakeholderId, relevantFocus, relevantBaseline);
    candidates.push(...stakeholderCandidates);
    assessments.push(
      buildStakeholderAssessment(
        entry.stakeholder,
        entry.profile,
        relevantFocus,
        relevantBaseline,
        stakeholderCandidates,
        assignmentResults,
        snapshot,
        runCount,
      ),
    );
  }

  const deduplicatedCandidates = uniqueById(candidates);
  const usedAtomIds = new Set([
    ...focusAtoms.map(({ id }) => id),
    ...deduplicatedCandidates.flatMap((candidate) => [
      ...candidate.focusAtomIds,
      ...candidate.baselineAtomIds,
    ]),
  ]);
  const limitations = [
    'Klasifikasi overlap/konflik adalah kandidat mesin berbasis struktur aturan, bukan putusan hukum atau tanggapan resmi institusi.',
    'Probabilitas stance hanya tersedia untuk stakeholder yang dimasukkan ke scenario Monte Carlo.',
    ...(snapshot.regulatoryAnalysis?.limitations ?? []),
  ];
  if (focusAtoms.length === 0) {
    limitations.push(
      'Tidak ada normative atom focus regulation yang dapat ditautkan ke snapshot; impact map hanya menampilkan coverage yang belum cukup.',
    );
  }
  if (snapshot.regulatoryAnalysis?.normativeAtoms.length === 0) {
    limitations.push(
      'Baseline pack belum memiliki sidecar normative atom; pembandingan memakai graph/obligation yang tersedia.',
    );
  }

  return {
    methodologyVersion: 'regusim-rule-impact/1.0',
    focusRuleAtomIds: focusAtoms.map(({ id }) => id).sort(),
    baselineRuleAtomIds: baselineAtoms.map(({ id }) => id).sort(),
    atoms: atoms.filter((atom) => usedAtomIds.has(atom.id)),
    conflictCandidates: deduplicatedCandidates,
    stakeholders: assessments.sort(
      (left, right) =>
        classificationRank(right.classification) - classificationRank(left.classification) ||
        right.confidence - left.confidence ||
        left.stakeholderName.localeCompare(right.stakeholderName),
    ),
    links: assessments
      .filter((assessment) => assessment.affectedByFocusAtomIds.length > 0)
      .map((assessment) => {
        const relation = relationFor(assessment.classification);
        const relatedCandidates = deduplicatedCandidates.filter((candidate) =>
          candidate.stakeholderIds.includes(assessment.stakeholderId),
        );
        return {
          id: stableId('impact-link', [assessment.stakeholderId, relation]),
          sourceId: assessment.affectedByFocusAtomIds[0]!,
          targetId: assessment.stakeholderId,
          relation,
          candidateIds: relatedCandidates.map(({ id }) => id),
          evidenceIds: unique([
            ...assessment.evidenceIds,
            ...relatedCandidates.flatMap(({ evidenceIds }) => evidenceIds),
          ]),
        };
      }),
    limitations: unique(limitations),
  };
}

function atomsFromAssignments(snapshot: SimulationSnapshot): RegulatoryRuleAtom[] {
  const stakeholders = new Map(snapshot.stakeholders.map((entry) => [entry.id, entry]));
  const assignmentsByObligation = new Map<string, string[]>();
  for (const assignment of snapshot.assignments) {
    const values = assignmentsByObligation.get(assignment.obligationId) ?? [];
    values.push(assignment.stakeholderId);
    assignmentsByObligation.set(assignment.obligationId, values);
  }
  const focusEvidence = new Set(
    (snapshot.graphComposition?.nodes ?? [])
      .filter(({ origin }) => origin === 'focus_regulation')
      .flatMap(({ provenance }) =>
        provenance.flatMap(({ passageId }) => (passageId ? [passageId] : [])),
      ),
  );
  const nodeByObligation = new Map(
    (snapshot.graphComposition?.nodes ?? [])
      .filter(({ kind }) => kind === 'obligation')
      .map((node) => [node.id.replace(/^obligation:/, ''), node]),
  );
  return snapshot.obligations.flatMap((obligation) => {
    const stakeholderIds = assignmentsByObligation.get(obligation.id) ?? [];
    const subjects = stakeholderIds.length > 0 ? stakeholderIds : [null];
    const graphNode = nodeByObligation.get(obligation.id);
    const evidenceIds = unique([
      ...obligation.provenance.evidenceIds,
      ...(graphNode?.provenance.flatMap(({ passageId }) => (passageId ? [passageId] : [])) ?? []),
    ]);
    const isFocus = evidenceIds.some((id) => focusEvidence.has(id));
    return subjects.map((stakeholderId) => {
      const stakeholder = stakeholderId ? stakeholders.get(stakeholderId) : undefined;
      return {
        id: `runtime-atom:${obligation.id}:${stakeholderId ?? 'unresolved'}`,
        documentId: graphNode?.provenance[0]?.documentId ?? null,
        issuer: graphNode?.provenance[0]?.issuer ?? null,
        modality: obligation.modality ?? inferModality(obligation.name, obligation.action),
        subject: {
          type: stakeholder?.type ?? null,
          label: stakeholder?.name ?? null,
          resolutionStatus: stakeholder ? 'resolved' : 'needs_review',
        },
        action: obligation.action,
        object: obligation.object,
        trigger: obligation.trigger,
        deadline: obligation.deadline,
        frequency: obligation.frequency ?? null,
        threshold: obligation.threshold ?? null,
        exception: obligation.exception,
        sanctionOrConsequence: obligation.sanctionOrConsequence,
        sectors: unique([obligation.sector, stakeholder?.sector].filter(isString)),
        applicabilityConditions: obligation.trigger ? [obligation.trigger] : [],
        implementationDependencies: [],
        effectiveAt: graphNode?.provenance[0]?.effectiveDate ?? null,
        evidenceIds,
        sourceAnchors: uniqueSourceAnchors(
          graphNode?.provenance.flatMap(({ sourceLocator }) =>
            sourceLocator ? [sourceLocator] : [],
          ) ?? [],
        ),
        confidence: confidenceFrom([
          obligation.provenance.confidence,
          graphNode?.provenance[0]?.confidence,
        ]),
        reviewStatus: 'approved',
        source: isFocus ? 'focus_regulation' : (graphNode?.origin ?? 'project_overlay'),
      } satisfies RegulatoryRuleAtom;
    });
  });
}

function atomsFromGraph(snapshot: SimulationSnapshot): RegulatoryRuleAtom[] {
  if (!snapshot.graphComposition) return [];
  const nodes = new Map(snapshot.graphComposition.nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, ComposedGraphEdge[]>();
  for (const edge of snapshot.graphComposition.edges) {
    const list = incoming.get(edge.targetNodeId) ?? [];
    list.push(edge);
    incoming.set(edge.targetNodeId, list);
  }
  return snapshot.graphComposition.nodes
    .filter((node) => node.kind === 'obligation' || hasNormativeModality(node))
    .map((node) => graphNodeToAtom(node, incoming.get(node.id) ?? [], nodes));
}

function graphNodeToAtom(
  node: ComposedGraphNode,
  incoming: ComposedGraphEdge[],
  nodes: ReadonlyMap<string, ComposedGraphNode>,
): RegulatoryRuleAtom {
  const assignmentEdge = incoming.find((edge) =>
    ['subject_to', 'must_perform', 'must_not_perform', 'applies_to'].includes(edge.type),
  );
  const actor = assignmentEdge ? nodes.get(assignmentEdge.sourceNodeId) : undefined;
  const provenance = [...node.provenance, ...(assignmentEdge?.provenance ?? [])];
  const data = node.data;
  const modality =
    modalityValue(data.modality) ?? inferModality(node.label, stringData(data.action));
  return {
    id: `graph-atom:${node.id}`,
    documentId: provenance[0]?.documentId ?? null,
    issuer: provenance[0]?.issuer ?? null,
    modality,
    subject: {
      type: stringData(actor?.data.entityType) || stringData(actor?.data.type) || null,
      label: actor?.label ?? null,
      resolutionStatus: actor ? 'resolved' : 'needs_review',
    },
    action: stringData(data.action) || node.label,
    object: nullableData(data.object),
    trigger: nullableData(data.trigger),
    deadline: nullableData(data.deadline),
    frequency: nullableData(data.frequency),
    threshold: nullableData(data.threshold),
    exception: nullableData(data.exception),
    sanctionOrConsequence: nullableData(data.sanctionOrConsequence),
    sectors: arrayData(data.sectors ?? data.sector),
    applicabilityConditions: arrayData(data.applicabilityConditions),
    implementationDependencies: arrayData(data.implementationDependencies),
    effectiveAt: provenance[0]?.effectiveDate ?? null,
    evidenceIds: unique(provenance.flatMap(({ passageId }) => (passageId ? [passageId] : []))),
    sourceAnchors: uniqueSourceAnchors(
      provenance.flatMap(({ sourceLocator }) => (sourceLocator ? [sourceLocator] : [])),
    ),
    confidence: confidenceFrom(provenance.map(({ confidence }) => confidence)),
    reviewStatus: provenance.some(({ reviewStatus }) => reviewStatus !== 'approved')
      ? 'needs_review'
      : 'approved',
    source: node.origin,
  };
}

function normalizeAtom(
  atom: RegulatoryRuleAtom,
  defaultSource: RegulatoryRuleAtom['source'],
): RegulatoryRuleAtom {
  return {
    ...structuredClone(atom),
    source: atom.source ?? defaultSource,
    evidenceIds: unique(atom.evidenceIds),
    sourceAnchors: uniqueSourceAnchors(atom.sourceAnchors ?? []),
    sectors: unique(atom.sectors),
    applicabilityConditions: unique(atom.applicabilityConditions),
    implementationDependencies: unique(atom.implementationDependencies),
    confidence: clamp(atom.confidence),
  };
}

function compareAtoms(
  stakeholderId: string,
  focusAtoms: RegulatoryRuleAtom[],
  baselineAtoms: RegulatoryRuleAtom[],
): RegulatoryConflictCandidate[] {
  const candidates: RegulatoryConflictCandidate[] = [];
  for (const focus of focusAtoms) {
    for (const baseline of baselineAtoms) {
      const comparison = classifyPair(focus, baseline);
      if (!comparison) continue;
      candidates.push({
        id: stableId('rule-candidate', [
          stakeholderId,
          focus.id,
          baseline.id,
          comparison.patternId,
        ]),
        patternId: comparison.patternId,
        classification: comparison.classification,
        focusAtomIds: [focus.id],
        baselineAtomIds: [baseline.id],
        stakeholderIds: [stakeholderId],
        severity: comparison.severity,
        confidence: clamp(
          Math.min(focus.confidence, baseline.confidence) * comparison.signalConfidence,
        ),
        rationale: comparison.rationale,
        deterministicSignals: comparison.signals,
        evidenceIds: unique([...focus.evidenceIds, ...baseline.evidenceIds]),
        reviewStatus: 'machine_candidate',
      });
    }
  }
  return candidates;
}

function classifyPair(
  focus: RegulatoryRuleAtom,
  baseline: RegulatoryRuleAtom,
): {
  patternId: RegulatoryConflictPatternId;
  classification: RegulatoryConflictCandidate['classification'];
  severity: number;
  signalConfidence: number;
  rationale: string;
  signals: string[];
} | null {
  const actionOverlap = tokenOverlap(focus.action, baseline.action);
  const objectOverlap = tokenOverlap(focus.object, baseline.object);
  const topicOverlap = Math.max(actionOverlap, tokenOverlap(atomText(focus), atomText(baseline)));
  const sameSubject = subjectOverlap(focus, baseline);
  const scoped = sameSubject || sectorsOverlap(focus, baseline);
  if (!scoped || topicOverlap < 0.22) return null;
  const signals = [
    `action_overlap=${actionOverlap.toFixed(2)}`,
    `object_overlap=${objectOverlap.toFixed(2)}`,
    `subject_or_sector_overlap=${scoped}`,
  ];

  if (isOpposingModality(focus.modality, baseline.modality) && topicOverlap >= 0.32) {
    return {
      patternId: 'obligation_vs_prohibition',
      classification: 'conflict',
      severity: 0.95,
      signalConfidence: 0.92,
      rationale:
        'Kewajiban pada regulasi fokus beririsan dengan larangan pada baseline, atau sebaliknya.',
      signals,
    };
  }
  if (
    focus.modality === 'authority' &&
    baseline.modality === 'authority' &&
    focus.issuer !== baseline.issuer &&
    topicOverlap >= 0.36
  ) {
    return {
      patternId: 'authority_overlap',
      classification: 'needs_harmonization',
      severity: 0.76,
      signalConfidence: 0.8,
      rationale:
        'Dua instrumen dari penerbit berbeda memberi kewenangan pada ruang lingkup yang beririsan.',
      signals: [
        ...signals,
        `issuer_pair=${focus.issuer ?? 'unknown'}|${baseline.issuer ?? 'unknown'}`,
      ],
    };
  }
  if (
    focus.modality === 'definition' &&
    baseline.modality === 'definition' &&
    actionOverlap >= 0.45 &&
    objectOverlap < 0.45
  ) {
    return {
      patternId: 'definition_inconsistency',
      classification: 'needs_harmonization',
      severity: 0.7,
      signalConfidence: 0.72,
      rationale: 'Istilah yang sama atau sangat mirip memiliki isi definisi yang berbeda.',
      signals,
    };
  }
  if (
    isReportingRule(focus) &&
    isReportingRule(baseline) &&
    topicOverlap >= 0.3 &&
    normalizedNullable(focus.object) !== normalizedNullable(baseline.object)
  ) {
    return {
      patternId: 'reporting_duplication_or_inconsistency',
      classification: 'overlap',
      severity: 0.58,
      signalConfidence: 0.74,
      rationale:
        'Dua kewajiban pelaporan mencakup aktivitas serupa tetapi objek/formatnya tidak identik.',
      signals,
    };
  }
  if (
    focus.deadline &&
    baseline.deadline &&
    normalizedNullable(focus.deadline) !== normalizedNullable(baseline.deadline) &&
    topicOverlap >= 0.4
  ) {
    return {
      patternId: 'deadline_incompatibility',
      classification: 'needs_harmonization',
      severity: 0.68,
      signalConfidence: 0.78,
      rationale:
        'Aturan yang beririsan menetapkan tenggat berbeda dan memerlukan pemeriksaan kompatibilitas.',
      signals: [...signals, `deadline_pair=${focus.deadline}|${baseline.deadline}`],
    };
  }
  if (
    focus.implementationDependencies.length > 0 &&
    baseline.implementationDependencies.length > 0 &&
    !arraysOverlap(focus.implementationDependencies, baseline.implementationDependencies) &&
    topicOverlap >= 0.35
  ) {
    return {
      patternId: 'implementation_dependency_gap',
      classification: 'needs_harmonization',
      severity: 0.62,
      signalConfidence: 0.65,
      rationale:
        'Implementasi aturan bergantung pada prasyarat berbeda yang belum terbukti kompatibel.',
      signals,
    };
  }
  if (focus.modality === baseline.modality && actionOverlap >= 0.52 && objectOverlap < 0.35) {
    return {
      patternId: 'incompatible_obligations',
      classification: 'conflict',
      severity: 0.78,
      signalConfidence: 0.62,
      rationale:
        'Aksi normatif sangat mirip tetapi objek kewajiban berbeda; kompatibilitas substantif perlu direview.',
      signals,
    };
  }
  if (topicOverlap >= 0.48) {
    return {
      patternId: 'scope_overlap',
      classification: 'overlap',
      severity: 0.45,
      signalConfidence: 0.68,
      rationale: 'Ruang lingkup dan topik aturan beririsan tanpa sinyal pertentangan langsung.',
      signals,
    };
  }
  return null;
}

function buildStakeholderAssessment(
  stakeholder: Stakeholder | null,
  profile: StakeholderRegulatoryProfile | null,
  focusAtoms: RegulatoryRuleAtom[],
  baselineAtoms: RegulatoryRuleAtom[],
  candidates: RegulatoryConflictCandidate[],
  assignmentResults: SimulationAssignmentResultResponse[],
  snapshot: SimulationSnapshot,
  runCount: number,
): StakeholderImpactAssessment {
  const stakeholderId = stakeholder?.id ?? `profile:${profile!.id}`;
  const results = stakeholder
    ? assignmentResults.filter((result) => result.stakeholderId === stakeholder.id)
    : [];
  const conflictSeverity = candidates.reduce(
    (maximum, candidate) => Math.max(maximum, candidate.severity),
    0,
  );
  const stanceProbabilities =
    results.length > 0 ? ruleAdjustedProbabilities(results, conflictSeverity) : null;
  const stance = stanceProbabilities ? maximumKey(stanceProbabilities) : 'not_modeled';
  const modeledRisk =
    results.length > 0
      ? average(results.map(({ delayedOrNonCompliantFrequency }) => delayedOrNonCompliantFrequency))
      : null;
  const modeledReadiness =
    results.length > 0
      ? average(
          results.map(
            ({ stateFrequencies }) =>
              stateFrequencies.compliant +
              stateFrequencies.exempt +
              stateFrequencies.partially_compliant * 0.5 +
              stateFrequencies.preparing * 0.25,
          ),
        )
      : null;
  const classification = classificationFor(focusAtoms, baselineAtoms, candidates);
  const evidenceIds = unique([
    ...focusAtoms.flatMap(({ evidenceIds }) => evidenceIds),
    ...baselineAtoms.flatMap(({ evidenceIds }) => evidenceIds),
    ...candidates.flatMap(({ evidenceIds }) => evidenceIds),
    ...results.flatMap(({ evidenceIds: ids }) => ids),
  ]);
  const evidenceConfidence = confidenceFrom([
    ...focusAtoms.map(({ confidence }) => confidence),
    ...baselineAtoms.map(({ confidence }) => confidence),
    profile?.confidence,
  ]);
  const sampleConfidence = results.length > 0 ? 1 - Math.exp(-runCount / 30) : 0.35;
  const reasoningFactors = buildStanceReasons({
    stakeholderName: stakeholder?.name ?? profile!.label,
    stance,
    classification,
    focusAtoms,
    baselineAtoms,
    candidates,
    stanceProbabilities,
    modeledRisk,
    evidenceConfidence,
  });
  const explanation = reasoningFactors.length > 0
    ? reasoningFactors.slice(0, 3).map(({ summary }) => summary)
    : ['Evidence belum cukup untuk menjelaskan arah posisi yang dimodelkan.'];
  return {
    stakeholderId,
    stakeholderName: stakeholder?.name ?? profile!.label,
    profileId: profile?.id ?? null,
    simulationCoverage: stakeholder && results.length > 0 ? 'modeled' : 'not_in_scenario',
    coverageStatus:
      profile?.coverageStatus ?? (baselineAtoms.length > 0 ? 'partial' : 'unverified'),
    classification,
    affectedByFocusAtomIds: focusAtoms.map(({ id }) => id),
    relevantBaselineAtomIds: baselineAtoms.map(({ id }) => id),
    conflictCandidateIds: candidates.map(({ id }) => id),
    stance,
    stanceProbabilities,
    modeledRisk,
    modeledReadiness,
    confidence: clamp(evidenceConfidence * (0.55 + sampleConfidence * 0.45)),
    evidenceIds,
    assumptionKeys: snapshotAssumptionKeys(snapshot, stakeholderId),
    reasoningFactors,
    explanation,
  };
}

interface StanceReasonInput {
  stakeholderName: string;
  stance: StakeholderImpactAssessment['stance'];
  classification: RegulatoryImpactClassification;
  focusAtoms: RegulatoryRuleAtom[];
  baselineAtoms: RegulatoryRuleAtom[];
  candidates: RegulatoryConflictCandidate[];
  stanceProbabilities: StakeholderImpactAssessment['stanceProbabilities'];
  modeledRisk: number | null;
  evidenceConfidence: number;
}

function buildStanceReasons(input: StanceReasonInput): StakeholderStanceReason[] {
  const focusById = new Map(input.focusAtoms.map((atom) => [atom.id, atom]));
  const baselineById = new Map(input.baselineAtoms.map((atom) => [atom.id, atom]));
  const candidateReasons = [...input.candidates]
    .sort((left, right) => right.severity - left.severity || right.confidence - left.confidence)
    .map((candidate) => {
      const focus = candidate.focusAtomIds.map((id) => focusById.get(id)).find(Boolean) ?? null;
      const baseline = candidate.baselineAtomIds.map((id) => baselineById.get(id)).find(Boolean) ?? null;
      const isConflict = candidate.classification === 'conflict';
      return {
        id: `stance-reason:${candidate.id}`,
        effect: isConflict ? 'raises_objection' : 'raises_concern',
        category: isConflict ? 'rule_conflict' : 'rule_overlap',
        summary: candidateReasonSummary(
          input.stakeholderName,
          input.stance,
          focus,
          baseline,
          candidate,
        ),
        focusAtomId: focus?.id ?? null,
        baselineAtomId: baseline?.id ?? null,
        focusRule: focus ? atomSummary(focus) : null,
        baselineRule: baseline ? atomSummary(baseline) : null,
        patternId: candidate.patternId,
        confidence: candidate.confidence,
        evidenceIds: unique(candidate.evidenceIds),
      } satisfies StakeholderStanceReason;
    });

  const alignedReasons = alignedPairs(input.focusAtoms, input.baselineAtoms).slice(0, 3).map(
    ({ focus, baseline, confidence }) => ({
      id: stableId('stance-reason-aligned', [input.stakeholderName, focus.id, baseline.id]),
      effect: 'supports' as const,
      category: 'rule_alignment' as const,
      summary: `${input.stakeholderName} cenderung mendukung karena aturan fokus “${atomSummary(focus)}” searah dan memperkuat baseline “${atomSummary(baseline)}”.`,
      focusAtomId: focus.id,
      baselineAtomId: baseline.id,
      focusRule: atomSummary(focus),
      baselineRule: atomSummary(baseline),
      patternId: null,
      confidence,
      evidenceIds: unique([...focus.evidenceIds, ...baseline.evidenceIds]),
    }),
  );

  const additionalReasons = input.classification === 'additive'
    ? input.focusAtoms.slice(0, 2).map((focus) => ({
        id: stableId('stance-reason-additive', [input.stakeholderName, focus.id]),
        effect: 'raises_concern' as const,
        category: 'additional_obligation' as const,
        summary: `${input.stakeholderName} perlu menilai tambahan beban karena aturan fokus “${atomSummary(focus)}” belum memiliki padanan langsung pada baseline yang terpilih.`,
        focusAtomId: focus.id,
        baselineAtomId: null,
        focusRule: atomSummary(focus),
        baselineRule: null,
        patternId: null,
        confidence: focus.confidence,
        evidenceIds: unique(focus.evidenceIds),
      }))
    : [];

  const monteCarloReason = input.stanceProbabilities
    ? [monteCarloStanceReason(input)]
    : [];
  const evidenceGapReason = input.focusAtoms.length === 0 || input.baselineAtoms.length === 0
    ? [{
        id: stableId('stance-reason-evidence-gap', [input.stakeholderName]),
        effect: 'neutral' as const,
        category: 'evidence_gap' as const,
        summary: `${input.stakeholderName} belum dapat diberi alasan rule-to-rule yang kuat karena aturan fokus atau baseline pembanding belum cukup terhubung.`,
        focusAtomId: input.focusAtoms[0]?.id ?? null,
        baselineAtomId: input.baselineAtoms[0]?.id ?? null,
        focusRule: input.focusAtoms[0] ? atomSummary(input.focusAtoms[0]) : null,
        baselineRule: input.baselineAtoms[0] ? atomSummary(input.baselineAtoms[0]) : null,
        patternId: null,
        confidence: input.evidenceConfidence,
        evidenceIds: unique([
          ...input.focusAtoms.flatMap(({ evidenceIds }) => evidenceIds),
          ...input.baselineAtoms.flatMap(({ evidenceIds }) => evidenceIds),
        ]),
      } satisfies StakeholderStanceReason]
    : [];

  const ruleReasons = [...candidateReasons, ...alignedReasons, ...additionalReasons];
  const ordered = input.stance === 'supportive'
    ? [...alignedReasons, ...monteCarloReason, ...candidateReasons, ...additionalReasons]
    : input.stance === 'resistant'
      ? [...candidateReasons.filter(({ effect }) => effect === 'raises_objection'), ...monteCarloReason, ...ruleReasons]
      : input.stance === 'concerned'
        ? [...candidateReasons, ...additionalReasons, ...monteCarloReason, ...alignedReasons]
        : [...monteCarloReason, ...ruleReasons];
  return uniqueReasons([...ordered, ...evidenceGapReason]).slice(0, 8);
}

function candidateReasonSummary(
  stakeholderName: string,
  stance: StakeholderImpactAssessment['stance'],
  focus: RegulatoryRuleAtom | null,
  baseline: RegulatoryRuleAtom | null,
  candidate: RegulatoryConflictCandidate,
): string {
  const focusLabel = focus ? `“${atomSummary(focus)}”` : 'aturan fokus yang terpilih';
  const baselineLabel = baseline ? `“${atomSummary(baseline)}”` : 'aturan baseline pembanding';
  if (candidate.classification === 'conflict') {
    const lead = stance === 'resistant' ? 'berpotensi keberatan' : 'memerlukan perhatian';
    return `${stakeholderName} ${lead} karena ${focusLabel} bertabrakan dengan ${baselineLabel}. ${candidate.rationale}`;
  }
  return `${stakeholderName} memerlukan perhatian karena ${focusLabel} beririsan dengan ${baselineLabel}. ${candidate.rationale}`;
}

function monteCarloStanceReason(input: StanceReasonInput): StakeholderStanceReason {
  const probabilities = input.stanceProbabilities!;
  const probability = input.stance === 'not_modeled' ? 0 : probabilities[input.stance];
  const label = input.stance === 'supportive'
    ? 'cenderung mendukung'
    : input.stance === 'resistant'
      ? 'berpotensi keberatan'
      : input.stance === 'concerned'
        ? 'memerlukan perhatian'
        : 'cenderung netral';
  return {
    id: stableId('stance-reason-monte-carlo', [input.stakeholderName, input.stance]),
    effect: input.stance === 'supportive'
      ? 'supports'
      : input.stance === 'resistant'
        ? 'raises_objection'
        : input.stance === 'concerned'
          ? 'raises_concern'
          : 'neutral',
    category: 'monte_carlo_outcome',
    summary: `${input.stakeholderName} ${label} karena distribusi stance model menempatkan ${formatPercentage(probability)} run pada posisi ini, dengan risiko implementasi ${formatPercentage(input.modeledRisk ?? 0)}.`,
    focusAtomId: null,
    baselineAtomId: null,
    focusRule: null,
    baselineRule: null,
    patternId: null,
    confidence: clamp(Math.max(input.evidenceConfidence * 0.8, probability)),
    evidenceIds: unique([
      ...input.focusAtoms.flatMap(({ evidenceIds }) => evidenceIds),
      ...input.baselineAtoms.flatMap(({ evidenceIds }) => evidenceIds),
    ]),
  };
}

function alignedPairs(
  focusAtoms: RegulatoryRuleAtom[],
  baselineAtoms: RegulatoryRuleAtom[],
): Array<{ focus: RegulatoryRuleAtom; baseline: RegulatoryRuleAtom; confidence: number }> {
  return focusAtoms
    .flatMap((focus) => baselineAtoms.map((baseline) => ({
      focus,
      baseline,
      actionOverlap: tokenOverlap(focus.action, baseline.action),
      objectOverlap: tokenOverlap(focus.object, baseline.object),
    })))
    .filter(({ focus, baseline, actionOverlap, objectOverlap }) =>
      focus.modality === baseline.modality && actionOverlap >= 0.45 && objectOverlap >= 0.35,
    )
    .map(({ focus, baseline, actionOverlap, objectOverlap }) => ({
      focus,
      baseline,
      confidence: clamp(
        Math.min(focus.confidence, baseline.confidence) * ((actionOverlap + objectOverlap) / 2),
      ),
    }))
    .sort((left, right) => right.confidence - left.confidence);
}

function atomSummary(atom: RegulatoryRuleAtom): string {
  return [
    atom.issuer,
    atom.action,
    atom.object,
    atom.deadline ? `tenggat ${atom.deadline}` : null,
  ].filter(isString).join(' · ');
}

function uniqueReasons(reasons: StakeholderStanceReason[]): StakeholderStanceReason[] {
  return [...new Map(reasons.map((reason) => [reason.id, reason])).values()];
}

function formatPercentage(value: number): string {
  return `${(clamp(value) * 100).toFixed(1)}%`;
}

function ruleAdjustedProbabilities(
  results: SimulationAssignmentResultResponse[],
  conflictSeverity: number,
): NonNullable<StakeholderImpactAssessment['stanceProbabilities']> {
  const probabilities = results.reduce(
    (total, { stateFrequencies: state }) => {
      total.supportive += state.compliant + state.exempt;
      total.neutral += state.not_assessed + state.assessing * 0.75 + state.preparing * 0.5;
      total.concerned +=
        state.clarification_requested +
        state.partially_compliant +
        state.delayed * 0.75 +
        state.preparing * 0.5 +
        state.assessing * 0.25;
      total.resistant += state.objecting + state.non_compliant + state.delayed * 0.25;
      return total;
    },
    { supportive: 0, neutral: 0, concerned: 0, resistant: 0 },
  );
  const normalized = normalizeProbabilities(probabilities);
  const shift = Math.min(0.42, conflictSeverity * 0.36);
  const movable = (normalized.supportive + normalized.neutral) * shift;
  const supportiveShare =
    normalized.supportive / Math.max(0.0001, normalized.supportive + normalized.neutral);
  normalized.supportive -= movable * supportiveShare;
  normalized.neutral -= movable * (1 - supportiveShare);
  normalized.concerned += movable * (0.75 - conflictSeverity * 0.15);
  normalized.resistant += movable * (0.25 + conflictSeverity * 0.15);
  return normalizeProbabilities(normalized);
}

function classificationFor(
  focusAtoms: RegulatoryRuleAtom[],
  baselineAtoms: RegulatoryRuleAtom[],
  candidates: RegulatoryConflictCandidate[],
): RegulatoryImpactClassification {
  if (focusAtoms.length === 0 || baselineAtoms.length === 0) return 'insufficient_evidence';
  if (candidates.some(({ patternId }) => CONFLICT_PATTERNS.has(patternId))) return 'conflict';
  if (candidates.some(({ patternId }) => HARMONIZATION_PATTERNS.has(patternId)))
    return 'needs_harmonization';
  if (candidates.length > 0) return 'overlap';
  const hasAlignedPair = focusAtoms.some((focus) =>
    baselineAtoms.some(
      (baseline) =>
        focus.modality === baseline.modality &&
        tokenOverlap(focus.action, baseline.action) >= 0.45 &&
        tokenOverlap(focus.object, baseline.object) >= 0.35,
    ),
  );
  return hasAlignedPair ? 'aligned' : 'additive';
}

function atomMatchesStakeholder(
  atom: RegulatoryRuleAtom,
  stakeholder: Stakeholder | null,
  profile: StakeholderRegulatoryProfile | null,
): boolean {
  if (profile?.applicableAtomIds.includes(atom.id)) return true;
  if (profile && atomMatchesProfile(atom, profile)) return true;
  if (!stakeholder) return false;
  if (atom.subject.label && tokenOverlap(atom.subject.label, stakeholder.name) >= 0.5) return true;
  if (atom.subject.type && normalize(atom.subject.type) === normalize(stakeholder.type))
    return true;
  const stakeholderSector = stakeholder.sector;
  return Boolean(
    stakeholderSector &&
    atom.sectors.some((sector) => normalize(sector) === normalize(stakeholderSector)),
  );
}

function atomMatchesProfile(
  atom: RegulatoryRuleAtom,
  profile: StakeholderRegulatoryProfile,
): boolean {
  if (profile.applicableAtomIds.includes(atom.id)) return true;
  if (atom.subject.label && tokenOverlap(atom.subject.label, profile.label) >= 0.45) return true;
  if (atom.subject.type && normalize(atom.subject.type) === normalize(profile.stakeholderType))
    return true;
  return arraysOverlap(atom.sectors, profile.sectors);
}

function bestProfile(
  stakeholder: Stakeholder,
  profiles: StakeholderRegulatoryProfile[],
): StakeholderRegulatoryProfile | null {
  const stakeholderSector = stakeholder.sector;
  const ranked = profiles
    .map((profile) => ({
      profile,
      score:
        tokenOverlap(stakeholder.name, profile.label) * 0.55 +
        (normalize(stakeholder.type) === normalize(profile.stakeholderType) ? 0.25 : 0) +
        (stakeholderSector &&
        profile.sectors.some((sector) => normalize(sector) === normalize(stakeholderSector))
          ? 0.2
          : 0),
    }))
    .sort((left, right) => right.score - left.score);
  return ranked[0] && ranked[0].score >= 0.35 ? ranked[0].profile : null;
}

function snapshotAssumptionKeys(snapshot: SimulationSnapshot, stakeholderId: string): string[] {
  return unique([
    ...(snapshot.assumptions ?? [])
      .filter((entry) => entry.scopeType === 'stakeholder' && entry.scopeId === stakeholderId)
      .map(({ key }) => key),
    ...snapshot.scenario.parameters.map(({ key }) => key),
  ]);
}

function hasNormativeModality(node: ComposedGraphNode): boolean {
  return modalityValue(node.data.modality) !== null;
}

function modalityValue(value: unknown): ClauseModality | null {
  return typeof value === 'string' &&
    [
      'obligation',
      'prohibition',
      'right',
      'authority',
      'definition',
      'exception',
      'sanction',
      'other',
    ].includes(value)
    ? (value as ClauseModality)
    : null;
}

function inferModality(name: string, action: string): ClauseModality {
  const value = normalize(`${name} ${action}`);
  if (/(dilarang|larangan|tidak boleh)/.test(value)) return 'prohibition';
  if (/(berwenang|kewenangan)/.test(value)) return 'authority';
  if (/(definisi|adalah)/.test(value)) return 'definition';
  if (/(berhak|hak)/.test(value)) return 'right';
  return 'obligation';
}

function subjectOverlap(left: RegulatoryRuleAtom, right: RegulatoryRuleAtom): boolean {
  if (left.subject.label && right.subject.label)
    return tokenOverlap(left.subject.label, right.subject.label) >= 0.4;
  if (left.subject.type && right.subject.type)
    return normalize(left.subject.type) === normalize(right.subject.type);
  return false;
}

function sectorsOverlap(left: RegulatoryRuleAtom, right: RegulatoryRuleAtom): boolean {
  if (left.sectors.length === 0 || right.sectors.length === 0) return false;
  return arraysOverlap(left.sectors, right.sectors);
}

function arraysOverlap(left: string[], right: string[]): boolean {
  const normalized = new Set(left.map(normalize));
  return right.some((entry) => normalized.has(normalize(entry)));
}

function isOpposingModality(left: ClauseModality, right: ClauseModality): boolean {
  return (
    (left === 'obligation' && right === 'prohibition') ||
    (left === 'prohibition' && right === 'obligation')
  );
}

function isReportingRule(atom: RegulatoryRuleAtom): boolean {
  return tokens(atomText(atom)).some((token) => REPORT_TOKENS.has(token));
}

function atomText(atom: RegulatoryRuleAtom): string {
  return [atom.action, atom.object, atom.trigger, atom.subject.label].filter(isString).join(' ');
}

function tokenOverlap(left: string | null, right: string | null): number {
  const leftTokens = new Set(tokens(left));
  const rightTokens = new Set(tokens(right));
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
  let intersection = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) intersection += 1;
  return intersection / new Set([...leftTokens, ...rightTokens]).size;
}

function tokens(value: string | null): string[] {
  if (!value) return [];
  return normalize(value)
    .split(/\s+/)
    .map(stem)
    .filter((token) => token.length > 2 && !STOP_WORDS.has(token));
}

function normalize(value: string): string {
  return value
    .toLocaleLowerCase('id-ID')
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stem(value: string): string {
  const dictionary: Record<string, string> = {
    laporan: 'lapor',
    pelaporan: 'lapor',
    melaporkan: 'lapor',
    penyampaian: 'sampaikan',
    menyampaikan: 'sampaikan',
    pemberitahuan: 'beritahu',
    memberitahukan: 'beritahu',
    kewajiban: 'wajib',
    diwajibkan: 'wajib',
    larangan: 'larang',
    dilarang: 'larang',
  };
  return dictionary[value] ?? value;
}

function relationFor(
  classification: RegulatoryImpactClassification,
): 'affects' | 'overlaps_with' | 'conflicts_with' | 'requires_harmonization' {
  if (classification === 'conflict') return 'conflicts_with';
  if (classification === 'needs_harmonization') return 'requires_harmonization';
  if (classification === 'overlap') return 'overlaps_with';
  return 'affects';
}

function classificationRank(value: RegulatoryImpactClassification): number {
  return {
    conflict: 6,
    needs_harmonization: 5,
    overlap: 4,
    additive: 3,
    aligned: 2,
    insufficient_evidence: 1,
  }[value];
}

function maximumKey(
  value: NonNullable<StakeholderImpactAssessment['stanceProbabilities']>,
): Exclude<StakeholderImpactAssessment['stance'], 'not_modeled'> {
  return (
    Object.entries(value) as Array<
      [Exclude<StakeholderImpactAssessment['stance'], 'not_modeled'>, number]
    >
  ).sort((left, right) => right[1] - left[1])[0]![0];
}

function normalizeProbabilities(value: {
  supportive: number;
  neutral: number;
  concerned: number;
  resistant: number;
}): typeof value {
  const total = Object.values(value).reduce((sum, entry) => sum + Math.max(0, entry), 0);
  if (total <= 0) return { supportive: 0, neutral: 1, concerned: 0, resistant: 0 };
  return {
    supportive: Math.max(0, value.supportive) / total,
    neutral: Math.max(0, value.neutral) / total,
    concerned: Math.max(0, value.concerned) / total,
    resistant: Math.max(0, value.resistant) / total,
  };
}

function stableId(prefix: string, parts: string[]): string {
  return `${prefix}:${createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 20)}`;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function uniqueById<T extends { id: string }>(values: T[]): T[] {
  return [...new Map(values.map((value) => [value.id, value])).values()];
}

function uniqueSourceAnchors(
  values: RegulatoryRuleAtom['sourceAnchors'],
): RegulatoryRuleAtom['sourceAnchors'] {
  return [
    ...new Map(
      values.map((anchor) => [
        `${anchor.documentId}:${anchor.paragraph}:${anchor.startOffset}:${anchor.endOffset}`,
        anchor,
      ]),
    ).values(),
  ];
}

function confidenceFrom(values: Array<number | null | undefined>): number {
  const usable = values.filter((value): value is number => typeof value === 'number');
  return usable.length > 0 ? average(usable.map(clamp)) : 0.45;
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringData(value: unknown): string {
  return isString(value) ? value : '';
}

function nullableData(value: unknown): string | null {
  return isString(value) ? value : null;
}

function normalizedNullable(value: string | null): string {
  return value ? normalize(value) : '';
}

function arrayData(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter(isString);
  return isString(value) ? [value] : [];
}
