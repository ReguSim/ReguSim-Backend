# ReguSim NewGen Backend

Local API, regulatory compiler, retrieval layer, persistence, and deterministic regulatory-response simulation engine for ReguSim NewGen.

This repository is an independent implementation governed by the product specification in `NEWGEN.md`; it does not contain code, prompts, schemas, tests, or assets copied from the previous AGPL codebase.

Development happens on the `dev` branch. Release-ready changes are promoted to `main` after verification.

## Status

This is a development implementation of the Core MVP. A passing backend build is not evidence of a signed, legally cleared, domain-validated, or production-ready desktop release. Canonical acceptance evidence is tracked in `docs/governance/RELEASE_GATE.md`.

## Quick start

Requirements: Node.js `>=22.13.0` and pnpm `>=10`.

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

Ollama is optional for deterministic development. An empty `REGUSIM_OLLAMA_MODEL` produces a degraded runtime with fallback behavior; it does not close the live-AI release gate.

## Documentation

- `docs/ops/LOCAL_DEVELOPMENT.md` — prerequisites, environment variables, start/test workflow, and troubleshooting.
- `docs/ops/BACKUP_RESTORE.md` — verified backup, restore, migration, and retention procedure.
- `docs/ops/SECURITY_PRIVACY.md` — security boundary, threat model, privacy posture, and residual risks.
- `docs/release/RELEASE_RUNBOOK.md` — paired-repository release, artifact, verification, and external gates.
- `docs/release/SUPPLY_CHAIN.md` — dependency, model, license, notices, and SBOM workflow.
- `docs/context/IMPORT_GUIDE.md` — official-source document intake.
- `docs/product/MVP_SCOPE.md` — fixed Core MVP boundary.

## Product boundary

ReguSim NewGen is local-first B2G decision support for scenario exploration under recorded evidence and assumptions. It does not predict real stakeholder behavior, issue legal determinations, replace human review, or turn Monte Carlo frequencies into real-world probabilities.
