import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { unzipSync } from 'fflate';
import { parseFragment } from 'parse5';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas';
import { createWorker } from 'tesseract.js';
import { chunkDocumentText } from './chunker.js';

const require = createRequire(import.meta.url);
const english = require('@tesseract.js-data/eng') as { langPath: string; gzip: boolean };
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_PAGES = 100;
const MAX_ARCHIVE_ENTRIES = 2_000;
const MAX_ARCHIVE_EXPANDED_BYTES = 40 * 1024 * 1024;
const OCR_CONFIDENCE_MIN = 65;

export type SupportedDocumentMime = 'text/plain' | 'text/markdown' | 'application/json' | 'application/pdf' |
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document' | 'application/epub+zip';
export interface ExtractedChunk {
  ordinal: number;
  textContent: string;
  sha256: string;
  locator: Record<string, unknown>;
  extractionQuality: 'native' | 'ocr_high_confidence' | 'ocr_low_confidence';
}
export interface ExtractedDocument {
  parserId: string;
  chunks: ExtractedChunk[];
  ocrStatus: 'not_used' | 'complete' | 'low_confidence';
}

export class DocumentExtractionError extends Error {
  constructor(readonly code: 'malformed_document' | 'encrypted_document' | 'unsupported_document_format' | 'document_too_large' | 'document_page_limit' | 'ocr_unavailable') {
    super(code);
  }
}

function safeZipEntries(bytes: Uint8Array): Record<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = Math.max(0, bytes.byteLength - 65_557);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= start; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocumentExtractionError('malformed_document');
  const count = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (count > MAX_ARCHIVE_ENTRIES || count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff
    || centralOffset + centralSize > eocd) throw new DocumentExtractionError('malformed_document');
  const names = new Set<string>();
  let offset = centralOffset;
  let totalExpanded = 0;
  for (let n = 0; n < count; n++) {
    if (offset + 46 > centralOffset + centralSize || view.getUint32(offset, true) !== 0x02014b50) {
      throw new DocumentExtractionError('malformed_document');
    }
    const flags = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const expandedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > centralOffset + centralSize || (flags & 1) !== 0 || expandedSize === 0xffffffff || compressedSize === 0xffffffff) {
      throw new DocumentExtractionError((flags & 1) !== 0 ? 'encrypted_document' : 'malformed_document');
    }
    let name: string;
    try { name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(offset + 46, offset + 46 + nameLength)); }
    catch { throw new DocumentExtractionError('malformed_document'); }
    const normalized = posix.normalize(name);
    if (name.startsWith('/') || name.includes('\\') || normalized === '..' || normalized.startsWith('../') || names.has(name)) {
      throw new DocumentExtractionError('malformed_document');
    }
    names.add(name);
    totalExpanded += expandedSize;
    if (totalExpanded > MAX_ARCHIVE_EXPANDED_BYTES) throw new DocumentExtractionError('document_too_large');
    offset = end;
  }
  try { return unzipSync(bytes); } catch { throw new DocumentExtractionError('malformed_document'); }
}

function parseXml(value: Uint8Array): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(value);
  if (XMLValidator.validate(text) !== true) throw new DocumentExtractionError('malformed_document');
  try {
    return new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false, trimValues: false }).parse(text);
  } catch { throw new DocumentExtractionError('malformed_document'); }
}

function decodeText(bytes: Uint8Array): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('binary_text');
    return text;
  } catch { throw new DocumentExtractionError('malformed_document'); }
}

function chunksForUnits(units: Array<{ text: string; locator: Record<string, unknown> }>, quality: ExtractedChunk['extractionQuality'] = 'native'): ExtractedChunk[] {
  const chunks: ExtractedChunk[] = [];
  for (const unit of units) {
    for (const draft of chunkDocumentText(unit.text)) {
      chunks.push({ ordinal: chunks.length, textContent: draft.textContent, sha256: draft.sha256,
        locator: { ...unit.locator, unit: 'utf16', startOffset: draft.locator.startOffset, endOffset: draft.locator.endOffset }, extractionQuality: quality });
    }
  }
  return chunks;
}

