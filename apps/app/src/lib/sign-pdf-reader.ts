// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for eSign Mobile Compact Reader Mode (#8120):
// paragraph grouping from pdf.js text items, Vietnamese-diacritic-aware search,
// and safe non-HTML highlight segment splitting.

export interface PdfTextItemLike {
  readonly str?: string;
  readonly hasEOL?: boolean;
  readonly transform?: readonly number[];
  readonly height?: number;
}

export interface ReaderSearchMatch {
  readonly page: number;
  readonly paragraphIndex: number;
  readonly matchCount: number;
}

export interface ReaderSearchResult {
  readonly query: string;
  readonly matches: readonly ReaderSearchMatch[];
  readonly totalMatches: number;
}

export interface HighlightSegment {
  readonly text: string;
  readonly highlight: boolean;
}

export type ReaderFontSize = 'sm' | 'base' | 'lg';

export const READER_FONT_SIZES: readonly ReaderFontSize[] = ['sm', 'base', 'lg'];

export function stepReaderFontSize(current: ReaderFontSize, delta: -1 | 1): ReaderFontSize {
  const index = READER_FONT_SIZES.indexOf(current);
  const nextIndex = Math.min(READER_FONT_SIZES.length - 1, Math.max(0, index + delta));
  return READER_FONT_SIZES[nextIndex] ?? 'base';
}

const CLOSING_PUNCTUATION_RE = /^[,.;:!?)\]}%]/;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isPdfTextItem(value: unknown): value is PdfTextItemLike & { readonly str: string } {
  return typeof value === 'object' && value !== null && 'str' in value && typeof (value as PdfTextItemLike).str === 'string';
}

function extractItemY(item: PdfTextItemLike): number | null {
  if (!Array.isArray(item.transform) || item.transform.length < 6) return null;
  const y = item.transform[5];
  return typeof y === 'number' && Number.isFinite(y) ? y : null;
}

function extractItemLineHeight(item: PdfTextItemLike): number | null {
  if (typeof item.height === 'number' && Number.isFinite(item.height) && item.height > 0) {
    return item.height;
  }
  if (Array.isArray(item.transform) && item.transform.length >= 4) {
    const scaleY = item.transform[3];
    if (typeof scaleY === 'number' && Number.isFinite(scaleY) && Math.abs(scaleY) > 0) {
      return Math.abs(scaleY);
    }
  }
  return null;
}

/**
 * Groups pdf.js `page.getTextContent().items` into clean, readable paragraphs
 * using Y-coordinate deltas and `hasEOL` flags.
 */
export function groupPdfTextItemsToParagraphs(items: readonly unknown[]): string[] {
  const paragraphs: string[] = [];
  let currentLines: string[] = [];
  let currentLine = '';
  let lastY: number | null = null;
  let lastLineHeight = 12;

  const flushLine = () => {
    const cleaned = normalizeWhitespace(currentLine);
    if (cleaned.length > 0) {
      currentLines.push(cleaned);
    }
    currentLine = '';
  };

  const flushParagraph = () => {
    flushLine();
    if (currentLines.length > 0) {
      const joined = normalizeWhitespace(currentLines.join(' '));
      if (joined.length > 0) {
        paragraphs.push(joined);
      }
      currentLines = [];
    }
  };

  for (const rawItem of items) {
    if (!isPdfTextItem(rawItem)) continue;
    const str = rawItem.str;
    const hasEOL = Boolean(rawItem.hasEOL);
    const y = extractItemY(rawItem);
    const height = extractItemLineHeight(rawItem);

    if (y !== null && lastY !== null) {
      const deltaY = Math.abs(lastY - y);
      const paragraphThreshold = Math.max(lastLineHeight * 1.65, 18);
      const lineThreshold = Math.max(lastLineHeight * 0.45, 4);
      if (deltaY > paragraphThreshold) {
        flushParagraph();
      } else if (deltaY > lineThreshold) {
        flushLine();
      }
    }

    if (str.trim().length === 0) {
      if (str.length > 0 && currentLine.length > 0 && !/\s$/.test(currentLine)) {
        currentLine += ' ';
      }
      if (hasEOL) {
        if (currentLine.trim().length === 0 && currentLines.length > 0) {
          flushParagraph();
        } else {
          flushLine();
        }
      }
    } else {
      if (currentLine.length === 0) {
        currentLine = str;
      } else if (/\s$/.test(currentLine) || /^\s/.test(str) || CLOSING_PUNCTUATION_RE.test(str)) {
        currentLine += str;
      } else {
        currentLine += ` ${str}`;
      }
      if (hasEOL) {
        flushLine();
      }
    }

    if (y !== null) {
      lastY = y;
    }
    if (height !== null) {
      lastLineHeight = height;
    }
  }

  flushParagraph();
  return paragraphs;
}

