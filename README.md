# ReguSim NewGen Backend

Backend lokal untuk ReguSim NewGen, sebuah aplikasi decision-support B2G yang membantu analis pemerintah mengeksplorasi respons stakeholder terhadap rancangan kebijakan berdasarkan bukti dan asumsi yang tercatat.

Repository ini merupakan implementasi clean-room yang independen. Source code, prompt, skema, test, dan aset dari codebase AGPL sebelumnya tidak digunakan kembali. Pengembangan aktif dilakukan di branch `dev`; perubahan yang telah melewati release gate dipromosikan ke `main`.

## Status dan batas produk

Core MVP backend telah mengimplementasikan baseline context pack versioned, automatic project binding, document intake PDF/TXT/MD dengan role yang eksplisit, regulatory compiler dengan analyst review, graph change set, policy delta, hybrid retrieval, evidence snapshot, stakeholder model, deterministic discrete-event simulation, Monte Carlo dan sensitivity analysis, RIA, entity chat persisten, audit trail, export, serta backup/restore.

Baseline starter membawa graph template dan evidence passage ber-confidence rendah yang langsung dapat dicari secara lexical sebelum user mengunggah dokumen. Baseline ini **bukan corpus regulasi nasional lengkap**, bukan nasihat hukum, dan tidak boleh diperlakukan sebagai klaim substantif tentang aturan tertentu. Context pack institusi tetap harus dikurasi, diberi provenance, divalidasi domain expert, dan diterbitkan sebagai versi immutable sebelum penggunaan pilot.

ReguSim adalah alat scenario exploration, bukan sistem prediksi perilaku masyarakat, pemberi keputusan hukum, atau pengganti regulatory impact assessment, konsultasi publik, domain expert, dan keputusan manusia. Build atau automated test yang lulus juga belum membuktikan bahwa aplikasi desktop telah ditandatangani, lolos review legal/domain, atau siap dipakai di production.

Snapshot verifikasi 16 Juli 2026 mencatat backend 41 file/174 test, build dan production smoke; frontend 30/30 unit test, production build, demo E2E, serta real baseline-first E2E sampai manifest simulasi. Ini bukti development, bukan packaged-desktop atau domain/pilot sign-off. Detailnya ada di [verification record 16 July](docs/quality/VERIFICATION_2026-07-16.md), [MVP acceptance matrix](docs/quality/MVP_ACCEPTANCE_MATRIX.md), dan [release gate](docs/governance/RELEASE_GATE.md).

## Arsitektur ringkas

```text
React/Tauri
    │ HTTP loopback + session token
    ▼
NestJS + Fastify
    ├── versioned baseline context pack dan project binding
    ├── streaming document intake dan resumable ingestion checkpoint
    ├── context change set, focus regulation, dan reviewed policy delta
    ├── FTS5 + persistent IVF-flat ANN dan evidence snapshot
    ├── composed graph, provenance, stakeholder, obligation, dan assumption model
    ├── deterministic state machine + discrete-event simulation
    ├── Monte Carlo, sensitivity, compact/regenerable trace, dan RIA
    ├── entity chat berbasis evidence/trace
    └── project SQLite, audit, export, diagnostics, dan recovery
```

LLM lokal berada di luar simulation hot loop. Model membantu ekstraksi terstruktur dan penjelasan; state transition, event propagation, sampling, replay, serta aggregation tetap dijalankan oleh engine deterministik dan dapat ditelusuri.

## Flow baseline-first

1. Saat project dibuat, backend langsung mem-pin `pack_id`, versi, dan snapshot hash baseline yang immutable.
2. Graph baseline dan evidence lexical dapat dipakai sebelum ada dokumen project. Semantic ANN baseline dibangun secara lazy ketika model embedding dengan digest terverifikasi tersedia.
3. Dokumen tambahan ber-role `context` hanya menghasilkan graph change set; tidak ada mutasi graph sebelum analyst menyetujui proposal.
4. User cukup mengunggah regulasi baru sebagai `focus_regulation`. Compiler membentuk policy delta eksplisit terhadap baseline terikat.
5. Simulation hanya dapat dibekukan setelah focus regulation siap dan policy delta disetujui. Manifest menyimpan baseline, approved overlay, approved delta, source selection, graph snapshot hash, model, parameter, dan seed.
6. ReguSim mengeksplorasi satu skenario reproducible; keputusan hukum dan kebijakan tetap pada manusia.

