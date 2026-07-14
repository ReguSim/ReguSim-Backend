# Release and Pilot Evidence Gate

Do not mark an item complete without the named evidence. Code existence alone is insufficient.

## Automated development snapshot — 14 July 2026

The backend repository currently passes ESLint, TypeScript type-check, 23 test files/102 tests, Nest production build, and a loopback production-start smoke. Automated API evidence covers the deterministic MD-fixture flow, including compiler review, stakeholder edits, retrieval degraded mode, snapshot, simulation/replay/sensitivity, RIA/export download, persistent chat, diagnostic download, portable backup, delete/import, and chat recovery. These results do not close the unchecked release boxes below: PDF/TXT/scan-only matrices, approved live-model behavior, real frontend-to-backend desktop E2E, packaged/offline/no-egress verification, release-bundle artifacts, and human/external approvals remain open.

## Repository and legal

- [ ] Fresh frontend/backend repositories and clean-room records — evidence: Git history and provenance review.
- [ ] Direct/transitive dependency, model, asset, font, and dataset licenses approved — evidence: lockfiles, registers, and SBOM.
- [ ] Planned proprietary distribution reviewed by qualified counsel — evidence: signed legal decision. **External gate.**

## Product and data

- [ ] PDF text-layer, TXT, and MD complete the flow without code edits — evidence: E2E logs/video using public fixtures.
- [ ] Source hashes/anchors and immutable snapshot survive reopen/restore — evidence: integration test.
- [ ] Compiler review and corrections persist — evidence: API/UI test.
- [ ] Scenario validation blocks incomplete or contradictory input — evidence: negative tests.

## Simulation and AI

- [ ] Legal transition invariants and event bounds pass — evidence: unit/property tests.
- [ ] Seeded replay produces identical canonical hash — evidence: deterministic replay test.
- [ ] Aggregates reconcile with raw run data — evidence: aggregation test.
- [ ] Live local model performs schema-valid extraction and grounded chat — evidence: recorded model manifest and live integration test. Mock-only tests do not close this gate.
- [ ] LLM is not invoked inside the simulation loop — evidence: architecture test/instrumentation.

## Security and recovery

- [ ] Backend binds only to loopback and exact origins — evidence: integration/security test.
- [ ] Ephemeral token is required and absent from logs/disk — evidence: startup and log inspection test.
- [ ] Malformed/oversized/scan-only inputs fail safely — evidence: parser/security tests.
- [ ] Backup, migration, integrity check, and restore succeed — evidence: recovery test.
- [ ] Offline run succeeds and no telemetry/network egress occurs — evidence: offline test and network observation.

## Desktop and release artifact

- [ ] Frontend web build and backend sidecar build pass from lockfiles — evidence: clean build log.
- [ ] Packaged Tauri application completes the full flow on a clean reference Windows device — evidence: packaged E2E record.
- [ ] Checksum, SBOM, notices, release notes, known issues, schema compatibility, and rollback status exist — evidence: release bundle.
- [ ] Production artifact is signed by the approved certificate/key — evidence: platform signature verification. **External credential required.**

## Human validation

- [ ] Usability tasks completed by intended users/domain proxies — evidence: study report. **External gate.**
- [ ] Domain expert reviews extraction, rules, direction, and limitations — evidence: signed review. **External gate.**
- [ ] Impact claims are based on measured pilot data rather than internal projections — evidence: pilot report. **External gate.**

## Current status language

Until every relevant gate is supported, use “implemented”, “automated test passed”, “development build passed”, or “awaiting external validation” precisely. Do not call the pilot signed, domain-validated, legally cleared, or production-ready without the corresponding evidence.
