# Runbook Backup, Restore, Migration, dan Retention

Backup ReguSim adalah artifact pemulihan project tervalidasi. Format v1 menghasilkan satu file portable `.regusim-backup` untuk disimpan di luar project, sekaligus mempertahankan snapshot lokal untuk restore cepat. Ia berbeda dari export laporan dan diagnostic bundle.

| Artifact          | Tujuan                                              | Isi yang diharapkan                                                      | Bukan untuk                                                 |
| ----------------- | --------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Backup project    | Restore lokal atau disaster recovery melalui import | Database, manifest, dan seluruh immutable source document pada format v1 | Membaca laporan di luar aplikasi                            |
| Export            | Berbagi hasil analisis                              | Markdown/PDF dan checksum                                                | Memulihkan state, chat, atau audit lengkap                  |
| Diagnostic bundle | Dukungan teknis                                     | Status runtime, versi, error yang telah diredaksi                        | Menjadi backup data atau membawa raw document tanpa consent |

## Prinsip keselamatan

- Gunakan alur backup/restore aplikasi atau API dengan contract version yang cocok. Jangan menjadikan salin-tempel folder sebagai prosedur normal.
- Jangan menyalin `project.sqlite` ketika backend atau job masih menulis. SQLite dapat memakai WAL, sehingga menyalin file utama saja dapat menghasilkan salinan tidak konsisten.
- Verifikasi checksum, schema version, application/API contract compatibility, ukuran, dan kebijakan inclusion source document sebelum menyebut backup berhasil.
- Simpan backup di lokasi yang dikontrol institusi. Local-first tidak otomatis mengenkripsi removable media, network share, cloud sync, atau backup OS.
- Restore tidak boleh menimpa project aktif secara diam-diam. UI harus meminta keputusan eksplisit bila ada konflik identitas/nama.
- Backup sebelum migration wajib; backup setelah migration tidak menggantikan salinan pre-migration.

## Struktur data yang dicakup

Source of truth pilot adalah satu SQLite database per project, bersama source documents dan artifact project di bawah data directory. Manifest format v1 yang diimplementasikan mencatat:

- backup ID dan project ID;
- waktu pembuatan dalam UTC;
- schema version;
- checksum database dan setiap file yang disertakan;
- `includesSourceDocuments=true`;
- nama dan ukuran database/source files;
- format/backup version;

Response API menambahkan nama file portable, content type, `downloadPath`, checksum dan ukuran seluruh package, schema version, serta waktu pembuatan. Application/API version, compatibility range, hasil integrity check, dan rollback status tetap wajib dicatat pada release/evidence manifest; jangan mengklaim field tersebut tertanam di manifest backup v1 bila belum ada.

Seluruh SQLite project ikut dalam package, sehingga state compiler, stakeholder, scenario, run/trace, structured report, chat, dan audit dapat dipulihkan bersama source documents. File turunan di folder `exports`, `diagnostics`, dan backup lain tidak ikut dalam format v1; setelah disaster import, buat ulang Markdown/PDF atau diagnostic yang diperlukan. Jangan menyebut file turunan tersebut terpulihkan hanya karena metadata lama pernah ada di database.

## Membuat backup terverifikasi

1. Pastikan project dapat dibuka dan tidak mempunyai import, compiler, simulation, export, atau migration job yang masih menulis.
2. Catat project ID, app version, API contract version, schema version, dan data classification.
3. Pilih **Project → Backup** pada desktop. Endpoint kontrak lokal yang sesuai adalah `POST /projects/:projectId/backup`; gunakan UI/typed client agar token dan schema request tetap benar.
4. Kirim `{ "includeSourceDocuments": true }`. Format v1 selalu memasukkan source documents; opsi mengecualikannya belum tersedia.
5. Backend harus membuat SQLite-consistent snapshot/checkpoint, bukan sekadar menyalin file database yang aktif.
6. Backend menjalankan integrity check dan hanya mengembalikan sukses setelah artifact serta manifest selesai ditulis.
7. Simpan `filename`, `downloadPath`, `sha256`, `sizeBytes`, `schemaVersion`, `includesSourceDocuments`, dan `createdAt` dari response/audit entry.
8. Unduh bytes melalui authenticated `GET downloadPath`. Jangan menganggap folder snapshot internal sebagai file portable.
9. Pindahkan artifact hanya ke media/lokasi yang diizinkan, lalu hitung ulang checksum.

