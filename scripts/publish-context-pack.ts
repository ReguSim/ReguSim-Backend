import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { basename, extname, relative, resolve, sep } from 'node:path';
import {
  ContextPackRegistryService,
  type BaselineEvidenceRecord,
  type ContextPackPublicationInput,
} from '../src/persistence/context-pack-registry.service';
import { RuntimeConfigService } from '../src/config/runtime-config.service';
import { DocumentParserService } from '../src/documents/document-parser.service';
import type {
  ComposedGraphEdge,
  ComposedGraphNode,
  GraphReviewStatus,
  GraphSourceProvenance,
  RegulatoryAnalysisCorpus,
  RegulatoryConflictPattern,
  RegulatoryRuleAtom,
  RegulatorySimulationParameterDefinition,
  StakeholderRegulatoryProfile,
  SourceAnchor,
} from '../src/domain/model';
import { OllamaEmbeddingProvider } from '../src/retrieval/ollama-embedding.provider';
import {
  contextPackVectorNamespace,
  PersistentVectorIndexService,
} from '../src/retrieval/persistent-vector-index.service';

type JsonObject = Record<string, unknown>;

interface CorpusDocument {
  id: string;
  title: string;
  jurisdiction: string;
  issuer: string | null;
  number: string | null;
  year: number | null;
  officialStatus: 'official' | 'draft' | 'unknown';
  legalStatusAtCutoff: 'in_force' | 'amended' | 'revoked' | 'superseded' | 'unverified';
  effectiveAt: string | null;
  validFrom: string | null;
  validTo: string | null;
  sourceFile: string | null;
  normalizedTextFile: string | null;
  sha256: string | null;
  textLayer: 'available' | 'missing' | 'unverified';
  retrievalEligibility: 'ready' | 'needs_ocr_review' | 'metadata_only' | 'excluded';
  curationStatus: 'included' | 'superseded' | 'out_of_scope' | 'unverified' | 'unavailable';
}

interface BaselinePackManifest {
  id: string;
  name: string;
  description: string;
  version: string;
  promoteAsDefault?: boolean;
}

interface EvidenceReference {
  documentId: string;
  paragraph: number;
  section?: string | null;
  page?: number | null;
  confidence?: number;
  reviewStatus?: GraphReviewStatus;
  note?: string;
}

interface GraphDraftNode {
  id: string;
  kind: ComposedGraphNode['kind'];
  label: string;
  data?: JsonObject;
  provenance: EvidenceReference[];
}

interface GraphDraftEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  type: string;
  data?: JsonObject;
  provenance: EvidenceReference[];
}

interface GraphDraft {
  nodes: GraphDraftNode[];
  edges: GraphDraftEdge[];
}

interface EvidenceResolution {
  evidence: BaselineEvidenceRecord;
  document: CorpusDocument;
}

const CHECK_ONLY = process.argv.includes('--check');
const REINDEX_ONLY = process.argv.includes('--reindex-default');
const CORPUS_ROOT = resolve(process.env.REGUSIM_CORPUS_INPUT ?? 'corpus-input');

async function main(): Promise<void> {
  if (CHECK_ONLY && REINDEX_ONLY) fail('Pilih hanya salah satu: --check atau --reindex-default.');
  const config = new RuntimeConfigService();
  if (CHECK_ONLY) {
    const publication = await loadPublication(CORPUS_ROOT);
    console.log(corpusValidationSummary(publication));
    return;
  }
  const contextPacks = new ContextPackRegistryService(config);
  const vectors = new PersistentVectorIndexService(config);
  try {
    if (REINDEX_ONLY) {
      await reindexDefault(contextPacks, config, vectors);
      return;
    }
    const publication = await loadPublication(CORPUS_ROOT);
    console.log(corpusValidationSummary(publication));

    // A corpus never becomes the default baseline unless its configured local
    // embedding runtime is also verified. This prevents a silent half-ready release.
    const embeddings = new OllamaEmbeddingProvider(config);
    if (!embeddings.isConfigured()) {
      fail('REGUSIM_OLLAMA_EMBEDDING_MODEL wajib dikonfigurasi sebelum publish baseline.');
    }
    const manifest = await embeddings.resolveManifest();
    if (!manifest) fail('Manifest model embedding tidak tersedia.');

    const targetHash = snapshotHash(publication);
    let version;
    try {
      const existing = contextPacks.getVersion(publication.packId, publication.version);
      if (existing.snapshotHash !== targetHash) {
        fail(
          `Versi ${publication.packId}@${publication.version} sudah dipakai oleh corpus lain. Naikkan version di manifests/baseline-pack.json.`,
        );
      }
      version = existing;
      console.log(
        `Versi ${version.packId}@${version.version} sudah published; melanjutkan semantic indexing.`,
      );
    } catch (error) {
      if (!isMissingVersion(error)) throw error;
      version = contextPacks.publish(publication);
      console.log(
        `Published ${version.packId}@${version.version} (${version.snapshotHash.slice(0, 12)}).`,
      );
    }

    const indexed = await indexEvidence(contextPacks, vectors, embeddings, version);
    if (!indexed) fail('Semantic index tidak terbentuk walaupun evidence baseline tersedia.');
    console.log(
      `Semantic index siap: ${indexed.vectorCount} vectors, model ${manifest.model}@${manifest.version.slice(0, 12)}.`,
    );
    const defaultBinding = contextPacks.defaultBinding();
    console.log(
      `Baseline default untuk proyek baru: ${defaultBinding.packId}@${defaultBinding.version} (${defaultBinding.snapshotHash.slice(0, 12)}).`,
    );
  } finally {
    vectors.onModuleDestroy();
    contextPacks.onModuleDestroy();
  }
}

