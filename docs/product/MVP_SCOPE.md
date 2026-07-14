# ReguSim NewGen Core MVP Scope

## Product boundary

ReguSim NewGen Core is a single-user, offline/local-first desktop decision-support application for government policy, supervision, sandbox, and regulatory-impact analysts. It explores regulatory implementation responses under explicit evidence, assumptions, rules, and uncertainty. It does not predict society, make legal determinations, approve policy, or replace expert review, FGD, consultation, survey, or sandbox activity.

## Required end-to-end flow

1. Create a project and set data classification and retention.
2. Import public/authorized PDF text-layer, TXT, or MD documents.
3. Preserve original hashes, versions, metadata, and source anchors.
4. Produce schema-valid candidate actors, clauses, obligations, relationships, deadlines, exceptions, and sanctions.
5. Let an analyst accept, edit, reject, and freeze an evidence snapshot.
6. Build stakeholder cards with provenance, unknown values, and uncertainty ranges.
7. Configure one active scenario, horizon, events, assumptions, rule-set version, seed policy, and run count.
8. Validate missing fields, contradictions, unsupported rules, and invalid transitions.
9. Run obligation-level discrete-event simulation and seeded Monte Carlo without LLM calls in the hot loop.
10. Inspect state distributions, timing, bottlenecks, dependency drivers, assumptions, evidence, and full transition trace.
11. Generate evidence-linked entity reactions and structured RIA content without changing computed results.
12. Use read-only entity chat grounded in the immutable snapshot, trace, evidence, and persistent conversation history.
13. Export Markdown and PDF.
14. Close/reopen the project and chat, create a verified portable backup, restore locally, and recover a deleted project by importing that package.

## Core acceptance rules

- State belongs to `stakeholder_id + obligation_id`, not only to a stakeholder.
- Each accepted clause and factual report statement links to a source passage.
- Each important non-factual value identifies analyst, template, or derived provenance.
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
- regulation version diff and conflict checker;
- DOCX input/export and JSON evidence export;
- automated OCR, encrypted projects, project merge/cross-version migration beyond the supported portable backup format, and automated signed offline updates;
- validated agency/institution context packs;
- multi-user/RBAC, SSO, central templates, managed deployment, and institutional audit integration;
- Virtual Townhall, compliance cost estimator, and portfolio view;
- B2B/B2C screens, copy, workflows, or claims.

## Scope interpretations

- Basic driver/bottleneck summaries and bounded one-at-a-time sensitivity with common seed sequences are Core. Rank-correlation, tornado visualization, and policy A/B comparison remain backlog.
- A scenario may have immutable versions and a draft counterfactual, but the MVP has only one active simulation configuration and no A/B comparison screen.
- Backup/restore supports a checksummed single-file ReguSim package, in-place restore by backup ID, and collision-safe import after project deletion. Project merge, arbitrary archive import, and unsupported cross-version migration remain backlog.
- PDF scan-only detection and warning are Core; OCR generation is not.
