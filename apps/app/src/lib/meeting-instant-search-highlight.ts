// SPDX-License-Identifier: AGPL-3.0-only
// Pure O(n) ReDoS-safe Vietnamese instant-search highlighter and ?t= deep-link parser (Initiative 4K-1, #12968).
// Supports exact diacritic matches and folded Vietnamese diacritic-tolerant matches (NFC, NFD, d/D stroke,
// up to 8 query tokens), snippet windowing (~160 chars centered around the first matched span), and zero HTML
// injection (returns plain text runs rendered as React children).

export const INSTANT_SEARCH_MAX_TOKENS = 8;
export const INSTANT_SEARCH_SNIPPET_WINDOW = 160;
export const DEEP_LINK_SECONDS_MAX = 86_400;

export interface HighlightSpan {
  readonly text: string;
  readonly mark: boolean;
  readonly exact: boolean;
}

export interface HighlightSnippetOptions {
  readonly maxLength?: number | undefined;
  readonly maxTokens?: number | undefined;
}

interface QueryToken {
  readonly exact: string;
  readonly folded: string;
}

interface WordSpan {
  readonly start: number;
  readonly end: number;
  readonly mark: boolean;
  readonly exact: boolean;
}

const SINGLE_WORD_CHAR_RE = /^[\p{L}\p{M}\p{N}]$/u;
const SINGLE_MARK_CHAR_RE = /^\p{M}$/u;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const LINE_BREAK_RE = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_CONTROL_RE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;

function isWordCodePoint(cp: string): boolean {
  return SINGLE_WORD_CHAR_RE.test(cp);
}

function isCombiningMarkCodePoint(cp: string): boolean {
  return SINGLE_MARK_CHAR_RE.test(cp);
}

function isWhitespaceCodeUnit(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Normalizes a string into lower-cased Vietnamese exact-diacritic NFC form.
 * Preserves diacritics and d-stroke so exact matches can be distinguished from folded matches.
 */
export function normalizeExactVietnamese(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  return value.normalize('NFC').toLowerCase();
}

/**
 * Folds Vietnamese diacritics and d/D stroke (U+0111/U+0110) in linear time.
 * Handles both NFC and NFD input deterministically.
 */
export function foldVietnameseText(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replaceAll('\u0111', 'd')
    .replaceAll('\u0110', 'd')
    .toLowerCase();
}

/**
 * Strictly validates `?t=` deep-link seconds as an integer in `[0, 86400]`.
 * Rejects decimals, negative numbers, non-digits, signs, scientific notation, NaN, and Infinity.
 */
export function parseDeepLinkSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > DEEP_LINK_SECONDS_MAX) return null;
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 10) return null;
  let value = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) return null;
    value = value * 10 + (code - 48);
    if (value > DEEP_LINK_SECONDS_MAX) return null;
  }
  return value;
}

/**
 * Linear O(n) tokenizer extracting up to `maxTokens` (default 8) deduplicated query tokens.
 */