async function reindexDefault(
  contextPacks: ContextPackRegistryService,
  config: RuntimeConfigService,
  vectors: PersistentVectorIndexService,
): Promise<void> {
  const embeddings = new OllamaEmbeddingProvider(config);
  if (!embeddings.isConfigured()) {
    fail('REGUSIM_OLLAMA_EMBEDDING_MODEL wajib dikonfigurasi untuk membangun semantic index.');
  }
  const manifest = await embeddings.resolveManifest();
  if (!manifest) fail('Manifest model embedding tidak tersedia.');
  const binding = contextPacks.defaultBinding();
  const stats = await indexEvidence(
    contextPacks,
    vectors,
    embeddings,
    contextPacks.getVersion(binding.packId, binding.version),
  );
  if (!stats) fail('Semantic index tidak terbentuk walaupun evidence baseline tersedia.');
  console.log(`Semantic index siap: ${stats.vectorCount} vectors.`);
}

async function loadPublication(corpusRoot: string): Promise<ContextPackPublicationInput> {
  if (!existsSync(corpusRoot)) fail(`Folder corpus tidak ditemukan: ${corpusRoot}`);
  const pack = parsePackManifest(readJson(safePath(corpusRoot, 'manifests/baseline-pack.json')));
  const documents = parseCorpusManifest(
    readJson(safePath(corpusRoot, 'manifests/corpus-manifest.json')),
  );
  const included = documents.filter((document) => document.curationStatus === 'included');
  if (included.length === 0) fail('Tidak ada dokumen dengan curationStatus = included.');
  const parser = new DocumentParserService();
  const evidence: BaselineEvidenceRecord[] = [];
  const evidenceByDocument = new Map<string, EvidenceResolution[]>();
  for (const document of included) {
    validateIncludedDocument(corpusRoot, document);
    const sourceFile = safePath(corpusRoot, document.sourceFile!);
    const actualHash = await sha256File(sourceFile);
    if (actualHash !== document.sha256) {
      fail(`Checksum sumber tidak cocok untuk ${document.id}: ${basename(sourceFile)}.`);
    }
    const normalizedFile = safePath(corpusRoot, document.normalizedTextFile!);
    const kind = extname(normalizedFile).toLowerCase() === '.md' ? 'md' : 'txt';
    const parsed = await parser.parseFileInline(kind, normalizedFile);
    if (!parsed.hasTextLayer || parsed.passages.length === 0) {
      fail(
        `Normalized text ${document.normalizedTextFile} tidak menghasilkan passage untuk ${document.id}.`,
      );
    }
    const resolved: EvidenceResolution[] = [];
    for (const passage of parsed.passages) {
      const sourceAnchor: SourceAnchor = { documentId: document.id, ...passage.anchor };
      const entry: BaselineEvidenceRecord = {
        id: `${pack.id}@${pack.version}:evidence:${document.id}:${passage.ordinal}`,
        packId: pack.id,
        version: pack.version,
        title: document.title,
        text: passage.text,
        sourceAnchor,
        issuer: document.issuer,
        jurisdiction: document.jurisdiction,
        effectiveDate: document.effectiveAt,
        confidence: 0.85,
        templateOnly: false,
      };
      evidence.push(entry);
      resolved.push({ evidence: entry, document });
    }
    evidenceByDocument.set(document.id, resolved);
  }
  const graph = parseGraphDraft(readJson(safePath(corpusRoot, 'graph/baseline-graph.json')));
  const nodes = graph.nodes.map((node) => materializeNode(node, pack, evidenceByDocument));
  const edges = graph.edges.map((edge) => materializeEdge(edge, pack, evidenceByDocument));
  const analysis = loadRegulatoryAnalysis(corpusRoot, evidenceByDocument);
  return {
    packId: pack.id,
    name: pack.name,
    description: pack.description,
    version: pack.version,
    promoteAsDefault: pack.promoteAsDefault ?? true,
    nodes,
    edges,
    evidence,
    analysis,
  };
}

