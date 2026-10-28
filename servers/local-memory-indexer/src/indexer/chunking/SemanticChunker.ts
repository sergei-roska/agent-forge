import { DEFAULT_MAX_CHUNK_CHARS } from '../../constants.js';

export interface TextChunk {
  start_line: number; // 1-based
  end_line: number;
  raw_text: string;
}

interface ParagraphRange {
  start: number;
  end: number;
}

/**
 * Paragraph-aware chunker for prose text (md, txt, rst, html, xml).
 * Source offsets are retained through trimming and splitting so line metadata
 * always refers to the original input.
 */
export class SemanticChunker {
  private readonly maxChars: number;

  constructor(opts: { maxChars?: number } = {}) {
    this.maxChars = Math.max(1, opts.maxChars ?? DEFAULT_MAX_CHUNK_CHARS);
  }

  chunk(text: string): TextChunk[] {
    const paragraphs = this.splitParagraphs(text);
    const lineStarts = getLineStarts(text);
    const chunks: TextChunk[] = [];
    let bufferStart: number | null = null;
    let bufferEnd = 0;

    const flush = () => {
      if (bufferStart === null) return;
      chunks.push(this.makeChunk(text, bufferStart, bufferEnd, lineStarts));
      bufferStart = null;
    };

    for (const paragraph of paragraphs) {
      const paragraphLength = paragraph.end - paragraph.start;
      if (paragraphLength > this.maxChars) {
        flush();
        chunks.push(...this.splitOversizedParagraph(text, paragraph, lineStarts));
        continue;
      }

      const combinedLength = bufferStart === null
        ? paragraphLength
        : paragraph.end - bufferStart;
      if (bufferStart !== null && combinedLength > this.maxChars) {
        flush();
        bufferStart = paragraph.start;
      } else if (bufferStart === null) {
        bufferStart = paragraph.start;
      }
      bufferEnd = paragraph.end;
    }

    flush();
    return chunks;
  }

  private splitParagraphs(text: string): ParagraphRange[] {
    const result: ParagraphRange[] = [];
    const separators = /\n{2,}/g;
    let blockStart = 0;

    const addTrimmedBlock = (start: number, end: number) => {
      while (start < end && /\s/.test(text[start]!)) start++;
      while (end > start && /\s/.test(text[end - 1]!)) end--;
      if (start < end) result.push({ start, end });
    };

    for (const match of text.matchAll(separators)) {
      const separatorStart = match.index!;
      addTrimmedBlock(blockStart, separatorStart);
      blockStart = separatorStart + match[0].length;
    }
    addTrimmedBlock(blockStart, text.length);
    return result;
  }

  private splitOversizedParagraph(
    text: string,
    paragraph: ParagraphRange,
    lineStarts: number[],
  ): TextChunk[] {
    const result: TextChunk[] = [];
    let cursor = paragraph.start;

    while (cursor < paragraph.end) {
      const limit = Math.min(cursor + this.maxChars, paragraph.end);
      const end = limit === paragraph.end ? limit : this.findCut(text, cursor, limit);
      result.push(this.makeChunk(text, cursor, end, lineStarts));
      cursor = end;
    }

    return result;
  }

  private findCut(text: string, start: number, limit: number): number {
    for (let i = limit - 1; i > start + (limit - start) / 2; i--) {
      if (/[.!?]/.test(text[i]!) && /\s/.test(text[i + 1] ?? '')) return i + 1;
    }
    for (let i = limit - 1; i > start + (limit - start) / 2; i--) {
      if (/\s/.test(text[i]!)) return i + 1;
    }
    return limit;
  }

  private makeChunk(text: string, start: number, end: number, lineStarts: number[]): TextChunk {
    return {
      start_line: lineAt(lineStarts, start),
      end_line: lineAt(lineStarts, Math.max(start, end - 1)),
      raw_text: text.slice(start, end),
    };
  }
}

function getLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAt(lineStarts: number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (lineStarts[middle]! <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Strip HTML/XML tags, decode common entities, then chunk. */
export function stripMarkup(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
