# Verification record — 16 July 2026

This record captures the integrated checks completed after the baseline-first hardening. It is
development evidence, not a packaged-desktop, legal, domain, or pilot sign-off.

## Scope reviewed

- automatic binding to `regusim-id-finance-baseline@1.0.1`;
- explicit `context` and `focus_regulation` roles;
- reviewed graph change sets and policy deltas;
- scenario-scoped source composition and graph snapshot hash;
- persistent local IVF-flat retrieval and one-shot legacy migration;
- streaming/resumable document intake;
- compact and regenerable simulation traces;
- frontend Graph, review, source gates, and manifest audit surfaces.

## Completed evidence

| Check                                       | Result | Notes                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend integrated verification             | PASS   | ESLint and TypeScript passed; the complete suite passed 41 files / 174 tests. Nest production build and loopback startup smoke also passed.                                                                                                                                                                                                                   |
| Backend high-risk regression group          | PASS   | Context-pack integrity, metadata invariants, retrieval, persistent vector index, and graph composition passed 5 files / 29 tests. Policy-diff, scenario validation, and NewGen E2E had also passed 3 files / 14 tests before the full run.                                                                                                                    |
| Frontend static, unit, and production build | PASS   | TypeScript, ESLint, 30/30 unit tests, and the Vite production build passed. The build has no source maps; the main bundle was about 120.95 kB gzip.                                                                                                                                                                                                           |
| Real baseline-first browser E2E             | PASS   | One real-stack test passed in 16.8 seconds: baseline → focus upload → compiler → policy-delta approval → evidence freeze → scenario save/validate → 200-run simulation → Results manifest. It asserts the exact baseline version, a non-empty approved delta UUID, and matching graph snapshot hash.                                                          |
| Fail-closed/demo browser E2E                | PASS   | One Playwright test passed in 6.4 seconds with `VITE_API_MODE` explicitly empty, covering fail-closed startup, opt-in synthetic demo mode, and the B2G walkthrough.                                                                                                                                                                                           |
| Manual browser verification                 | PASS   | Demo Graph showed the 3-node/2-edge starter pack, lexical-ready/semantic-pending state, template provenance, 25% confidence and caveat. Results and Draft RIA showed baseline, overlay, policy delta, focus document, and graph snapshot hash. Browser console contained no warning/error entries and the inspected page had no horizontal document overflow. |

## Reproduction commands

```powershell
cd C:\Users\kite\Documents\ReguSim\regusim-newgen\backend
corepack pnpm@11.7.0 verify

cd C:\Users\kite\Documents\ReguSim\regusim-newgen\frontend
corepack pnpm@11.7.0 typecheck
corepack pnpm@11.7.0 lint
corepack pnpm@11.7.0 test
corepack pnpm@11.7.0 build
corepack pnpm@11.7.0 test:integration:real
corepack pnpm@11.7.0 test:e2e:real
corepack pnpm@11.7.0 test:e2e
```

## Remaining release and product gates

- The bundled starter is a low-confidence structural template, not a validated regulatory corpus.
- Semantic readiness depends on an exact local embedding model digest and a successfully built index.
- Compiler and embedding stages are not yet fully resumable; current checkpoints cover source,
  parsing, passage insertion, and lexical indexing.
- Chunking still needs token-aware overlap for large-document release claims.
- The registry currently stores the starter context-pack tables in `registry.sqlite`; packaging
  multiple curated pack database files remains a scale/operations follow-up.
- Large-corpus benchmarks, ANN relevance evaluation, live Ollama evaluation, packaged desktop,
  clean-device offline testing, domain/legal review, and usability/pilot evidence remain open.
