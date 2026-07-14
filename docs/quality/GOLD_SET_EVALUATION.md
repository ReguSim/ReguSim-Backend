# Gold-set evaluation protocol

Runner ini mengukur baseline kualitas regulatory compiler sesuai metrik di `NEWGEN.md`. Ia tidak menggantikan annotation, adjudication, dan sign-off domain reviewer.

## Input

1. Expected JSON memakai struktur `fixtures/evals/synthetic-incident-reporting.expected.json`.
2. Observed JSON harus dibuat dari satu run compiler yang dibekukan, dengan bentuk berikut:

```json
{
  "systemVersion": "backend-git-commit",
  "generatedAt": "2026-07-14T12:00:00.000Z",
  "sourceSha256": "64-character-lowercase-sha256",
  "actors": ["Penyelenggara"],
  "clauses": [
    {
      "modality": "obligation",
      "actor": "Penyelenggara",
      "action": "menyampaikan laporan awal",
      "deadline": "paling lambat 24 jam",
      "anchor": "Pasal 2 ayat 1"
    }
  ],
  "relationships": [],
  "reviewDurationSeconds": 300,
  "correctionCount": 1
}
```

`sourceSha256` harus berasal dari document record hasil import. `systemVersion` harus merupakan commit backend yang diuji. Jangan mengisi field yang tidak diamati.

## Menjalankan

```powershell
pnpm evaluate:gold-set -- fixtures/evals/expected.json observations/run-001.json reports/run-001.json
```

Output path dibuat secara eksklusif dan tidak akan menimpa report lama. Tanpa argumen ketiga, report dicetak ke stdout.

## Metrik dan interpretasi

- actor, clause, obligation, dan relationship precision/recall/F1;
- actor–obligation link, trigger, deadline, sanction, source-anchor, dan alias accuracy;
- unmatched observed clause sebagai baseline hallucination rate;
- review duration dan correction rate bila direkam.

Matching baseline memakai modality, normalized exact actor, dan substring action. Satu observation hanya boleh memasangkan satu annotation. Field tanpa annotation menghasilkan `null`, bukan skor sempurna atau nol.

Fixture bawaan adalah dokumen sintetis. Report darinya selalu diberi scope `synthetic-engineering-smoke` dan hanya membuktikan jalur evaluasi. Untuk menutup domain gate, gunakan dokumen publik/diizinkan, dua annotator atau proses adjudication yang tercatat, versioned annotation guideline, reviewer domain, dan report per commit/model/prompt manifest.