function materializeNode(
  draft: GraphDraftNode,
  pack: BaselinePackManifest,
  evidenceByDocument: ReadonlyMap<string, EvidenceResolution[]>,
): ComposedGraphNode {
  if (
    !isIdentifier(draft.id) ||
    !['entity', 'obligation', 'concept'].includes(draft.kind) ||
    !draft.label.trim()
  ) {
    fail(`Node graph tidak valid: ${draft.id || '(tanpa ID)'}.`);
  }
  return {
    id: draft.id,
    kind: draft.kind,
    label: draft.label,
    data: draft.data ?? {},
    origin: 'baseline',
    changeStatus: null,
    provenance: materializeProvenance(
      draft.provenance,
      pack,
      evidenceByDocument,
      `node ${draft.id}`,
    ),
  };
}

function materializeEdge(
  draft: GraphDraftEdge,
  pack: BaselinePackManifest,
  evidenceByDocument: ReadonlyMap<string, EvidenceResolution[]>,
): ComposedGraphEdge {
  if (
    !isIdentifier(draft.id) ||
    !isIdentifier(draft.sourceNodeId) ||
    !isIdentifier(draft.targetNodeId) ||
    !draft.type.trim()
  ) {
    fail(`Edge graph tidak valid: ${draft.id || '(tanpa ID)'}.`);
  }
  return {
    id: draft.id,
    sourceNodeId: draft.sourceNodeId,
    targetNodeId: draft.targetNodeId,
    type: draft.type,
    data: draft.data ?? {},
    origin: 'baseline',
    changeStatus: null,
    provenance: materializeProvenance(
      draft.provenance,
      pack,
      evidenceByDocument,
      `edge ${draft.id}`,
    ),
  };
}

function materializeProvenance(
  references: EvidenceReference[],
  pack: BaselinePackManifest,
  evidenceByDocument: ReadonlyMap<string, EvidenceResolution[]>,
  owner: string,
): GraphSourceProvenance[] {
  if (references.length === 0) fail(`${owner} wajib memiliki minimal satu evidence reference.`);
  return references.map((reference) => {
    const candidates = evidenceByDocument.get(reference.documentId) ?? [];
    const resolved = candidates.find(
      (candidate) =>
        candidate.evidence.sourceAnchor.paragraph === reference.paragraph &&
        (reference.page === undefined || candidate.evidence.sourceAnchor.page === reference.page) &&
        (reference.section === undefined ||
          candidate.evidence.sourceAnchor.section === reference.section),
    );
    if (!resolved) {
      fail(
        `${owner} mereferensikan ${reference.documentId} paragraf ${reference.paragraph} yang tidak ditemukan setelah parsing normalized-text.`,
      );
    }
    return {
      sourceType: 'context_pack',
      sourceId: `${pack.id}@${pack.version}`,
      documentId: resolved.evidence.sourceAnchor.documentId,
      passageId: resolved.evidence.id,
      sourceLocator: resolved.evidence.sourceAnchor,
      confidence: confidence(reference.confidence),
      issuer: resolved.document.issuer,
      jurisdiction: resolved.document.jurisdiction,
      effectiveDate: resolved.document.effectiveAt,
      validFrom: resolved.document.validFrom,
      validTo: resolved.document.validTo,
      version: resolved.document.number ?? String(resolved.document.year ?? pack.version),
      reviewStatus: reference.reviewStatus ?? 'approved',
    };
  });
}

function loadRegulatoryAnalysis(
  corpusRoot: string,
  evidenceByDocument: ReadonlyMap<string, EvidenceResolution[]>,
): RegulatoryAnalysisCorpus {
  const atomsPath = optionalCorpusPath(corpusRoot, 'analysis/normative-atoms.jsonl');
  const profilesPath = optionalCorpusPath(
    corpusRoot,
    'analysis/stakeholder-regulatory-profiles.json',
  );
  const patternsPath = optionalCorpusPath(corpusRoot, 'analysis/conflict-patterns.json');
  const parametersPath = optionalCorpusPath(
    corpusRoot,
    'analysis/simulation-parameter-catalog.json',
  );
  const normativeAtoms = atomsPath
    ? readJsonLines(atomsPath).map((value, index) =>
        parseRegulatoryAtom(value, index, evidenceByDocument),
      )
    : [];
  const stakeholderProfiles = profilesPath
    ? catalogEntries(readJson(profilesPath), 'profiles').map(parseStakeholderProfile)
    : [];
  const conflictPatterns = patternsPath
    ? catalogEntries(readJson(patternsPath), 'patterns').map(parseConflictPattern)
    : [];
  const simulationParameters = parametersPath
    ? catalogEntries(readJson(parametersPath), 'parameters').map(parseSimulationParameter)
    : [];
  const hasAnalysisFiles = Boolean(atomsPath || profilesPath || patternsPath || parametersPath);
  const analysis: RegulatoryAnalysisCorpus = {
    schemaVersion: 'regusim-regulatory-analysis/1.0',
    normativeAtoms,
    stakeholderProfiles,
    conflictPatterns,
    simulationParameters,
    limitations:
      hasAnalysisFiles && normativeAtoms.length === 0
        ? ['Context pack belum memuat sidecar normative atom untuk rules-driven impact analysis.']
        : [],
  };
  validateRegulatoryAnalysis(analysis);
  return analysis;
}

