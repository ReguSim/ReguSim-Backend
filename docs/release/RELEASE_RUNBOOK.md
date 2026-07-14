# Controlled Release Runbook

Dokumen ini mengubah gate kanonis `docs/governance/RELEASE_GATE.md` menjadi urutan kerja release. Checklist yang dicentang tanpa artifact/evidence tidak menutup gate.

## Release unit

Satu release desktop adalah pasangan artifact, bukan hanya commit backend:

- frontend commit SHA dan Tauri version;
- backend commit SHA, API contract version, dan schema version;
- exact Node/SQLite runtime bila didistribusikan;
- exact Ollama/runtime dan model manifest bila disertakan;
- installer/binary per OS/architecture;
- release manifest, checksums, SBOM, notices, release notes, known issues, migration, dan rollback status.

Frontend dan backend berada di dua repository. Breaking contract change membutuhkan contract version baru, snapshot frontend baru, dan migration note.

## Peran minimum

| Peran                          | Tanggung jawab                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------- |
| Release owner                  | Membekukan scope, version, kedua SHA, checklist, evidence index, dan go/no-go   |
| Engineering reviewer           | Build/test, contract/schema, migration/recovery, performance, packaging         |
| Security/supply-chain reviewer | Threat controls, scan, SBOM, notices, checksum, signature verification          |
| Model approver                 | Exact checkpoint, license, Bahasa Indonesia evaluation, hardware, data behavior |
| Domain reviewer                | Extraction, rule, direction, evidence, limitation, dan safe wording             |
| UX/research owner              | Intended-user usability evidence dan comprehension                              |
| Legal/counsel                  | Independent rebuild/proprietary distribution, licenses, privacy/data use        |

Satu orang dapat menjalankan beberapa aktivitas development, tetapi tidak boleh mengarang sign-off eksternal.

## 1. Freeze kandidat

1. Tetapkan semantic version, target OS/architecture, dan release type (`development`, `pilot-candidate`, atau `production`).
2. Pastikan perubahan berada di `dev`, commit atomic, dan kedua worktree bersih.
3. Catat SHA tanpa mengandalkan nama branch:

   ```powershell
   git -C ..\frontend rev-parse HEAD
   git -C . rev-parse HEAD
   ```

4. Catat API contract version, database schema version, frontend/backend version, dan supported compatibility range.
5. Bekukan dependency/model/asset choices. Perubahan setelah freeze membuat kandidat baru.
6. Review clean-room provenance, exposure register, dependency approvals, dan claim register.

Jangan merge/promote ke `main`, tag, push, atau publish hanya karena build lokal lulus; ikuti otorisasi pemilik repository.

## 2. Reproducible dependency install

Pada clean checkout masing-masing repository:

```powershell
pnpm install --frozen-lockfile
```

Gunakan pnpm yang dipin oleh field `packageManager` masing-masing repository (backend saat ini `pnpm@11.7.0`). Tidak boleh ada perubahan lockfile setelah install. Catat Node, pnpm, Rust, Cargo, OS, architecture, WebView2, MSVC/Windows SDK, dan SQLite version yang benar-benar digunakan.

Ikuti `docs/release/SUPPLY_CHAIN.md` untuk lisensi, vulnerability review, SBOM, model, asset, dan notices.

