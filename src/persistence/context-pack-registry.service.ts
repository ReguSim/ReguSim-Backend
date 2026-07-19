import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { constants as sqliteConstants, DatabaseSync } from 'node:sqlite';
import type {
  BaselineBinding,
  ComposedGraphEdge,
  ComposedGraphNode,
  GraphSourceProvenance,
  RegulatoryAnalysisCorpus,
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
  templateOnly: boolean;
}

/**
 * A fully-curated immutable corpus snapshot. Callers may only create a new
 * version; modifying an already published version is deliberately impossible.
 */
export interface ContextPackPublicationInput {
  packId: string;
  name: string;
  description: string;
  version: string;
  createdAt?: string;
  promoteAsDefault?: boolean;
  nodes: ComposedGraphNode[];
  edges: ComposedGraphEdge[];
  evidence: BaselineEvidenceRecord[];
  analysis?: RegulatoryAnalysisCorpus;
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
  private readonly packRoot: string;
  private readonly packConnections = new Map<string, DatabaseSync>();
  private closed = false;

  constructor(config: RuntimeConfigService) {
    mkdirSync(config.dataDirectory, { recursive: true });
    this.database = new DatabaseSync(join(config.dataDirectory, 'registry.sqlite'), {
      open: true,
      readOnly: false,
      enableForeignKeyConstraints: true,
    });
    this.database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this.packRoot = join(config.dataDirectory, 'context-packs');
    mkdirSync(this.packRoot, { recursive: true, mode: 0o700 });
    this.migrate();
    this.seedStarterBaseline();
    this.materializePublishedPacks();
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
    const configured = this.database
      .prepare('SELECT pack_id, pack_version FROM baseline_defaults WHERE slot = ?')
      .get('default') as { pack_id: string; pack_version: string } | undefined;
    if (!configured) {
      throw new ConflictException({
        code: 'CONTEXT_PACK_DEFAULT_MISSING',
        message: 'Baseline default belum tersedia.',
      });
    }
    const version = this.getVersion(configured.pack_id, configured.pack_version);
    return {
      packId: version.packId,
      version: version.version,
      snapshotHash: version.snapshotHash,
      boundAt,
    };
  }

  getGraph(binding: BaselineBinding): { nodes: ComposedGraphNode[]; edges: ComposedGraphEdge[] } {
    this.assertBinding(binding);
    const database = this.openPackDatabase(this.readVersion(binding.packId, binding.version));
    const nodes = database
      .prepare('SELECT data_json FROM graph_nodes ORDER BY ordinal')
      .all() as unknown as Array<{ data_json: string }>;
    const edges = database
      .prepare('SELECT data_json FROM graph_edges ORDER BY ordinal')
      .all() as unknown as Array<{ data_json: string }>;
    return {
      nodes: nodes.map((row) => JSON.parse(row.data_json) as ComposedGraphNode),
      edges: edges.map((row) => JSON.parse(row.data_json) as ComposedGraphEdge),
    };
  }

  listEvidence(binding: BaselineBinding): BaselineEvidenceRecord[] {
    this.assertBinding(binding);
    const database = this.openPackDatabase(this.readVersion(binding.packId, binding.version));
    return (
      database
        .prepare('SELECT data_json FROM baseline_evidence ORDER BY ordinal')
        .all() as unknown as Array<{ data_json: string }>
    ).map((row) => JSON.parse(row.data_json) as BaselineEvidenceRecord);
  }

  getRegulatoryAnalysis(binding: BaselineBinding): RegulatoryAnalysisCorpus {
    this.assertBinding(binding);
    const database = this.openPackDatabase(this.readVersion(binding.packId, binding.version));
    const hasTable = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'regulatory_analysis'")
      .get();
    if (!hasTable) return emptyRegulatoryAnalysis();
    const row = database.prepare('SELECT data_json FROM regulatory_analysis WHERE id = 1').get() as
      { data_json: string } | undefined;
    return row
      ? (JSON.parse(row.data_json) as RegulatoryAnalysisCorpus)
      : emptyRegulatoryAnalysis();
  }