Project lama yang belum mempunyai role dokumen tetap dapat dibuka dengan warning kompatibilitas. Flow baru tidak meminta user mengunggah regulasi lama untuk membangun graph dari nol.

## Prasyarat

- Node.js `>=22.13.0`.
- pnpm `11.7.0`, sesuai field `packageManager` di `package.json`.
- Git.
- Folder lokal yang dapat ditulis untuk data runtime.
- Ollama bersifat opsional untuk pengembangan deterministik.
- Frontend/Tauri desktop membutuhkan toolchain tambahan; lihat dokumentasi frontend.

Periksa runtime:

```powershell
node --version
corepack --version
```

### Catatan Corepack di Windows

`corepack enable` dapat menghasilkan `EPERM` bila Node terpasang di `C:\Program Files\nodejs` dan terminal tidak memiliki izin menulis. Tidak perlu mengubah ACL atau kepemilikan folder `Program Files`. Jalankan pnpm langsung melalui Corepack:

```powershell
corepack pnpm@11.7.0 --version
corepack pnpm@11.7.0 install --frozen-lockfile
```

Semua contoh `pnpm <command>` di README ini dapat dijalankan sebagai `corepack pnpm@11.7.0 <command>`. Khusus `pnpm verify`, bila shim `pnpm` belum tersedia, jalankan lima check penyusunnya satu per satu melalui Corepack sebagaimana dicontohkan di bagian verifikasi.

## Instalasi bersih

Dari repository backend yang sudah di-clone:

```powershell
git switch dev
git status --short
pnpm install --frozen-lockfile
```

Gunakan `--frozen-lockfile` agar dependency yang terpasang sama dengan lockfile. Jangan commit `node_modules`, data runtime, token, model weights, export, backup, atau diagnostics.

## Konfigurasi environment

Ya, backend membutuhkan environment variable untuk token lokal. File [`.env.example`](.env.example) hanya berfungsi sebagai referensi dan **tidak dimuat otomatis**. Menyalinnya menjadi `.env` tidak akan mengonfigurasi proses. Set variable melalui PowerShell atau bootstrap Tauri.

Konfigurasi development minimum:

```powershell
$env:NODE_ENV = 'development'
$env:REGUSIM_LOCAL_TOKEN = 'dev-only-ganti-dengan-minimal-16-karakter'
$env:REGUSIM_DATA_DIR = (Join-Path $PWD 'runtime-data')
```

Default berikut sudah aman untuk development lokal dan tidak perlu diatur bila tidak diubah:

| Variable                  | Default/aturan                                              |
| ------------------------- | ----------------------------------------------------------- |
| `REGUSIM_HOST`            | Selalu `127.0.0.1`; binding non-loopback ditolak.           |
| `REGUSIM_PORT`            | `43123`, valid pada rentang `1024..65535`.                  |
| `REGUSIM_DATA_DIR`        | `./runtime-data`.                                           |
| `REGUSIM_ALLOWED_ORIGINS` | Exact origin Vite dan Tauri lokal; wildcard tidak diterima. |
| `REGUSIM_MAX_FILE_BYTES`  | 50 MiB, dapat dikonfigurasi hingga 250 MiB.                 |
| `REGUSIM_OLLAMA_URL`      | `http://127.0.0.1:11434`; URL non-loopback ditolak.         |

`REGUSIM_LOCAL_TOKEN` minimal 16 karakter dan hanya untuk browser development/test. Production memakai `REGUSIM_SESSION_TOKEN` acak minimal 32 karakter yang disuntikkan secara ephemeral oleh bootstrap Tauri; token ini bukan akun, login, atau RBAC.

## Menjalankan development server