## 3. Verify backend

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm build
```

Evidence harus mencakup:

- domain/schema/API tests;
- state invariant, event bounds, deterministic replay, aggregate reconciliation, dan no-LLM-hot-loop test;
- parser malformed/oversized/scan-only behavior;
- temporary-database API integration;
- FTS5 capability;
- backup/migration/integrity/restore;
- loopback, exact origin, token, redacted log, path traversal, dan cancellation tests.

Coverage percentage sendiri tidak menutup gate tersebut.

## 4. Verify frontend dan contract

Dari repository frontend:

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Verifikasi mekanis bahwa snapshot wire frontend cocok dengan backend-owned `contracts/api-contract.v1.json`, termasuk version, enums, error envelope, token header, dan endpoint paths. Browser-only demo data tidak boleh dipakai sebagai bukti real API E2E.

Jalankan accessibility/keyboard check dan visual QA pada ukuran minimum serta reference size. Production build harus tidak memuat token statis, raw fixture rahasia, atau source map.

## 5. Real end-to-end and offline flow

Gunakan dokumen publik/nonrahasia yang mempunyai text layer:

1. create project + classification/retention;
2. import PDF/TXT/MD + verify hash/anchor;
3. compiler + accept/edit/reject + freeze snapshot;
4. stakeholder/obligation/relationship/assumption review;
5. validate one active scenario;
6. run/cancel/re-run seeded Monte Carlo;
7. inspect aggregate, reaction, evidence, and full trace;
8. report + Markdown/PDF export;
9. entity chat + citation/limitation;
10. close/reopen + continue chat;
11. backup + authenticated portable download + in-place restore + delete/import disaster recovery + integrity verification;
12. diagnostic bundle with raw content disabled.

Ulangi dengan network disconnected/observed. Simpan log, video, manifest, checksums, dan network observation yang telah diredaksi. Exact seed/input harus dapat replay ke canonical hash yang sama.

Deterministic fallback boleh membuktikan workflow software, tetapi tidak menutup live-model extraction/grounded-chat gate.

## 6. Package desktop on clean Windows

Toolchain wajib:

- Rust/Cargo version yang dipin/dicatat;
- MSVC Build Tools dengan C++ workload;
- Windows SDK;
- WebView2 requirement/runtime;
- Tauri CLI dan dependency sesuai lockfile;
- sidecar executable/runtime dengan version/checksum yang cocok.

Build candidate melalui repository frontend/Tauri sesuai konfigurasi release. Periksa bahwa sidecar benar-benar dibundle, bootstrap memakai port/token ephemeral, shutdown tidak meninggalkan process, CSP/capability allowlist ketat, dan production source maps tidak ikut.

Instal pada clean reference device, bukan hanya mesin developer. Uji install, first run, upgrade/migration, repair/uninstall jika didukung, rollback/recovery, dan full E2E.

## 7. Assemble release bundle

Bundle minimum:

```text
release/<version>/<os>-<arch>/
├─ installer-or-binary
├─ release-manifest.json
├─ checksums.sha256
├─ sbom.cdx.json
├─ THIRD_PARTY_NOTICES.md
├─ LICENSES/
├─ RELEASE_NOTES.md
├─ KNOWN_ISSUES.md
├─ MIGRATION.md
├─ ROLLBACK.md
├─ INSTALL.md
└─ model-runtime/               # hanya jika approved untuk redistribusi
```

Gunakan `docs/release/release-manifest.template.json` sebagai minimum schema. Artifact yang tidak didistribusikan tidak boleh dicantumkan seolah tersedia.

## 8. Sign and verify

1. Signing key berada di protected CI/HSM/offline process, tidak di repository atau developer environment.
2. Tanda tangani installer/binary sesuai platform.
3. Tanda tangani release manifest menggunakan proses yang disetujui.
4. Hitung checksum setelah final artifact/signature selesai.
5. Verifikasi signature dan checksum dari clean machine/media tujuan.
6. Catat certificate identity, timestamp/status, verifier, waktu, dan output verification.

Tanpa approved certificate/private key, istilah yang boleh dipakai hanya **unsigned development artifact** atau **signing-ready candidate**, bukan signed production installer.

## 9. External gates

| Gate                           | Evidence penutup                                                                                                     | Jika belum ada                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Exact live model/Ollama        | Model registry lengkap, license/redistribution approval, hash, Bahasa Indonesia evaluation, live extraction/chat E2E | Sebut deterministic fallback/degraded; jangan klaim live-AI E2E         |
| Proprietary/legal              | Written qualified-counsel decision atas rebuild, dependency/model/asset, deployment, dan notices                     | Jangan distribusikan/nyatakan legally cleared                           |
| Domain                         | Signed review extraction, rule weight, direction/rationale, limitations pada use case pilot                          | Sebut awaiting domain validation                                        |
| Usability                      | Intended-user/domain-proxy task report dengan completion/error/comprehension                                         | Sebut awaiting usability validation                                     |
| Institutional privacy/security | Data flow, retention, device, backup, incident, UU PDP/security questionnaire approval                               | Batasi pilot ke dokumen publik/nonrahasia                               |
| Rust/MSVC packaging            | Exact toolchain + successful clean-machine Tauri build/E2E                                                           | Backend/web build saja; packaged desktop unverified                     |
| Code signing                   | Approved certificate/key + platform verification                                                                     | Sebut unsigned/signing-ready, bukan signed                              |
| Measured impact                | Partner baseline dan pilot report                                                                                    | Gunakan projected/to-be-measured, bukan achieved savings/risk reduction |

Pada workstation implementasi 14 Juli 2026, Rust/Cargo, MSVC signing toolchain/certificate, Ollama/model approval, legal sign-off, domain sign-off, dan usability study belum tersedia sebagai release evidence. Status harus diperbarui bila evidence baru benar-benar masuk.

## 10. Go/no-go

Release owner membandingkan evidence dengan `docs/governance/RELEASE_GATE.md` dan membuat decision record:

- `GO`: semua gate relevan untuk tipe release lulus;
- `CONDITIONAL`: hanya untuk internal development dengan blocker dan batas distribusi tertulis;
- `NO-GO`: integrity, security, legal/license, model, signing, migration/recovery, atau critical E2E gate gagal.

Tidak boleh mengubah release type menjadi lebih tinggi untuk menghindari failed gate.

## 11. Publish, retain, and rollback

- Distribusikan hanya lewat channel/media yang disetujui.
- Publikasikan checksum/signature verification instruction bersama artifact.
- Simpan immutable release evidence, source SHAs, lockfiles, SBOM, notices, manifest, build logs, test results, dan approvals sesuai retention policy.
- Monitor known issues tanpa telemetry default; gunakan support workflow terkontrol.
- Ikuti status `rollback_supported`, `backup_restore_only`, atau `forward_fix_only` di manifest.
- Bila signature/hash/provenance tidak cocok, hentikan instalasi/distribusi dan jalankan incident process.

## Wording status yang aman

- “Automated test passed on commit …”
- “Development build passed on environment …”
- “Packaged E2E passed on reference device …”
- “Awaiting model/legal/domain/usability/signing approval.”

Hindari “production-ready”, “government-ready”, “validated”, “secure”, “compliant”, atau “signed” tanpa evidence dan scope yang tepat.