  searchEvidence(
    binding: BaselineBinding,
    text: string,
    limit = 20,
  ): Array<{ evidence: BaselineEvidenceRecord; bm25: number }> {
    this.assertBinding(binding);
    const query = toFtsQuery(text);
    if (!query) return [];
    const database = this.openPackDatabase(this.readVersion(binding.packId, binding.version));
    const rows = database
      .prepare(
        `SELECT e.data_json, bm25(baseline_evidence_fts) AS bm25_score
         FROM baseline_evidence_fts
         JOIN baseline_evidence e ON e.id = baseline_evidence_fts.passage_id
         WHERE baseline_evidence_fts MATCH ?
         ORDER BY bm25_score, e.id LIMIT ?`,
      )
      .all(query, Math.max(1, Math.min(limit, 1000))) as unknown as Array<{
      data_json: string;
      bm25_score: number;
    }>;
    return rows.map((row) => ({
      evidence: JSON.parse(row.data_json) as BaselineEvidenceRecord,
      bm25: Number(row.bm25_score),
    }));
  }

  onModuleDestroy(): void {
    for (const database of this.packConnections.values()) database.close();
    this.packConnections.clear();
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

  /** Publishes one new immutable baseline snapshot and optionally promotes it for future projects. */
  publish(input: ContextPackPublicationInput): ContextPackVersion {
    const normalized = normalizePublication(input);
    this.assertPublication(normalized);
    const snapshotHash = createHash('sha256')
      .update(
        JSON.stringify(
          contextPackSnapshotPayload(
            normalized.nodes,
            normalized.edges,
            normalized.evidence,
            normalized.analysis,
          ),
        ),
      )
      .digest('hex');
    const version: ContextPackVersion = {
      packId: normalized.packId,
      version: normalized.version,
      snapshotHash,
      status: 'published',
      nodeCount: normalized.nodes.length,
      edgeCount: normalized.edges.length,
      createdAt: normalized.createdAt,
    };

    // Publication is the only controlled write window. It drops all immutability
    // guards briefly, writes a brand-new version in one SQLite transaction, then
    // immediately restores both trigger and FTS authorizer protections.
    this.database.setAuthorizer(null);
    this.dropPublishedImmutabilityTriggers();
    try {
      this.database.exec('BEGIN IMMEDIATE');
      try {
        const existingPack = this.database
          .prepare('SELECT name, description FROM context_packs WHERE id = ?')
          .get(normalized.packId) as { name: string; description: string } | undefined;
        if (existingPack) {
          if (
            existingPack.name !== normalized.name ||
            existingPack.description !== normalized.description
          ) {
            throw new BadRequestException({
              code: 'CONTEXT_PACK_METADATA_IMMUTABLE',
              message: 'Nama dan deskripsi context pack yang sudah ada tidak boleh diubah.',
            });
          }
        } else {
          this.database
            .prepare(
              'INSERT INTO context_packs(id, name, description, created_at) VALUES (?, ?, ?, ?)',
            )
            .run(normalized.packId, normalized.name, normalized.description, normalized.createdAt);
        }
        const duplicate = this.database
          .prepare('SELECT 1 FROM context_pack_versions WHERE pack_id = ? AND version = ?')
          .get(normalized.packId, normalized.version);
        if (duplicate) {
          throw new ConflictException({
            code: 'CONTEXT_PACK_VERSION_EXISTS',
            message: 'Versi context pack tersebut sudah pernah dipublish.',
            details: { packId: normalized.packId, version: normalized.version },
          });
        }
        this.database
          .prepare(
            `INSERT INTO context_pack_versions(
               pack_id, version, snapshot_hash, status, node_count, edge_count, created_at
             ) VALUES (?, ?, ?, 'published', ?, ?, ?)`,
          )
          .run(
            version.packId,
            version.version,
            version.snapshotHash,
            version.nodeCount,
            version.edgeCount,
            version.createdAt,
          );
        this.insertPublicationRows(normalized);
        if (normalized.promoteAsDefault) {
          this.database
            .prepare(
              `INSERT INTO baseline_defaults(slot, pack_id, pack_version, updated_at)
               VALUES ('default', ?, ?, ?)
               ON CONFLICT(slot) DO UPDATE SET
                 pack_id = excluded.pack_id,
                 pack_version = excluded.pack_version,
                 updated_at = excluded.updated_at`,
            )
            .run(version.packId, version.version, version.createdAt);
        }
        this.database.exec('COMMIT');
      } catch (error) {
        this.database.exec('ROLLBACK');
        throw error;
      }
      this.ensurePackArtifact(version);
      this.verifyPublishedVersion(version);
      return version;
    } finally {
      this.installPublishedImmutabilityTriggers();
    }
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
      CREATE TABLE IF NOT EXISTS baseline_defaults (
        slot TEXT PRIMARY KEY CHECK(slot = 'default'),
        pack_id TEXT NOT NULL,
        pack_version TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(pack_id, pack_version)
          REFERENCES context_pack_versions(pack_id, version) ON DELETE RESTRICT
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
      CREATE TABLE IF NOT EXISTS regulatory_analysis (
        pack_id TEXT NOT NULL,
        pack_version TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        PRIMARY KEY(pack_id, pack_version),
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

  private materializePublishedPacks(): void {
    const versions = this.database
      .prepare(
        `SELECT pack_id, version, snapshot_hash, status, node_count, edge_count, created_at
         FROM context_pack_versions WHERE status = 'published'`,
      )
      .all() as unknown as Array<{
      pack_id: string;
      version: string;
      snapshot_hash: string;
      status: 'published';
      node_count: number;
      edge_count: number;
      created_at: string;
    }>;
    for (const row of versions) this.ensurePackArtifact(mapVersionRow(row));
  }

  private openPackDatabase(version: ContextPackVersion): DatabaseSync {
    this.ensurePackArtifact(version);
    const path = this.packPath(version);
    const existing = this.packConnections.get(path);
    if (existing) return existing;
    const database = new DatabaseSync(path, {
      open: true,
      readOnly: true,
      enableForeignKeyConstraints: true,
    });
    this.packConnections.set(path, database);
    return database;
  }

  private ensurePackArtifact(version: ContextPackVersion): void {
    const path = this.packPath(version);
    if (existsSync(path)) return;
    const snapshot = this.readRegistrySnapshot(version);
    const hash = createHash('sha256')
      .update(
        JSON.stringify(
          contextPackSnapshotPayload(
            snapshot.nodes,
            snapshot.edges,
            snapshot.evidence.map((entry) => entry.data),
            snapshot.analysis,
          ),
        ),
      )
      .digest('hex');
    if (
      hash !== version.snapshotHash ||
      snapshot.nodes.length !== version.nodeCount ||
      snapshot.edges.length !== version.edgeCount
    ) {
      this.integrityFailure(version.packId, version.version, 'registry_snapshot_mismatch');
    }
    const artifact = new DatabaseSync(path, {
      open: true,
      readOnly: false,
      enableForeignKeyConstraints: true,
    });
    try {
      artifact.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE pack_manifest (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE graph_nodes (ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data_json TEXT NOT NULL) STRICT;
        CREATE TABLE graph_edges (ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data_json TEXT NOT NULL) STRICT;
        CREATE TABLE source_provenance (
          ordinal INTEGER PRIMARY KEY, object_type TEXT NOT NULL, object_id TEXT NOT NULL, data_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE baseline_evidence (
          ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
          text_sha256 TEXT NOT NULL, data_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE regulatory_analysis (
          id INTEGER PRIMARY KEY CHECK(id = 1), data_json TEXT NOT NULL
        ) STRICT;
        CREATE VIRTUAL TABLE baseline_evidence_fts USING fts5(
          passage_id UNINDEXED, title, text, tokenize = 'unicode61 remove_diacritics 2'
        );
      `);
      artifact.exec('BEGIN IMMEDIATE');
      try {
        const manifest = artifact.prepare('INSERT INTO pack_manifest(key, value) VALUES (?, ?)');
        for (const [key, value] of Object.entries({
          packId: version.packId,
          version: version.version,
          snapshotHash: version.snapshotHash,
        })) {
          manifest.run(key, value);
        }
        const node = artifact.prepare(
          'INSERT INTO graph_nodes(ordinal, id, data_json) VALUES (?, ?, ?)',
        );
        snapshot.nodes.forEach((entry, ordinal) =>
          node.run(ordinal, entry.id, JSON.stringify(entry)),
        );
        const edge = artifact.prepare(
          'INSERT INTO graph_edges(ordinal, id, data_json) VALUES (?, ?, ?)',
        );
        snapshot.edges.forEach((entry, ordinal) =>
          edge.run(ordinal, entry.id, JSON.stringify(entry)),
        );
        const provenance = artifact.prepare(
          `INSERT INTO source_provenance(ordinal, object_type, object_id, data_json)
           VALUES (?, ?, ?, ?)`,
        );
        snapshot.provenance.forEach((entry, ordinal) =>
          provenance.run(ordinal, entry.objectType, entry.objectId, entry.dataJson),
        );
        const evidence = artifact.prepare(
          `INSERT INTO baseline_evidence(ordinal, id, title, text_sha256, data_json)
           VALUES (?, ?, ?, ?, ?)`,
        );
        const evidenceFts = artifact.prepare(
          'INSERT INTO baseline_evidence_fts(passage_id, title, text) VALUES (?, ?, ?)',
        );
        snapshot.evidence.forEach((entry, ordinal) => {
          evidence.run(
            ordinal,
            entry.id,
            entry.title,
            entry.textSha256,
            JSON.stringify(entry.data),
          );
          evidenceFts.run(entry.id, entry.title, entry.data.text);
        });
        artifact
          .prepare('INSERT INTO regulatory_analysis(id, data_json) VALUES (1, ?)')
          .run(JSON.stringify(snapshot.analysis));
        artifact.exec('COMMIT');
      } catch (error) {
        artifact.exec('ROLLBACK');
        throw error;
      }
    } finally {
      artifact.close();
    }
  }

  private readRegistrySnapshot(version: ContextPackVersion): {
    nodes: ComposedGraphNode[];
    edges: ComposedGraphEdge[];
    evidence: Array<{
      id: string;
      title: string;
      textSha256: string;
      data: BaselineEvidenceRecord;
    }>;
    provenance: Array<{ objectType: string; objectId: string; dataJson: string }>;
    analysis: RegulatoryAnalysisCorpus;
  } {
    const nodes = (
      this.database
        .prepare(
          `SELECT data_json FROM graph_nodes
           WHERE pack_id = ? AND pack_version = ? ORDER BY rowid`,
        )
        .all(version.packId, version.version) as unknown as Array<{ data_json: string }>
    ).map((row) => JSON.parse(row.data_json) as ComposedGraphNode);
    const edges = (
      this.database
        .prepare(
          `SELECT data_json FROM graph_edges
           WHERE pack_id = ? AND pack_version = ? ORDER BY rowid`,
        )
        .all(version.packId, version.version) as unknown as Array<{ data_json: string }>
    ).map((row) => JSON.parse(row.data_json) as ComposedGraphEdge);
    const evidence = (
      this.database
        .prepare(
          `SELECT id, title, text_sha256, data_json FROM baseline_evidence
           WHERE pack_id = ? AND pack_version = ? ORDER BY rowid`,
        )
        .all(version.packId, version.version) as unknown as Array<{
        id: string;
        title: string;
        text_sha256: string;
        data_json: string;
      }>
    ).map((row) => ({
      id: row.id,
      title: row.title,
      textSha256: row.text_sha256,
      data: JSON.parse(row.data_json) as BaselineEvidenceRecord,
    }));
    const provenance = this.database
      .prepare(
        `SELECT object_type, object_id, data_json FROM source_provenance
         WHERE pack_id = ? AND pack_version = ? ORDER BY rowid`,
      )
      .all(version.packId, version.version) as unknown as Array<{
      object_type: string;
      object_id: string;
      data_json: string;
    }>;
    const analysisRow = this.database
      .prepare(
        `SELECT data_json FROM regulatory_analysis
         WHERE pack_id = ? AND pack_version = ?`,
      )
      .get(version.packId, version.version) as { data_json: string } | undefined;
    return {
      nodes,
      edges,
      evidence,
      provenance: provenance.map((entry) => ({
        objectType: entry.object_type,
        objectId: entry.object_id,
        dataJson: entry.data_json,
      })),
      analysis: analysisRow
        ? (JSON.parse(analysisRow.data_json) as RegulatoryAnalysisCorpus)
        : emptyRegulatoryAnalysis(),
    };
  }

  private packPath(version: ContextPackVersion): string {
    return join(this.packRoot, `${version.snapshotHash}.sqlite`);
  }

  private installPublishedImmutabilityTriggers(): void {
    // Seeding happens before these guards are installed. Runtime writes against a published
    // version are then rejected for every table that can affect graph or retrieval output.
    this.dropPublishedImmutabilityTriggers();
    this.database.exec(`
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

      CREATE TRIGGER immutable_regulatory_analysis_insert BEFORE INSERT ON regulatory_analysis
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = NEW.pack_id AND version = NEW.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published regulatory analysis is immutable'); END;
      CREATE TRIGGER immutable_regulatory_analysis_update BEFORE UPDATE ON regulatory_analysis
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published regulatory analysis is immutable'); END;
      CREATE TRIGGER immutable_regulatory_analysis_delete BEFORE DELETE ON regulatory_analysis
        WHEN EXISTS (
          SELECT 1 FROM context_pack_versions
           WHERE pack_id = OLD.pack_id AND version = OLD.pack_version AND status = 'published'
        ) BEGIN SELECT RAISE(ABORT, 'published regulatory analysis is immutable'); END;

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

  private dropPublishedImmutabilityTriggers(): void {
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
      DROP TRIGGER IF EXISTS immutable_regulatory_analysis_insert;
      DROP TRIGGER IF EXISTS immutable_regulatory_analysis_update;
      DROP TRIGGER IF EXISTS immutable_regulatory_analysis_delete;
    `);
  }

  private verifyPublishedVersion(version: ContextPackVersion): void {
    this.verifyRegistryMirror(version);
    const database = this.openPackDatabase(version);
    let nodes: ComposedGraphNode[];
    let edges: ComposedGraphEdge[];
    let evidence: BaselineEvidenceRecord[];
    let analysis: RegulatoryAnalysisCorpus;
    try {
      nodes = (
        database
          .prepare('SELECT data_json FROM graph_nodes ORDER BY ordinal')
          .all() as unknown as Array<{
          data_json: string;
        }>
      ).map((row) => JSON.parse(row.data_json) as ComposedGraphNode);
      edges = (
        database
          .prepare('SELECT data_json FROM graph_edges ORDER BY ordinal')
          .all() as unknown as Array<{
          data_json: string;
        }>
      ).map((row) => JSON.parse(row.data_json) as ComposedGraphEdge);
      const evidenceRows = database
        .prepare('SELECT id, text_sha256, data_json FROM baseline_evidence ORDER BY ordinal')
        .all() as unknown as Array<{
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
      const analysisRow = database
        .prepare('SELECT data_json FROM regulatory_analysis WHERE id = 1')
        .get() as { data_json: string } | undefined;
      analysis = analysisRow
        ? (JSON.parse(analysisRow.data_json) as RegulatoryAnalysisCorpus)
        : emptyRegulatoryAnalysis();
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      this.integrityFailure(version.packId, version.version, 'invalid_registry_json');
    }

    if (nodes.length !== version.nodeCount || edges.length !== version.edgeCount) {
      this.integrityFailure(version.packId, version.version, 'graph_count_mismatch');
    }

    const recomputedHash = createHash('sha256')
      .update(JSON.stringify(contextPackSnapshotPayload(nodes, edges, evidence, analysis)))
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
      database
        .prepare(
          `SELECT object_type, object_id, data_json FROM source_provenance
            ORDER BY object_type, object_id, ordinal`,
        )
        .all() as unknown as Array<{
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
      database
        .prepare(
          `SELECT id AS passage_id, title, json_extract(data_json, '$.text') AS text
             FROM baseline_evidence ORDER BY id, title`,
        )
        .all() as unknown as Array<{ passage_id: string; title: string; text: string }>
    ).map((row) => `${row.passage_id}\u0000${row.title}\u0000${row.text}`);
    const actualFts = (
      database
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

  /**
   * The registry is a signed manifest/catalogue mirror; immutable runtime reads
   * come from the per-pack SQLite artifact. Verifying both prevents a modified
   * catalogue from silently changing what a future artifact publication means.
   */
  private verifyRegistryMirror(version: ContextPackVersion): void {
    const snapshot = this.readRegistrySnapshot(version);
    const evidence = snapshot.evidence.map((entry) => entry.data);
    if (
      evidence.some(
        (entry, index) =>
          entry.id !== snapshot.evidence[index]!.id ||
          entry.packId !== version.packId ||
          entry.version !== version.version ||
          createHash('sha256').update(entry.text).digest('hex') !==
            snapshot.evidence[index]!.textSha256,
      ) ||
      snapshot.nodes.length !== version.nodeCount ||
      snapshot.edges.length !== version.edgeCount ||
      createHash('sha256')
        .update(
          JSON.stringify(
            contextPackSnapshotPayload(snapshot.nodes, snapshot.edges, evidence, snapshot.analysis),
          ),
        )
        .digest('hex') !== version.snapshotHash
    ) {
      this.integrityFailure(version.packId, version.version, 'registry_snapshot_mismatch');
    }
    const expectedProvenance = [
      ...snapshot.nodes.flatMap((node) =>
        node.provenance.map((entry) => `node\u0000${node.id}\u0000${JSON.stringify(entry)}`),
      ),
      ...snapshot.edges.flatMap((edge) =>
        edge.provenance.map((entry) => `edge\u0000${edge.id}\u0000${JSON.stringify(entry)}`),
      ),
    ].sort();
    const actualProvenance = snapshot.provenance
      .map((entry) => `${entry.objectType}\u0000${entry.objectId}\u0000${entry.dataJson}`)
      .sort();
    if (JSON.stringify(actualProvenance) !== JSON.stringify(expectedProvenance)) {
      this.integrityFailure(version.packId, version.version, 'registry_provenance_mismatch');
    }
    const expectedFts = snapshot.evidence
      .map((entry) => `${entry.id}\u0000${entry.title}\u0000${entry.data.text}`)
      .sort();
    const actualFts = (
      this.database
        .prepare(
          `SELECT f.passage_id, f.title, f.text
             FROM baseline_evidence_fts f
             JOIN baseline_evidence e ON e.id = f.passage_id
            WHERE e.pack_id = ? AND e.pack_version = ?
            ORDER BY f.passage_id, f.title, f.text`,
        )
        .all(version.packId, version.version) as unknown as Array<{
        passage_id: string;
        title: string;
        text: string;
      }>
    )
      .map((entry) => `${entry.passage_id}\u0000${entry.title}\u0000${entry.text}`)
      .sort();
    if (JSON.stringify(actualFts) !== JSON.stringify(expectedFts)) {
      this.integrityFailure(version.packId, version.version, 'registry_evidence_fts_mismatch');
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
    if (existing) {
      this.ensureDefaultBinding(DEFAULT_BASELINE_PACK_ID, DEFAULT_BASELINE_VERSION);
      return;
    }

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
      this.ensureDefaultBinding(DEFAULT_BASELINE_PACK_ID, DEFAULT_BASELINE_VERSION, createdAt);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private ensureDefaultBinding(
    packId: string,
    version: string,
    updatedAt = new Date().toISOString(),
  ): void {
    this.database
      .prepare(
        `INSERT INTO baseline_defaults(slot, pack_id, pack_version, updated_at)
         VALUES ('default', ?, ?, ?)
         ON CONFLICT(slot) DO NOTHING`,
      )
      .run(packId, version, updatedAt);
  }

  private insertPublicationRows(input: Required<ContextPackPublicationInput>): void {
    const insertNode = this.database.prepare(
      'INSERT INTO graph_nodes(id, pack_id, pack_version, data_json) VALUES (?, ?, ?, ?)',
    );
    const insertEdge = this.database.prepare(
      `INSERT INTO graph_edges(id, pack_id, pack_version, source_node_id, target_node_id, data_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertProvenance = this.database.prepare(
      `INSERT INTO source_provenance(id, pack_id, pack_version, object_type, object_id, data_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertEvidence = this.database.prepare(
      `INSERT INTO baseline_evidence(id, pack_id, pack_version, title, text_sha256, data_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertEvidenceFts = this.database.prepare(
      'INSERT INTO baseline_evidence_fts(passage_id, title, text) VALUES (?, ?, ?)',
    );
    const insertAnalysis = this.database.prepare(
      `INSERT INTO regulatory_analysis(pack_id, pack_version, data_json)
       VALUES (?, ?, ?)`,
    );
    for (const node of input.nodes) {
      insertNode.run(node.id, input.packId, input.version, JSON.stringify(node));
      for (const [ordinal, provenance] of node.provenance.entries()) {
        insertProvenance.run(
          `provenance:${input.packId}@${input.version}:node:${node.id}:${ordinal}`,
          input.packId,
          input.version,
          'node',
          node.id,
          JSON.stringify(provenance),
        );
      }
    }
    for (const edge of input.edges) {
      insertEdge.run(
        edge.id,
        input.packId,
        input.version,
        edge.sourceNodeId,
        edge.targetNodeId,
        JSON.stringify(edge),
      );
      for (const [ordinal, provenance] of edge.provenance.entries()) {
        insertProvenance.run(
          `provenance:${input.packId}@${input.version}:edge:${edge.id}:${ordinal}`,
          input.packId,
          input.version,
          'edge',
          edge.id,
          JSON.stringify(provenance),
        );
      }
    }
    for (const evidence of input.evidence) {
      insertEvidence.run(
        evidence.id,
        input.packId,
        input.version,
        evidence.title,
        createHash('sha256').update(evidence.text).digest('hex'),
        JSON.stringify(evidence),
      );
      insertEvidenceFts.run(evidence.id, evidence.title, evidence.text);
    }
    insertAnalysis.run(input.packId, input.version, JSON.stringify(input.analysis));
  }

  private assertPublication(input: Required<ContextPackPublicationInput>): void {
    if (!isSafeIdentifier(input.packId) || !isSafeIdentifier(input.version)) {
      throw publicationInvalid('packId dan version harus berupa identifier aman tanpa spasi.');
    }
    if (!input.name.trim() || !input.description.trim()) {
      throw publicationInvalid('Nama dan deskripsi context pack wajib diisi.');
    }
    if (input.nodes.length === 0 || input.evidence.length === 0) {
      throw publicationInvalid(
        'Baseline wajib memiliki minimal satu node dan satu evidence passage.',
      );
    }
    assertUnique(
      input.nodes.map((entry) => entry.id),
      'ID node graph duplikat.',
    );
    assertUnique(
      input.edges.map((entry) => entry.id),
      'ID edge graph duplikat.',
    );
    assertUnique(
      input.evidence.map((entry) => entry.id),
      'ID evidence passage duplikat.',
    );
    const nodeIds = new Set(input.nodes.map((entry) => entry.id));
    const evidenceById = new Map(input.evidence.map((entry) => [entry.id, entry]));
    assertUnique(
      input.analysis.normativeAtoms.map((entry) => entry.id),
      'ID normative atom duplikat atau tidak aman.',
    );
    assertUnique(
      input.analysis.stakeholderProfiles.map((entry) => entry.id),
      'ID stakeholder profile duplikat atau tidak aman.',
    );
    const atomIds = new Set(input.analysis.normativeAtoms.map((entry) => entry.id));
    for (const atom of input.analysis.normativeAtoms) {
      if (
        !atom.action.trim() ||
        atom.evidenceIds.length === 0 ||
        atom.evidenceIds.some((evidenceId) => !evidenceById.has(evidenceId))
      ) {
        throw publicationInvalid(
          `Normative atom ${atom.id} harus memiliki action dan evidence baseline yang valid.`,
        );
      }
    }
    for (const profile of input.analysis.stakeholderProfiles) {
      if (
        !profile.label.trim() ||
        profile.applicableAtomIds.some((atomId) => !atomIds.has(atomId))
      ) {
        throw publicationInvalid(
          `Stakeholder profile ${profile.id} mereferensikan normative atom yang tidak valid.`,
        );
      }
    }
    const assertProvenance = (provenance: GraphSourceProvenance[], owner: string): void => {
      if (provenance.length === 0) {
        throw publicationInvalid(`${owner} tidak memiliki provenance evidence.`);
      }
      for (const entry of provenance) {
        const evidence = entry.passageId ? evidenceById.get(entry.passageId) : undefined;
        if (
          entry.sourceType !== 'context_pack' ||
          entry.sourceId !== `${input.packId}@${input.version}` ||
          !entry.documentId ||
          !entry.sourceLocator ||
          !evidence ||
          evidence.sourceAnchor.documentId !== entry.documentId ||
          !sameAnchor(evidence.sourceAnchor, entry.sourceLocator)
        ) {
          throw publicationInvalid(
            `${owner} memiliki provenance yang tidak terhubung ke evidence baseline.`,
          );
        }
      }
    };
    for (const node of input.nodes) {
      if (
        !isSafeIdentifier(node.id) ||
        !node.label.trim() ||
        node.origin !== 'baseline' ||
        node.changeStatus !== null
      ) {
        throw publicationInvalid(`Node ${node.id || '(tanpa ID)'} tidak valid untuk baseline.`);
      }
      assertProvenance(node.provenance, `Node ${node.id}`);
    }
    for (const edge of input.edges) {
      if (
        !isSafeIdentifier(edge.id) ||
        !edge.type.trim() ||
        edge.origin !== 'baseline' ||
        edge.changeStatus !== null ||
        !nodeIds.has(edge.sourceNodeId) ||
        !nodeIds.has(edge.targetNodeId)
      ) {
        throw publicationInvalid(`Edge ${edge.id || '(tanpa ID)'} tidak valid untuk baseline.`);
      }
      assertProvenance(edge.provenance, `Edge ${edge.id}`);
    }
    for (const evidence of input.evidence) {
      if (
        !isSafeIdentifier(evidence.id) ||
        !evidence.title.trim() ||
        !evidence.text.trim() ||
        evidence.packId !== input.packId ||
        evidence.version !== input.version ||
        !evidence.sourceAnchor.documentId
      ) {
        throw publicationInvalid(
          'Evidence baseline tidak valid atau tidak konsisten dengan pack/version.',
        );
      }
    }
  }
}

function normalizePublication(
  input: ContextPackPublicationInput,
): Required<ContextPackPublicationInput> {
  return {
    packId: input.packId.trim(),
    name: input.name.trim(),
    description: input.description.trim(),
    version: input.version.trim(),
    createdAt: input.createdAt ?? new Date().toISOString(),
    promoteAsDefault: input.promoteAsDefault ?? true,
    nodes: structuredClone(input.nodes),
    edges: structuredClone(input.edges),
    evidence: structuredClone(input.evidence),
    analysis: structuredClone(input.analysis ?? emptyRegulatoryAnalysis()),
  };
}

function emptyRegulatoryAnalysis(): RegulatoryAnalysisCorpus {
  return {
    schemaVersion: 'regusim-regulatory-analysis/1.0',
    normativeAtoms: [],
    stakeholderProfiles: [],
    conflictPatterns: [],
    simulationParameters: [],
    limitations: [],
  };
}

function contextPackSnapshotPayload(
  nodes: ComposedGraphNode[],
  edges: ComposedGraphEdge[],
  evidence: BaselineEvidenceRecord[],
  analysis: RegulatoryAnalysisCorpus,
): {
  nodes: ComposedGraphNode[];
  edges: ComposedGraphEdge[];
  evidence: BaselineEvidenceRecord[];
  analysis?: RegulatoryAnalysisCorpus;
} {
  const base = { nodes, edges, evidence };
  return hasRegulatoryAnalysis(analysis) ? { ...base, analysis } : base;
}

function hasRegulatoryAnalysis(analysis: RegulatoryAnalysisCorpus): boolean {
  return (
    analysis.normativeAtoms.length > 0 ||
    analysis.stakeholderProfiles.length > 0 ||
    analysis.conflictPatterns.length > 0 ||
    analysis.simulationParameters.length > 0 ||
    analysis.limitations.length > 0
  );
}

function publicationInvalid(message: string): BadRequestException {
  return new BadRequestException({
    code: 'CONTEXT_PACK_PUBLICATION_INVALID',
    message,
  });
}

function isSafeIdentifier(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,239}$/.test(value);
}

function assertUnique(values: string[], message: string): void {
  if (values.some((value) => !isSafeIdentifier(value)) || new Set(values).size !== values.length) {
    throw publicationInvalid(message);
  }
}

function sameAnchor(left: SourceAnchor, right: SourceAnchor): boolean {
  return (
    left.documentId === right.documentId &&
    left.page === right.page &&
    left.section === right.section &&
    left.paragraph === right.paragraph &&
    left.startOffset === right.startOffset &&
    left.endOffset === right.endOffset &&
    left.excerpt === right.excerpt
  );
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
