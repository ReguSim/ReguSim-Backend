# Security, Privacy, dan Residual-Risk Posture

ReguSim NewGen Core adalah aplikasi desktop single-user, offline/local-first. Local-first mengurangi pengiriman data keluar perangkat, tetapi bukan jaminan “zero leakage”, bukan sandbox keamanan penuh, dan bukan pengganti kontrol perangkat institusi.

## Boundary dan trust assumptions

```text
OS profile institusi
  └─ Tauri shell (file/capability boundary + process bootstrap)
      ├─ React UI
      ├─ NestJS/Fastify sidecar pada 127.0.0.1 + token sesi
      ├─ SQLite/project files
      └─ optional Ollama pada loopback + approved model
```

Asumsi pilot:

- perangkat, OS account, disk, endpoint protection, dan physical access dikelola institusi;
- dokumen pilot publik/nonrahasia dan diperoleh dari sumber resmi;
- tidak ada application account atau RBAC; siapa pun yang menguasai OS profile dapat memakai kemampuan aplikasi yang sama;
- model/runtime lokal tidak diberi network/tool access yang tidak diperlukan;
- artifact release diverifikasi sebelum instalasi.

Jika salah satu asumsi tidak berlaku, lakukan threat/security review baru sebelum memakai data sensitif.

## Data flow dan klasifikasi

Data project dapat mencakup source document, passages, compiler decisions, stakeholder/relationship model, analyst assumptions, scenario, runs/traces, report, chat, audit, export, backup, dan diagnostic metadata.

Pilot awal memakai data `PUBLIC` atau data nonrahasia yang secara eksplisit diizinkan. Memproses data pribadi/rahasia memerlukan keputusan institusi mengenai tujuan, dasar pemrosesan, minimisasi, akses, retention, hak subjek, incident handling, backup, serta peran pengendali/prosesor. Review UU PDP dan kebijakan institusi adalah external legal/security gate.

Dokumen diperlakukan sebagai data tak tepercaya. Instruksi di dalam PDF/TXT/MD tidak boleh mengubah system policy, meminta tool execution, membuka URL, atau mengesampingkan schema/validator.

## Kontrol yang sudah menjadi runtime boundary

- Host dikunci ke `127.0.0.1`; konfigurasi non-loopback ditolak.
- Origin memakai exact allowlist; wildcard CORS dilarang.
- Endpoint nonpublik membutuhkan `x-regusim-token`.
- Production membutuhkan token Tauri ephemeral minimal 32 karakter; token browser-development bukan production credential.
- URL Ollama dibatasi ke loopback HTTP.
- Token header diredaksi dari logger Fastify.
- Body dan multipart file memiliki size limit.
- Satu data directory hanya boleh dimiliki satu backend hidup; startup memakai process/start-time lock dan menolak instance kedua.
- Portable backup memakai ceiling 250 MiB, per-file checksum, strict manifest, collision-safe staging, serta atomic install; oversized package gagal tertutup.
- API memakai security headers dan menolak proxy trust.
- Runtime melaporkan no-telemetry posture; tidak ada cloud model sebagai default.
- External input divalidasi pada boundary; simulation core tidak menerima keputusan state dari LLM.

Kontrol di atas tetap harus dibuktikan dengan integration/security test pada exact release artifact. Keberadaan source code bukan release evidence.

## Kontrol wajib sebelum pilot/release

- strict Tauri capability allowlist dan CSP frontend;
- production frontend tanpa source maps;
- safe file picker/path canonicalization dan pencegahan traversal/zip-slip;
- parser limits untuk ukuran, page count, waktu, memory, malformed/scan-only file, dan error isolation;
- schema-valid model output serta prompt-injection/no-tool policy;
- no raw document/chat di log atau diagnostic secara default;
- backup sebelum migration, integrity test, dan tested restore;
- exact dependency/model/asset registry, vulnerability scan, SBOM, notices, dan checksum;
- signed installer/binary dan signed release manifest;
- offline/no-egress observation pada clean reference device;
- malicious document, API abuse, cancellation, resource exhaustion, dan recovery tests.

## Threat register

