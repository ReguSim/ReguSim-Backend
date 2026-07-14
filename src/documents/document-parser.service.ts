import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { DocumentKind, SourceAnchor } from '../domain/model';

export interface ParsedPassage {
  ordinal: number;
  text: string;
  hierarchy: string[];
  anchor: Omit<SourceAnchor, 'documentId'>;
}

export interface ParsedDocument {
  passages: ParsedPassage[];
  pageCount: number | null;
  hasTextLayer: boolean;
  ocrGenerated: false;
  warnings: string[];
}

interface PageText {
  page: number | null;
  text: string;
}

const MAX_PAGES = 1_000;
const MAX_PASSAGES = 50_000;
const PARSER_TIMEOUT_MS = 120_000;

@Injectable()
export class DocumentParserService {
  async parse(kind: DocumentKind, buffer: Buffer): Promise<ParsedDocument> {
    if (kind === 'pdf') {
      return this.parsePdf(buffer);
    }
    const decoded = decodeText(buffer);
    return {
      passages: structurePassages([{ page: null, text: decoded.text }]),
      pageCount: null,
      hasTextLayer: decoded.text.trim().length > 0,
      ocrGenerated: false,
      warnings: decoded.warning ? [decoded.warning] : [],
    };
  }

  private async parsePdf(buffer: Buffer): Promise<ParsedDocument> {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const deadline = Date.now() + PARSER_TIMEOUT_MS;
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      disableFontFace: true,
      stopAtErrors: true,
      useSystemFonts: false,
    });
    try {
      const document = await withDeadline(
        loadingTask.promise,
        deadline,
        'Parsing PDF melewati batas waktu.',
      );
      if (document.numPages > MAX_PAGES) {
        throw new UnprocessableEntityException({
          code: 'PDF_PAGE_LIMIT_EXCEEDED',
          message: `PDF memiliki ${document.numPages} halaman; batas pilot adalah ${MAX_PAGES}.`,
        });
      }
      const pages: PageText[] = [];
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
        const page = await withDeadline(
          document.getPage(pageNumber),
          deadline,
          `Halaman ${pageNumber} tidak selesai diproses.`,
        );
        const content = await withDeadline(
          page.getTextContent(),
          deadline,
          `Text layer halaman ${pageNumber} tidak selesai diproses.`,
        );
        const parts: string[] = [];
        for (const item of content.items) {
          if ('str' in item && item.str.trim()) {
            parts.push(item.str);
            parts.push(item.hasEOL ? '\n' : ' ');
          }
        }
        pages.push({ page: pageNumber, text: parts.join('').replace(/[ \t]+\n/g, '\n') });
      }
      const passages = structurePassages(pages);
      const hasTextLayer = pages.some((page) => page.text.trim().length > 0);
      return {
        passages,
        pageCount: document.numPages,
        hasTextLayer,
        ocrGenerated: false,
        warnings: hasTextLayer
          ? []
          : [
              'PDF tidak memiliki text layer. OCR belum dijalankan; dokumen memerlukan review atau konversi OCR terpisah.',
            ],
      };
    } catch (error) {
      if (error instanceof UnprocessableEntityException) {
        throw error;
      }
      throw new UnprocessableEntityException({
        code: 'PDF_PARSE_FAILED',
        message: error instanceof Error ? error.message : 'PDF tidak dapat diparsing.',
      });
    } finally {
      await loadingTask.destroy().catch(() => undefined);
    }
  }
}

function decodeText(buffer: Buffer): { text: string; warning: string | null } {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buffer.subarray(2)), warning: null };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    throw new UnprocessableEntityException({
      code: 'UNSUPPORTED_TEXT_ENCODING',
      message: 'UTF-16 big-endian belum didukung. Simpan ulang sebagai UTF-8.',
    });
  }
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^\uFEFF/, ''),
      warning: null,
    };
  } catch {
    return {
      text: new TextDecoder('utf-8').decode(buffer).replace(/^\uFEFF/, ''),
      warning: 'Sebagian byte tidak valid sebagai UTF-8 dan diganti; periksa teks hasil parsing.',
    };
  }
}

function structurePassages(pages: PageText[]): ParsedPassage[] {
  const passages: ParsedPassage[] = [];
  const hierarchy: string[] = [];
  let globalOffset = 0;
  let paragraphNumber = 0;

  for (const page of pages) {
    const normalized = page.text.replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n');
    let paragraphLines: string[] = [];
    let paragraphStart = globalOffset;
    let paragraphEnd = globalOffset;
    let localOffset = 0;

    const flush = (): void => {
      const text = paragraphLines.join(' ').replace(/\s+/g, ' ').trim();
      paragraphLines = [];
      if (!text) {
        return;
      }
      paragraphNumber += 1;
      passages.push({
        ordinal: passages.length,
        text,
        hierarchy: hierarchy.filter((entry): entry is string => entry !== undefined),
        anchor: {
          page: page.page,
          section: hierarchy.at(-1) ?? null,
          paragraph: paragraphNumber,
          startOffset: paragraphStart,
          endOffset: paragraphEnd,
          excerpt: text.slice(0, 320),
        },
      });
      if (passages.length > MAX_PASSAGES) {
        throw new UnprocessableEntityException({
          code: 'PASSAGE_LIMIT_EXCEEDED',
          message: `Jumlah passage melewati batas ${MAX_PASSAGES}.`,
        });
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flush();
        localOffset += rawLine.length + 1;
        paragraphStart = globalOffset + localOffset;
        continue;
      }
      const heading = classifyHeading(line);
      if (heading) {
        flush();
        hierarchy.splice(heading.level - 1);
        hierarchy[heading.level - 1] = heading.title;
        paragraphStart = globalOffset + localOffset;
      }
      if (paragraphLines.length === 0) {
        paragraphStart = globalOffset + localOffset;
      }
      paragraphLines.push(line);
      paragraphEnd = globalOffset + localOffset + rawLine.length;
      localOffset += rawLine.length + 1;
    }
    flush();
    globalOffset += normalized.length + 1;
  }
  return passages;
}

function classifyHeading(line: string): { level: number; title: string } | null {
  const markdown = /^(#{1,6})\s+(.+)$/.exec(line);
  if (markdown) {
    return { level: markdown[1]!.length, title: markdown[2]!.trim() };
  }
  if (/^BAB\s+[IVXLCDM\d]+\b/i.test(line)) {
    return { level: 1, title: line };
  }
  if (/^(BAGIAN|PARAGRAF)\s+/i.test(line)) {
    return { level: 2, title: line };
  }
  if (/^PASAL\s+\d+[A-Z]?\b/i.test(line)) {
    return { level: 3, title: line };
  }
  if (/^\(\d+\)\s+/.test(line)) {
    return { level: 4, title: line.slice(0, Math.min(80, line.length)) };
  }
  return null;
}

async function withDeadline<T>(promise: Promise<T>, deadline: number, message: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Error(message);
  }
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), remaining);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
