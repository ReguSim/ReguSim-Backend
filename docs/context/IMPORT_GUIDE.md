# Panduan Menyiapkan dan Memasukkan Dokumen ke ReguSim NewGen

ReguSim NewGen Core menerima **PDF dengan text layer, TXT, dan MD**. DOCX, OCR otomatis, pengambilan web otomatis, serta agency-specific context pack belum termasuk MVP.

## 1. Temukan sumber resmi

1. Jalankan prompt pada `CHATGPT_OFFICIAL_SOURCE_COLLECTION_PROMPT.md` dengan browsing aktif.
2. Buka sendiri setiap landing page resmi yang diberikan.
3. Pastikan nama penerbit, nomor, judul, status, versi, tanggal publikasi, dan tanggal berlaku cocok.
4. Unduh file asli dari sumber resmi. Jangan mengunduh salinan dari blog atau file-sharing site jika file resmi tersedia.
5. Simpan catatan bila akses atau distribusi mempunyai pembatasan.

## 2. Susun folder intake

Struktur yang direkomendasikan:

```text
regulatory-intake-pack/
├─ manifest.json
├─ checksums.sha256
├─ collection-log.jsonl
├─ README.md
├─ sources/
│  └─ <document_id>__<issuer>__<number>__<version>.<pdf|txt|md>
└─ derived/
   └─ <document_id>.txt
```

`derived/` bersifat opsional. File di sana tidak pernah menggantikan file asli di `sources/`.

## 3. Hitung checksum di Windows

Jalankan untuk setiap file setelah selesai diunduh:

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath '.\sources\nama-file.pdf'
```

Salin nilai hash ke `manifest.json` dan `checksums.sha256`. Jangan mengisi hash berdasarkan teks hasil salin-tempel.

## 4. Periksa kelayakan file

- ekstensi hanya PDF, TXT, atau MD;
- file dapat dibuka dan ukurannya sesuai kebijakan institusi;
- PDF mempunyai text layer yang dapat dipilih/dicari;
- file scan-only ditandai dan tidak dipaksa sebagai parsing sukses;
- tidak ada macro/script yang dijalankan;
- versi lama dan baru tidak diberi nama yang sama;
- dokumen pribadi/rahasia tidak dipakai pada pilot tanpa governance yang disetujui.

## 5. Impor melalui aplikasi

1. Buat proyek dan isi klasifikasi data serta retention policy.
2. Buka menu **Dokumen → Impor dokumen**.
3. Pilih file asli dari `sources/` atau seret file ke drop zone.
4. Cocokkan metadata di layar dengan `manifest.json`.
5. Tunggu parsing selesai dan baca setiap warning.
6. Buka beberapa source anchor untuk memastikan halaman/pasal/paragraf mengarah ke bagian yang benar.
7. Review candidate actor, obligation, deadline, exception, sanction, dan relationship. Hasil AI belum menjadi fakta sebelum disetujui.
8. Lengkapi nilai yang tidak diketahui dengan evidence atau assumption range; jangan mengarang nilai pasti.
9. Bekukan evidence snapshot hanya setelah review selesai.

## 6. Jika impor gagal

- **Checksum berubah:** unduh ulang dari sumber resmi; jangan lanjut dengan file yang tidak dapat diverifikasi.
- **PDF scan-only:** cari versi resmi dengan text layer atau tandai untuk proses OCR terpisah dan review manual.
- **Dokumen corrupt/terlalu besar:** cari salinan resmi yang sehat atau pecah hanya melalui prosedur yang mempertahankan provenance.
- **Metadata tidak jelas:** gunakan `unknown` dan masukkan item ke review queue.
- **Versi saling bertentangan:** pilih versi aktif untuk snapshot; simpan versi lain sebagai dokumen terpisah.
- **Evidence tidak cukup:** tambahkan dokumen pendukung resmi atau batasi klaim dan skenario.

## 7. Batas klaim

Paket intake adalah kumpulan dokumen proyek yang dipilih manusia. Ia bukan bukti bahwa model telah dilatih pada regulasi tersebut, bukan pre-built regulatory corpus, dan bukan context pack resmi suatu institusi.
