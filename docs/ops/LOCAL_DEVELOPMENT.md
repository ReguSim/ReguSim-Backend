# Runbook Pengembangan Backend Lokal

Dokumen ini menjelaskan cara menjalankan local API ReguSim NewGen untuk pengembangan. Ini bukan panduan distribusi production. Backend hanya boleh membuka listener pada `127.0.0.1`.

## Status dan batasan

- Mode tanpa model lokal tetap dapat dipakai untuk pengembangan deterministik, tetapi status runtime akan `degraded`.
- Live-AI E2E hanya sah setelah exact model checkpoint tercatat dan disetujui di `docs/governance/MODEL_REGISTRY.yml`.
- `.env.example` adalah daftar konfigurasi, bukan file yang otomatis dimuat backend. Set environment variable melalui shell atau bootstrap Tauri.
- Token lokal melindungi API loopback dari panggilan tanpa token. Token bukan akun, login, RBAC, atau pengganti kontrol akses sistem operasi.

## Prasyarat backend

- Windows 10/11 64-bit untuk reference pilot; pengembangan backend dapat dilakukan pada platform Node yang didukung.
- Node.js `>=22.13.0`; gunakan versi yang sama dengan release manifest untuk hasil release yang dapat direproduksi.
- pnpm `11.7.0` sesuai field `packageManager` repository; engine floor tetap `>=10`, tetapi verification candidate memakai versi yang dipin.
- Git.
- Ruang tulis untuk `REGUSIM_DATA_DIR`.
- Ollama bersifat opsional untuk deterministic-development flow. Model live harus melalui model gate.

Full desktop build juga membutuhkan toolchain frontend/Tauri: Rust stable, Microsoft C++ Build Tools/MSVC, Windows SDK, dan WebView2. Ketiadaan toolchain tersebut tidak menghalangi unit test backend, tetapi menghalangi klaim bahwa packaged desktop telah diverifikasi.

## Instalasi bersih

Dari repository backend:

```powershell
git switch dev
git status --short
pnpm install --frozen-lockfile
pnpm verify
```

Jangan memakai `--no-frozen-lockfile` untuk verifikasi release. Jika dependency memang berubah, lakukan sebagai perubahan terpisah, review lockfile, dan perbarui dependency register.

## Konfigurasi shell pengembangan

Gunakan token development yang tidak dipakai di production:

```powershell
$env:NODE_ENV = 'development'
$env:REGUSIM_LOCAL_TOKEN = 'dev-only-ganti-dengan-minimal-16-karakter'
$env:REGUSIM_HOST = '127.0.0.1'
$env:REGUSIM_PORT = '43123'
$env:REGUSIM_DATA_DIR = (Join-Path $PWD 'runtime-data')
$env:REGUSIM_ALLOWED_ORIGINS = 'http://127.0.0.1:1420,http://localhost:1420,http://tauri.localhost,tauri://localhost'
$env:REGUSIM_MAX_FILE_BYTES = '52428800'
$env:REGUSIM_OLLAMA_URL = 'http://127.0.0.1:11434'
$env:REGUSIM_OLLAMA_MODEL = ''
$env:REGUSIM_OLLAMA_MODEL_DIGEST = ''
$env:REGUSIM_OLLAMA_EMBEDDING_MODEL = ''
$env:REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST = ''
```

Jangan menaruh token production di `.env`, source code, screenshot, terminal transcript, atau command yang disimpan sebagai artifact. Production wajib menerima `REGUSIM_SESSION_TOKEN` acak minimal 32 karakter dari bootstrap Tauri pada setiap startup.

## Menjalankan API

Watch mode:

```powershell
pnpm dev
```

Build lalu jalankan hasil build:

```powershell
pnpm build
pnpm start
```

Production-mode smoke test hanya untuk memeriksa konfigurasi. Gunakan token sementara yang dibuat untuk proses tersebut, bukan token statis yang akan didistribusikan:

```powershell
$env:NODE_ENV = 'production'
$env:REGUSIM_SESSION_TOKEN = '<token-acak-minimal-32-karakter>'
pnpm start:prod
```

Proses harus gagal tertutup jika host bukan loopback, port tidak valid, URL Ollama bukan loopback HTTP, atau token tidak memenuhi aturan mode.

## Smoke test API

`/health` dan `/api-contract` bersifat publik agar shell dapat melakukan bootstrap. Endpoint lain membutuhkan header `x-regusim-token`.

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:43123/health'

