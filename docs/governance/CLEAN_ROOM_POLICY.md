# ReguSim NewGen Clean-Room Policy

## Purpose

This policy keeps ReguSim NewGen implementation inputs auditable and separate from the AGPL-licensed Stage 3 codebase. It is an engineering control and does not replace legal advice.

## Contributor declaration

By contributing, a contributor confirms that the change:

- was written from an approved specification, ADR/PDR, issue, public primary source, or independently authored test;
- does not contain copied or translated legacy implementation expression;
- does not include third-party material without a recorded license and provenance;
- identifies generated-code tooling and source specifications when applicable;
- records any accidental exposure that could affect independent implementation review.

## Required records

- `OLD_CODE_EXPOSURE_REGISTER.md` for accidental or historical exposure;
- `SOURCE_INPUT_REGISTER.jsonl` for public/specification inputs;
- `IMPLEMENTATION_PROVENANCE.jsonl` for release-relevant changes;
- `DEPENDENCY_APPROVALS.yml` for packages and native binaries;
- `MODEL_REGISTRY.yml` for exact model checkpoints and weights;
- `ASSET_FONT_DATASET_REGISTER.yml` for non-code materials;
- `SIMILARITY_REVIEW.md` and counsel sign-off before proprietary release.

## Review response

If copied or uncertain material is found, stop distribution, isolate the change, document its origin, and replace it with a clean implementation reviewed by someone who can explain the independent design rationale. Do not merely rename symbols or reformat code.
