# ADR-0003: Node built-in SQLite for the pilot persistence adapter

- Status: Accepted for pilot; benchmark and packaging review required
- Date: 2026-07-14

## Context

The blueprint proposed `better-sqlite3` with Drizzle. The implementation environment uses Node 24, whose built-in `node:sqlite` module can provide a direct SQLite adapter without distributing an additional native npm binding. NewGen still requires transactions, FTS5, migrations, integrity checks, deterministic backup, and a replaceable repository boundary.

## Decision

- Use `node:sqlite` behind repository interfaces for the pilot.
- Use one SQLite database per project, with application configuration and model manifests stored separately.
- Keep SQL and migrations explicit and versioned; domain and simulation packages do not import the database adapter.
- Enable foreign keys and configure safe pragmas during initialization. Extension loading and unsafe arbitrary SQL are prohibited.
- Use FTS5 only after a startup capability check. If the distributed Node/SQLite build lacks FTS5, runtime status is degraded and lexical indexing is blocked with an actionable error.
- Exact-vector search remains an adapter over persisted Float32 vectors for pilot-scale corpora.
- Backup checkpoints WAL state, performs an integrity check, and records schema/application versions before an artifact is reported complete.

## Consequences

- The backend avoids an extra native npm ABI/prebuilt-binary dependency.
- Node runtime version and bundled SQLite version become part of the release compatibility matrix and SBOM.
- ORM conveniences are not available; repository tests and parameterized queries are mandatory.
- This decision must be revisited if Node's SQLite API stability, FTS5 support, performance, or packaging fails the reference-device gate.

## Required verification

- migration from every supported schema version;
- foreign-key and integrity-check tests;
- FTS5 capability and Bahasa Indonesia retrieval evaluation;
- WAL-aware backup/restore and delete tests;
- concurrent-reader/single-writer behavior under simulation jobs;
- clean-machine packaged sidecar test using the exact redistributed Node runtime.