type OcrRecognition = { text: string; confidence: number };
type OcrRecognizer = (image: Buffer) => Promise<OcrRecognition>;

async function extractPdf(bytes: Uint8Array, options: { maxPages?: number; ocrEnabled?: boolean; ocrRecognizer?: OcrRecognizer }): Promise<ExtractedDocument> {
  let pdf;
  try {
    const loading = getDocument({ data: new Uint8Array(bytes), enableXfa: false, stopAtErrors: true, maxImageSize: 16_000_000 });
    pdf = await loading.promise;
  } catch (error) {
    const reason = error instanceof Error ? error.name : '';
    throw new DocumentExtractionError(reason === 'PasswordException' ? 'encrypted_document' : 'malformed_document');
  }
  try {
    if (pdf.numPages > (options.maxPages ?? MAX_DOCUMENT_PAGES)) throw new DocumentExtractionError('document_page_limit');
    const units: Array<{ text: string; locator: Record<string, unknown> }> = [];
    const qualityByPage = new Map<number, ExtractedChunk['extractionQuality']>();
    let usedOcr = false;
    let lowConfidence = false;
    const needsOcr: number[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      let page;
      let content;
      try { page = await pdf.getPage(pageNumber); content = await page.getTextContent(); }
      catch { throw new DocumentExtractionError('malformed_document'); }
      const text = content.items.map((item) => 'str' in item ? `${item.str}${item.hasEOL ? '\n' : ' '}` : '')
        .join('').replace(/[\t ]+/g, ' ').replace(/ *\n */g, '\n').trim();
      if (text) {
        units.push({ text, locator: { pageNumber } });
        qualityByPage.set(pageNumber, 'native');
      } else needsOcr.push(pageNumber);
    }
    if (needsOcr.length) {
      usedOcr = true;
      if (options.ocrEnabled === false) throw new DocumentExtractionError('ocr_unavailable');
      if (!DOMMatrix || !ImageData || !Path2D) throw new DocumentExtractionError('ocr_unavailable');
      const globals = globalThis as unknown as Record<string, unknown>;
      globals.DOMMatrix ??= DOMMatrix; globals.ImageData ??= ImageData; globals.Path2D ??= Path2D;
      let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
      try {
        if (!options.ocrRecognizer) worker = await createWorker('eng', 1, { langPath: english.langPath, gzip: english.gzip, cacheMethod: 'none' });
        for (const pageNumber of needsOcr) {
          const page = await pdf.getPage(pageNumber);
          const viewport = page.getViewport({ scale: 1.35 });
          if (viewport.width * viewport.height > 16_000_000) throw new DocumentExtractionError('document_too_large');
          const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
          await page.render({ canvasContext: canvas.getContext('2d') as never, viewport, canvas: canvas as never }).promise;
          const recognized = options.ocrRecognizer
            ? await options.ocrRecognizer(canvas.toBuffer('image/png'))
            : await worker!.recognize(canvas.toBuffer('image/png')).then(({ data }) => ({ text: data.text, confidence: data.confidence }));
          const text = recognized.text.trim();
          const confidence = recognized.confidence;
          if (text) {
            const quality = confidence < OCR_CONFIDENCE_MIN ? 'ocr_low_confidence' : 'ocr_high_confidence';
            qualityByPage.set(pageNumber, quality);
            if (quality === 'ocr_low_confidence') lowConfidence = true;
            units.push({ text, locator: { pageNumber, ocrConfidence: Math.round(confidence), quality } });
          }
        }
      } catch (error) {
        if (error instanceof DocumentExtractionError) throw error;
        throw new DocumentExtractionError('ocr_unavailable');
      } finally { await worker?.terminate(); }
    }
    units.sort((a, b) => Number(a.locator.pageNumber) - Number(b.locator.pageNumber));
    const chunks = chunksForUnits(units);
    for (const chunk of chunks) {
      const pageNumber = Number(chunk.locator.pageNumber);
      chunk.extractionQuality = qualityByPage.get(pageNumber) ?? 'native';
      if (chunk.extractionQuality.startsWith('ocr_')) {
        chunk.locator.quality = chunk.extractionQuality;
      }
    }
    if (!chunks.length) throw new DocumentExtractionError(usedOcr ? 'ocr_unavailable' : 'malformed_document');
    return { parserId: 'sapiens-pdfjs-v1', chunks,
      ocrStatus: !usedOcr ? 'not_used' : lowConfidence ? 'low_confidence' : 'complete' };
  } finally { await pdf.cleanup(); }
}