function isCombiningMarkCodePoint(cp: number): boolean {
  return cp >= 0x0300 && cp <= 0x036f;
}

function foldClusterForSearch(cluster: string): string {
  let out = '';
  for (const ch of cluster.normalize('NFD')) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isCombiningMarkCodePoint(cp)) continue;
    if (ch === 'đ' || ch === 'Đ') {
      out += 'd';
    } else {
      out += ch.toLowerCase();
    }
  }
  return out;
}

/**
 * Normalizes Vietnamese and Latin text for case-insensitive and diacritic-insensitive search
 * (e.g. "Hợp đồng" -> "hop dong", "ĐIỀU KHOẢN" -> "dieu khoan").
 */
export function normalizeVietnameseForSearch(text: string): string {
  return foldClusterForSearch(text);
}

interface FoldedTextIndex {
  readonly folded: string;
  readonly origStarts: readonly number[];
  readonly origEnds: readonly number[];
}

function buildFoldedTextIndex(text: string): FoldedTextIndex {
  let folded = '';
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  let i = 0;
  while (i < text.length) {
    const start = i;
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    i += cp > 0xffff ? 2 : 1;

    // Attach trailing combining diacritical marks to the same base span so highlights never split marks.
    while (i < text.length) {
      const nextCp = text.codePointAt(i);
      if (nextCp === undefined || !isCombiningMarkCodePoint(nextCp)) break;
      i += nextCp > 0xffff ? 2 : 1;
    }

    const end = i;
    const foldedCluster = foldClusterForSearch(text.slice(start, end));
    for (let j = 0; j < foldedCluster.length; j += 1) {
      folded += foldedCluster[j];
      origStarts.push(start);
      origEnds.push(end);
    }
  }

  return { folded, origStarts, origEnds };
}

/**
 * Searches extracted pages in ascending page & paragraph order using Vietnamese-diacritic-aware matching.
 */
export function searchReaderPages(
  pagesMap: ReadonlyMap<number, readonly string[]>,
  query: string,
): ReaderSearchResult {
  const trimmed = query.trim();
  const foldedQuery = normalizeVietnameseForSearch(trimmed);
  if (foldedQuery.length === 0) {
    return { query: '', matches: [], totalMatches: 0 };
  }

  const orderedPages = Array.from(pagesMap.keys()).sort((a, b) => a - b);
  const matches: ReaderSearchMatch[] = [];
  let totalMatches = 0;

  for (const page of orderedPages) {
    const paragraphs = pagesMap.get(page);
    if (!paragraphs || paragraphs.length === 0) continue;

    for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
      const paragraph = paragraphs[paragraphIndex];
      if (!paragraph) continue;
      const foldedParagraph = normalizeVietnameseForSearch(paragraph);
      let count = 0;
      let cursor = 0;

      while (cursor <= foldedParagraph.length - foldedQuery.length) {
        const hit = foldedParagraph.indexOf(foldedQuery, cursor);
        if (hit === -1) break;
        count += 1;
        cursor = hit + foldedQuery.length;
      }

      if (count > 0) {
        matches.push({ page, paragraphIndex, matchCount: count });
        totalMatches += count;
      }
    }
  }

  return { query: trimmed, matches, totalMatches };
}

/**
 * Splits a paragraph into plain and highlighted segments for safe React `<mark>` rendering
 * with zero raw HTML injection (renders React elements only).
 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  if (text.length === 0) return [];
  const foldedQuery = normalizeVietnameseForSearch(query.trim());
  if (foldedQuery.length === 0) {
    return [{ text, highlight: false }];
  }

  const { folded, origStarts, origEnds } = buildFoldedTextIndex(text);
  if (folded.length < foldedQuery.length) {
    return [{ text, highlight: false }];
  }

  const segments: HighlightSegment[] = [];
  let origCursor = 0;
  let searchCursor = 0;

  while (searchCursor <= folded.length - foldedQuery.length) {
    const hit = folded.indexOf(foldedQuery, searchCursor);
    if (hit === -1) break;

    const matchOrigStart = origStarts[hit];
    const matchOrigEnd = origEnds[hit + foldedQuery.length - 1];
    if (matchOrigStart === undefined || matchOrigEnd === undefined) break;

    if (matchOrigStart > origCursor) {
      segments.push({ text: text.slice(origCursor, matchOrigStart), highlight: false });
    }
    if (matchOrigEnd > matchOrigStart) {
      segments.push({ text: text.slice(matchOrigStart, matchOrigEnd), highlight: true });
    }
    origCursor = Math.max(origCursor, matchOrigEnd);
    searchCursor = hit + foldedQuery.length;
  }

  if (segments.length === 0) {
    return [{ text, highlight: false }];
  }
  if (origCursor < text.length) {
    segments.push({ text: text.slice(origCursor), highlight: false });
  }

  return segments;
}