function validateRegulatoryAnalysis(analysis: RegulatoryAnalysisCorpus): void {
  assertUniqueAnalysisIds(
    analysis.normativeAtoms.map((entry) => entry.id),
    'normative atom',
  );
  assertUniqueAnalysisIds(
    analysis.stakeholderProfiles.map((entry) => entry.id),
    'stakeholder profile',
  );
  assertUniqueAnalysisIds(
    analysis.conflictPatterns.map((entry) => entry.id),
    'conflict pattern',
  );
  assertUniqueAnalysisIds(
    analysis.simulationParameters.map((entry) => entry.id),
    'simulation parameter',
  );
  const atomIds = new Set(analysis.normativeAtoms.map((entry) => entry.id));
  for (const profile of analysis.stakeholderProfiles) {
    const missingAtomId = profile.applicableAtomIds.find((atomId) => !atomIds.has(atomId));
    if (missingAtomId) {
      fail(
        `Stakeholder profile ${profile.id} mereferensikan normative atom yang tidak ada: ${missingAtomId}.`,
      );
    }
  }
}

function assertUniqueAnalysisIds(ids: string[], label: string): void {
  const invalidId = ids.find((id) => !isIdentifier(id));
  if (invalidId) fail(`ID ${label} tidak aman: ${invalidId}.`);
  if (new Set(ids).size !== ids.length) fail(`ID ${label} duplikat.`);
}

function parseRegulatoryAtom(
  value: unknown,
  index: number,
  evidenceByDocument: ReadonlyMap<string, EvidenceResolution[]>,
): RegulatoryRuleAtom {
  const label = `analysis/normative-atoms.jsonl baris ${index + 1}`;
  const object = objectValue(value, label);
  const documentId = stringValue(object.documentId, `${label}.documentId`);
  const anchor = objectValue(object.sourceAnchor, `${label}.sourceAnchor`);
  const paragraph = integerValue(anchor.paragraph, `${label}.sourceAnchor.paragraph`);
  const section = nullableOptionalString(anchor.section, `${label}.sourceAnchor.section`);
  const page = nullableOptionalInteger(anchor.page, `${label}.sourceAnchor.page`);
  const paragraphCandidates = (evidenceByDocument.get(documentId) ?? []).filter(
    (candidate) => candidate.evidence.sourceAnchor.paragraph === paragraph,
  );
  const exactCandidates = paragraphCandidates.filter(
    (candidate) =>
      (section === undefined || candidate.evidence.sourceAnchor.section === section) &&
      (page === undefined || candidate.evidence.sourceAnchor.page === page),
  );
  const resolved =
    exactCandidates.length === 1
      ? exactCandidates[0]
      : exactCandidates.length === 0 && paragraphCandidates.length === 1
        ? paragraphCandidates[0]
        : undefined;
  if (!resolved)
    fail(`${label} tidak dapat ditautkan ke evidence ${documentId} paragraf ${paragraph}.`);
  const subject = objectValue(object.subject, `${label}.subject`);
  const scope = optionalObject(object.scope, `${label}.scope`) ?? {};
  const deadline = object.deadline;
  const deadlineRaw =
    typeof deadline === 'string'
      ? deadline
      : deadline && typeof deadline === 'object' && !Array.isArray(deadline)
        ? (nullableOptionalString((deadline as JsonObject).raw, `${label}.deadline.raw`) ?? null)
        : null;
  const modality = enumValue(
    stringValue(object.modality, `${label}.modality`),
    [
      'obligation',
      'prohibition',
      'right',
      'authority',
      'definition',
      'exception',
      'sanction',
      'other',
    ],
    `${label}.modality`,
  );
  const reviewStatusRaw = optionalString(object.reviewStatus) ?? 'needs_review';
  const reviewStatus = enumValue(
    reviewStatusRaw,
    ['approved', 'needs_review', 'unverified'],
    `${label}.reviewStatus`,
  );
  return {
    id: stringValue(object.id, `${label}.id`),
    documentId,
    issuer: nullableOptionalString(object.issuer, `${label}.issuer`) ?? resolved.document.issuer,
    modality,
    subject: {
      type: nullableOptionalString(subject.type, `${label}.subject.type`) ?? null,
      label: nullableOptionalString(subject.label, `${label}.subject.label`) ?? null,
      resolutionStatus: enumValue(
        optionalString(subject.resolutionStatus) ?? 'needs_review',
        ['resolved', 'needs_review'],
        `${label}.subject.resolutionStatus`,
      ),
    },
    action: stringValue(object.action, `${label}.action`),
    object: nullableOptionalString(object.object, `${label}.object`) ?? null,
    trigger: nullableOptionalString(object.trigger, `${label}.trigger`) ?? null,
    deadline: deadlineRaw,
    frequency: nullableOptionalString(object.frequency, `${label}.frequency`) ?? null,
    threshold: nullableOptionalString(object.threshold, `${label}.threshold`) ?? null,
    exception:
      (nullableOptionalString(object.exception, `${label}.exception`) ??
        stringArray(object.exceptions, `${label}.exceptions`).join('; ')) ||
      null,
    sanctionOrConsequence:
      (nullableOptionalString(object.sanctionOrConsequence, `${label}.sanctionOrConsequence`) ??
        stringArray(object.sanctionsOrConsequences, `${label}.sanctionsOrConsequences`).join(
          '; ',
        )) ||
      null,
    sectors: stringArray(scope.sector ?? scope.sectors, `${label}.scope.sector`),
    applicabilityConditions: stringArray(
      scope.applicabilityConditions,
      `${label}.scope.applicabilityConditions`,
    ),
    implementationDependencies: stringArray(
      object.implementationDependencies,
      `${label}.implementationDependencies`,
    ),
    effectiveAt:
      nullableOptionalString(object.effectiveAt, `${label}.effectiveAt`) ??
      resolved.document.effectiveAt,
    evidenceIds: [resolved.evidence.id],
    sourceAnchors: [resolved.evidence.sourceAnchor],
    confidence: confidence(optionalNumber(object.confidence, `${label}.confidence`)),
    reviewStatus,
    source: 'baseline',
  };
}

