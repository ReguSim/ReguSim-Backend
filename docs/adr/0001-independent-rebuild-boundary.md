# ADR-0001: Independent rebuild boundary

- Status: Accepted
- Date: 2026-07-14
- Owners: DARASAGA product and engineering leads

## Context

The ReguSim Stage 3 repository is licensed AGPL-3.0. ReguSim NewGen is intended to be a new product implementation whose behavior is defined from user needs, public regulations, domain review, and `NEWGEN.md` rather than from the expression of the previous codebase.

Changing programming languages or deleting license notices would not establish independence. A defensible implementation needs a fresh repository, documented source inputs, new code and prompts, dependency review, and legal review before proprietary distribution.

## Decision

1. This repository is not a fork and contains no Git history from the Stage 3 repository.
2. Contributors must not copy or translate legacy source code, prompts, schemas, fixtures, tests, assets, distinctive strings, or screen layouts.
3. The previous application may only be observed at a high behavioral level when explicitly approved. Source inspection is not an implementation input.
4. Each material design decision must be traceable to `NEWGEN.md`, a new ADR/PDR, user research, a public primary source, or an independently written acceptance test.
5. Only dependencies, models, fonts, data, and assets approved in the dependency/provenance registers may be distributed.
6. Similarity scans are review aids, not proof of legal independence.
7. Closed-source distribution remains blocked until the planned deployment and evidence have been reviewed by qualified counsel.

## Consequences

- Implementation may take longer because legacy shortcuts cannot be reused.
- NewGen owns its regulatory-response domain model, deterministic engine, evaluation set, and prompt set.
- All contributors must record accidental legacy exposure and stop using that material as an implementation reference.

## Prohibited implementation inputs

- MiroFish/Stage 3 source and Git history;
- legacy prompt text, class/module names, schemas, tests, and fixtures;
- screenshots or assets used as pixel-level templates;
- copied code from an unlicensed forum, repository, generated answer, or private product;
- model weights, datasets, icons, or fonts without an explicit distribution decision.
