import { UnprocessableEntityException } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import { DocumentParserService } from './document-parser.service';

describe('DocumentParserService', () => {
  const parser = new DocumentParserService();

  it('structures Markdown headings and preserves paragraph anchors', async () => {
    const parsed = await parser.parse(
      'md',
      Buffer.from('# Ketentuan\n\nPasal 1\nPenyelenggara wajib melapor.\n', 'utf8'),
    );

    expect(parsed.hasTextLayer).toBe(true);
    expect(parsed.pageCount).toBeNull();
    expect(parsed.warnings).toEqual([]);
    expect(parsed.passages).toHaveLength(2);
    expect(parsed.passages[1]).toMatchObject({
      hierarchy: ['Ketentuan', 'Pasal 1'],
      anchor: { page: null, section: 'Pasal 1', paragraph: 2 },
    });
  });

  it('decodes UTF-16 little-endian TXT input without silently changing encoding', async () => {
    const input = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('BAB I\nKewajiban pelaporan.', 'utf16le'),
    ]);

    const parsed = await parser.parse('txt', input);

    expect(parsed.passages[0]?.text).toContain('Kewajiban pelaporan');
    expect(parsed.warnings).toEqual([]);
  });

  it('warns when invalid UTF-8 bytes must be replaced', async () => {
    const parsed = await parser.parse('txt', Buffer.from([0x50, 0x61, 0x73, 0x61, 0x6c, 0xff]));

    expect(parsed.passages[0]?.text).toContain('Pasal');
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain('tidak valid sebagai UTF-8');
  });

  it('chunks long passages on token boundaries with deterministic overlap and one source anchor', async () => {
    const words = Array.from({ length: 900 }, (_, index) => `kata${index}`).join(' ');
    const parsed = await parser.parse('txt', Buffer.from(words, 'utf8'));

    expect(parsed.passages).toHaveLength(3);
    expect(parsed.passages.every((passage) => passage.text.split(/\s+/u).length <= 420)).toBe(true);
    expect(parsed.passages.map((passage) => passage.anchor.paragraph)).toEqual([1, 1, 1]);
    expect(parsed.passages[1]?.text.startsWith('kata356')).toBe(true);
    expect(parsed.passages[2]?.text.startsWith('kata712')).toBe(true);
  });

  it('rejects UTF-16 big-endian input explicitly', async () => {
    await expectExceptionCode(
      parser.parse('txt', Buffer.from([0xfe, 0xff, 0x00, 0x41])),
      'UNSUPPORTED_TEXT_ENCODING',
    );
  });

  it('extracts a PDF text layer with page-level anchors', async () => {
    const pdf = await buildPdf((document) => {
      document.addPage();
      document.fontSize(14).text('Pasal 7');
      document.fontSize(11).text('Penyelenggara wajib menyampaikan laporan.');
    });

    const parsed = await parser.parse('pdf', pdf);

    expect(parsed.pageCount).toBe(1);
    expect(parsed.hasTextLayer).toBe(true);
    expect(parsed.passages[0]?.anchor.page).toBe(1);
    expect(parsed.passages.some(({ text }) => text.includes('Penyelenggara wajib'))).toBe(true);
  });

  it('flags a scan-like PDF without a text layer for manual OCR review', async () => {
    const pdf = await buildPdf((document) => {
      document.addPage();
    });

    const parsed = await parser.parse('pdf', pdf);

    expect(parsed.pageCount).toBe(1);
    expect(parsed.hasTextLayer).toBe(false);
    expect(parsed.ocrGenerated).toBe(false);
    expect(parsed.warnings[0]).toContain('tidak memiliki text layer');
  });

  it('rejects malformed PDF bytes with a stable error code', async () => {
    await expectExceptionCode(
      parser.parse('pdf', Buffer.from('%PDF-1.7\nnot-a-valid-document', 'utf8')),
      'PDF_PARSE_FAILED',
    );
  });

  it('fails closed before extracting a PDF beyond the pilot page limit', async () => {
    const pdf = await buildPdf((document) => {
      for (let page = 0; page < 1_001; page += 1) document.addPage();
    });

    await expectExceptionCode(parser.parse('pdf', pdf), 'PDF_PAGE_LIMIT_EXCEEDED');
  }, 30_000);
});

async function buildPdf(write: (document: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const document = new PDFDocument({ autoFirstPage: false, compress: false });
    const chunks: Buffer[] = [];
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    document.on('end', () => resolve(Buffer.concat(chunks)));
    document.on('error', reject);
    write(document);
    document.end();
  });
}

async function expectExceptionCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected ${code} exception.`);
  } catch (error) {
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toMatchObject({ code });
  }
}
