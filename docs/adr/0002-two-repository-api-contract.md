# ADR-0002: Two repositories with a backend-owned API contract

- Status: Accepted
- Date: 2026-07-14

## Context

The latest product direction requires two independent Git repositories under `regusim-newgen`: `frontend` and `backend`. This supersedes the single-monorepo topology proposed in the blueprint while preserving strict domain boundaries.

## Decision

- The backend is the source of truth for API behavior, OpenAPI output, JSON Schema, validation semantics, and domain enumerations exposed over the wire.
- The frontend consumes a generated or mechanically synchronized typed client. It does not import backend source files.
- API compatibility is identified by `api_contract_version` and semantic application versions.
- A release manifest records the paired frontend and backend commit SHAs, database schema version, model manifest, and supported API contract range.
- Breaking contract changes require a new contract version and migration notes.
- Development defaults are aligned to loopback port `43123`; production uses a Tauri-supplied port and ephemeral token where available.

## Security boundary

- Backend binds only to `127.0.0.1`.
- Browser-development origins and the Tauri origin are exact allowlist entries; wildcard CORS is prohibited.
- Production authentication uses an ephemeral bearer token delivered by the Tauri bootstrap process and never embedded in the frontend bundle.
- Environment-based tokens are permitted only for explicit local development and automated tests.

## Consequences

- Each repository can be built and reviewed independently.
- Contract drift must be caught through schema tests and an end-to-end compatibility test.
- Release tooling needs both repository SHAs rather than a single monorepo commit.