export function tokenizeInstantSearchQuery(
  query: string,
  maxTokens: number = INSTANT_SEARCH_MAX_TOKENS,
): QueryToken[] {
  if (typeof query !== 'string' || query === '') return [];
  const cap = Number.isInteger(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, INSTANT_SEARCH_MAX_TOKENS) : INSTANT_SEARCH_MAX_TOKENS;
  const cleaned = query.replace(LINE_BREAK_RE, ' ').replace(UNSAFE_CONTROL_RE, '');
  const tokens: QueryToken[] = [];
  const seen = new Set<string>();
  let wordStart = -1;
  let i = 0;

  const flushWord = (end: number) => {
    if (wordStart < 0 || end <= wordStart) return;
    const rawWord = cleaned.slice(wordStart, end);
    wordStart = -1;
    const exact = normalizeExactVietnamese(rawWord);
    const folded = foldVietnameseText(rawWord);
    if (folded === '' || exact === '') return;
    const dedupeKey = `${exact}\u0000${folded}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    tokens.push({ exact, folded });
  };

  while (i < cleaned.length && tokens.length < cap) {
    const cp = cleaned.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    const ch = cleaned.slice(i, i + step);
    if (isWordCodePoint(ch)) {
      if (wordStart < 0) wordStart = i;
    } else if (wordStart >= 0) {
      flushWord(i);
      if (tokens.length >= cap) break;
    }
    i += step;
  }
  if (wordStart >= 0 && tokens.length < cap) {
    flushWord(cleaned.length);
  }
  return tokens;
}

function snapStartSafe(text: string, rawStart: number): number {
  let pos = Math.max(0, Math.min(rawStart, text.length));
  // Never start on a trailing low surrogate.
  if (pos > 0 && pos < text.length) {
    const code = text.charCodeAt(pos);
    if (code >= 0xdc00 && code <= 0xdfff) {
      pos += 1;
    }
  }
  // Never start on a combining mark (NFD safety).
  while (pos < text.length) {
    const cp = text.codePointAt(pos);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    if (!isCombiningMarkCodePoint(text.slice(pos, pos + step))) break;
    pos += step;
  }
  return pos;
}

function snapEndSafe(text: string, rawEnd: number): number {
  let pos = Math.max(0, Math.min(rawEnd, text.length));
  // Never end between a high surrogate and its low surrogate.
  if (pos > 0 && pos < text.length) {
    const prev = text.charCodeAt(pos - 1);
    const curr = text.charCodeAt(pos);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      pos -= 1;
    }
  }
  // Include trailing combining marks that attach to the preceding base character.
  while (pos < text.length) {
    const cp = text.codePointAt(pos);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    if (!isCombiningMarkCodePoint(text.slice(pos, pos + step))) break;
    pos += step;
  }
  return pos;
}

function computeSnippetWindow(
  text: string,
  firstMatch: WordSpan | null,
  maxLength: number,
): { start: number; end: number; prefixEllipsis: boolean; suffixEllipsis: boolean } {
  if (!Number.isFinite(maxLength) || maxLength <= 0 || text.length <= maxLength) {
    return { start: 0, end: text.length, prefixEllipsis: false, suffixEllipsis: false };
  }
  const limit = Math.max(16, Math.floor(maxLength));
  let start = 0;
  let end = Math.min(text.length, limit);

  if (firstMatch) {
    const matchCenter = Math.floor((firstMatch.start + firstMatch.end) / 2);
    start = Math.max(0, matchCenter - Math.floor(limit / 2));
    end = start + limit;
    if (end > text.length) {
      end = text.length;
      start = Math.max(0, end - limit);
    }
    if (start > firstMatch.start) {
      start = firstMatch.start;
      end = Math.min(text.length, start + limit);
    }
    if (end < firstMatch.end && firstMatch.end - start <= limit) {
      end = firstMatch.end;
    }
  }

  start = snapStartSafe(text, start);
  end = snapEndSafe(text, end);

  // Snap start forward to a nearby word boundary if it does not cross the first match.
  if (start > 0) {
    const maxSnap = firstMatch ? Math.min(start + 18, firstMatch.start) : Math.min(start + 18, end);
    for (let i = start; i < maxSnap; i += 1) {
      if (isWhitespaceCodeUnit(text.charCodeAt(i))) {
        let next = i + 1;
        while (next < maxSnap && isWhitespaceCodeUnit(text.charCodeAt(next))) next += 1;
        if (next < end) {
          start = snapStartSafe(text, next);
        }
        break;
      }
    }
  }

  // Snap end backward to a nearby word boundary if it stays past the first match.
  if (end < text.length) {
    const minSnap = firstMatch ? Math.max(end - 18, Math.min(firstMatch.end, end)) : Math.max(end - 18, start);
    for (let i = end - 1; i > minSnap; i -= 1) {
      if (isWhitespaceCodeUnit(text.charCodeAt(i))) {
        let prev = i;
        while (prev > minSnap && isWhitespaceCodeUnit(text.charCodeAt(prev - 1))) prev -= 1;
        if (prev > start) {
          end = snapEndSafe(text, prev);
        }
        break;
      }
    }
  }

  return {
    start,
    end,
    prefixEllipsis: start > 0,
    suffixEllipsis: end < text.length,
  };
}

/**
 * Pure O(n) Vietnamese instant-search highlighter with optional ~160-char snippet windowing.
 * Returns plain text runs `{ text, mark, exact }` rendered as React text children (never raw HTML sinks).
 */
export function highlightInstantSearchText(
  text: string,
  query: string,
  options?: HighlightSnippetOptions | undefined,
): HighlightSpan[] {
  if (typeof text !== 'string' || text === '') return [];
  const maxLength =
    options?.maxLength !== undefined ? options.maxLength : INSTANT_SEARCH_SNIPPET_WINDOW;
  const tokens = tokenizeInstantSearchQuery(query, options?.maxTokens);

  const matchedWords: WordSpan[] = [];
  if (tokens.length > 0) {
    let wordStart = -1;
    let i = 0;

    const evaluateWord = (end: number) => {
      if (wordStart < 0 || end <= wordStart) return;
      const start = wordStart;
      wordStart = -1;
      const slice = text.slice(start, end);
      const exactForm = normalizeExactVietnamese(slice);
      const foldedForm = foldVietnameseText(slice);
      if (foldedForm === '') return;

      let exactMatched = false;
      let foldedMatched = false;
      for (const token of tokens) {
        if (exactForm.startsWith(token.exact)) {
          exactMatched = true;
          break;
        }
        if (!foldedMatched && foldedForm.startsWith(token.folded)) {
          foldedMatched = true;
        }
      }
      if (exactMatched || foldedMatched) {
        matchedWords.push({ start, end, mark: true, exact: exactMatched });
      }
    };

    while (i < text.length) {
      const cp = text.codePointAt(i);
      if (cp === undefined) break;
      const step = cp > 0xffff ? 2 : 1;
      const ch = text.slice(i, i + step);
      if (isWordCodePoint(ch)) {
        if (wordStart < 0) wordStart = i;
      } else if (wordStart >= 0) {
        evaluateWord(i);
      }
      i += step;
    }
    if (wordStart >= 0) {
      evaluateWord(text.length);
    }
  }

  const firstMatch = matchedWords.length > 0 ? matchedWords[0]! : null;
  const win = computeSnippetWindow(text, firstMatch, maxLength);
  const result: HighlightSpan[] = [];

  const pushPlain = (segment: string) => {
    if (segment === '') return;
    const prev = result[result.length - 1];
    if (prev && !prev.mark) {
      result[result.length - 1] = { text: prev.text + segment, mark: false, exact: false };
    } else {
      result.push({ text: segment, mark: false, exact: false });
    }
  };

  if (win.prefixEllipsis) {
    pushPlain('...');
  }

  let cursor = win.start;
  for (const word of matchedWords) {
    if (word.end <= win.start) continue;
    if (word.start >= win.end) break;
    const clippedStart = Math.max(word.start, win.start);
    const clippedEnd = Math.min(word.end, win.end);
    if (clippedStart > cursor) {
      pushPlain(text.slice(cursor, clippedStart));
    }
    if (clippedEnd > clippedStart) {
      result.push({
        text: text.slice(clippedStart, clippedEnd),
        mark: true,
        exact: word.exact,
      });
      cursor = clippedEnd;
    }
  }

  if (cursor < win.end) {
    pushPlain(text.slice(cursor, win.end));
  }
  if (win.suffixEllipsis) {
    pushPlain('...');
  }

  return result;
}
