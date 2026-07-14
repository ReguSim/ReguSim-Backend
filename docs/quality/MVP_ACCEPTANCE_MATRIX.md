# Matriks Penerimaan MVP ReguSim NewGen

Dokumen ini menghubungkan ruang lingkup MVP pada `NEWGEN.md` dengan bukti yang dapat diperiksa. Status **implemented** hanya berarti source dan test terkait tersedia; status **release gate** tetap memerlukan artifact atau sign-off eksternal yang disebutkan.

| Area | Acceptance | Bukti source/test | Status |
|---|---|---|---|
| Clean-room | Repository baru tidak berasal dari fork/history implementasi lama | `docs/governance/CLEAN_ROOM_POLICY.md`, `docs/governance/OLD_CODE_EXPOSURE_REGISTER.md`, ADR 0001 | Implemented; legal review tetap gate eksternal |
| Project lifecycle | Create, open/reopen, archive, dan delete dengan konfirmasi | `src/projects/`, `src/projects/projects.service.spec.ts` | Automated service test |
| Intake | PDF/TXT/MD divalidasi, disalin immutable, diparsing, dan diberi source anchor | `src/documents/`, fixture publik sintetis | Integration/E2E evidence wajib dilengkapi sebelum handoff |
| Regulatory compiler | Candidate clause dapat direview; object domain hanya dimaterialisasi setelah accept | `src/compiler/`, prompt versioning, snapshot invalidation | Integration/E2E evidence wajib dilengkapi sebelum handoff |
| Stakeholder model | Stakeholder, obligation, assignment, relationship, distribution, dan assumption dapat diedit dengan provenance | `src/stakeholders/`, `src/domain/schemas.ts` | Source implemented; API integration evidence wajib dilengkapi |
| Evidence freeze | Snapshot mengikat hash dokumen, candidate yang diterima, model stakeholder, assumption, relationship, dan rule baseline | `src/compiler/compiler.service.ts`, `src/persistence/evidence-state.service.ts` | Source implemented; invalidation test wajib dilengkapi |
| Scenario | Version immutable, tanggal efektif eksplisit, target terikat snapshot, cycle/bounds/non-empty divalidasi | `src/scenarios/`, `src/scenarios/scenarios.service.spec.ts` | Automated service test |
| Simulation | State machine, discrete-event queue, relationship propagation, Monte Carlo, seed replay, cancel, aggregate, dan trace | `src/simulation/`, `src/simulations/`, test terkait | Automated unit/service test |
| Retrieval | FTS5, embedding lokal, exact cosine, structured filter, relationship expansion, dan RRF | `src/retrieval/` | Sedang diintegrasikan; model/checkpoint tetap approval gate |
| Results/reaction | Distribusi state, driver, bottleneck, manifest, reaction, dan trace tidak diubah oleh LLM | `src/simulations/`, report/reaction service | Integration/E2E evidence wajib dilengkapi sebelum handoff |
| RIA | Claim dipisahkan menjadi fact, assumption, template, derived, simulated, narrative, dan limitation | reporting module + Markdown/PDF export | Integration/E2E evidence wajib dilengkapi sebelum handoff |
| Entity chat | Read-only explanation dari snapshot/evidence/trace dengan history `simulation + stakeholder` persisten | chat module + persistence tests | Integration/E2E evidence wajib dilengkapi sebelum handoff |
| Local operations | Backup, checksum, restore, diagnostics redacted/consent, audit chain, dan retention context | operations module + backup/restore tests | Integration/E2E evidence wajib dilengkapi sebelum handoff |
| Local API security | Bind `127.0.0.1`, token sesi, origin allowlist, bounded upload, redacted log, telemetry off | `src/main.ts`, `src/common/local-api.guard.ts`, security tests | Source implemented; packaged test tetap gate |
| Frontend | Workflow B2G daily-use dari intake sampai audit, tanpa B2B/B2C surfaces | repository `../frontend`, Playwright smoke | Browser smoke tersedia; real-backend E2E wajib dilengkapi |
| Desktop packaging | Tauri menjalankan sidecar, installer/offline bundle ditandatangani, checksum/SBOM/notices tersedia | `../frontend/src-tauri`, release runbook | Release gate eksternal: Rust/MSVC/signing certificate belum tersedia |
| Domain/usability | Source anchor, rule direction, report usefulness, dan task flow direview manusia | protocol/evidence pack | Gate eksternal: domain reviewer dan participant belum tersedia |
| Proprietary distribution | Dependency/model inventory dan counsel review menyetujui distribusi | governance registers + exact release SBOM | Gate eksternal; jangan klaim selesai tanpa sign-off |

## Aturan penutupan

1. Baris yang menyebut “wajib dilengkapi” tidak boleh diubah menjadi lulus tanpa log test atau artifact yang dapat dibuka.
2. Data demonstrasi sintetis menguji alur software, bukan validitas kebijakan atau akurasi prediksi dunia nyata.
3. Lolos source build tidak sama dengan lolos signed desktop release.
4. Model dan embedding hanya boleh ditandai approved setelah exact checkpoint, hash, license, hardware benchmark, dan evaluasi Bahasa Indonesia tercatat pada registry.
5. Dampak institusional tetap `to be measured` sampai pilot menghasilkan baseline dan outcome aktual.
