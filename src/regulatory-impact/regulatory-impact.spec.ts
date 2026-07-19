import { describe, expect, it } from 'vitest';
import type { SimulationAssignmentResultResponse } from '../contracts/api-contract';
import type { RegulatoryRuleAtom, SimulationSnapshot } from '../domain/model';
import { makeSnapshot } from '../../test/fixtures/simulation';
import { buildRegulatoryImpactMap } from './regulatory-impact';

describe('rules-driven regulatory impact', () => {
  it('detects a deadline harmonization candidate before combining Monte Carlo stance frequencies', () => {
    const snapshot = analysisSnapshot(
      atom('atom:focus', 'focus_regulation', 'obligation', '24 jam'),
      atom('atom:baseline', 'baseline', 'obligation', '3 hari kerja'),
    );
    const map = buildRegulatoryImpactMap(snapshot, [assignmentResult()], 120);

    expect(map.conflictCandidates).toEqual([
      expect.objectContaining({
        patternId: 'deadline_incompatibility',
        classification: 'needs_harmonization',
        reviewStatus: 'machine_candidate',
        focusAtomIds: ['atom:focus'],
        baselineAtomIds: ['atom:baseline'],
      }),
    ]);
    expect(map.stakeholders[0]).toMatchObject({
      stakeholderId: 'stakeholder-1',
      classification: 'needs_harmonization',
      simulationCoverage: 'modeled',
      stance: 'concerned',
    });
    expect(map.stakeholders[0]!.stanceProbabilities?.concerned).toBeGreaterThan(0.4);
    expect(map.stakeholders[0]!.reasoningFactors[0]).toMatchObject({
      category: 'rule_overlap',
      focusAtomId: 'atom:focus',
      baselineAtomId: 'atom:baseline',
    });
    expect(map.stakeholders[0]!.reasoningFactors[0]!.summary).toContain(
      'memerlukan perhatian karena',
    );
    expect(map.limitations.join(' ')).toContain('bukan putusan hukum');
  });

  it('keeps obligation-versus-prohibition deterministic and evidence backed', () => {
    const snapshot = analysisSnapshot(
      atom('atom:focus', 'focus_regulation', 'obligation', null),
      atom('atom:baseline', 'baseline', 'prohibition', null),
    );
    const resistantResult = assignmentResult();
    resistantResult.stateFrequencies = {
      not_assessed: 0,
      assessing: 0,
      clarification_requested: 0,
      preparing: 0,
      compliant: 0.02,
      partially_compliant: 0.03,
      delayed: 0.05,
      objecting: 0.75,
      non_compliant: 0.15,
      exempt: 0,
    };
    const map = buildRegulatoryImpactMap(snapshot, [resistantResult], 60);

    expect(map.conflictCandidates[0]).toMatchObject({
      patternId: 'obligation_vs_prohibition',
      classification: 'conflict',
      severity: 0.95,
      evidenceIds: ['evidence-focus', 'evidence-baseline'],
    });
    expect(map.stakeholders[0]?.classification).toBe('conflict');
    expect(map.stakeholders[0]?.stance).toBe('resistant');
    expect(map.stakeholders[0]?.reasoningFactors[0]?.summary).toContain(
      'berpotensi keberatan karena',
    );
    expect(map.stakeholders[0]?.reasoningFactors[0]?.summary).toContain('bertabrakan');
  });
});

function analysisSnapshot(
  focus: RegulatoryRuleAtom,
  baseline: RegulatoryRuleAtom,
): SimulationSnapshot {
  const snapshot = makeSnapshot({ runCount: 120 });
  snapshot.regulatoryAnalysis = {
    schemaVersion: 'regusim-regulatory-analysis/1.0',
    normativeAtoms: [focus, baseline],
    stakeholderProfiles: [
      {
        id: 'profile:regulated-entity',
        label: 'Stakeholder stakeholder-1',
        stakeholderType: 'regulated_entity',
        applicabilityCriteria: ['Entitas yang diwajibkan melaporkan insiden.'],
        sectors: ['keuangan'],
        governingAuthorities: ['Regulator'],
        applicableAtomIds: [focus.id, baseline.id],
        sourceDocumentIds: ['document-focus', 'document-baseline'],
        coverageStatus: 'covered',
        confidence: 0.9,
        reviewStatus: 'approved',
      },
    ],
    conflictPatterns: [],
    simulationParameters: [],
    limitations: [],
  };
  return snapshot;
}

function atom(
  id: string,
  source: RegulatoryRuleAtom['source'],
  modality: RegulatoryRuleAtom['modality'],
  deadline: string | null,
): RegulatoryRuleAtom {
  const isFocus = source === 'focus_regulation';
  const evidenceId = isFocus ? 'evidence-focus' : 'evidence-baseline';
  return {
    id,
    documentId: isFocus ? 'document-focus' : 'document-baseline',
    issuer: isFocus ? 'OJK' : 'Bank Indonesia',
    modality,
    subject: {
      type: 'regulated_entity',
      label: 'Stakeholder stakeholder-1',
      resolutionStatus: 'resolved',
    },
    action: 'melaporkan insiden material',
    object: 'laporan insiden material',
    trigger: 'setelah insiden diketahui',
    deadline,
    frequency: null,
    threshold: null,
    exception: null,
    sanctionOrConsequence: null,
    sectors: ['keuangan'],
    applicabilityConditions: [],
    implementationDependencies: [],
    effectiveAt: isFocus ? '2026-08-01' : '2025-01-01',
    evidenceIds: [evidenceId],
    sourceAnchors: [
      {
        documentId: isFocus ? 'document-focus' : 'document-baseline',
        page: 1,
        section: 'Pasal 1',
        paragraph: 1,
        startOffset: 0,
        endOffset: 32,
        excerpt: 'Penyelenggara wajib melaporkan insiden material.',
      },
    ],
    confidence: 0.9,
    reviewStatus: 'approved',
    source,
  };
}

function assignmentResult(): SimulationAssignmentResultResponse {
  const states = {
    not_assessed: 0,
    assessing: 0.05,
    clarification_requested: 0.15,
    preparing: 0.1,
    compliant: 0.3,
    partially_compliant: 0.15,
    delayed: 0.2,
    objecting: 0.03,
    non_compliant: 0.02,
    exempt: 0,
  };
  return {
    assignmentId: 'assignment-1',
    stakeholderId: 'stakeholder-1',
    stakeholderName: 'Stakeholder stakeholder-1',
    obligationId: 'obligation-1',
    obligationName: 'Pelaporan insiden',
    obligationAction: 'melaporkan insiden material',
    stateFrequencies: states,
    stateIntervals: Object.fromEntries(
      Object.entries(states).map(([state, proportion]) => [
        state,
        {
          proportion,
          lower: Math.max(0, proportion - 0.02),
          upper: Math.min(1, proportion + 0.02),
        },
      ]),
    ) as SimulationAssignmentResultResponse['stateIntervals'],
    likelyState: 'compliant',
    likelyStateFrequency: 0.3,
    delayedOrNonCompliantFrequency: 0.25,
    timeToCompliantDays: {
      p10: 2,
      p50: 7,
      p90: 14,
      observedRunCount: 80,
      totalRunCount: 120,
      population: 'persisted_runs_reaching_compliant',
      method: 'linear_interpolation_r7',
    },
    medianDaysToCompliant: 7,
    evidenceIds: ['evidence-focus'],
  };
}
