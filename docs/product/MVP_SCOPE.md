# ReguSim NewGen Core MVP Scope

## Product boundary

ReguSim NewGen Core is a single-user, offline/local-first desktop decision-support application for government policy, supervision, sandbox, and regulatory-impact analysts. It explores regulatory implementation responses under explicit evidence, assumptions, rules, and uncertainty. It does not predict society, make legal determinations, approve policy, or replace expert review, FGD, consultation, survey, or sandbox activity.

## Required end-to-end flow

1. Create a project and automatically bind an immutable, versioned baseline context-pack snapshot.
2. Open the project graph and baseline evidence before uploading any project document.
3. Optionally import public/authorized PDF text-layer, TXT, or MD as `context`; preserve hashes, metadata, source anchors, and produce a reviewed graph change set.
4. Import the new regulation under analysis as `focus_regulation`; the user does not upload an old regulation to rebuild the baseline.
5. Produce schema-valid candidate actors, clauses, obligations, relationships, deadlines, exceptions, and sanctions.
6. Let an analyst approve or reject context overlays and the focus-regulation policy delta; no role-aware candidate may bypass this review.
7. Compose baseline + approved context overlay + approved policy delta into a reproducible graph snapshot with provenance.
8. Build stakeholder cards with provenance, unknown values, and uncertainty ranges.
9. Configure and validate one active scenario, horizon, events, assumptions, rule-set version, source composition, seed policy, and run count.
10. Run obligation-level discrete-event simulation and seeded Monte Carlo without LLM calls in the hot loop.
11. Inspect state distributions, timing, bottlenecks, dependency drivers, assumptions, evidence, and persisted/regenerable transition traces.
12. Generate evidence-linked entity reactions and structured RIA content without changing computed results.
13. Use read-only entity chat grounded in the immutable snapshot, trace, evidence, and persistent conversation history.
14. Export Markdown and PDF, close/reopen the project and chat, and use verified backup/restore.

## Core acceptance rules

- State belongs to `stakeholder_id + obligation_id`, not only to a stakeholder.
- Each accepted clause and factual report statement links to a source passage.
- Each important non-factual value identifies analyst, template, or derived provenance.
- The starter baseline is explicitly labeled as a low-confidence structural template, not a validated national regulatory corpus.
- Context documents create proposals; only approved change sets and policy deltas may enter a simulation snapshot.
- The simulation manifest pins baseline version/hash, approved overlays, approved policy delta, source selection, model settings, and random seed.
- The same immutable input, rule/app version, seed, and run policy produces the same output hash.
- Hard guards override probabilistic scores and LLM suggestions.
- Event propagation is bounded by horizon, hop, deduplication, and maximum-event limits.
- The UI says “evidence tidak cukup” when retrieval cannot support an answer.
- Report and chat narratives reconcile every numeric statement with computed data.
- Browser-development credentials are not production authentication; production uses a Tauri-supplied ephemeral token.
- No telemetry, cloud data transfer, or raw-document logging is enabled by default.

## Explicit backlog

- A/B scenario comparison and common-random-number comparison UI;
- rank-correlation/tornado sensitivity modules and A/B sensitivity comparison UI; bounded one-at-a-time sensitivity is implemented in Core;
- advanced regulation version diff and automated conflict resolution beyond the reviewed policy-delta change set;
- DOCX input/export and JSON evidence export;
- automated OCR, encrypted projects, project merge/cross-version migration beyond the supported portable backup format, and automated signed offline updates;
- validated agency/institution context-pack content beyond the bundled starter template;
- multi-user/RBAC, SSO, central templates, managed deployment, and institutional audit integration;
- Virtual Townhall, compliance cost estimator, and portfolio view;
- B2B/B2C screens, copy, workflows, or claims.

## Scope interpretations

- Basic driver/bottleneck summaries and bounded one-at-a-time sensitivity with common seed sequences are Core. Rank-correlation, tornado visualization, and policy A/B comparison remain backlog.
- A scenario may have immutable versions and a draft counterfactual, but the MVP has only one active simulation configuration and no A/B comparison screen.
- Backup/restore supports a checksummed single-file ReguSim package, in-place restore by backup ID, and collision-safe import after project deletion. Project merge, arbitrary archive import, and unsupported cross-version migration remain backlog.
- PDF scan-only detection and warning are Core; OCR generation is not.
- Multipart upload streaming, resumable document parse/passage indexing, persistent local ANN, and sampled/regenerable trace retention are Core. Compiler and embedding-build jobs are not yet generically resumable, and parser chunking is not yet token-aware.