function parseStakeholderProfile(value: unknown, index: number): StakeholderRegulatoryProfile {
  const label = `analysis/stakeholder-regulatory-profiles.json[${index}]`;
  const object = objectValue(value, label);
  return {
    id: stringValue(object.id, `${label}.id`),
    label: stringValue(object.label, `${label}.label`),
    stakeholderType: stringValue(object.stakeholderType, `${label}.stakeholderType`),
    applicabilityCriteria: stringArray(
      object.applicabilityCriteria,
      `${label}.applicabilityCriteria`,
    ),
    sectors: stringArray(object.sectors, `${label}.sectors`),
    governingAuthorities: stringArray(object.governingAuthorities, `${label}.governingAuthorities`),
    applicableAtomIds: stringArray(object.applicableAtomIds, `${label}.applicableAtomIds`),
    sourceDocumentIds: stringArray(object.sourceDocumentIds, `${label}.sourceDocumentIds`),
    coverageStatus: enumValue(
      optionalString(object.coverageStatus) ?? 'unverified',
      ['covered', 'partial', 'unverified'],
      `${label}.coverageStatus`,
    ),
    confidence: confidence(optionalNumber(object.confidence, `${label}.confidence`)),
    reviewStatus: enumValue(
      optionalString(object.reviewStatus) ?? 'needs_review',
      ['approved', 'needs_review', 'unverified'],
      `${label}.reviewStatus`,
    ),
  };
}

function parseConflictPattern(value: unknown, index: number): RegulatoryConflictPattern {
  const label = `analysis/conflict-patterns.json[${index}]`;
  const object = objectValue(value, label);
  const id = enumValue(
    stringValue(object.id, `${label}.id`),
    [
      'obligation_vs_prohibition',
      'incompatible_obligations',
      'authority_overlap',
      'definition_inconsistency',
      'reporting_duplication_or_inconsistency',
      'deadline_incompatibility',
      'scope_overlap',
      'implementation_dependency_gap',
    ],
    `${label}.id`,
  );
  const candidateSeverity = optionalString(object.defaultCandidateSeverity);
  const defaultSeverity =
    candidateSeverity === 'critical'
      ? 0.95
      : candidateSeverity === 'high'
        ? 0.8
        : candidateSeverity === 'medium'
          ? 0.6
          : candidateSeverity === 'low'
            ? 0.35
            : confidence(optionalNumber(object.defaultSeverity, `${label}.defaultSeverity`));
  return {
    id,
    label: optionalString(object.label) ?? id.replaceAll('_', ' '),
    description:
      optionalString(object.description) ?? 'Pola perbandingan memerlukan review manusia.',
    defaultSeverity,
    reviewRequired:
      object.humanReviewRequired === false || object.reviewRequired === false ? false : true,
  };
}

function parseSimulationParameter(
  value: unknown,
  index: number,
): RegulatorySimulationParameterDefinition {
  const label = `analysis/simulation-parameter-catalog.json[${index}]`;
  const object = objectValue(value, label);
  const bounds = optionalObject(object.validBounds, `${label}.validBounds`) ?? {};
  const distributionTypes = ['fixed', 'triangular', 'beta', 'uniform', 'lognormal'] as const;
  const allowedDistributions = stringArray(
    object.allowedDistributions,
    `${label}.allowedDistributions`,
  ).map((distribution) =>
    enumValue(distribution, distributionTypes, `${label}.allowedDistributions`),
  );
  return {
    id: stringValue(object.id, `${label}.id`),
    unit: nullableOptionalString(object.unit, `${label}.unit`) ?? null,
    impactDirection: normalizeImpactDirection(optionalString(object.impactDirection)),
    allowedDistributions,
    minimum: nullableOptionalNumber(object.minimum ?? bounds.min, `${label}.minimum`) ?? null,
    maximum: nullableOptionalNumber(object.maximum ?? bounds.max, `${label}.maximum`) ?? null,
    requiresAnalystInput:
      object.requiresAnalystInput !== false && object.defaultProvider !== 'regulation',
    provenanceRequirement:
      optionalString(object.provenanceRequirement) ??
      'Nilai non-hukum harus berasal dari analyst assumption atau data user.',
  };
}

