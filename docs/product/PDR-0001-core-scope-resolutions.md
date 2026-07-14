# PDR-0001: Core scope resolutions

- Status: Accepted
- Date: 2026-07-14

This decision resolves ambiguities inside `NEWGEN.md` for the first independently implemented pilot.

## Decisions

1. **Repository topology:** two Git repositories (`frontend` and `backend`) override the suggested monorepo. ADR-0002 defines the contract boundary.
2. **Sensitivity:** Core shows drivers/bottlenecks derived directly from traces and aggregates. Formal OAT, rank correlation, and tornado analysis are backlog.
3. **Document formats:** Core accepts PDF with a usable text layer, TXT, and MD. DOCX is backlog.
4. **OCR:** Core detects and blocks/reviews scan-only PDF. OCR generation is a separately validated capability and is not silently applied.
5. **Context:** the collection workflow creates a project-specific official-source intake pack. It is not an agency corpus or validated context pack.
6. **Scenario:** one simulation configuration is active. Immutable versions and counterfactual drafts are allowed, but A/B comparison is backlog.
7. **Backup:** Core restores its own verified internal backup. Generalized controlled project transfer remains backlog.
8. **Database:** one SQLite database per project is the pilot default under ADR-0003.
9. **Access:** Core is single-user under the operating-system profile and has no application RBAC.
10. **Signing:** implementation must be signing-ready. A signed production artifact cannot be claimed until an approved certificate/key is supplied and verified.
11. **AI availability:** deterministic fallback enables development and repeatable tests. Full live-AI E2E requires an approved exact local model checkpoint and is a separate release gate.
12. **Claims:** simulation frequencies are conditional model outputs, never real-world probabilities without calibration.

## Product copy consequence

Frontend wording must consistently use “eksplorasi skenario”, “hasil simulasi pada asumsi tercatat”, “evidence tidak cukup”, and “memerlukan validasi manusia”. It must not say “prediksi masyarakat”, “pasti patuh”, “risiko turun”, or “AI regulator”.