Set environment minimum di terminal yang sama, lalu jalankan:

```powershell
pnpm dev
```

API tersedia di `http://127.0.0.1:43123`. Watch mode akan memuat ulang backend ketika source berubah. Hentikan proses dengan `Ctrl+C` dan tunggu shutdown selesai sebelum memindahkan atau menyalin database SQLite.

## Mengaktifkan Ollama (opsional)

Tanpa Ollama, runtime sengaja melaporkan status `degraded`. Flow deterministik masih dapat dikembangkan, tetapi semantic retrieval dan live-model extraction/explanation tidak boleh diklaim siap release.

Jalankan Ollama, lalu lihat exact tag dan digest lokal:

```powershell
$models = (Invoke-RestMethod 'http://127.0.0.1:11434/api/tags').models
$models | Select-Object name, digest
```

Pilih model yang memang telah tersedia dan isi tag serta digest yang cocok:

```powershell
$env:REGUSIM_OLLAMA_URL = 'http://127.0.0.1:11434'

$env:REGUSIM_OLLAMA_MODEL = '<exact-generation-model-tag>'
$env:REGUSIM_OLLAMA_MODEL_DIGEST = '<64-character-sha256-digest>'

$env:REGUSIM_OLLAMA_EMBEDDING_MODEL = '<exact-embedding-model-tag>'
$env:REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST = '<64-character-sha256-digest>'
```

Digest mismatch gagal secara tertutup. Model release harus terdaftar dan disetujui di [model registry](docs/governance/MODEL_REGISTRY.yml); ketersediaan model di laptop developer saja bukan bukti kualitas atau izin distribusi.

## Smoke test API

Endpoint `/health` dan `/api-contract` bersifat publik. Endpoint lain membutuhkan header `x-regusim-token`.

```powershell
Invoke-RestMethod 'http://127.0.0.1:43123/health'

$headers = @{
  'x-regusim-token' = $env:REGUSIM_LOCAL_TOKEN
}

Invoke-RestMethod `
  -Uri 'http://127.0.0.1:43123/runtime' `
  -Headers $headers
```

Respons runtime harus menyatakan `loopbackOnly=true`, `tokenRequired=true`, dan `telemetryEnabled=false`. Status `degraded` normal bila model generation atau embedding belum dikonfigurasi.

## Build dan mode production

Build dan jalankan hasil kompilasi dalam mode konfigurasi saat ini:

```powershell
pnpm build
pnpm start
```

Untuk smoke manual production, gunakan token sementara minimal 32 karakter:

```powershell
$env:NODE_ENV = 'production'
$env:REGUSIM_SESSION_TOKEN = 'ganti-dengan-token-acak-minimal-32-karakter'
pnpm build
pnpm start:prod
```

Pada aplikasi desktop sebenarnya, token production harus dibuat oleh Tauri untuk setiap startup dan tidak disimpan di source code, `.env`, log, screenshot, atau artifact. Menjalankan perintah di atas belum menghasilkan sidecar atau installer desktop.

## Test dan verifikasi

Jalankan seluruh quality gate backend:

```powershell
pnpm verify
```

`verify` menjalankan lint, typecheck, seluruh Vitest termasuk API E2E, build, dan production startup smoke. Coverage merupakan perintah terpisah:

```powershell
pnpm test:coverage
```

Jika `corepack enable` gagal dan perintah `pnpm` belum tersedia, jalankan check satu per satu tanpa Administrator:

```powershell
corepack pnpm@11.7.0 lint
corepack pnpm@11.7.0 typecheck
corepack pnpm@11.7.0 test
corepack pnpm@11.7.0 build
corepack pnpm@11.7.0 smoke:start
```

Pengujian gold set tersedia melalui `pnpm evaluate:gold-set`; protokol dan cara membaca hasilnya ada di [Gold Set Evaluation](docs/quality/GOLD_SET_EVALUATION.md).

## Menjalankan bersama frontend