function catalogEntries(value: unknown, key: string): unknown[] {
  if (Array.isArray(value)) return value;
  const object = objectValue(value, `analysis catalog ${key}`);
  const aliases: Record<string, string[]> = {
    profiles: ['profiles'],
    patterns: ['patterns'],
    parameters: ['parameters', 'factors'],
  };
  const selected = (aliases[key] ?? [key]).find((candidate) => object[candidate] !== undefined);
  return arrayValue(object[selected ?? key], `analysis catalog ${key}.${selected ?? key}`);
}

function normalizeImpactDirection(
  value: string | undefined,
): RegulatorySimulationParameterDefinition['impactDirection'] {
  if (!value) return 'contextual';
  if (value === 'increases_risk' || value.includes('increases')) return 'increases_risk';
  if (value === 'decreases_risk' || value.includes('reduces')) return 'decreases_risk';
  return 'contextual';
}

function readJsonLines(path: string): unknown[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch (error) {
        fail(
          `JSONL tidak dapat dibaca pada ${path} baris ${index + 1}: ${error instanceof Error ? error.message : 'unknown error'}.`,
        );
      }
    });
}

function optionalCorpusPath(root: string, candidate: string): string | null {
  const path = resolve(root, candidate);
  if (path !== root && !path.startsWith(`${root}${sep}`))
    fail(`Path keluar dari folder corpus: ${candidate}`);
  return existsSync(path) ? path : null;
}

function stringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  return arrayValue(value, label).map((entry, index) => stringValue(entry, `${label}[${index}]`));
}

function nullableOptionalNumber(value: unknown, label: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value))
    fail(`${label} harus number atau null.`);
  return value;
}

async function indexEvidence(
  contextPacks: ContextPackRegistryService,
  vectors: PersistentVectorIndexService,
  embeddings: OllamaEmbeddingProvider,
  version: { packId: string; version: string; snapshotHash: string },
) {
  const manifest = await embeddings.resolveManifest();
  if (!manifest) fail('Manifest model embedding tidak tersedia.');
  const evidence = contextPacks.listEvidence({ ...version, boundAt: new Date().toISOString() });
  const namespace = contextPackVectorNamespace(
    version.packId,
    version.version,
    version.snapshotHash,
  );
  const hashes = new Map(evidence.map((entry) => [entry.id, sha256(entry.text)]));
  const unchanged = vectors.unchangedPassageIds(namespace, manifest, hashes);
  const pending = evidence.filter((entry) => !unchanged.has(entry.id));
  for (const batch of chunk(pending, 24)) {
    const embeddingsBatch = await embeddings.embed(
      batch.map((entry) => entry.text),
      manifest,
    );
    vectors.upsert(
      namespace,
      manifest,
      batch.map((entry, index) => ({
        passageId: entry.id,
        documentId: entry.sourceAnchor.documentId,
        textSha256: hashes.get(entry.id)!,
        vector: embeddingsBatch[index]!,
        metadata: {
          origin: 'baseline',
          packId: entry.packId,
          version: entry.version,
          issuer: entry.issuer,
          jurisdiction: entry.jurisdiction,
          effectiveDate: entry.effectiveDate,
          confidence: entry.confidence,
          templateOnly: entry.templateOnly,
        },
      })),
    );
  }
  return vectors.rebuild(namespace, manifest);
}

function parsePackManifest(value: unknown): BaselinePackManifest {
  const object = objectValue(value, 'manifests/baseline-pack.json harus berupa object.');
  const result: BaselinePackManifest = {
    id: stringValue(object.id, 'baseline-pack.id'),
    name: stringValue(object.name, 'baseline-pack.name'),
    description: stringValue(object.description, 'baseline-pack.description'),
    version: stringValue(object.version, 'baseline-pack.version'),
    promoteAsDefault: optionalBoolean(object.promoteAsDefault, 'baseline-pack.promoteAsDefault'),
  };
  if (!isIdentifier(result.id) || !isIdentifier(result.version)) {
    fail('baseline-pack.id dan baseline-pack.version harus identifier aman tanpa spasi.');
  }
  return result;
}