$headers = @{ 'x-regusim-token' = $env:REGUSIM_LOCAL_TOKEN }
Invoke-RestMethod -Uri 'http://127.0.0.1:43123/runtime' -Headers $headers
```

Periksa hasil berikut:

- `apiContractVersion` cocok dengan snapshot kontrak frontend;
- `security.loopbackOnly=true`, `tokenRequired=true`, dan `telemetryEnabled=false`;
- database melaporkan versi SQLite;
- `models.generation` dan `models.embedding` diperiksa terpisah;
- setiap model hanya `ready` setelah nama/tag dan digest SHA-256 valid ditemukan pada `/api/tags`;
- digest yang berbeda dari pin konfigurasi membuat komponen `degraded`, tanpa memakai `created_at` generasi sebagai versi model.

Jangan mencetak object header atau token saat menyimpan bukti smoke test.

## Environment variables

| Variable                                | Mode/default                   | Aturan operasional                                                                                                              |
| --------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                              | `development` bila kosong      | Nilai yang dikenali: `development`, `test`, `production`.                                                                       |
| `REGUSIM_SESSION_TOKEN`                 | wajib di production            | Acak, minimal 32 karakter, ephemeral, disuntikkan Tauri, tidak ditulis ke disk/log.                                             |
| `REGUSIM_LOCAL_TOKEN`                   | wajib di development           | Minimal 16 karakter; hanya browser development/test, tidak boleh dikirim sebagai credential production.                         |
| `REGUSIM_HOST`                          | `127.0.0.1`                    | Nilai lain ditolak.                                                                                                             |
| `REGUSIM_PORT`                          | `43123`                        | Integer `1024..65535`; release desktop dapat memilih port melalui bootstrap.                                                    |
| `REGUSIM_DATA_DIR`                      | `./runtime-data`               | Gunakan path lokal yang hak akses dan retention-nya dikontrol institusi.                                                        |
| `REGUSIM_ALLOWED_ORIGINS`               | origin Vite/Tauri yang dikenal | Daftar exact origin dipisah koma; wildcard dilarang.                                                                            |
| `REGUSIM_MAX_FILE_BYTES`                | 50 MiB                         | Integer `1..250 MiB`; batas lain seperti page/time tetap wajib diuji pada parser.                                               |
| `REGUSIM_OLLAMA_URL`                    | `http://127.0.0.1:11434`       | Harus HTTP loopback; cloud endpoint tidak diterima sebagai default.                                                             |
| `REGUSIM_OLLAMA_MODEL`                  | kosong                         | Exact generation model/tag; kosong berarti deterministic fallback/degraded runtime.                                             |
| `REGUSIM_OLLAMA_MODEL_DIGEST`           | kosong                         | SHA-256 dari `/api/tags`; opsional untuk dev, wajib dipin pada release approved. Mismatch gagal tertutup.                       |
| `REGUSIM_OLLAMA_EMBEDDING_MODEL`        | kosong                         | Exact embedding model/tag; kosong menonaktifkan semantic retrieval dan tidak membuat manifest semu.                             |
| `REGUSIM_OLLAMA_EMBEDDING_MODEL_DIGEST` | kosong                         | SHA-256 embedding dari `/api/tags`; opsional untuk dev, wajib dipin pada release approved. Mismatch menggagalkan semantic path. |

## Perintah kualitas

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm build
pnpm verify
```

`pnpm verify` menjalankan lint, typecheck, seluruh Vitest (termasuk API E2E), build, dan production startup smoke. `pnpm test:coverage` tetap perintah terpisah. Automated repository checks bukan pengganti packaged security/offline test, live-model evaluation, atau human/external gate.

## Menutup proses dan membersihkan data development

Hentikan API dengan `Ctrl+C` dan tunggu shutdown selesai sebelum memindahkan database. Jangan menyalin file SQLite saat writer aktif karena database dapat memakai WAL.

`runtime-data/`, model weights, exports, backups, diagnostics, database, dan log sudah diabaikan Git. Verifikasi tetap dengan `git status --short` sebelum commit. Jangan menghapus project pengguna atau backup institusi hanya untuk membersihkan test data.

## Troubleshooting ringkas

| Gejala                                | Pemeriksaan                                                                                                                                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup menolak token                 | Pastikan token dev minimal 16 karakter atau token production minimal 32 karakter sesuai mode.                                                                                                                             |
| Startup menolak host/Ollama           | Gunakan loopback persis; backend sengaja menolak bind/URL nonlokal.                                                                                                                                                       |
| Port sudah dipakai                    | Pilih port loopback lain dan sinkronkan bootstrap/frontend. Jangan beralih ke `0.0.0.0`.                                                                                                                                  |
| Data directory terkunci               | Pastikan tidak ada instance backend hidup yang memakai `REGUSIM_DATA_DIR` sama. Lock stale hanya direklamasi setelah identitas proses/start-time dinilai tidak aktif; jangan menghapus lock instance hidup secara manual. |
| Runtime `degraded`                    | Ini normal tanpa model yang disetujui. Periksa Ollama, exact model, dan model registry sebelum menyebut live AI.                                                                                                          |
| Origin ditolak                        | Tambahkan exact development origin secara sadar; jangan memakai wildcard.                                                                                                                                                 |
| FTS5 tidak tersedia                   | Catat runtime Node/SQLite dan hentikan lexical indexing; jangan diam-diam menurunkan kualitas retrieval.                                                                                                                  |
| Test/build lulus tetapi desktop gagal | Backend build tidak membuktikan Tauri sidecar packaging. Jalankan release gate pada clean Windows reference device.                                                                                                       |

## Referensi

- Kontrak wire: `contracts/api-contract.v1.json`
- Scope: `docs/product/MVP_SCOPE.md`
- Recovery: `docs/ops/BACKUP_RESTORE.md`
- Security/privacy: `docs/ops/SECURITY_PRIVACY.md`
- Release: `docs/release/RELEASE_RUNBOOK.md`
