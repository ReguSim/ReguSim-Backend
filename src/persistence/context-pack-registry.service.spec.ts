import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeConfigService } from '../config/runtime-config.service';
import {
  ContextPackRegistryService,
  type ContextPackPublicationInput,
} from './context-pack-registry.service';

describe('published context-pack integrity', () => {
  let dataDirectory: string;
  let contextPacks: ContextPackRegistryService;
  let database: DatabaseSync;
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    dataDirectory: process.env.REGUSIM_DATA_DIR,
    localToken: process.env.REGUSIM_LOCAL_TOKEN,
  };

  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-context-pack-integrity-'));
    process.env.NODE_ENV = 'test';
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    process.env.REGUSIM_LOCAL_TOKEN = 'test-token-context-pack-integrity';
    contextPacks = new ContextPackRegistryService(new RuntimeConfigService());
    database = (contextPacks as unknown as { database: DatabaseSync }).database;
  });

  afterEach(() => {
    contextPacks.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    restore('NODE_ENV', previous.nodeEnv);
    restore('REGUSIM_DATA_DIR', previous.dataDirectory);
    restore('REGUSIM_LOCAL_TOKEN', previous.localToken);
  });

  it('blocks insert, update, and delete across every published graph and evidence store', () => {
    const binding = contextPacks.defaultBinding();
    const node = database
      .prepare(
        'SELECT id, data_json FROM graph_nodes WHERE pack_id = ? AND pack_version = ? LIMIT 1',
      )
      .get(binding.packId, binding.version) as { id: string; data_json: string };
    const edge = database
      .prepare(
        'SELECT id, source_node_id, target_node_id, data_json FROM graph_edges WHERE pack_id = ? AND pack_version = ? LIMIT 1',
      )
      .get(binding.packId, binding.version) as {
      id: string;
      source_node_id: string;
      target_node_id: string;
      data_json: string;
    };
    const provenance = database
      .prepare(
        'SELECT id, object_type, object_id, data_json FROM source_provenance WHERE pack_id = ? AND pack_version = ? LIMIT 1',
      )
      .get(binding.packId, binding.version) as {
      id: string;
      object_type: string;
      object_id: string;
      data_json: string;
    };
    const evidence = database
      .prepare(
        'SELECT id, title, text_sha256, data_json FROM baseline_evidence WHERE pack_id = ? AND pack_version = ? LIMIT 1',
      )
      .get(binding.packId, binding.version) as {
      id: string;
      title: string;
      text_sha256: string;
      data_json: string;
    };

    const mutations = [
      () =>
        database
          .prepare(
            'INSERT INTO graph_nodes(id, pack_id, pack_version, data_json) VALUES (?, ?, ?, ?)',
          )
          .run(randomUUID(), binding.packId, binding.version, node.data_json),
      () =>
        database
          .prepare('UPDATE graph_nodes SET data_json = ? WHERE id = ?')
          .run(node.data_json, node.id),
      () => database.prepare('DELETE FROM graph_nodes WHERE id = ?').run(node.id),
      () =>
        database
          .prepare(
            `INSERT INTO graph_edges(
               id, pack_id, pack_version, source_node_id, target_node_id, data_json
             ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            binding.packId,
            binding.version,
            edge.source_node_id,
            edge.target_node_id,
            edge.data_json,
          ),
      () =>
        database
          .prepare('UPDATE graph_edges SET data_json = ? WHERE id = ?')
          .run(edge.data_json, edge.id),
      () => database.prepare('DELETE FROM graph_edges WHERE id = ?').run(edge.id),
      () =>
        database
          .prepare(
            `INSERT INTO source_provenance(
               id, pack_id, pack_version, object_type, object_id, data_json
             ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            binding.packId,
            binding.version,
            provenance.object_type,
            provenance.object_id,
            provenance.data_json,
          ),
      () =>
        database
          .prepare('UPDATE source_provenance SET data_json = ? WHERE id = ?')
          .run(provenance.data_json, provenance.id),
      () => database.prepare('DELETE FROM source_provenance WHERE id = ?').run(provenance.id),
      () =>
        database
          .prepare(
            `INSERT INTO baseline_evidence(
               id, pack_id, pack_version, title, text_sha256, data_json
             ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            binding.packId,
            binding.version,
            evidence.title,
            evidence.text_sha256,
            evidence.data_json,
          ),
      () =>
        database
          .prepare('UPDATE baseline_evidence SET title = ? WHERE id = ?')
          .run(evidence.title, evidence.id),
      () => database.prepare('DELETE FROM baseline_evidence WHERE id = ?').run(evidence.id),
      () =>
        database
          .prepare('INSERT INTO baseline_evidence_fts(passage_id, title, text) VALUES (?, ?, ?)')
          .run(evidence.id, evidence.title, 'mutated text'),
      () =>
        database
          .prepare('UPDATE baseline_evidence_fts SET title = ? WHERE passage_id = ?')
          .run(evidence.title, evidence.id),
      () =>
        database.prepare('DELETE FROM baseline_evidence_fts WHERE passage_id = ?').run(evidence.id),
    ];

    for (const mutation of mutations) expect(mutation).toThrow(/immutable|not authorized/iu);
    expect(contextPacks.getGraph(binding).nodes).not.toHaveLength(0);
  });

  it('recomputes the published snapshot hash and fails closed after graph tampering', () => {
    const binding = contextPacks.defaultBinding();
    const row = database
      .prepare(
        'SELECT id, data_json FROM graph_nodes WHERE pack_id = ? AND pack_version = ? LIMIT 1',
      )
      .get(binding.packId, binding.version) as { id: string; data_json: string };
    const node = JSON.parse(row.data_json) as { label: string };
    node.label = 'tampered';
    database.exec('DROP TRIGGER immutable_graph_nodes_update');
    database
      .prepare('UPDATE graph_nodes SET data_json = ? WHERE id = ?')
      .run(JSON.stringify(node), row.id);

    expectIntegrityFailure(() => contextPacks.getGraph(binding));
  });

  it('fails closed when provenance or the full-text index no longer matches the snapshot', () => {
    const binding = contextPacks.defaultBinding();
    const provenance = database
      .prepare('SELECT id FROM source_provenance WHERE pack_id = ? AND pack_version = ? LIMIT 1')
      .get(binding.packId, binding.version) as { id: string };
    database.exec('DROP TRIGGER immutable_source_provenance_update');
    database
      .prepare('UPDATE source_provenance SET data_json = ? WHERE id = ?')
      .run('{}', provenance.id);
    expectIntegrityFailure(() => contextPacks.listEvidence(binding));

    // Restore the canonical registry in a new isolated instance for the FTS tamper assertion.
    contextPacks.onModuleDestroy();
    rmSync(dataDirectory, { recursive: true, force: true });
    dataDirectory = mkdtempSync(join(tmpdir(), 'regusim-context-pack-fts-integrity-'));
    process.env.REGUSIM_DATA_DIR = dataDirectory;
    contextPacks = new ContextPackRegistryService(new RuntimeConfigService());
    database = (contextPacks as unknown as { database: DatabaseSync }).database;
    const ftsBinding = contextPacks.defaultBinding();
    const evidence = contextPacks.listEvidence(ftsBinding)[0]!;
    database.setAuthorizer(null);
    database
      .prepare('UPDATE baseline_evidence_fts SET text = ? WHERE passage_id = ?')
      .run('tampered index text', evidence.id);
    expectIntegrityFailure(() => contextPacks.searchEvidence(ftsBinding, 'tampered', 10));
  });

  it('publishes a new immutable baseline and promotes only future default bindings', () => {
    const priorDefault = contextPacks.defaultBinding();
    const publication = curatedPublication();

    const published = contextPacks.publish(publication);
    const defaultBinding = contextPacks.defaultBinding();

    expect(published).toMatchObject({
      packId: publication.packId,
      version: publication.version,
      nodeCount: 2,
      edgeCount: 1,
    });
    expect(defaultBinding).toMatchObject({
      packId: publication.packId,
      version: publication.version,
      snapshotHash: published.snapshotHash,
    });
    expect(contextPacks.getGraph(priorDefault).nodes).not.toHaveLength(0);
    expect(contextPacks.getGraph(defaultBinding).nodes.map((node) => node.id)).toEqual([
      'entity:regulator',
      'entity:operator',
    ]);
    expect(contextPacks.searchEvidence(defaultBinding, 'melaporkan insiden', 5)).toHaveLength(1);
    expect(contextPacks.getRegulatoryAnalysis(defaultBinding)).toMatchObject({
      normativeAtoms: [{ id: 'atom:incident-reporting' }],
      stakeholderProfiles: [{ id: 'profile:operator' }],
    });
    expect(() =>
      database
        .prepare('DELETE FROM graph_nodes WHERE pack_id = ? AND pack_version = ?')
        .run(publication.packId, publication.version),
    ).toThrow(/immutable/iu);
    expect(() =>
      database
        .prepare(
          'UPDATE regulatory_analysis SET data_json = ? WHERE pack_id = ? AND pack_version = ?',
        )
        .run('{}', publication.packId, publication.version),
    ).toThrow(/immutable/iu);
  });
});

function curatedPublication(): ContextPackPublicationInput {
  const packId = 'regusim-id-finance-corpus';
  const version = '2026.07.17.1';
  const sourceAnchor = {
    documentId: 'pojk-example-2026',
    page: null,
    section: 'Pasal 7',
    paragraph: 12,
    startOffset: 0,
    endOffset: 58,
    excerpt: 'Penyelenggara wajib melaporkan insiden kepada regulator.',
  };
  const evidence = {
    id: `${packId}@${version}:evidence:pojk-example-2026:0`,
    packId,
    version,
    title: 'POJK Contoh 2026',
    text: 'Penyelenggara wajib melaporkan insiden kepada regulator.',
    sourceAnchor,
    issuer: 'OJK',
    jurisdiction: 'Indonesia',
    effectiveDate: '2026-01-01',
    confidence: 0.95,
    templateOnly: false,
  };
  const provenance = {
    sourceType: 'context_pack' as const,
    sourceId: `${packId}@${version}`,
    documentId: sourceAnchor.documentId,
    passageId: evidence.id,
    sourceLocator: sourceAnchor,
    confidence: 0.95,
    issuer: 'OJK',
    jurisdiction: 'Indonesia',
    effectiveDate: '2026-01-01',
    validFrom: '2026-01-01',
    validTo: null,
    version: '7/2026',
    reviewStatus: 'approved' as const,
  };
  return {
    packId,
    name: 'ReguSim Indonesia Finance Corpus',
    description: 'Curated official Indonesian financial-regulation baseline.',
    version,
    createdAt: '2026-07-17T00:00:00.000Z',
    promoteAsDefault: true,
    evidence: [evidence],
    nodes: [
      {
        id: 'entity:regulator',
        kind: 'entity',
        label: 'Regulator',
        data: {},
        origin: 'baseline',
        changeStatus: null,
        provenance: [provenance],
      },
      {
        id: 'entity:operator',
        kind: 'entity',
        label: 'Penyelenggara',
        data: {},
        origin: 'baseline',
        changeStatus: null,
        provenance: [provenance],
      },
    ],
    edges: [
      {
        id: 'relation:reports-to',
        sourceNodeId: 'entity:operator',
        targetNodeId: 'entity:regulator',
        type: 'must_report_to',
        data: {},
        origin: 'baseline',
        changeStatus: null,
        provenance: [provenance],
      },
    ],
    analysis: {
      schemaVersion: 'regusim-regulatory-analysis/1.0',
      normativeAtoms: [
        {
          id: 'atom:incident-reporting',
          documentId: sourceAnchor.documentId,
          issuer: 'OJK',
          modality: 'obligation',
          subject: {
            type: 'regulated_entity',
            label: 'Penyelenggara',
            resolutionStatus: 'resolved',
          },
          action: 'melaporkan insiden',
          object: 'laporan insiden',
          trigger: null,
          deadline: null,
          frequency: null,
          threshold: null,
          exception: null,
          sanctionOrConsequence: null,
          sectors: ['jasa keuangan'],
          applicabilityConditions: [],
          implementationDependencies: [],
          effectiveAt: '2026-01-01',
          evidenceIds: [evidence.id],
          sourceAnchors: [sourceAnchor],
          confidence: 0.95,
          reviewStatus: 'approved',
          source: 'baseline',
        },
      ],
      stakeholderProfiles: [
        {
          id: 'profile:operator',
          label: 'Penyelenggara',
          stakeholderType: 'regulated_entity',
          applicabilityCriteria: ['Penyelenggara jasa keuangan.'],
          sectors: ['jasa keuangan'],
          governingAuthorities: ['entity:regulator'],
          applicableAtomIds: ['atom:incident-reporting'],
          sourceDocumentIds: [sourceAnchor.documentId],
          coverageStatus: 'covered',
          confidence: 0.9,
          reviewStatus: 'approved',
        },
      ],
      conflictPatterns: [],
      simulationParameters: [],
      limitations: [],
    },
  };
}

function expectIntegrityFailure(operation: () => unknown): void {
  try {
    operation();
    throw new Error('Expected CONTEXT_PACK_INTEGRITY_FAILED');
  } catch (error) {
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'CONTEXT_PACK_INTEGRITY_FAILED',
    });
  }
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
