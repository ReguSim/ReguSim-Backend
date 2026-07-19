export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_project_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        status TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, sha256),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE passages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        text TEXT NOT NULL,
        hierarchy_json TEXT NOT NULL CHECK(json_valid(hierarchy_json)),
        anchor_json TEXT NOT NULL CHECK(json_valid(anchor_json)),
        UNIQUE(document_id, ordinal),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
      ) STRICT;

      CREATE VIRTUAL TABLE passages_fts USING fts5(
        passage_id UNINDEXED,
        document_id UNINDEXED,
        text,
        hierarchy,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE compiler_candidates (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        passage_id TEXT NOT NULL,
        review_status TEXT NOT NULL CHECK(review_status IN ('pending', 'accepted', 'rejected')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(passage_id) REFERENCES passages(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE stakeholders (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, normalized_name),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE obligations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        source_candidate_id TEXT,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE relationships (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        source_stakeholder_id TEXT NOT NULL,
        target_stakeholder_id TEXT NOT NULL,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(source_stakeholder_id) REFERENCES stakeholders(id) ON DELETE CASCADE,
        FOREIGN KEY(target_stakeholder_id) REFERENCES stakeholders(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE stakeholder_obligations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        stakeholder_id TEXT NOT NULL,
        obligation_id TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(stakeholder_id, obligation_id),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(stakeholder_id) REFERENCES stakeholders(id) ON DELETE CASCADE,
        FOREIGN KEY(obligation_id) REFERENCES obligations(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE evidence_snapshots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        version TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        UNIQUE(project_id, version),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE assumptions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE scenarios (
        row_id TEXT PRIMARY KEY,
        id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('draft', 'ready', 'frozen')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(id, version),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE simulation_batches (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        scenario_version INTEGER NOT NULL,
        status TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE simulation_runs (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        run_index INTEGER NOT NULL,
        seed INTEGER NOT NULL,
        manifest_hash TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        UNIQUE(batch_id, run_index),
        FOREIGN KEY(batch_id) REFERENCES simulation_batches(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE reports (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(batch_id) REFERENCES simulation_batches(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE chats (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        stakeholder_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(batch_id, stakeholder_id),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(batch_id) REFERENCES simulation_batches(id) ON DELETE CASCADE,
        FOREIGN KEY(stakeholder_id) REFERENCES stakeholders(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        FOREIGN KEY(chat_id) REFERENCES chats(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE audit_entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        entry_hash TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        UNIQUE(project_id, sequence),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE idempotency_keys (
        key TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_documents_project ON documents(project_id);
      CREATE INDEX idx_passages_document ON passages(document_id, ordinal);
      CREATE INDEX idx_candidates_project_status ON compiler_candidates(project_id, review_status);
      CREATE INDEX idx_jobs_project_status ON jobs(project_id, status);
      CREATE INDEX idx_batches_scenario ON simulation_batches(scenario_id, scenario_version);
      CREATE INDEX idx_messages_chat ON chat_messages(chat_id, created_at);
    `,
  },
  {
    version: 2,
    name: 'evidence_snapshot_invalidation_log',
    sql: `
      CREATE TABLE evidence_snapshot_invalidations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        snapshot_version TEXT NOT NULL,
        reason TEXT NOT NULL,
        object_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        UNIQUE(project_id, snapshot_version, reason, object_id)
      ) STRICT;
      CREATE INDEX idx_snapshot_invalidations_project
        ON evidence_snapshot_invalidations(project_id, created_at);
    `,
  },
  {
    version: 3,
    name: 'unique_active_assumption_identity',
    sql: `
      CREATE UNIQUE INDEX idx_assumptions_active_identity
        ON assumptions(
          project_id,
          scope_type,
          scope_id,
          json_extract(data_json, '$.key')
        )
        WHERE status = 'active';

      UPDATE projects
        SET data_json = json_set(data_json, '$.schemaVersion', 3);
    `,
  },
  {
    version: 4,
    name: 'versioned_baseline_graph_and_policy_delta',
    sql: `
      CREATE TABLE project_context_bindings (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL UNIQUE,
        pack_id TEXT NOT NULL,
        pack_version TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE graph_change_sets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        review_status TEXT NOT NULL CHECK(review_status IN ('pending', 'approved', 'rejected')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE project_graph_overlays (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        change_set_id TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(change_set_id) REFERENCES graph_change_sets(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE focus_regulations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        document_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('processing', 'ready', 'failed')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE policy_deltas (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        focus_regulation_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        review_status TEXT NOT NULL CHECK(review_status IN ('pending', 'approved', 'rejected')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(focus_regulation_id) REFERENCES focus_regulations(id) ON DELETE CASCADE,
        FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE source_provenance (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        object_type TEXT NOT NULL,
        object_id TEXT NOT NULL,
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_change_sets_project_status
        ON graph_change_sets(project_id, review_status, created_at);
      CREATE INDEX idx_overlays_project ON project_graph_overlays(project_id, version);
      CREATE INDEX idx_focus_regulations_project ON focus_regulations(project_id, created_at);
      CREATE INDEX idx_policy_deltas_project_status
        ON policy_deltas(project_id, review_status, created_at);
      CREATE INDEX idx_source_provenance_object
        ON source_provenance(project_id, object_type, object_id);

      UPDATE projects
        SET data_json = json_set(data_json, '$.schemaVersion', 4);
    `,
  },
  {
    version: 5,
    name: 'simulation_trace_retention',
    sql: `
      CREATE TABLE simulation_run_traces (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        run_index INTEGER NOT NULL,
        retention_reason TEXT NOT NULL
          CHECK(retention_reason IN ('deterministic_sample', 'outlier', 'debug')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(batch_id, run_index),
        FOREIGN KEY(batch_id) REFERENCES simulation_batches(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_simulation_run_traces_batch
        ON simulation_run_traces(batch_id, run_index);

      UPDATE projects
        SET data_json = json_set(data_json, '$.schemaVersion', 5);
    `,
  },
  {
    version: 6,
    name: 'resumable_document_ingestion',
    sql: `
      CREATE TABLE document_import_checkpoints (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        document_id TEXT NOT NULL UNIQUE,
        stage TEXT NOT NULL
          CHECK(stage IN ('source_committed', 'parsing', 'parsed', 'indexing', 'indexed', 'completed')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_document_import_checkpoints_recovery
        ON document_import_checkpoints(project_id, stage, updated_at);

      UPDATE projects
        SET data_json = json_set(data_json, '$.schemaVersion', 6);
    `,
  },
  {
    version: 7,
    name: 'resumable_compiler_and_embedding_jobs',
    sql: `
      CREATE TABLE compiler_job_checkpoints (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('queued', 'extracting', 'completed')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE embedding_index_checkpoints (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('queued', 'indexing', 'rebuilding', 'completed')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_compiler_job_checkpoints_recovery
        ON compiler_job_checkpoints(project_id, stage, updated_at);
      CREATE INDEX idx_embedding_index_checkpoints_recovery
        ON embedding_index_checkpoints(project_id, stage, updated_at);

      UPDATE projects
        SET data_json = json_set(data_json, '$.schemaVersion', 7);
    `,
  },
  {
    version: 8,
    name: 'quick_simulation_preparations',
    sql: `
      CREATE TABLE quick_simulation_preparations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('awaiting_documents', 'compiling', 'ready', 'blocked')),
        data_json TEXT NOT NULL CHECK(json_valid(data_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, input_hash),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_quick_preparations_project_updated
        ON quick_simulation_preparations(project_id, updated_at);

      UPDATE projects
        SET data_json = json_set(data_json, '$.schemaVersion', 8);
    `,
  },
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;
