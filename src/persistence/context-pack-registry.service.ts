import {
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { constants as sqliteConstants, DatabaseSync } from 'node:sqlite';
import type {
  BaselineBinding,
  ComposedGraphEdge,
  ComposedGraphNode,
  GraphSourceProvenance,
  SourceAnchor,
} from '../domain/model';
import { RuntimeConfigService } from '../config/runtime-config.service';

export const DEFAULT_BASELINE_PACK_ID = 'regusim-id-finance-baseline';
export const DEFAULT_BASELINE_VERSION = '1.0.1';

export interface BaselineEvidenceRecord {
  id: string;
  packId: string;
  version: string;
  title: string;
  text: string;
  sourceAnchor: SourceAnchor;
  issuer: string | null;
  jurisdiction: string | null;
  effectiveDate: string | null;
  confidence: number;
  templateOnly: true;
}

export interface ContextPackSummary {
  id: string;
  name: string;
  description: string;
  latestVersion: string;
}

export interface ContextPackVersion {
  packId: string;
  version: string;
  snapshotHash: string;
  status: 'published';
  nodeCount: number;
  edgeCount: number;
  createdAt: string;
}

@Injectable()
export class ContextPackRegistryService implements OnModuleDestroy {
  private readonly database: DatabaseSync;
  private closed = false;

  constructor(config: RuntimeConfigService) {
    mkdirSync(config.dataDirectory, { recursive: true });
    this.database = new DatabaseSync(join(config.dataDirectory, 'registry.sqlite'), {
      open: true,
      readOnly: false,
      enableForeignKeyConstraints: true,
    });
    this.database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this.migrate();
    this.seedStarterBaseline();
    this.installPublishedImmutabilityTriggers();
  }

  listPacks(): ContextPackSummary[] {
    return (
      this.database
        .prepare(
          `SELECT p.id, p.name, p.description, MAX(v.version) AS latest_version
       FROM context_packs p JOIN context_pack_versions v ON v.pack_id = p.id
       GROUP BY p.id, p.name, p.description ORDER BY p.name`,
        )
        .all() as unknown as Array<{
        id: string;
        name: string;
        description: string;
        latest_version: string;
      }>
    ).map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      latestVersion: row.latest_version,
    }));
  }

  listVersions(packId: string): ContextPackVersion[] {
    const rows = this.database
      .prepare(
        `SELECT pack_id, version, snapshot_hash, status, node_count, edge_count, created_at
       FROM context_pack_versions WHERE pack_id = ? ORDER BY created_at DESC`,
      )
      .all(packId) as unknown as Array<{
      pack_id: string;
      version: string;
      snapshot_hash: string;
      status: 'published';
      node_count: number;
      edge_count: number;
      created_at: string;
    }>;
    if (rows.length === 0) {
      throw new NotFoundException({
        code: 'CONTEXT_PACK_NOT_FOUND',
        message: 'Context pack tidak ditemukan.',
      });
    }
    return rows.map((row) => {
      const version = mapVersionRow(row);
      this.verifyPublishedVersion(version);
      return version;
    });
  }

  defaultBinding(boundAt = new Date().toISOString()): BaselineBinding {
    const version = this.getVersion(DEFAULT_BASELINE_PACK_ID, DEFAULT_BASELINE_VERSION);
    return {
      packId: version.packId,
      version: version.version,
      snapshotHash: version.snapshotHash,
      boundAt,
    };
  }

  getGraph(binding: BaselineBinding): { nodes: ComposedGraphNode[]; edges: ComposedGraphEdge[] } {
    this.assertBinding(binding);
    const nodes = this.database
      .prepare(
        `SELECT data_json FROM graph_nodes WHERE pack_id = ? AND pack_version = ? ORDER BY id`,
      )
      .all(binding.packId, binding.version) as unknown as Array<{ data_json: string }>;
    const edges = this.database
      .prepare(
        `SELECT data_json FROM graph_edges WHERE pack_id = ? AND pack_version = ? ORDER BY id`,
      )
      .all(binding.packId, binding.version) as unknown as Array<{ data_json: string }>;
    return {
      nodes: nodes.map((row) => JSON.parse(row.data_json) as ComposedGraphNode),
      edges: edges.map((row) => JSON.parse(row.data_json) as ComposedGraphEdge),
    };
  }

  listEvidence(binding: BaselineBinding): BaselineEvidenceRecord[] {
    this.assertBinding(binding);
    return (
      this.database
        .prepare(
          `SELECT data_json FROM baseline_evidence
         WHERE pack_id = ? AND pack_version = ? ORDER BY id`,
        )
        .all(binding.packId, binding.version) as unknown as Array<{ data_json: string }>
    ).map((row) => JSON.parse(row.data_json) as BaselineEvidenceRecord);
  }

  searchEvidence(
    binding: BaselineBinding,
    text: string,
    limit = 20,
  ): Array<{ evidence: BaselineEvidenceRecord; bm25: number }> {
    this.assertBinding(binding);
    const query = toFtsQuery(text);
    if (!query) return [];
    const rows = this.database
      .prepare(
        `SELECT e.data_json, bm25(baseline_evidence_fts) AS bm25_score
         FROM baseline_evidence_fts
         JOIN baseline_evidence e ON e.id = baseline_evidence_fts.passage_id
         WHERE baseline_evidence_fts MATCH ? AND e.pack_id = ? AND e.pack_version = ?
         ORDER BY bm25_score, e.id LIMIT ?`,
      )
      .all(
        query,
        binding.packId,
        binding.version,
        Math.max(1, Math.min(limit, 1000)),
      ) as unknown as Array<{
      data_json: string;
      bm25_score: number;
    }>;
    return rows.map((row) => ({
      evidence: JSON.parse(row.data_json) as BaselineEvidenceRecord,
      bm25: Number(row.bm25_score),
    }));
  }

  onModuleDestroy(): void {
    if (!this.closed) {
      this.database.close();
      this.closed = true;
    }
  }

  getVersion(packId: string, version: string): ContextPackVersion {
    const value = this.readVersion(packId, version);
    this.verifyPublishedVersion(value);
    return value;
  }

  private readVersion(packId: string, version: string): ContextPackVersion {
    const row = this.database
      .prepare(
        `SELECT pack_id, version, snapshot_hash, status, node_count, edge_count, created_at
       FROM context_pack_versions WHERE pack_id = ? AND version = ?`,
      )
      .get(packId, version) as
      | {
          pack_id: string;
          version: string;
          snapshot_hash: string;
          status: 'published';
          node_count: number;
          edge_count: number;
          created_at: string;
        }
      | undefined;
    if (!row) {
      throw new NotFoundException({
        code: 'CONTEXT_PACK_VERSION_NOT_FOUND',
        message: 'Versi context pack tidak ditemukan.',
      });
    }
    return mapVersionRow(row);
  }

  private assertBinding(binding: BaselineBinding): void {
    const version = this.getVersion(binding.packId, binding.version);
    if (version.snapshotHash !== binding.snapshotHash) {
      this.integrityFailure(binding.packId, binding.version, 'binding_snapshot_hash_mismatch');
    }
  }

  private migrate(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS context_packs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS context_pack_versions (
        pack_id TEXT NOT NULL,
        version TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status = 'published'),
        node_count INTEGER NOT NULL,
        edge_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(pack_id, version),
        FOREIGN KEY(pack_id) REFERENCES context_packs(id) ON DELETE RESTRICT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS graph_nodes (
        id TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        pack_version TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        PRIMARY KEY(id, pack_id, pack_version),
        FOREIGN KEY(pack_id, pack_version)
          REFERENCES context_pack_versions(pack_id, version) ON DELETE RESTRICT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS graph_edges (
        id TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        pack_version TEXT NOT NULL,
        source_node_id TEXT NOT NULL,
        target_node_id TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        PRIMARY KEY(id, pack_id, pack_version),
        FOREIGN KEY(pack_id, pack_version)
          REFERENCES context_pack_versions(pack_id, version) ON DELETE RESTRICT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS source_provenance (
        id TEXT PRIMARY KEY,
        pack_id TEXT NOT NULL,
        pack_version TEXT NOT NULL,
        object_type TEXT NOT NULL,
        object_id TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        FOREIGN KEY(pack_id, pack_version)
          REFERENCES context_pack_versions(pack_id, version) ON DELETE RESTRICT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS baseline_evidence (
        id TEXT PRIMARY KEY,
        pack_id TEXT NOT NULL,
        pack_version TEXT NOT NULL,
        title TEXT NOT NULL,
        text_sha256 TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        FOREIGN KEY(pack_id, pack_version)
          REFERENCES context_pack_versions(pack_id, version) ON DELETE RESTRICT
      ) STRICT;
      CREATE VIRTUAL TABLE IF NOT EXISTS baseline_evidence_fts USING fts5(
        passage_id UNINDEXED,
        title,
        text,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `);
  }

  private installPublishedImmutabilityTriggers(): void {
    // Seeding happens before these guards are installed. Runtime writes against a published
    // version are then rejected for every table that can affect graph or retrieval output.
    this.database.exec(`
      DROP TRIGGER IF EXISTS immutable_context_pack_versions_update;
      DROP TRIGGER IF EXISTS immutable_context_pack_versions_delete;
      DROP TRIGGER IF EXISTS immutable_graph_nodes_insert;
      DROP TRIGGER IF EXISTS immutable_graph_nodes_update;
      DROP TRIGGER IF EXISTS immutable_graph_nodes_delete;
      DROP TRIGGER IF EXISTS immutable_graph_edges_insert;
      DROP TRIGGER IF EXISTS immutable_graph_edges_update;
      DROP TRIGGER IF EXISTS immutable_graph_edges_delete;
      DROP TRIGGER IF EXISTS immutable_source_provenance_insert;
      DROP TRIGGER IF EXISTS immutable_source_provenance_update;
      DROP TRIGGER IF EXISTS immutable_source_provenance_delete;
      DROP TRIGGER IF EXISTS immutable_baseline_evidence_insert;
      DROP TRIGGER IF EXISTS immutable_baseline_evidence_update;
      DROP TRIGGER IF EXISTS immutable_baseline_evidence_delete;

      CREATE TRIGGER immutable_context_pack_versions_update
        BEFORE UPDATE ON context_pack_versions BEGIN
          SELECT RAISE(ABORT, 'published context-pack versions are immutable');
        END;
      CREATE TRIGGER immutable_context_pack_versions_delete
        BEFORE DELETE ON context_pack_versions BEGIN
          SELECT RAISE(ABORT, 'published context-pack versions are immutable');
        END;

      CREATE TRIGGER immutable_graph_nodes_insert BEFORE INSERT ON graph_nodes
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = NEW.pack_id AND version = NEW.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline graph is immutable'); END;
      CREATE TRIGGER immutable_graph_nodes_update BEFORE UPDATE ON graph_nodes
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline graph is immutable'); END;
      CREATE TRIGGER immutable_graph_nodes_delete BEFORE DELETE ON graph_nodes
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline graph is immutable'); END;

      CREATE TRIGGER immutable_graph_edges_insert BEFORE INSERT ON graph_edges
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = NEW.pack_id AND version = NEW.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline graph is immutable'); END;
      CREATE TRIGGER immutable_graph_edges_update BEFORE UPDATE ON graph_edges
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline graph is immutable'); END;
      CREATE TRIGGER immutable_graph_edges_delete BEFORE DELETE ON graph_edges
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline graph is immutable'); END;

      CREATE TRIGGER immutable_source_provenance_insert BEFORE INSERT ON source_provenance
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = NEW.pack_id AND version = NEW.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline provenance is immutable'); END;
      CREATE TRIGGER immutable_source_provenance_update BEFORE UPDATE ON source_provenance
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline provenance is immutable'); END;
      CREATE TRIGGER immutable_source_provenance_delete BEFORE DELETE ON source_provenance
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline provenance is immutable'); END;

      CREATE TRIGGER immutable_baseline_evidence_insert BEFORE INSERT ON baseline_evidence
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = NEW.pack_id AND version = NEW.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline evidence is immutable'); END;
      CREATE TRIGGER immutable_baseline_evidence_update BEFORE UPDATE ON baseline_evidence
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline evidence is immutable'); END;
      CREATE TRIGGER immutable_baseline_evidence_delete BEFORE DELETE ON baseline_evidence
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published baseline evidence is immutable'); END;

    `);
    // SQLite does not permit triggers on virtual tables. The connection authorizer is the
    // equivalent fail-closed guard for direct FTS5 writes; read-time verification below also
    // detects offline tampering performed by another SQLite connection.
    this.database.setAuthorizer((actionCode, tableName) => {
      const write =
        actionCode === sqliteConstants.SQLITE_INSERT ||
        actionCode === sqliteConstants.SQLITE_UPDATE ||
        actionCode === sqliteConstants.SQLITE_DELETE;
      if (write && tableName?.startsWith('baseline_evidence_fts')) {
        return sqliteConstants.SQLITE_DENY;
      }
      return sqliteConstants.SQLITE_OK;
    });
  }

  private verifyPublishedVersion(version: ContextPackVersion): void {
    let nodes: ComposedGraphNode[];
    let edges: ComposedGraphEdge[];
    let evidence: BaselineEvidenceRecord[];
    try {
      nodes = (
        this.database
          .prepare(
            `SELECT data_json FROM graph_nodes
              WHERE pack_id = ? AND pack_version = ? ORDER BY rowid`,
          )
          .all(version.packId, version.version) as unknown as Array<{ data_json: string }>
      ).map((row) => JSON.parse(row.data_json) as ComposedGraphNode);
      edges = (
        this.database
          .prepare(
            `SELECT data_json FROM graph_edges
              WHERE pack_id = ? AND pack_version = ? ORDER BY rowid`,
          )
          .all(version.packId, version.version) as unknown as Array<{ data_json: string }>
      ).map((row) => JSON.parse(row.data_json) as ComposedGraphEdge);
      const evidenceRows = this.database
        .prepare(
          `SELECT id, text_sha256, data_json FROM baseline_evidence
            WHERE pack_id = ? AND pack_version = ? ORDER BY rowid`,
        )
        .all(version.packId, version.version) as unknown as Array<{
        id: string;
        text_sha256: string;
        data_json: string;
      }>;
      evidence = evidenceRows.map((row) => {
        const entry = JSON.parse(row.data_json) as BaselineEvidenceRecord;
        if (
          entry.id !== row.id ||
          entry.packId !== version.packId ||
          entry.version !== version.version ||
          createHash('sha256').update(entry.text).digest('hex') !== row.text_sha256
        ) {
          this.integrityFailure(version.packId, version.version, 'evidence_record_mismatch');
        }
        return entry;
      });
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      this.integrityFailure(version.packId, version.version, 'invalid_registry_json');
    }

    if (nodes.length !== version.nodeCount || edges.length !== version.edgeCount) {
      this.integrityFailure(version.packId, version.version, 'graph_count_mismatch');
    }

    const recomputedHash = createHash('sha256')
      .update(JSON.stringify({ nodes, edges, evidence }))
      .digest('hex');
    if (recomputedHash !== version.snapshotHash) {
      this.integrityFailure(version.packId, version.version, 'snapshot_hash_mismatch');
    }

    const expectedProvenance = [
      ...nodes.flatMap((node) =>
        node.provenance.map((entry) => `node\u0000${node.id}\u0000${JSON.stringify(entry)}`),
      ),
      ...edges.flatMap((edge) =>
        edge.provenance.map((entry) => `edge\u0000${edge.id}\u0000${JSON.stringify(entry)}`),
      ),
    ].sort();
    const actualProvenance = (
      this.database
        .prepare(
          `SELECT object_type, object_id, data_json FROM source_provenance
            WHERE pack_id = ? AND pack_version = ? ORDER BY object_type, object_id, id`,
        )
        .all(version.packId, version.version) as unknown as Array<{
        object_type: string;
        object_id: string;
        data_json: string;
      }>
    )
      .map((row) => `${row.object_type}\u0000${row.object_id}\u0000${row.data_json}`)
      .sort();
    if (JSON.stringify(actualProvenance) !== JSON.stringify(expectedProvenance)) {
      this.integrityFailure(version.packId, version.version, 'provenance_mismatch');
    }

    const expectedFts = (
      this.database
        .prepare(
          `SELECT id AS passage_id, title, json_extract(data_json, '$.text') AS text
             FROM baseline_evidence ORDER BY id, title`,
        )
        .all() as unknown as Array<{ passage_id: string; title: string; text: string }>
    ).map((row) => `${row.passage_id}\u0000${row.title}\u0000${row.text}`);
    const actualFts = (
      this.database
        .prepare(
          `SELECT passage_id, title, text FROM baseline_evidence_fts
            ORDER BY passage_id, title, text`,
        )
        .all() as unknown as Array<{ passage_id: string; title: string; text: string }>
    )
      .map((row) => `${row.passage_id}\u0000${row.title}\u0000${row.text}`)
      .sort();
    if (JSON.stringify(actualFts) !== JSON.stringify(expectedFts)) {
      this.integrityFailure(version.packId, version.version, 'evidence_fts_mismatch');
    }
  }

  private integrityFailure(packId: string, version: string, reason: string): never {
    throw new ConflictException({
      code: 'CONTEXT_PACK_INTEGRITY_FAILED',
      message: 'Integritas context pack published tidak dapat diverifikasi.',
      details: { packId, version, reason },
    });
  }

  private seedStarterBaseline(): void {
    const existing = this.database
      .prepare('SELECT 1 FROM context_pack_versions WHERE pack_id = ? AND version = ?')
      .get(DEFAULT_BASELINE_PACK_ID, DEFAULT_BASELINE_VERSION);
    if (existing) return;

    const createdAt = '2026-07-16T00:00:00.000Z';
    const provenance = starterProvenance();
    const nodes: ComposedGraphNode[] = [
      starterNode('baseline:regulator', 'Regulator sektor keuangan', 'entity', provenance),
      starterNode('baseline:regulated-entity', 'Entitas yang diatur', 'entity', provenance),
      starterNode('baseline:compliance-obligation', 'Kewajiban kepatuhan', 'concept', provenance),
    ];
    const edges: ComposedGraphEdge[] = [
      starterEdge(
        'baseline:regulates',
        'baseline:regulator',
        'baseline:regulated-entity',
        'regulates',
        provenance,
      ),
      starterEdge(
        'baseline:subject-to',
        'baseline:regulated-entity',
        'baseline:compliance-obligation',
        'subject_to',
        provenance,
      ),
    ];
    const evidence = starterEvidence();
    const snapshotHash = createHash('sha256')
      .update(JSON.stringify({ nodes, edges, evidence }))
      .digest('hex');

    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.database
        .prepare(
          'INSERT OR IGNORE INTO context_packs(id, name, description, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(
          DEFAULT_BASELINE_PACK_ID,
          'ReguSim Indonesia Finance Starter Baseline',
          'Versioned starter schema. Template nodes are not claims about a specific regulation.',
          createdAt,
        );
      this.database
        .prepare(
          `INSERT INTO context_pack_versions(
          pack_id, version, snapshot_hash, status, node_count, edge_count, created_at
        ) VALUES (?, ?, ?, 'published', ?, ?, ?)`,
        )
        .run(
          DEFAULT_BASELINE_PACK_ID,
          DEFAULT_BASELINE_VERSION,
          snapshotHash,
          nodes.length,
          edges.length,
          createdAt,
        );
      const insertNode = this.database.prepare(
        'INSERT INTO graph_nodes(id, pack_id, pack_version, data_json) VALUES (?, ?, ?, ?)',
      );
      const insertEdge = this.database.prepare(
        `INSERT INTO graph_edges(
          id, pack_id, pack_version, source_node_id, target_node_id, data_json
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertProvenance = this.database.prepare(
        `INSERT INTO source_provenance(
          id, pack_id, pack_version, object_type, object_id, data_json
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertEvidence = this.database.prepare(
        `INSERT INTO baseline_evidence(
          id, pack_id, pack_version, title, text_sha256, data_json
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertEvidenceFts = this.database.prepare(
        'INSERT INTO baseline_evidence_fts(passage_id, title, text) VALUES (?, ?, ?)',
      );
      for (const node of nodes) {
        insertNode.run(
          node.id,
          DEFAULT_BASELINE_PACK_ID,
          DEFAULT_BASELINE_VERSION,
          JSON.stringify(node),
        );
        insertProvenance.run(
          `provenance:${node.id}`,
          DEFAULT_BASELINE_PACK_ID,
          DEFAULT_BASELINE_VERSION,
          'node',
          node.id,
          JSON.stringify(provenance),
        );
      }
      for (const edge of edges) {
        insertEdge.run(
          edge.id,
          DEFAULT_BASELINE_PACK_ID,
          DEFAULT_BASELINE_VERSION,
          edge.sourceNodeId,
          edge.targetNodeId,
          JSON.stringify(edge),
        );
        insertProvenance.run(
          `provenance:${edge.id}`,
          DEFAULT_BASELINE_PACK_ID,
          DEFAULT_BASELINE_VERSION,
          'edge',
          edge.id,
          JSON.stringify(provenance),
        );
      }
      for (const entry of evidence) {
        insertEvidence.run(
          entry.id,
          entry.packId,
          entry.version,
          entry.title,
          createHash('sha256').update(entry.text).digest('hex'),
          JSON.stringify(entry),
        );
        insertEvidenceFts.run(entry.id, entry.title, entry.text);
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

function mapVersionRow(row: {
  pack_id: string;
  version: string;
  snapshot_hash: string;
  status: 'published';
  node_count: number;
  edge_count: number;
  created_at: string;
}): ContextPackVersion {
  return {
    packId: row.pack_id,
    version: row.version,
    snapshotHash: row.snapshot_hash,
    status: row.status,
    nodeCount: Number(row.node_count),
    edgeCount: Number(row.edge_count),
    createdAt: row.created_at,
  };
}

function starterEvidence(): BaselineEvidenceRecord[] {
  const documentId = `context-pack:${DEFAULT_BASELINE_PACK_ID}@${DEFAULT_BASELINE_VERSION}`;
  const create = (ordinal: number, title: string, text: string): BaselineEvidenceRecord => ({
    id: `baseline-evidence:${DEFAULT_BASELINE_VERSION}:${ordinal}`,
    packId: DEFAULT_BASELINE_PACK_ID,
    version: DEFAULT_BASELINE_VERSION,
    title,
    text,
    sourceAnchor: {
      documentId,
      page: null,
      section: title,
      paragraph: ordinal,
      startOffset: 0,
      endOffset: text.length,
      excerpt: text.slice(0, 500),
    },
    issuer: null,
    jurisdiction: 'Indonesia',
    effectiveDate: null,
    confidence: 0.25,
    templateOnly: true,
  });
  return [
    create(
      1,
      'Batas baseline starter',
      'Baseline starter ReguSim adalah template struktur, bukan corpus regulasi resmi dan bukan nasihat hukum. Node serta relasi awal hanya membantu navigasi dan harus diganti atau diperkaya oleh context pack yang dikurasi. Pengguna cukup mengunggah regulasi terbaru sebagai focus regulation; setiap klaim substantif wajib merujuk passage regulasi tersebut.',
    ),
    create(
      2,
      'Skema entitas dan kewajiban',
      'Template menghubungkan regulator, entitas yang diatur, dan konsep kewajiban kepatuhan. Hubungan ini adalah asumsi struktur ber-confidence rendah, bukan pernyataan bahwa aturan tertentu berlaku. Provenance, yurisdiksi, tanggal berlaku, versi, dan status review harus diperiksa sebelum dipakai dalam simulasi.',
    ),
    create(
      3,
      'Prinsip simulasi yang dapat diaudit',
      'Snapshot simulasi harus mem-pin versi baseline, overlay context yang telah disetujui, policy delta dari focus regulation, sumber evidence, parameter, model, dan random seed. ReguSim melakukan eksplorasi skenario, bukan prediksi kausal; keputusan akhir dan validasi hukum tetap dilakukan manusia.',
    ),
  ];
}

function toFtsQuery(value: string): string {
  return (
    value
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]{2,}/gu)
      ?.slice(0, 30)
      .map((token) => `"${token.replaceAll('"', '""')}"*`)
      .join(' AND ') ?? ''
  );
}

function starterProvenance(): GraphSourceProvenance {
  return {
    sourceType: 'template',
    sourceId: `${DEFAULT_BASELINE_PACK_ID}@${DEFAULT_BASELINE_VERSION}`,
    documentId: null,
    passageId: null,
    sourceLocator: null,
    confidence: 0.25,
    issuer: null,
    jurisdiction: 'Indonesia',
    effectiveDate: null,
    validFrom: null,
    validTo: null,
    version: DEFAULT_BASELINE_VERSION,
    reviewStatus: 'approved',
  };
}

function starterNode(
  id: string,
  label: string,
  kind: ComposedGraphNode['kind'],
  provenance: GraphSourceProvenance,
): ComposedGraphNode {
  return {
    id,
    kind,
    label,
    data: { templateOnly: true },
    origin: 'baseline',
    changeStatus: null,
    provenance: [structuredClone(provenance)],
  };
}

function starterEdge(
  id: string,
  sourceNodeId: string,
  targetNodeId: string,
  type: string,
  provenance: GraphSourceProvenance,
): ComposedGraphEdge {
  return {
    id,
    sourceNodeId,
    targetNodeId,
    type,
    data: { templateOnly: true },
    origin: 'baseline',
    changeStatus: null,
    provenance: [structuredClone(provenance)],
  };
}