function paragraphUnitsFromDocx(xml: string): Array<{ text: string; locator: Record<string, unknown> }> {
  const units: Array<{ text: string; locator: Record<string, unknown> }> = [];
  const paragraphs = xml.match(/<(?:[\w.-]+:)?p\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?p\s*>/g) ?? [];
  for (const paragraph of paragraphs) {
    const text = [...paragraph.matchAll(/<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t\s*>/g)]
      .map((match) => match[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'))
      .join('')
      .replace(/<(?:[\w.-]+:)?tab\s*\/>/g, '\t').replace(/<(?:[\w.-]+:)?(?:br|cr)\s*\/>/g, '\n').trim();
    if (text) units.push({ text, locator: { paragraph: units.length + 1 } });
  }
  return units;
}

async function extractDocx(bytes: Uint8Array): Promise<ExtractedDocument> {
  const files = safeZipEntries(bytes);
  const xml = files['word/document.xml'];
  if (!files['[Content_Types].xml'] || !xml) throw new DocumentExtractionError('malformed_document');
  parseXml(xml);
  const units = paragraphUnitsFromDocx(new TextDecoder('utf-8', { fatal: true }).decode(xml));
  if (!units.length) throw new DocumentExtractionError('malformed_document');
  return { parserId: 'sapiens-docx-xml-v1', chunks: chunksForUnits(units), ocrStatus: 'not_used' };
}

function allText(node: unknown, output: string[]): void {
  if (!node || typeof node !== 'object') return;
  const record = node as { nodeName?: string; value?: string; childNodes?: unknown[] };
  if (record.nodeName === '#text') { if (record.value) output.push(record.value); return; }
  if (record.nodeName === 'script' || record.nodeName === 'style') return;
  const block = new Set(['address','article','aside','blockquote','br','dd','div','dl','dt','figcaption','figure','footer','h1','h2','h3','h4','h5','h6','header','hr','li','main','ol','p','section','table','td','th','tr','ul']);
  if (record.nodeName && block.has(record.nodeName)) output.push('\n');
  if (record.childNodes) for (const child of record.childNodes) allText(child, output);
  if (record.nodeName && block.has(record.nodeName)) output.push('\n');
}

function arrayValue(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
  return value && typeof value === 'object' ? [value as Record<string, unknown>] : [];
}

function resolveArchiveHref(base: string, href: string): string {
  let decodedHref: string;
  try { decodedHref = decodeURIComponent(href.split('#')[0]!.split('?')[0]!); }
  catch { throw new DocumentExtractionError('malformed_document'); }
  const path = posix.normalize(posix.join(posix.dirname(base), decodedHref));
  if (path === '..' || path.startsWith('../') || path.startsWith('/')) throw new DocumentExtractionError('malformed_document');
  return path;
}

async function extractEpub(bytes: Uint8Array): Promise<ExtractedDocument> {
  const files = safeZipEntries(bytes);
  if (new TextDecoder().decode(files.mimetype ?? new Uint8Array()).trim() !== 'application/epub+zip') {
    throw new DocumentExtractionError('malformed_document');
  }
  const container = files['META-INF/container.xml'];
  if (!container) throw new DocumentExtractionError('malformed_document');
  const containerXml = parseXml(container) as Record<string, unknown>;
  const rootfiles = ((containerXml.container as Record<string, unknown>)?.rootfiles as Record<string, unknown>)?.rootfile;
  const rootfile = arrayValue(rootfiles)[0];
  const opfPath = rootfile?.['@_full-path'];
  if (typeof opfPath !== 'string' || !files[opfPath]) throw new DocumentExtractionError('malformed_document');
  const opf = parseXml(files[opfPath]) as Record<string, unknown>;
  const pkg = (opf.package ?? opf) as Record<string, unknown>;
  const manifest = arrayValue((pkg.manifest as Record<string, unknown> | undefined)?.item);
  const spine = arrayValue((pkg.spine as Record<string, unknown> | undefined)?.itemref);
  const byId = new Map(manifest.map((item) => [String(item['@_id']), item]));
  const units: Array<{ text: string; locator: Record<string, unknown> }> = [];
  for (const ref of spine) {
    const item = byId.get(String(ref['@_idref']));
    if (!item || typeof item['@_href'] !== 'string' || String(item['@_media-type']) !== 'application/xhtml+xml') continue;
    const href = resolveArchiveHref(opfPath, String(item['@_href']));
    const chapter = files[href];
    if (!chapter) continue;
    const html = new TextDecoder('utf-8', { fatal: true }).decode(chapter);
    const fragment = parseFragment(html);
    const text: string[] = [];
    allText(fragment, text);
    const chapterText = text.join('').replace(/[\t\r ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (chapterText) units.push({ text: chapterText, locator: { chapter: String(item['@_href']) } });
  }
  if (!units.length) throw new DocumentExtractionError('malformed_document');
  return { parserId: 'sapiens-epub-xml-v1', chunks: chunksForUnits(units), ocrStatus: 'not_used' };
}

export async function extractDocument(mimeType: string, bytes: Uint8Array, options: { maxBytes?: number; maxPages?: number; ocrEnabled?: boolean; ocrRecognizer?: OcrRecognizer } = {}): Promise<ExtractedDocument> {
  if (bytes.byteLength === 0) throw new DocumentExtractionError('malformed_document');
  if (bytes.byteLength > (options.maxBytes ?? MAX_DOCUMENT_BYTES)) throw new DocumentExtractionError('document_too_large');
  let extracted: ExtractedDocument;
  if (mimeType === 'text/plain' || mimeType === 'text/markdown' || mimeType === 'application/json') {
    const text = decodeText(bytes);
    extracted = { parserId: 'sapiens-text-utf8-v1', chunks: chunkDocumentText(text).map((draft) => ({ ...draft,
      locator: { ...draft.locator, unit: 'utf16' }, extractionQuality: 'native' as const })), ocrStatus: 'not_used' };
  }
  else if (mimeType === 'application/pdf') extracted = await extractPdf(bytes, options);
  else if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') extracted = await extractDocx(bytes);
  else if (mimeType === 'application/epub+zip') extracted = await extractEpub(bytes);
  else throw new DocumentExtractionError('unsupported_document_format');
  if (!extracted.chunks.length) throw new DocumentExtractionError('malformed_document');
  return extracted;
}

export function sniffDocumentMime(bytes: Uint8Array, declaredMime: string, maxBytes = MAX_DOCUMENT_BYTES): SupportedDocumentMime {
  if (bytes.byteLength > maxBytes) throw new DocumentExtractionError('document_too_large');
  const head = Buffer.from(bytes.subarray(0, 512));
  let detected: SupportedDocumentMime | null = null;
  if (head.subarray(0, 5).toString('ascii') === '%PDF-') detected = 'application/pdf';
  else if (head.subarray(0, 2).toString('ascii') === 'PK') {
    const files = safeZipEntries(bytes);
    if (files['mimetype'] && new TextDecoder().decode(files['mimetype']).trim() === 'application/epub+zip') detected = 'application/epub+zip';
    else if (files['[Content_Types].xml'] && files['word/document.xml']) detected = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  } else if (declaredMime === 'text/plain' || declaredMime === 'text/markdown' || declaredMime === 'application/octet-stream') {
    decodeText(bytes);
    detected = declaredMime === 'application/octet-stream' ? 'text/plain' : declaredMime;
  }
  if (!detected || (declaredMime !== 'application/octet-stream' && declaredMime !== detected)) {
    throw new DocumentExtractionError('unsupported_document_format');
  }
  return detected;
}

export function contentHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