function parseCorpusManifest(value: unknown): CorpusDocument[] {
  if (!Array.isArray(value)) fail('manifests/corpus-manifest.json harus berupa array.');
  return value.map((entry, index) => {
    const object = objectValue(entry, `corpus-manifest[${index}] tidak valid.`);
    const curation = optionalString(object.curationStatus) ?? optionalString(object.status);
    if (
      !['included', 'superseded', 'out_of_scope', 'unverified', 'unavailable'].includes(
        curation ?? '',
      )
    ) {
      fail(`corpus-manifest[${index}].curationStatus tidak valid.`);
    }
    const officialStatus = stringValue(
      object.officialStatus,
      `corpus-manifest[${index}].officialStatus`,
    );
    const legalStatus = stringValue(
      object.legalStatusAtCutoff,
      `corpus-manifest[${index}].legalStatusAtCutoff`,
    );
    const eligibility = stringValue(
      object.retrievalEligibility,
      `corpus-manifest[${index}].retrievalEligibility`,
    );
    return {
      id: stringValue(object.id, `corpus-manifest[${index}].id`),
      title: stringValue(object.title, `corpus-manifest[${index}].title`),
      jurisdiction: stringValue(object.jurisdiction, `corpus-manifest[${index}].jurisdiction`),
      issuer: nullableString(object.issuer, `corpus-manifest[${index}].issuer`),
      number: nullableString(object.number, `corpus-manifest[${index}].number`),
      year: nullableInteger(object.year, `corpus-manifest[${index}].year`),
      officialStatus: enumValue(officialStatus, ['official', 'draft', 'unknown'], 'officialStatus'),
      legalStatusAtCutoff: enumValue(
        legalStatus,
        ['in_force', 'amended', 'revoked', 'superseded', 'unverified'],
        'legalStatusAtCutoff',
      ),
      effectiveAt: nullableString(object.effectiveAt, `corpus-manifest[${index}].effectiveAt`),
      validFrom: nullableString(object.validFrom, `corpus-manifest[${index}].validFrom`),
      validTo: nullableString(object.validTo, `corpus-manifest[${index}].validTo`),
      sourceFile: nullableString(object.sourceFile, `corpus-manifest[${index}].sourceFile`),
      normalizedTextFile: nullableString(
        object.normalizedTextFile,
        `corpus-manifest[${index}].normalizedTextFile`,
      ),
      sha256: nullableString(object.sha256, `corpus-manifest[${index}].sha256`),
      textLayer: enumValue(
        stringValue(object.textLayer, `corpus-manifest[${index}].textLayer`),
        ['available', 'missing', 'unverified'],
        'textLayer',
      ),
      retrievalEligibility: enumValue(
        eligibility,
        ['ready', 'needs_ocr_review', 'metadata_only', 'excluded'],
        'retrievalEligibility',
      ),
      curationStatus: curation as CorpusDocument['curationStatus'],
    };
  });
}

function parseGraphDraft(value: unknown): GraphDraft {
  const object = objectValue(value, 'graph/baseline-graph.json harus berupa object.');
  return {
    nodes: arrayValue(object.nodes, 'graph.nodes').map((entry, index) => {
      const node = objectValue(entry, `graph.nodes[${index}]`);
      return {
        id: stringValue(node.id, `graph.nodes[${index}].id`),
        kind: stringValue(node.kind, `graph.nodes[${index}].kind`) as ComposedGraphNode['kind'],
        label: stringValue(node.label, `graph.nodes[${index}].label`),
        data: optionalObject(node.data, `graph.nodes[${index}].data`),
        provenance: parseReferences(node.provenance, `graph.nodes[${index}].provenance`),
      };
    }),
    edges: arrayValue(object.edges, 'graph.edges').map((entry, index) => {
      const edge = objectValue(entry, `graph.edges[${index}]`);
      return {
        id: stringValue(edge.id, `graph.edges[${index}].id`),
        sourceNodeId: stringValue(edge.sourceNodeId, `graph.edges[${index}].sourceNodeId`),
        targetNodeId: stringValue(edge.targetNodeId, `graph.edges[${index}].targetNodeId`),
        type: stringValue(edge.type, `graph.edges[${index}].type`),
        data: optionalObject(edge.data, `graph.edges[${index}].data`),
        provenance: parseReferences(edge.provenance, `graph.edges[${index}].provenance`),
      };
    }),
  };
}

function parseReferences(value: unknown, label: string): EvidenceReference[] {
  return arrayValue(value, label).map((entry, index) => {
    const object = objectValue(entry, `${label}[${index}]`);
    const reviewStatus = optionalString(object.reviewStatus);
    if (reviewStatus && !['pending', 'approved', 'rejected'].includes(reviewStatus)) {
      fail(`${label}[${index}].reviewStatus tidak valid.`);
    }
    return {
      documentId: stringValue(object.documentId, `${label}[${index}].documentId`),
      paragraph: integerValue(object.paragraph, `${label}[${index}].paragraph`),
      section: nullableOptionalString(object.section, `${label}[${index}].section`),
      page: nullableOptionalInteger(object.page, `${label}[${index}].page`),
      confidence: optionalNumber(object.confidence, `${label}[${index}].confidence`),
      reviewStatus: reviewStatus as GraphReviewStatus | undefined,
      note: optionalString(object.note),
    };
  });
}