Contoh verifikasi checksum di Windows:

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath 'D:\ReguSimBackups\nama-backup.regusim-backup'
```

Nilai harus sama dengan manifest/response. Checksum membuktikan integritas byte, bukan kerahasiaan, keaslian penerbit, atau ketiadaan malware.

## Restore lokal dan disaster recovery

Backup belum terbukti berguna hanya karena file ada. Pada perangkat/lokasi test yang disetujui:

### Restore lokal ke project yang masih ada

Gunakan `POST /projects/:projectId/restore` dengan `{ "backupId": "..." }`. Backend menolak job aktif, membuat rollback backup terlebih dahulu, memindahkan state lama ke staging, memverifikasi SQLite/source documents, dan memulihkan state lama bila commit gagal. Flow ini memakai snapshot lokal; ia bukan import file dari media eksternal.

### Import package setelah project hilang

Gunakan authenticated multipart `POST /backups/import` dengan tepat satu file pada field `backup`. Header `x-content-sha256` bersifat opsional tetapi direkomendasikan. Implementasi memvalidasi magic bytes, manifest strict, schema version, ukuran/checksum database dan setiap source document, trailing bytes, SQLite integrity/foreign key, identitas project, serta path/filename. Project yang ID-nya masih ada tidak pernah ditimpa; operator harus menyelesaikan konflik secara eksplisit. Import ditulis ke sibling staging directory dan baru dipasang melalui atomic rename setelah seluruh pemeriksaan lulus.

Format portable Core saat ini dibatasi 250 MiB untuk mencegah buffering tak terbatas. Backup creation dan import memakai ceiling yang sama dan gagal tertutup dengan code `BACKUP_TOO_LARGE`; tidak ada artifact sukses yang diterbitkan bila package melewati batas. Streaming package yang lebih besar memerlukan desain dan benchmark terpisah.

### Checklist uji berkala

1. Catat checksum artifact tanpa mengekstraknya secara manual.
2. Pastikan versi aplikasi mendukung backup/schema tersebut.
3. Buat backup project tujuan bila restore berpotensi memengaruhi data yang sudah ada.
4. Untuk disaster recovery, hapus hanya project test setelah bytes portable dan checksum telah disimpan; lalu pilih file tersebut melalui UI import atau endpoint multipart.
5. Aplikasi memverifikasi format, path, checksum, manifest, schema compatibility, dan batas ukuran sebelum menulis.
6. Restore/import dilakukan ke staging/temporary location, migration dijalankan hanya jika didukung, lalu integrity check dan smoke test dijalankan.
7. Aplikasi melakukan commit/rename atomik hanya setelah semua pemeriksaan lulus.
8. Buka project hasil restore dan verifikasi:
   - metadata dan document hashes;
   - beberapa source anchor ke halaman/pasal/paragraf yang benar;
   - compiler decisions, stakeholder, obligation, relationship, assumption, dan frozen snapshot;
   - scenario/run manifest, aggregate, trace, report, dan chat history;
   - audit entry restore dan migration;
   - export baru mempunyai isi yang konsisten.
9. Catat hasil sebagai evidence recovery test. Hapus salinan test mengikuti retention policy.

Restore yang hanya membuat UI terbuka tetapi kehilangan evidence, chat, manifest, atau audit belum lulus.

## Migration

Urutan migration release:

1. Preflight app/schema compatibility, port, permission, dan ruang disk.
2. Buat dan verifikasi backup pre-migration.
3. Verifikasi signature/checksum artifact aplikasi.
4. Hentikan job penulis dan buka database dengan exclusive migration coordination.
5. Jalankan migration versioned dalam transaksi bila memungkinkan.
6. Jalankan foreign-key check, integrity check, schema version check, dan smoke test.
7. Commit migration serta audit entry hanya bila sehat.
8. Jika gagal, tutup database dan restore salinan pre-migration; jangan terus membuka database setengah termigrasi.

Setiap release harus memilih satu status:

- `rollback_supported`: binary lama dapat membuka schema baru secara aman;
- `backup_restore_only`: rollback memerlukan restore backup pre-migration;
- `forward_fix_only`: rollback tidak aman; hanya boleh dipakai dengan persetujuan risiko tertulis.

Destructive migration tidak boleh diberi label `rollback_supported` tanpa test dua arah.

## Pemulihan kegagalan

### Backup gagal

- Jangan menerbitkan artifact parsial sebagai sukses.
- Pertahankan project asal tanpa perubahan.
- Bersihkan temporary artifact yang tidak tervalidasi.
- Catat reason code yang tidak mengandung raw document/token.

### Restore gagal sebelum commit

- Hapus staging copy setelah evidence diagnostik yang aman dicatat.
- Project tujuan/asli harus tetap tidak berubah.
- Jangan mencoba membuka database staging dengan versi aplikasi lain secara acak.

### Restore gagal setelah migration/commit

- Hentikan writer.
- Catat app/schema/backup version dan integrity result.
- Gunakan backup pre-migration sesuai rollback status release.
- Buat diagnostic bundle dengan raw content disabled kecuali consent dan prosedur institusi mengizinkan.

### Emergency manual preservation

Jika aplikasi tidak dapat berjalan, hentikan seluruh proses ReguSim/Ollama yang terkait dan preservasi seluruh folder project sebagai evidence operasional. Sertakan file SQLite, `-wal`, `-shm`, source documents, dan manifest jika ada. Salinan ini belum boleh disebut backup tervalidasi dan tidak boleh dipulihkan dengan mengganti file production secara manual; serahkan ke recovery tooling/reviewer.

## Retention dan penghapusan

- Retention ditetapkan per project/institusi, bukan hard-coded oleh tim pengembang.
- Inventaris salinan: data directory, app backup, removable media, OS backup, network share, cloud sync, export, diagnostic, dan test restore.
- Delete UI harus menjelaskan database, source copy, vector, export, dan local backup mana yang akan dihapus.
- Secure erase absolut pada SSD tidak boleh dijanjikan.
- Aplikasi tidak dapat menghapus salinan di backup institusi yang berada di luar kontrolnya.
- Data pribadi/rahasia hanya boleh masuk setelah legal/security/data-governance review; pilot awal menggunakan dokumen publik/nonrahasia.

## Evidence acceptance

Automated backend test saat ini membuktikan snapshot SQLite, checksum/tamper rejection, in-place rollback behavior, portable download, delete/import recovery, source preservation, dan persistent chat recovery pada fixture sintetis. Recovery release gate baru boleh ditandai selesai jika automated evidence tersebut **dan** uji packaged desktop membuktikan:

- backup konsisten saat database memakai WAL;
- checksum mismatch dan archive/path traversal ditolak;
- restore dari setiap schema yang didukung berhasil;
- restore yang gagal tidak merusak project asal/tujuan;
- source hashes/anchors, frozen snapshot, run, report, audit, dan chat tetap konsisten;
- restore dari schema yang tidak didukung gagal dengan pesan yang dapat ditindaklanjuti;
- no raw document masuk diagnostic tanpa explicit consent.

Checklist kanonis tetap `docs/governance/RELEASE_GATE.md`; dokumen ini adalah prosedur operasional, bukan bukti bahwa gate telah lulus.
