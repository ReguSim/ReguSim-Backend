# Development verification — 14 July 2026

This record covers the backend functional baseline through `92cac0d` and the frontend functional baseline through `13d1290`, both on branch `dev`. It contains no production token, project document, or personal data.

## Backend

| Gate                  | Result                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| ESLint                | Passed, zero warnings/errors                                                                                |
| TypeScript            | `tsc --noEmit` passed                                                                                       |
| Vitest                | 32 files, 140 tests passed                                                                                  |
| API E2E               | Intake → review → model edit → snapshot → simulation → RIA/chat/export → backup/delete/import/reopen passed |
| Nest production build | Passed                                                                                                      |
| Production startup    | Passed on an ephemeral `127.0.0.1` port                                                                     |
| Generated source maps | 0 files and 0 `sourceMappingURL` references                                                                 |

The parser suite includes synthetic text-layer PDF, scan-like PDF warning, malformed PDF, page limit, UTF-8/UTF-16 TXT, invalid text warning, and MD hierarchy/anchor behavior. Model registry tests verify exact `/api/tags` digest use, fail-closed digest mismatch, generation/embedding readiness, candidate/evidence/simulation manifest persistence, and embedding passage coverage.

## Frontend and cross-repository integration

| Gate                              | Result                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| Frontend unit tests               | 5 files, 24 tests passed                                                                   |
| TypeScript project build          | Passed                                                                                     |
| ESLint                            | Passed, zero warnings/errors                                                               |
| Vite production build             | Passed; 1,649 modules; main JS 386.41 kB / 115.85 kB gzip; CSS 72.20 kB / 11.50 kB gzip    |
| Sidecar staging tests             | 3 of 3 passed using temporary executable fixtures                                          |
| Real HTTP persistence integration | 1 of 1 passed: `HttpReguSimApi → Nest/Fastify → SQLite → backend restart → project reopen` |
| Playwright inventory              | Demo spec: 1 test; real local-stack spec: 1 test                                           |
| Generated source maps             | 0 files and 0 `sourceMappingURL` references                                                |

The Playwright specs were discovered but not executed in this final run because browser process launch was not available under the managed environment. The real HTTP integration is not a substitute for executed browser or packaged desktop E2E.

## Environment notes

- Direct repository executables were used because the local `pnpm exec` wrapper did not resolve every frontend binary in this environment.
- Vite/Vitest used `--configLoader runner`; the default esbuild config loader attempted a denied parent-directory read under the managed sandbox.
- No Rust/Cargo/MSVC toolchain, verified sidecar executable, signing certificate, or clean Windows reference device was available.

## Gates intentionally still open

- approved generation and embedding checkpoint licenses plus Indonesian evaluation;
- live-model extraction/retrieval/chat integration using those approved checkpoints;
- public real-document PDF/TXT/MD full-flow evidence and domain-reviewed gold set;
- executed real-browser flow and packaged Tauri desktop E2E;
- offline/no-egress observation, SBOM/notices/checksums, signed installer, and clean-device recovery;
- legal, domain, usability, and pilot sign-off.

These open gates do not invalidate the automated development results, but they prevent the words production-ready, legally cleared, domain-validated, signed, or pilot-proven from being used.
