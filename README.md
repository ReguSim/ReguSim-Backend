# ReguSim NewGen Backend

Local API, regulatory compiler, retrieval layer, persistence, and deterministic regulatory-response simulation engine for ReguSim NewGen.

This repository is an independent implementation governed by the product specification in `NEWGEN.md`; it does not contain code, prompts, schemas, tests, or assets copied from the previous AGPL codebase.

Development happens on the `dev` branch. Release-ready changes are promoted to `main` after verification.

## Status

This is a development implementation of the Core MVP. A passing backend build is not evidence of a signed, legally cleared, domain-validated, or production-ready desktop release. Canonical acceptance evidence is tracked in `docs/governance/RELEASE_GATE.md`.

Backend verification snapshot on 14 July 2026: ESLint, TypeScript type-check, 32 test files/140 tests, Nest production build, and loopback production-start smoke passed. The API E2E covers the deterministic fallback flow through intake, compiler review, model editing, retrieval, evidence freeze, simulation, RIA/export, entity chat, diagnostics, backup download, deletion, portable import, reopen, and chat recovery. The paired frontend's real HTTP integration also passed through `HttpReguSimApi → Nest/Fastify → SQLite`, including a backend restart and project reopen. This does not prove approved live-model quality, an executed real-browser/packaged-desktop E2E, offline/no-egress behavior, or any external gate.

## Quick start

Requirements: Node.js `>=22.13.0` and the repository-pinned pnpm `11.7.0` (declared in `packageManager`; pnpm `>=10` remains the engine floor).

```powershell
pnpm install --frozen-lockfile
$env:REGUSIM_LOCAL_TOKEN = 'dev-only-ganti-dengan-minimal-16-karakter'
pnpm dev
```

The API listens on `http://127.0.0.1:43123` by default. It intentionally rejects non-loopback binding. `.env.example` documents variables but is not automatically loaded; set variables through the shell or the Tauri bootstrap.

Run all repository checks:

```powershell
pnpm verify
```

Ollama is optional for deterministic development. An empty `REGUSIM_OLLAMA_MODEL` produces a degraded runtime with fallback behavior; it does not close the live-AI release gate. Approved releases pin both generation and embedding checkpoints with the SHA-256 digest variables documented in `.env.example`; runtime manifests are populated only from validated local `/api/tags` digests.

## Documentation

- `docs/ops/LOCAL_DEVELOPMENT.md` — prerequisites, environment variables, start/test workflow, and troubleshooting.
- `docs/ops/BACKUP_RESTORE.md` — verified backup, restore, migration, and retention procedure.
- `docs/ops/SECURITY_PRIVACY.md` — security boundary, threat model, privacy posture, and residual risks.
- `docs/release/RELEASE_RUNBOOK.md` — paired-repository release, artifact, verification, and external gates.
- `docs/release/SUPPLY_CHAIN.md` — dependency, model, license, notices, and SBOM workflow.
- `docs/context/IMPORT_GUIDE.md` — official-source document intake.
- `docs/quality/GOLD_SET_EVALUATION.md` — versioned compiler evaluation runner and interpretation boundary.
- `docs/product/MVP_SCOPE.md` — fixed Core MVP boundary.

## Product boundary

ReguSim NewGen is local-first B2G decision support for scenario exploration under recorded evidence and assumptions. It does not predict real stakeholder behavior, issue legal determinations, replace human review, or turn Monte Carlo frequencies into real-world probabilities.
