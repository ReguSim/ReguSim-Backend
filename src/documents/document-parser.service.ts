import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Worker } from 'node:worker_threads';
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
const TARGET_PASSAGE_TOKENS = 420;
const PASSAGE_OVERLAP_TOKENS = 64;

interface ParserWorkerMessage {
  type: 'completed' | 'error';
  parsed?: ParsedDocument;
  message?: string;
}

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

  async parseFile(kind: DocumentKind, sourcePath: string): Promise<ParsedDocument> {
    const workerPath = join(__dirname, 'document-parser.worker.js');
    if (process.env.NODE_ENV !== 'test' && existsSync(workerPath)) {
      return this.parseInWorker(workerPath, kind, sourcePath);
    }
    return this.parseFileInline(kind, sourcePath);
  }

  async parseFileInline(kind: DocumentKind, sourcePath: string): Promise<ParsedDocument> {
    if (kind === 'pdf') return this.parsePdf(readFileSync(sourcePath));
    return parseTextFile(sourcePath);
  }

  private parseInWorker(
    workerPath: string,
    kind: DocumentKind,
    sourcePath: string,
  ): Promise<ParsedDocument> {
    const worker = new Worker(workerPath, { workerData: { kind, sourcePath } });
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        void worker.terminate();
        reject(error);
      };
      worker.on('message', (message: unknown) => {
        if (!isParserWorkerMessage(message)) {
          fail(new Error('Worker parser mengirim respons tidak valid.'));
          return;
        }
        if (message.type === 'error' || !message.parsed) {
          fail(new Error(message.message ?? 'Worker parser gagal.'));
          return;
        }
        settled = true;
        resolve(message.parsed);
      });
      worker.on('error', fail);
      worker.on('exit', (code) => {
        if (!settled && code !== 0) fail(new Error(`Worker parser berhenti (exit ${code}).`));
      });
    });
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
      appendPassageChunks(passages, {
        text,
        hierarchy,
        page: page.page,
        paragraph: paragraphNumber,
        startOffset: paragraphStart,
        endOffset: paragraphEnd,
      });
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

async function parseTextFile(sourcePath: string): Promise<ParsedDocument> {
  const prefix = readPrefix(sourcePath);
  // UTF-16 is uncommon for a corpus but must remain explicit. It takes the
  // compatibility path rather than silently corrupting a streamed UTF-8 read.
  if (prefix[0] === 0xff && prefix[1] === 0xfe) {
    const decoded = decodeText(readFileSync(sourcePath));
    return {
      passages: structurePassages([{ page: null, text: decoded.text }]),
      pageCount: null,
      hasTextLayer: decoded.text.trim().length > 0,
      ocrGenerated: false,
      warnings: decoded.warning ? [decoded.warning] : [],
    };
  }
  if (prefix[0] === 0xfe && prefix[1] === 0xff) {
    throw new UnprocessableEntityException({
      code: 'UNSUPPORTED_TEXT_ENCODING',
      message: 'UTF-16 big-endian belum didukung. Simpan ulang sebagai UTF-8.',
    });
  }
  const builder = new TextPassageBuilder();
  const input = createReadStream(sourcePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const reader = createInterface({ input, crlfDelay: Infinity });
  for await (const line of reader) {
    builder.append(line);
  }
  const passages = builder.finish();
  return {
    passages,
    pageCount: null,
    hasTextLayer: passages.length > 0,
    ocrGenerated: false,
    warnings: [],
  };
}

function readPrefix(path: string): Buffer {
  const descriptor = openSync(path, 'r');
  try {
    const prefix = Buffer.alloc(2);
    readSync(descriptor, prefix, 0, prefix.length, 0);
    return prefix;
  } finally {
    closeSync(descriptor);
  }
}

class TextPassageBuilder {
  private readonly passages: ParsedPassage[] = [];
  private readonly hierarchy: string[] = [];
  private paragraphLines: string[] = [];
  private paragraphStart = 0;
  private paragraphEnd = 0;
  private globalOffset = 0;
  private paragraphNumber = 0;

  append(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) {
      this.flush();
      this.globalOffset += rawLine.length + 1;
      this.paragraphStart = this.globalOffset;
      return;
    }
    const heading = classifyHeading(line);
    if (heading) {
      this.flush();
      this.hierarchy.splice(heading.level - 1);
      this.hierarchy[heading.level - 1] = heading.title;
      this.paragraphStart = this.globalOffset;
    }
    if (this.paragraphLines.length === 0) this.paragraphStart = this.globalOffset;
    this.paragraphLines.push(line);
    this.paragraphEnd = this.globalOffset + rawLine.length;
    this.globalOffset += rawLine.length + 1;
  }

  finish(): ParsedPassage[] {
    this.flush();
    return this.passages;
  }

  private flush(): void {
    const text = this.paragraphLines.join(' ').replace(/\s+/g, ' ').trim();
    this.paragraphLines = [];
    if (!text) return;
    this.paragraphNumber += 1;
    appendPassageChunks(this.passages, {
      text,
      hierarchy: this.hierarchy,
      page: null,
      paragraph: this.paragraphNumber,
      startOffset: this.paragraphStart,
      endOffset: this.paragraphEnd,
    });
  }
}

function appendPassageChunks(
  passages: ParsedPassage[],
  input: {
    text: string;
    hierarchy: string[];
    page: number | null;
    paragraph: number;
    startOffset: number;
    endOffset: number;
  },
): void {
  for (const chunk of tokenChunks(input.text)) {
    passages.push({
      ordinal: passages.length,
      text: chunk.text,
      hierarchy: input.hierarchy.filter((entry): entry is string => entry !== undefined),
      anchor: {
        page: input.page,
        section: input.hierarchy.at(-1) ?? null,
        paragraph: input.paragraph,
        startOffset: input.startOffset + chunk.startOffset,
        endOffset: Math.min(input.endOffset, input.startOffset + chunk.endOffset),
        excerpt: chunk.text.slice(0, 320),
      },
    });
    if (passages.length > MAX_PASSAGES) {
      throw new UnprocessableEntityException({
        code: 'PASSAGE_LIMIT_EXCEEDED',
        message: `Jumlah passage melewati batas ${MAX_PASSAGES}.`,
      });
    }
  }
}

function tokenChunks(
  text: string,
): Array<{ text: string; startOffset: number; endOffset: number }> {
  const tokens = [...text.matchAll(/\S+\s*/gu)];
  if (tokens.length <= TARGET_PASSAGE_TOKENS) {
    return [{ text, startOffset: 0, endOffset: text.length }];
  }
  const chunks: Array<{ text: string; startOffset: number; endOffset: number }> = [];
  const step = TARGET_PASSAGE_TOKENS - PASSAGE_OVERLAP_TOKENS;
  for (let start = 0; start < tokens.length; start += step) {
    const end = Math.min(tokens.length, start + TARGET_PASSAGE_TOKENS);
    const startOffset = tokens[start]!.index ?? 0;
    const last = tokens[end - 1]!;
    const endOffset = (last.index ?? 0) + last[0].length;
    chunks.push({ text: text.slice(startOffset, endOffset).trim(), startOffset, endOffset });
    if (end === tokens.length) break;
  }
  return chunks;
}

function isParserWorkerMessage(value: unknown): value is ParserWorkerMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    ((value.type === 'completed' && 'parsed' in value) || value.type === 'error')
  );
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
