# ReguSim NewGen Third-Party Notices

- Release: `<version>`
- Target: `<os>-<architecture>`
- Generated/reviewed: `<timestamp>`
- SBOM SHA-256: `<sha256>`

ReguSim NewGen product code is subject to its own proprietary notice. Components listed below remain subject to their respective licenses. This file must be regenerated and reviewed from the exact release SBOM; placeholder entries are not release evidence.

## Component notice template

### `<component-name>` `<exact-version>`

- Package/component ID: `<purl-or-registry-id>`
- Source: `<canonical-source-url>`
- Distributed as: `<frontend|backend|sidecar|runtime|model|asset|build-only>`
- Copyright/attribution: `<required-notice>`
- License expression: `<SPDX-or-exact-custom-name>`
- Full license text: `LICENSES/<filename>`
- Modifications: `<none-or-description>`
- Required custom notice: `<text-or-none>`
- Approval reference: `<register/decision>`

## Model and runtime notices

Record runtime and exact model checkpoint separately. Runtime license approval does not imply model-weight, tokenizer, dataset, commercial-use, or redistribution approval.

## Assets, fonts, fixtures, and datasets

Record non-code materials with creator/source, version/hash, license/terms, attribution, modification, and redistribution decision.

## Review declaration

- Inventory reconciled to final artifact: `<reviewer/date>`
- Full license texts present: `<reviewer/date>`
- Needs-review decisions attached: `<reviewer/date>`
- Qualified-counsel distribution review: `<reference-or-PENDING>`

If any field remains `PENDING`, `UNKNOWN`, `NOASSERTION`, or placeholder text, do not publish this file as final release notices.
