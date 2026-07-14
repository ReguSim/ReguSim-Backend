# Dependency, License, Model, Notices, dan SBOM Workflow

Workflow ini berlaku untuk setiap release candidate. Hasil scan otomatis adalah input review, bukan legal approval atau jaminan bebas kerentanan.

## Scope inventaris

Inventaris mencakup seluruh komponen yang dibangun, dijalankan, atau didistribusikan:

- direct/transitive npm packages frontend dan backend;
- Cargo crates, Tauri plugins, Rust target/runtime material;
- Node runtime dan bundled SQLite;
- WebView2/bootstrapper bila didistribusikan;
- Ollama/llama.cpp/runtime lain;
- exact model checkpoint, tokenizer, quantization, dan embedding model;
- PDF/parser/renderer native binary atau worker;
- fonts, icons, images, design assets, sample documents, fixtures, dan datasets;
- installer/bundler/updater component yang masuk artifact;
- code/signature/checksum tool yang memengaruhi release provenance.

Build tool yang tidak didistribusikan tetap dicatat dalam reproducible build record; komponen yang ikut artifact masuk SBOM/notices sesuai kewajiban.

## Policy source of truth

- `docs/governance/DEPENDENCY_APPROVALS.yml`
- `docs/governance/MODEL_REGISTRY.yml`
- clean-room/provenance registers di `docs/governance/`
- exact frontend/backend lockfiles
- license text dari exact package/model/asset source

Default allowlist/needs-review/blocked mengikuti dependency approvals. “Permissive” tidak berarti notice boleh dihapus. `NOASSERTION`, unlicensed, non-commercial, AGPL/GPL/SSPL, source-available, model-specific, Creative Commons, LGPL/MPL, atau custom terms memerlukan keputusan sesuai policy; jangan menebak dari nama repository.

## 1. Freeze dan instal dari lockfile

```powershell
pnpm -C ..\frontend install --frozen-lockfile
pnpm -C . install --frozen-lockfile
```

Verifikasi worktree tetap bersih dan lockfile tidak berubah. Catat registry configuration/proxy yang dipakai tanpa merekam credential.

Review lifecycle scripts dan native/prebuilt binaries. Hash binary yang didownload/redistribusikan dan catat source URL, architecture, signer bila ada, serta siapa yang mereview.

## 2. Inventaris npm dan Cargo

Contoh inventaris npm yang dapat disimpan sebagai release evidence:

```powershell
pnpm -C ..\frontend list --prod --depth Infinity --json
pnpm -C . list --prod --depth Infinity --json
pnpm -C ..\frontend licenses list --prod --json
pnpm -C . licenses list --prod --json
```

Output harus dibandingkan dengan lockfile; package yang dilaporkan `UNKNOWN`, `NOASSERTION`, missing license, Git URL, local path, patched, atau aliased harus direview manual.

Untuk Tauri/Cargo, jalankan pada exact toolchain yang dipakai build:

```powershell
cargo metadata --locked --format-version 1 --manifest-path ..\frontend\src-tauri\Cargo.toml
cargo tree --locked --manifest-path ..\frontend\src-tauri\Cargo.toml
```

Jika license/vulnerability tool Cargo dipakai, pin tool/version dan simpan tool checksum/version di build record. Jangan memasang tool tak terpindai di release runner hanya untuk memenuhi checklist.

## 3. Vulnerability dan malware/provenance review

- Jalankan audit npm pada kedua lockfile dengan advisory source yang tersedia.
- Jalankan Cargo advisory scan pada exact `Cargo.lock` bila Tauri artifact dibangun.
- Scan installer, sidecar, runtime, native binary, model archive, dan offline media sesuai kebijakan institusi.
- Review critical/high finding satu per satu: affected path, exploitability pada local-first boundary, fix/version, compensating control, owner, expiry, dan approval.
- Scanner offline dengan database stale harus mencatat tanggal database; kegagalan network bukan hasil “zero vulnerabilities”.
- Suppression wajib sempit, beralasan, bertanggal, dan direview ulang setiap release.

Jangan upgrade dependency secara massal di tengah release candidate. Buat perubahan dependency terpisah, jalankan regression/E2E, dan buat kandidat baru.

## 4. Generate CycloneDX SBOM

SBOM wajib dihasilkan dari clean, frozen-lockfile checkout. Tool CycloneDX harus dipin serta disetujui di build tooling; repository ini tidak menganggap invocation network unpinned sebagai proses release yang dapat direproduksi.

Output minimum:

- frontend npm SBOM;
- backend npm SBOM;
- Cargo/Tauri SBOM;
- runtime/model/native component entries;
- release-level SBOM yang mereferensikan component SBOM dan final artifacts.

Jika tim memakai CycloneDX npm tooling, bentuk perintah harus memasukkan exact approved version, misalnya:

```text
pnpm dlx @cyclonedx/cyclonedx-npm@<approved-version> --output-file <evidence-path>/backend.cdx.json
```

Jangan menjalankan contoh placeholder tersebut sebelum versi/tool masuk approval register. Untuk Cargo gunakan tool CycloneDX yang juga dipin/disetujui.

Validasi setiap SBOM:

- format/spec dapat diparse validator;
- root component name/version/SHA benar;
- direct/transitive production dependency lengkap;
- package URL, version, hash, license expression, dan supplier tersedia sejauh dapat diverifikasi;
- runtime/native/model/asset yang dibundle tidak hilang;
- build-only component tidak salah diklaim didistribusikan;
- SBOM di-hash setelah finalisasi dan dicatat di release manifest.

SBOM development yang belum memasukkan artifact/runtime/model final bukan release SBOM.

## 5. Model/runtime approval

Adapter atau nama model family tidak menyetujui model. Untuk setiap exact checkpoint/weight:

1. Isi seluruh field `MODEL_REGISTRY.yml` termasuk exact hash, quantization, tokenizer/files, source URL, license text, commercial-use dan redistribution decision.
2. Review apakah license runtime berbeda dari license model.
3. Simpan Bahasa Indonesia extraction/retrieval/chat evaluation, hardware benchmark, known limitations, dan data/network behavior.
4. Verifikasi archive/path safety dan file hashes setelah transfer/offline packaging.
5. Tetapkan replacement/rollback model.
6. Dapatkan approver dan tanggal.

Tanpa ini, model tidak boleh dibundle dan live-model gate tetap terbuka. Deterministic fallback tidak boleh dicatat sebagai model approval.

## 6. Asset, font, fixture, dan dataset

Untuk setiap non-code material catat creator/source, exact file hash, license/terms, modification, attribution, commercial use, redistribution, personal/sensitive data, dan approval.

- Public availability tidak otomatis berarti bebas hak cipta atau bebas redistribusi.
- Dokumen regulasi publik yang dipakai untuk test/pilot tetap dicatat source URL, issuer, version, access date, checksum, dan batas distribusi.
- Synthetic fixture diberi label synthetic dan tidak boleh memuat data pribadi tersembunyi.
- Jangan menyalin icon/font/screenshot dari codebase lama atau product lain.

## 7. Third-party notices

Gunakan `docs/release/THIRD_PARTY_NOTICES.template.md` untuk membuat artifact release. Notices minimum menyebut component, version, copyright/attribution bila diwajibkan, license expression, source, dan lokasi full license text.

Prosedur:

1. Generate kandidat dari SBOM/license inventory.
2. Cocokkan manual dengan exact package/model/asset license files.
3. Deduplicate tanpa menghapus attribution atau custom notice.
4. Sertakan full license text yang diwajibkan di `LICENSES/`.
5. Periksa notice di installer/app/about atau bundle sesuai kewajiban.
6. Hash final notices dan catat di release manifest.
7. Legal reviewer memeriksa komponen needs-review dan planned distribution.

Notices tidak mengubah license komponen menjadi license produk utama, dan tidak menutup clean-room/proprietary legal gate.

## 8. Final reconciliation

Sebelum GO, cocokkan lima sumber:

1. final installer/binary contents;
2. frontend/backend lockfiles dan Cargo lock;
3. SBOM;
4. dependency/model/asset approvals;
5. third-party notices/full license texts.

Setiap component final harus muncul dengan version/hash yang benar. Setiap component SBOM yang tidak berada di artifact harus dijelaskan sebagai build/runtime relationship, bukan dibiarkan ambigu.

## Acceptance checklist

- [ ] Frozen lockfiles dan clean build records tersedia.
- [ ] Direct/transitive npm dan Cargo inventory direview.
- [ ] Lifecycle scripts dan native/prebuilt binary direview/hash.
- [ ] Vulnerability scans memakai database/tool version yang dicatat; exceptions disetujui.
- [ ] CycloneDX SBOM valid dan sesuai final artifact.
- [ ] Node/SQLite/WebView/Tauri/runtime masuk compatibility/SBOM sesuai distribusi.
- [ ] Exact model checkpoint dan embedding model approved atau tidak dibundle.
- [ ] Asset/font/fixture/dataset provenance lengkap.
- [ ] Third-party notices dan full license texts lengkap.
- [ ] Blocked/unknown license tidak tersisa tanpa written approval.
- [ ] Counsel menyetujui planned proprietary distribution.
- [ ] Final SBOM/notices/artifact hashes tercatat pada signed release manifest.

Jika satu item belum mempunyai evidence, release status tetap development/pilot-candidate sesuai risk decision; jangan mengubah checkbox berdasarkan niat.

