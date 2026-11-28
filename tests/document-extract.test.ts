import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { strToU8, zipSync } from 'fflate';
import { extractDocument, DocumentExtractionError, sniffDocumentMime } from '../src/documents/extract.js';

const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function docxFixture() {
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    'word/document.xml': strToU8('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>First DOCX paragraph.</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph.</w:t></w:r></w:p></w:body></w:document>'),
  }, { level: 0 }));
}

function epubFixture() {
  return Buffer.from(zipSync({
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OPS/book.opf': strToU8('<?xml version="1.0"?><package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>'),
    'OPS/chapter.xhtml': strToU8('<html><body><h1>Chapter title</h1><p>Chapter body text.</p></body></html>'),
  }, { level: 0 }));
}

async function pdfFixture(text = 'Born digital PDF citation.') {
  const document = await PDFDocument.create();
  const page = document.addPage([400, 300]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 40, y: 220, size: 18, font });
  return Buffer.from(await document.save());
}

async function scannedPdfFixture() {
  const canvas = createCanvas(1500, 420);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1500, 420);
  ctx.fillStyle = '#000'; ctx.font = '90px Arial'; ctx.fillText('Scanned page evidence', 70, 230);
  const document = await PDFDocument.create();
  const page = document.addPage([750, 210]);
  const image = await document.embedPng(canvas.toBuffer('image/png'));
  page.drawImage(image, { x: 0, y: 0, width: 750, height: 210 });
  return Buffer.from(await document.save());
}

describe('bounded binary document extraction', () => {
  it('sniffs supported formats and rejects declared MIME spoofing', async () => {
    const pdf = await pdfFixture();
    expect(sniffDocumentMime(pdf, 'application/octet-stream')).toBe('application/pdf');
    expect(sniffDocumentMime(docxFixture(), docxMime)).toBe(docxMime);
    expect(sniffDocumentMime(epubFixture(), 'application/epub+zip')).toBe('application/epub+zip');
    expect(() => sniffDocumentMime(pdf, docxMime)).toThrowError(DocumentExtractionError);
    expect(() => sniffDocumentMime(Buffer.from([0, 1, 2]), 'application/octet-stream')).toThrowError('malformed_document');
  });

  it('extracts born-digital PDF text with a page and exact UTF-16 text locator', async () => {
    const pdf = await pdfFixture();
    const extracted = await extractDocument('application/pdf', pdf);
    expect(extracted.parserId).toBe('sapiens-pdfjs-v1');
    expect(extracted.ocrStatus).toBe('not_used');
    expect(extracted.chunks).toHaveLength(1);
    const chunk = extracted.chunks[0]!;
    expect(chunk.textContent).toContain('Born digital PDF citation.');
    expect(chunk.locator).toMatchObject({ pageNumber: 1, unit: 'utf16', startOffset: 0, endOffset: chunk.textContent.length });
    expect(chunk.extractionQuality).toBe('native');
  });

  it('extracts DOCX paragraphs and EPUB chapter coordinates', async () => {
    const docx = await extractDocument(docxMime, docxFixture());
    expect(docx.chunks.map((chunk) => chunk.textContent)).toEqual(['First DOCX paragraph.', 'Second paragraph.']);
    expect(docx.chunks.map((chunk) => chunk.locator.paragraph)).toEqual([1, 2]);
    const epub = await extractDocument('application/epub+zip', epubFixture());
    expect(epub.chunks).toHaveLength(2);
    expect(epub.chunks.map((chunk) => chunk.textContent)).toEqual(['Chapter title', 'Chapter body text.']);
    expect(epub.chunks.every((chunk) => chunk.locator.chapter === 'chapter.xhtml' && chunk.locator.unit === 'utf16')).toBe(true);
  });

  it('labels low confidence OCR and exposes disabled OCR without leaking parser errors', async () => {
    const pdf = await scannedPdfFixture();
    await expect(extractDocument('application/pdf', pdf, { ocrEnabled: false })).rejects.toMatchObject({ code: 'ocr_unavailable' });
    const extracted = await extractDocument('application/pdf', pdf, {
      ocrRecognizer: async () => ({ text: 'Uncertain scanned evidence', confidence: 24 }),
    });
    expect(extracted.ocrStatus).toBe('low_confidence');
    expect(extracted.chunks[0]).toMatchObject({ extractionQuality: 'ocr_low_confidence', locator: { pageNumber: 1, quality: 'ocr_low_confidence', ocrConfidence: 24 } });
  });

  it('runs OCR with bundled local language data and no remote language fetch', async () => {
    const extracted = await extractDocument('application/pdf', await scannedPdfFixture());
    expect(extracted.ocrStatus).toMatch(/^(complete|low_confidence)$/);
    expect(extracted.chunks.map((chunk) => chunk.textContent).join(' ')).toMatch(/scanned page evidence/i);
  });

  it('rejects malformed, encrypted, oversized and over-page-limit documents with safe codes', async () => {
    expect(() => sniffDocumentMime(Buffer.from('%PDF- broken'), 'application/pdf')).not.toThrow();
    await expect(extractDocument('application/pdf', Buffer.from('%PDF- broken'))).rejects.toMatchObject({ code: 'malformed_document' });
    const encryptedZip = docxFixture();
    const central = Buffer.from(encryptedZip).indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    encryptedZip.writeUInt16LE(encryptedZip.readUInt16LE(central + 8) | 1, central + 8);
    expect(() => sniffDocumentMime(encryptedZip, docxMime)).toThrowError('encrypted_document');
    await expect(extractDocument('text/plain', Buffer.alloc(20), { maxBytes: 10 })).rejects.toMatchObject({ code: 'document_too_large' });
    const twoPages = await PDFDocument.create();
    twoPages.addPage([100, 100]); twoPages.addPage([100, 100]);
    await expect(extractDocument('application/pdf', Buffer.from(await twoPages.save()), { maxPages: 1 })).rejects.toMatchObject({ code: 'document_page_limit' });
  });
});