function validateIncludedDocument(root: string, document: CorpusDocument): void {
  if (!isIdentifier(document.id)) fail(`ID dokumen tidak aman: ${document.id}.`);
  if (
    document.officialStatus !== 'official' ||
    !['in_force', 'amended'].includes(document.legalStatusAtCutoff) ||
    document.retrievalEligibility !== 'ready' ||
    document.textLayer !== 'available' ||
    !document.sourceFile ||
    !document.normalizedTextFile ||
    !document.sha256 ||
    !/^[a-f0-9]{64}$/.test(document.sha256)
  ) {
    fail(
      `Dokumen included ${document.id} harus resmi, in_force/amended, text layer available, retrieval ready, dan punya source/normalized file serta checksum.`,
    );
  }
  const normalized = safePath(root, document.normalizedTextFile);
  if (!['.md', '.txt'].includes(extname(normalized).toLowerCase())) {
    fail(`normalizedTextFile untuk ${document.id} harus berformat .md atau .txt.`);
  }
}

function safePath(root: string, candidate: string): string {
  if (!candidate || candidate.includes('\0')) fail('Path corpus kosong atau tidak valid.');
  const path = resolve(root, candidate);
  if (path !== root && !path.startsWith(`${root}${sep}`))
    fail(`Path keluar dari folder corpus: ${candidate}`);
  if (!existsSync(path)) fail(`File corpus tidak ditemukan: ${relative(root, path)}`);
  return path;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(
      `JSON tidak dapat dibaca: ${path} (${error instanceof Error ? error.message : 'unknown error'}).`,
    );
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const value of createReadStream(path)) {
    const chunk: unknown = value;
    if (!Buffer.isBuffer(chunk)) fail(`Chunk file tidak valid saat menghitung checksum: ${path}`);
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function snapshotHash(publication: ContextPackPublicationInput): string {
  const analysis = publication.analysis;
  const hasAnalysis = Boolean(
    analysis &&
    (analysis.normativeAtoms.length > 0 ||
      analysis.stakeholderProfiles.length > 0 ||
      analysis.conflictPatterns.length > 0 ||
      analysis.simulationParameters.length > 0 ||
      analysis.limitations.length > 0),
  );
  return createHash('sha256')
    .update(
      JSON.stringify({
        nodes: publication.nodes,
        edges: publication.edges,
        evidence: publication.evidence,
        ...(hasAnalysis ? { analysis } : {}),
      }),
    )
    .digest('hex');
}

function corpusValidationSummary(publication: ContextPackPublicationInput): string {
  const analysis = publication.analysis;
  return [
    `Corpus valid: ${publication.evidence.length} passages`,
    `${publication.nodes.length} nodes`,
    `${publication.edges.length} edges`,
    `${analysis?.normativeAtoms.length ?? 0} normative atoms`,
    `${analysis?.stakeholderProfiles.length ?? 0} stakeholder profiles`,
    `${analysis?.conflictPatterns.length ?? 0} conflict patterns`,
    `${analysis?.simulationParameters.length ?? 0} simulation parameters.`,
  ].join(', ');
}

function chunk<T>(values: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < values.length; index += size)
    batches.push(values.slice(index, index + size));
  return batches;
}

function confidence(value: number | undefined): number {
  if (value === undefined) return 0.85;
  if (!Number.isFinite(value) || value < 0 || value > 1) fail('confidence harus antara 0 dan 1.');
  return value;
}

function objectValue(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} harus object.`);
  return value as JsonObject;
}

function optionalObject(value: unknown, label: string): JsonObject | undefined {
  if (value === undefined) return undefined;
  return objectValue(value, label);
}

function arrayValue(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) fail(`${label} harus array.`);
  return value;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} wajib string tidak kosong.`);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail('Nilai optional harus string.');
  return value.trim() || undefined;
}

function nullableString(value: unknown, label: string): string | null {
  if (value === null) return null;
  return stringValue(value, label);
}

function nullableOptionalString(value: unknown, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return stringValue(value, label);
}

function nullableInteger(value: unknown, label: string): number | null {
  if (value === null) return null;
  return integerValue(value, label);
}

function nullableOptionalInteger(value: unknown, label: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return integerValue(value, label);
}

function integerValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    fail(`${label} harus integer >= 0.`);
  return value;
}

function optionalNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} harus angka finite.`);
  return value;
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') fail(`${label} harus boolean.`);
  return value;
}

function enumValue<T extends string>(value: string, allowed: readonly T[], label: string): T {
  if (!allowed.includes(value as T)) fail(`${label} tidak valid.`);
  return value as T;
}

function isIdentifier(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,239}$/.test(value);
}

function isMissingVersion(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !hasResponseGetter(error)) return false;
  const response = error.getResponse();
  return (
    typeof response === 'object' &&
    response !== null &&
    (response as Record<string, unknown>).code === 'CONTEXT_PACK_VERSION_NOT_FOUND'
  );
}

function hasResponseGetter(value: object): value is { getResponse: () => unknown } {
  return 'getResponse' in value && typeof value.getResponse === 'function';
}

function fail(message: string): never {
  throw new Error(message);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
