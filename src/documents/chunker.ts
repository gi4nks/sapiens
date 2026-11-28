import { createHash } from 'node:crypto';

export interface DocumentChunkDraft {
  ordinal: number;
  textContent: string;
  sha256: string;
  locator: {
    paragraph: number;
    startOffset: number;
    endOffset: number;
  };
}

/** Splits document text deterministically into bounded chunks with paragraph/offset locators. */
export function chunkDocumentText(text: string, maxChunkChars = 800): DocumentChunkDraft[] {
  if (!Number.isInteger(maxChunkChars) || maxChunkChars < 2) throw new Error('invalid_chunk_size');
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: DocumentChunkDraft[] = [];
  let offset = 0;
  let paragraphIndex = 0;

  for (const rawParagraph of paragraphs) {
    const paragraph = rawParagraph.trim();
    if (!paragraph) {
      offset += rawParagraph.length + 2;
      continue;
    }

    if (paragraph.length <= maxChunkChars) {
      const startOffset = normalized.indexOf(paragraph, offset);
      const endOffset = startOffset + paragraph.length;
      chunks.push({
        ordinal: chunks.length,
        textContent: paragraph,
        sha256: createHash('sha256').update(paragraph).digest('hex'),
        locator: { paragraph: paragraphIndex, startOffset, endOffset },
      });
      offset = endOffset;
    } else {
      let cursor = 0;
      const baseStart = normalized.indexOf(paragraph, offset);
      while (cursor < paragraph.length) {
        let end = Math.min(cursor + maxChunkChars, paragraph.length);
        // Offsets use UTF-16 code units, but never split a surrogate pair.
        if (end < paragraph.length && /[\uD800-\uDBFF]/.test(paragraph[end - 1]!) && /[\uDC00-\uDFFF]/.test(paragraph[end]!)) end--;
        const rawSlice = paragraph.slice(cursor, end);
        const slice = rawSlice.trim();
        if (slice) {
          const startOffset = baseStart + cursor + rawSlice.indexOf(slice);
          const endOffset = startOffset + slice.length;
          chunks.push({
            ordinal: chunks.length,
            textContent: slice,
            sha256: createHash('sha256').update(slice).digest('hex'),
            locator: { paragraph: paragraphIndex, startOffset, endOffset },
          });
        }
        cursor = end;
      }
      offset = baseStart + paragraph.length;
    }
    paragraphIndex++;
  }

  return chunks;
}