Dalam workspace lokal ini, repository pasangan berada di `../frontend`. Setelah remote GitHub dibuat, tambahkan URL repository frontend organisasi pada bagian ini. Jalankan backend dan frontend pada dua terminal berbeda. Nilai berikut harus cocok:

```text
backend  REGUSIM_LOCAL_TOKEN
frontend VITE_LOCAL_API_TOKEN
```

Default origin frontend adalah `http://127.0.0.1:1420`. Jika port atau origin diubah, perbarui konfigurasi kedua repository secara konsisten tanpa memakai wildcard CORS.

## Data dan keamanan lokal

- Backend hanya bind ke loopback `127.0.0.1`.
- Registry context pack, project, evidence, vector index, simulation, transcript, report, chat, dan audit disimpan secara lokal di bawah `REGUSIM_DATA_DIR`.
- Persistence memakai SQLite dengan integrity, migration, backup, serta process lock; jangan membuka data directory yang sama dari dua instance backend.
- Embedding disimpan sebagai Float32 BLOB pada index SQLite persistent yang dipisahkan berdasarkan namespace context-pack/project, digest model, dan dimensi. Query normal tidak memindai array embedding JSON lama.
- Multipart upload ditulis secara streaming ke staging, di-hash saat masuk, lalu dipindahkan secara atomik ke immutable source. Import passage/FTS dapat dilanjutkan dari checkpoint setelah restart.
- Semua run menyimpan summary aggregate-ready; full trace dipertahankan untuk deterministic sample, outlier, atau debug dan run lain diregenerasi hanya setelah snapshot/manifest hash terverifikasi.
- Telemetry dinonaktifkan. Ollama juga dibatasi ke URL HTTP loopback.
- Export, backup, dan diagnostics dapat berisi data sensitif; ikuti kebijakan retention, consent, redaction, dan akses institusi.
- Jangan commit isi `runtime-data/` atau membagikan token development sebagai credential production.

Lihat [Security & Privacy](docs/ops/SECURITY_PRIVACY.md) dan [Backup & Restore](docs/ops/BACKUP_RESTORE.md) sebelum memakai dokumen nonpublik.

## Dokumentasi penting

- [Local development](docs/ops/LOCAL_DEVELOPMENT.md) — konfigurasi lengkap dan troubleshooting.
- [MVP scope](docs/product/MVP_SCOPE.md) — fitur tetap, batas produk, dan backlog.
- [API contract](contracts/api-contract.v1.json) — kontrak wire frontend–backend.
- [Official-source import guide](docs/context/IMPORT_GUIDE.md) — menyiapkan dokumen sumber resmi.
- [ChatGPT official-source prompt](docs/context/CHATGPT_OFFICIAL_SOURCE_COLLECTION_PROMPT.md) — prompt pengumpulan context tanpa melewati pembatas situs.
- [Release runbook](docs/release/RELEASE_RUNBOOK.md) — prosedur release lintas repository.
- [Supply chain](docs/release/SUPPLY_CHAIN.md) — dependency, model, license, notice, dan SBOM.
- [Verification record](docs/quality/VERIFICATION_2026-07-14.md) — hasil check dan batas klaim terakhir.

## Gate release yang masih terbuka

Sebelum menyebut aplikasi production-ready, setidaknya masih diperlukan:

- executable backend sidecar dan packaged/signed Tauri installer pada clean Windows reference device;
- real-browser dan packaged-desktop E2E;
- approved model checkpoint, model-quality evaluation, dan license review;
- offline/no-egress observation serta hardening isolasi parser dokumen;
- public-fixture PDF/TXT/MD release evidence;
- review legal, security/privacy, domain expert, usability, dan pilot oleh pihak yang berwenang.

Daftar otoritatif dan evidence yang diperlukan selalu mengikuti [release gate](docs/governance/RELEASE_GATE.md), bukan ringkasan README ini.

## Lisensi

Repository saat ini bertanda `UNLICENSED`. Tidak ada izin publik untuk menggunakan, menyalin, atau mendistribusikannya sampai organisasi menetapkan lisensi dan menyelesaikan review dependency, model, data, serta strategi distribusi.