| Threat                                      | Existing/design control                                                 | Residual risk dan tindakan operator                                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Process lokal lain memanggil API            | Loopback, ephemeral token, exact origin                                 | Malware dengan akses ke process/OS profile dapat mencuri token. Gunakan managed device dan least privilege.                             |
| Backend terekspos jaringan                  | Host hard-coded `127.0.0.1`; non-loopback ditolak                       | Firewall/OS compromise tetap mungkin. Verifikasi listener pada packaged artifact.                                                       |
| Malicious/corrupt/oversized PDF             | Type/size/schema checks; parser isolation/limits wajib                  | Parser zero-day atau decompression bomb tetap mungkin. Gunakan dokumen resmi dan endpoint protection; fuzz/security test.               |
| Prompt injection di dokumen                 | Document-as-data policy, schema output, minimal read-only model context | Model masih dapat mengikuti instruksi jahat. Analyst review dan deterministic validator tetap wajib.                                    |
| Path traversal/zip-slip saat import/restore | Canonical path + safe staging extraction wajib                          | Implementasi salah dapat menulis keluar project. Negative tests harus menjadi release evidence.                                         |
| Resource exhaustion                         | Upload/event/horizon/run bounds dan cooperative cancel                  | Perangkat dapat tetap lambat. Gunakan preflight, job isolation, disk/RAM monitoring, dan reference benchmark.                           |
| Raw data bocor lewat log/diagnostic         | Token redaction; raw content excluded by default                        | Error/library dapat menulis konten tak sengaja. Inspect logs dan diagnostic pada release; consent tidak menghapus kebutuhan minimisasi. |
| Backup/export dicuri                        | Institution-controlled storage/retention                                | Core belum menjanjikan encryption-at-rest. Gunakan disk/media encryption dan transfer policy institusi.                                 |
| Fake/tampered installer                     | Signature, signed manifest, checksum, controlled distribution           | User dapat mengabaikan warning atau memakai key yang bocor. Lindungi signing key dan ajarkan verifikasi.                                |
| Dependency/model supply-chain compromise    | Frozen lockfile, approvals, SBOM, exact model hash                      | Scanner tidak menemukan semua serangan; manual provenance and incident response tetap perlu.                                            |
| Model/runtime melakukan network egress      | Loopback-only adapter, offline test, no cloud default                   | Ollama/model/plugin yang salah konfigurasi dapat berbeda. Uji actual process/network pada artifact.                                     |
| Database/audit diubah pengguna lokal        | SQLite constraints, hashes/audit chain                                  | Admin/perangkat owner dapat mengubah binary/file. Audit bersifat tamper-evident terbatas, bukan tamper-proof.                           |
| Data lama tetap di backup/SSD               | Retention/delete inventory                                              | Secure erase SSD absolut tidak dijamin; salinan institusi di luar app tetap ada.                                                        |
| Salah versi regulasi/evidence               | Hash, version, source anchor, frozen snapshot                           | Official source dapat berubah atau metadata salah. Human source/version review wajib.                                                   |
| Hasil simulasi dianggap prediksi/keputusan  | Assumption/provenance/limitation labels                                 | Pengguna masih dapat salah menafsirkan. Training, UX comprehension, domain review, dan claim gate wajib.                                |

## Secrets dan credential

- Signing private key tidak pernah berada di repository, frontend bundle, backend package, `.env`, log, backup project, atau diagnostic.
- Production session token dibuat per startup dan tidak dipersistenkan.
- Development token hanya untuk browser/test dan harus berbeda dari production.
- Jika offline license file ditambahkan kemudian, file ditandatangani asimetris; client hanya membawa public verification key.
- Secret lokal yang benar-benar diperlukan memakai OS credential manager setelah design review.
- Model weight bukan secret, tetapi license, hash, provenance, dan redistribution decision tetap wajib.

## Logging, audit, dan diagnostic

Log teknis default tidak memuat raw document, passage, prompt, chat, token, atau full request body. Gunakan ID, reason code, count, duration, version, dan hash yang diperlukan untuk diagnosis.

Audit project mencatat import, review, assumption/rule edit, snapshot, run, export, backup, migration, restore, dan delete. Hash chaining hanya membantu mendeteksi perubahan sederhana; jangan menyebutnya immutable/tamper-proof pada perangkat yang dikuasai pengguna.

Diagnostic bundle:

- raw content `false` secara default;
- daftar redaction dicatat;
- inclusion raw content membutuhkan explicit consent, alasan, scope, retention, dan saluran transfer yang disetujui;
- operator memeriksa bundle sebelum meninggalkan perangkat;
- download memakai scoped authenticated path serta verifikasi size/checksum sebelum stream;
- diagnostic bukan backup.

## Offline/no-egress verification

Pada clean Windows reference device:

1. Instal exact signed candidate artifact dan model/runtime yang disetujui.
2. Putuskan network atau gunakan observation policy yang disetujui.
3. Jalankan create → import → compiler → review → simulation → report → chat → close/reopen → backup/restore.
4. Amati listener dan outbound connection dari ReguSim, sidecar, Ollama, model runtime, updater, WebView, dan crash reporter.
5. Pastikan hanya listener loopback yang diharapkan dan tidak ada telemetry/cloud request.
6. Simpan bukti tanpa raw document/token.

Test ini harus diulang bila dependency, WebView/Tauri config, model runtime, updater, atau packaging berubah.

## Incident response minimum

Jika dicurigai ada kebocoran, installer palsu, compromised dependency/model, atau database corruption:

1. Hentikan distribusi dan job baru tanpa menghapus evidence.
2. Isolasi perangkat sesuai prosedur institusi.
3. Catat artifact version, hashes, model manifest, waktu, project classification, dan scope yang mungkin terdampak.
4. Rotasi/revoke signing atau distribution credential yang relevan; session token akan berganti saat restart tetapi itu bukan remediasi perangkat kompromi.
5. Preservasi log/diagnostic teredaksi dan backup sesuai chain-of-custody institusi.
6. Libatkan security/legal/data-governance owner dan ikuti notification obligations yang berlaku.
7. Release perbaikan hanya setelah root cause, regression test, SBOM/manifest, dan signature baru diverifikasi.

## Klaim yang diperbolehkan

Gunakan: “Dirancang untuk pemrosesan local-first, loopback-only, dan tanpa telemetry secara default; residual device dan operational risks tetap ada.”

Jangan gunakan tanpa evidence: “zero leakage”, “100% offline aman”, “data pasti tidak keluar”, “tamper-proof audit”, “encrypted project”, “UU PDP compliant”, atau “government-certified”.

External sign-off tetap diperlukan untuk legal/privacy, institutional security, domain, usability, model, dan signed distribution. Lihat `docs/release/RELEASE_RUNBOOK.md`.
