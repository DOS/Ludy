// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic client-side L30 smart transcript filters for Ludy Mobile (issue #9632, Refs #4889):
// pure VN/EN word and pattern detectors matching Web (`apps/app/src/lib/transcript-filters.ts`).
// Zero AI calls, zero server requests, nothing stored, and zero JS number arithmetic on monetary amounts.
// Hermes-safe (#11151): zero ES2018 Unicode property escapes and zero regex lookbehinds.

export const LINE_FILTERS = ['question', 'figure', 'date'] as const;
export type LineFilter = (typeof LINE_FILTERS)[number];

// Sorted Unicode code-point ranges for Hermes-safe character classification (matching model.ts #11131).
const UNICODE_DECIMAL_DIGIT_RANGES: readonly (readonly [number, number])[] = [
  [0x0030, 0x0039],
  [0x0660, 0x0669],
  [0x06f0, 0x06f9],
  [0x07c0, 0x07c9],
  [0x0966, 0x096f],
  [0x09e6, 0x09ef],
  [0x0a66, 0x0a6f],
  [0x0ae6, 0x0aef],
  [0x0b66, 0x0b6f],
  [0x0be6, 0x0bef],
  [0x0c66, 0x0c6f],
  [0x0ce6, 0x0cef],
  [0x0d66, 0x0d6f],
  [0x0de6, 0x0def],
  [0x0e50, 0x0e59],
  [0x0ed0, 0x0ed9],
  [0x0f20, 0x0f29],
  [0x1040, 0x1049],
  [0x1090, 0x1099],
  [0x17e0, 0x17e9],
  [0x1810, 0x1819],
  [0x1946, 0x194f],
  [0x19d0, 0x19d9],
  [0x1a80, 0x1a89],
  [0x1a90, 0x1a99],
  [0x1b50, 0x1b59],
  [0x1bb0, 0x1bb9],
  [0x1c40, 0x1c49],
  [0x1c50, 0x1c59],
  [0xa620, 0xa629],
  [0xa8d0, 0xa8d9],
  [0xa900, 0xa909],
  [0xa9d0, 0xa9d9],
  [0xa9f0, 0xa9f9],
  [0xaa50, 0xaa59],
  [0xabf0, 0xabf9],
  [0xff10, 0xff19],
  [0x104a0, 0x104a9],
  [0x10d30, 0x10d39],
  [0x10d40, 0x10d49],
  [0x11066, 0x1106f],
  [0x110f0, 0x110f9],
  [0x11136, 0x1113f],
  [0x111d0, 0x111d9],
  [0x112f0, 0x112f9],
  [0x11450, 0x11459],
  [0x114d0, 0x114d9],
  [0x11650, 0x11659],
  [0x116c0, 0x116c9],
  [0x116d0, 0x116e3],
  [0x11730, 0x11739],
  [0x118e0, 0x118e9],
  [0x11950, 0x11959],
  [0x11bf0, 0x11bf9],
  [0x11c50, 0x11c59],
  [0x11d50, 0x11d59],
  [0x11da0, 0x11da9],
  [0x11de0, 0x11de9],
  [0x11f50, 0x11f59],
  [0x16130, 0x16139],
  [0x16a60, 0x16a69],
  [0x16ac0, 0x16ac9],
  [0x16b50, 0x16b59],
  [0x16d70, 0x16d79],
  [0x1ccf0, 0x1ccf9],
  [0x1d7ce, 0x1d7ff],
  [0x1e140, 0x1e149],
  [0x1e2f0, 0x1e2f9],
  [0x1e4f0, 0x1e4f9],
  [0x1e5f1, 0x1e5fa],
  [0x1e950, 0x1e959],
  [0x1fbf0, 0x1fbf9],
];

const UNICODE_LETTER_RANGES: readonly (readonly [number, number])[] = [
  [0x0041, 0x005a],
  [0x0061, 0x007a],
  [0x00aa, 0x00aa],
  [0x00b5, 0x00b5],
  [0x00ba, 0x00ba],
  [0x00c0, 0x00d6],
  [0x00d8, 0x00f6],
  [0x00f8, 0x02c1],
  [0x02c6, 0x02d1],
  [0x02e0, 0x02e4],
  [0x02ec, 0x02ec],
  [0x02ee, 0x02ee],
  [0x0370, 0x0374],
  [0x0376, 0x0377],
  [0x037a, 0x037d],
  [0x037f, 0x037f],
  [0x0386, 0x0386],
  [0x0388, 0x038a],
  [0x038c, 0x038c],
  [0x038e, 0x03a1],
  [0x03a3, 0x0481],
  [0x048a, 0x052f],
  [0x05d0, 0x05ea],
  [0x05ef, 0x05f2],
  [0x0620, 0x064a],
  [0x066e, 0x066f],
  [0x0671, 0x06d3],
  [0x06d5, 0x06d5],
  [0x06e5, 0x06e6],
  [0x06ee, 0x06ef],
  [0x06fa, 0x06fc],
  [0x06ff, 0x06ff],
  [0x0904, 0x0939],
  [0x093d, 0x093d],
  [0x0950, 0x0950],
  [0x0958, 0x0961],
  [0x0971, 0x0980],
  [0x0e01, 0x0e30],
  [0x0e32, 0x0e33],
  [0x0e40, 0x0e46],
  [0x0e81, 0x0eb0],
  [0x0eb2, 0x0eb3],
  [0x0ebd, 0x0ebd],
  [0x0ec0, 0x0ec6],
  [0x1100, 0x115e],
  [0x1161, 0x11ff],
  [0x1780, 0x17b3],
  [0x17d7, 0x17d7],
  [0x17dc, 0x17dc],
  [0x1e00, 0x1eff],
  [0x2c60, 0x2c7f],
  [0x3041, 0x3096],
  [0x309d, 0x309f],
  [0x30a1, 0x30fa],
  [0x30fc, 0x30ff],
  [0x3131, 0x3163],
  [0x3165, 0x318e],
  [0x31f0, 0x31ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa720, 0xa7ff],
  [0xab30, 0xab6b],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xff21, 0xff3a],
  [0xff41, 0xff5a],
  [0xff66, 0xff9d],
  [0x20000, 0x2ebe0],
];

function inCodePointRanges(
  cp: number,
  ranges: readonly (readonly [number, number])[],
): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = ranges[mid];
    if (!range) return false;
    if (cp < range[0]) {
      hi = mid - 1;
    } else if (cp > range[1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isWhitespaceCodePoint(cp: number): boolean {
  return (
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x20 ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0xfeff
  );
}

// Exact code-point predicate for Unicode General Category Format (Cf).
function isFormatCodePoint(cp: number): boolean {
  return (
    cp === 0x00ad ||
    (cp >= 0x0600 && cp <= 0x0605) ||
    cp === 0x061c ||
    cp === 0x06dd ||
    cp === 0x070f ||
    cp === 0x0890 ||
    cp === 0x0891 ||
    cp === 0x08e2 ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    cp === 0xe0001 ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

/** Hermes-safe Unicode letter classifier covering Latin/Vietnamese, CJK, and common scripts. */
export function isUnicodeLetterCodePoint(cp: number): boolean {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return true;
  if (cp < 0xaa) return false;
  return inCodePointRanges(cp, UNICODE_LETTER_RANGES);
}

/** Hermes-safe Unicode number classifier (decimal digits, superscripts, vulgar fractions). */
export function isUnicodeNumberCodePoint(cp: number): boolean {
  if (cp >= 0x30 && cp <= 0x39) return true;
  if (cp < 0x00b2) return false;
  if (
    cp === 0x00b2 ||
    cp === 0x00b3 ||
    cp === 0x00b9 ||
    (cp >= 0x00bc && cp <= 0x00be) ||
    cp === 0x2070 ||
    (cp >= 0x2074 && cp <= 0x2079) ||
    (cp >= 0x2080 && cp <= 0x2089) ||
    (cp >= 0x2150 && cp <= 0x2189)
  ) {
    return true;
  }
  if (cp < 0x0660) return false;
  return inCodePointRanges(cp, UNICODE_DECIMAL_DIGIT_RANGES);
}

function isWordCodePoint(cp: number): boolean {
  return cp >= 0 && (isUnicodeLetterCodePoint(cp) || isUnicodeNumberCodePoint(cp));
}

function codePointBefore(text: string, index: number): number {
  if (index <= 0) return -1;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
    const prev = text.charCodeAt(index - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return 0x10000 + ((prev - 0xd800) << 10) + (code - 0xdc00);
    }
  }
  return code;
}

function codePointAtIndex(text: string, index: number): number {
  if (index >= text.length) return -1;
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) {
      return 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
    }
  }
  return code;
}

function skipWordCodePoints(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    let cp = code;
    let step = 1;
    let loneSurrogate = false;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          step = 2;
        } else {
          loneSurrogate = true;
        }
      } else {
        loneSurrogate = true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      loneSurrogate = true;
    }
    if (loneSurrogate || !isWordCodePoint(cp)) break;
    i += step;
  }
  return i > from ? i : from + 1;
}

function skipWhitespace(text: string, from: number): number {
  let i = from;
  while (i < text.length && isWhitespaceCodePoint(text.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

function isDateLeftDisallowed(cp: number): boolean {
  return (
    isWordCodePoint(cp) ||
    cp === 0x2f ||
    cp === 0x2e ||
    cp === 0x3a ||
    cp === 0x2d
  );
}

function isDateRightDisallowed(text: string, end: number): boolean {
  const nextCp = codePointAtIndex(text, end);
  if (nextCp === -1) return false;
  if (isWordCodePoint(nextCp) || nextCp === 0x2f || nextCp === 0x3a || nextCp === 0x2d) {
    return true;
  }
  return nextCp === 0x2e && end + 1 < text.length && isAsciiDigit(text.charCodeAt(end + 1));
}

function isQuantityLeftDisallowed(cp: number): boolean {
  return (
    isWordCodePoint(cp) ||
    cp === 0x2f ||
    cp === 0x3a ||
    cp === 0x2e ||
    cp === 0x2c ||
    cp === 0x2d
  );
}

/**
 * Strips lone UTF-16 surrogates, the full Unicode Tags block (U+E0000..U+E007F), Unicode Format
 * characters (Cf), and C0/C1 control characters, converting whitespace controls (tab, newline, CR,
 * VT, FF, NEL, LS, PS) to spaces so adjacent words stay separated.
 */
function stripLoneSurrogatesControlsAndFormat(text: string): string {
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        if ((cp >= 0xe0000 && cp <= 0xe007f) || isFormatCodePoint(cp)) {
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
        continue;
      }
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0x0d ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || isFormatCodePoint(code)) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

function safeText(text: unknown): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  return stripLoneSurrogatesControlsAndFormat(text).normalize('NFC');
}

function collapseNonWordRuns(text: string): string {
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    let cp = code;
    let step = 1;
    let loneSurrogate = false;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          step = 2;
        } else {
          loneSurrogate = true;
        }
      } else {
        loneSurrogate = true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      loneSurrogate = true;
    }
    if (!loneSurrogate && isWordCodePoint(cp)) {
      if (pendingSpace) {
        out += ' ';
        pendingSpace = false;
      }
      out += step === 2 ? text.slice(i, i + 2) : text.charAt(i);
    } else if (out.length > 0) {
      pendingSpace = true;
    }
    i += step;
  }
  return out;
}

// A line's words, lower case (already NFC from safeText, so "ai" is who, "ải" is not),
// punctuation read as a space, a space at each end so a whole word is found with its spaces.
function wordsOf(text: string): string {
  return ` ${collapseNonWordRuns(text.toLowerCase())} `;
}

const has = (words: string, phrase: string): boolean => words.includes(` ${phrase} `);
const hasAny = (words: string, phrases: readonly string[]): boolean =>
  phrases.some((p) => has(words, p));

// ---------------------------------------------------------------------------
// Questions

function isSentenceTerminator(code: number): boolean {
  return code === 0x2e || code === 0x21 || code === 0x3f || code === 0x2026;
}

// A sentence ends at . ! ? … followed by a space (so "3.5" and "9:30" stay whole).
function sentences(text: string): string[] {
  const result: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    if (
      isSentenceTerminator(text.charCodeAt(i)) &&
      i + 1 < text.length &&
      isWhitespaceCodePoint(text.charCodeAt(i + 1))
    ) {
      const piece = text.slice(start, i + 1).trim();
      if (piece !== '') result.push(piece);
      i = skipWhitespace(text, i + 1);
      start = i;
      continue;
    }
    i += 1;
  }
  const tail = text.slice(start).trim();
  if (tail !== '') result.push(tail);
  return result;
}

function stripStandaloneAI(text: string): string {
  let out = '';
  let chunkStart = 0;
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf('AI', pos);
    if (idx === -1) break;
    const prevCp = codePointBefore(text, idx);
    const nextCp = codePointAtIndex(text, idx + 2);
    if (!isWordCodePoint(prevCp) && !isWordCodePoint(nextCp)) {
      out += `${text.slice(chunkStart, idx)} `;
      chunkStart = idx + 2;
    }
    pos = idx + 2;
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

// Phrases that ask by themselves in Vietnamese.
const VI_ASKING: readonly string[] = [
  'bao nhiêu',
  'bao giờ',
  'bao lâu',
  'bao xa',
  'khi nào',
  'lúc nào',
  'ở đâu',
  'cái gì',
  'làm gì',
  'là gì',
  'việc gì',
  'chuyện gì',
  'thế nào',
  'như thế nào',
  'ra sao',
  'tại sao',
  'vì sao',
  'làm sao',
  'mấy giờ',
  'có phải',
  'phải không',
  'đúng không',
  'được không',
  'ai',
];

// The last word of a sentence that turns it into a question: "anh gửi báo giá chưa", "chị có đi không".
const VI_LAST_WORD: readonly string[] = ['không', 'chưa', 'nhỉ', 'hả', 'hử'];

// "bao nhiêu cũng được", "ở đâu cũng", "ai cũng biết": the same words said as "any", not as a question.
const ANY_AFTER: readonly string[] = ['cũng', 'nấy', 'đó', 'đấy', 'mà'];

// "không ai", "chẳng ai", "chưa ai", "không có ai", "đâu phải ai", "bất cứ ai", "dù thế nào":
// said as "nobody", "not yet anyone", "anyone", "however". ("có ai ở đó" alone still asks.)
const NOT_ASKING_BEFORE: readonly string[] = [
  'không',
  'không có',
  'không phải',
  'chẳng',
  'chẳng có',
  'chẳng phải',
  'chả',
  'chả có',
  'chả phải',
  'chưa',
  'chưa có',
  'chưa phải',
  'đâu có',
  'đâu phải',
  'bất cứ',
  'bất kỳ',
  'bất kể',
  'mọi',
  'dù',
  'cho dù',
  'bất luận',
  'dẫu',
];

// English: a question word that opens a sentence, or an auxiliary and its subject.
const EN_OPENING: readonly string[] = [
  'what',
  'when',
  'where',
  'why',
  'how',
  'who',
  'whom',
  'whose',
  'which',
];
const EN_AUX: readonly string[] = [
  'do you',
  'does it',
  'does he',
  'does she',
  'did you',
  'can you',
  'could you',
  'would you',
  'will you',
  'are you',
  'is it',
  'is there',
  'are there',
  'have you',
  'should we',
  'shall we',
];

function viAsks(words: string, stated: boolean): boolean {
  for (const phrase of VI_ASKING) {
    let from = 0;
    for (;;) {
      const at = words.indexOf(` ${phrase} `, from);
      if (at === -1) break;
      from = at + 1;
      const before = words.slice(0, at + 1);
      const after = words.slice(at + phrase.length + 1);
      if (ANY_AFTER.some((w) => after.startsWith(` ${w} `))) continue;
      if (NOT_ASKING_BEFORE.some((w) => before.endsWith(` ${w} `))) continue;
      // Earlier "dù"/"bất kể" in the sentence makes "thế nào" a "however".
      if (
        phrase.endsWith('thế nào') &&
        (has(before, 'dù') || has(before, 'bất kể') || has(before, 'bất luận'))
      ) {
        continue;
      }
      return true;
    }
  }
  // A bare answer ("Dạ không.", "Em chưa.") is not a question: the last-word rule needs at least three words.
  const parts = words.trim().split(' ');
  return !stated && parts.length >= 3 && VI_LAST_WORD.includes(parts[parts.length - 1] ?? '');
}

function enAsks(words: string): boolean {
  const trimmed = words.trimStart();
  return (
    EN_OPENING.some((w) => trimmed.startsWith(`${w} `)) ||
    EN_AUX.some((p) => trimmed.startsWith(`${p} `))
  );
}

/**
 * True when a sentence of the line asks something: ends with a question mark, or holds a
 * VN/EN question word/phrase and is not an indefinite ("any"/"nobody") expression.
 */
export function looksLikeQuestion(text: string): boolean {
  const raw = safeText(text);
  if (raw.trim() === '') return false;
  return sentences(raw).some((sentence) => {
    // A closing quote or bracket after the mark: "...đúng không?"
    if (/\?[\s"'”’)\]»]*$/u.test(sentence)) return true;
    // A full stop or exclamation mark ends a statement; the last-word rule below is for unmarked sentences.
    const stated = /[.!…][\s"'”’)\]»]*$/u.test(sentence);
    // "AI" in capitals is the product term, not "ai" (who).
    const words = wordsOf(stripStandaloneAI(sentence));
    return viAsks(words, stated) || enAsks(words);
  });
}

// ---------------------------------------------------------------------------
// Figures: money, percentages, quantities (token matching only; zero money arithmetic)

const NUMBER_WORDS =
  '(?:một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín|mười|mươi|vài|trăm|rưỡi)';
const AMOUNT = String.raw`\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d{1,15}(?:[.,]\d+)?`;
// Longest-first ordering ensures "đồng" and "đô" match before single-char "đ".
// Any valid "500 đô la" already matches "500 đô" followed by whitespace.
const CURRENCY_UNIT = String.raw`(?:đồng|đô|đ|₫|vnd|vnđ|usd|dollars?|euros?|eur)`;
const MAGNITUDE = String.raw`(?:triệu|tỷ|tỉ|nghìn|ngàn|k|tr)`;
const QUANTITY_UNIT = String.raw`(?:cái|chiếc|người|bộ|hộp|thùng|gói|suất|lô|đơn|hợp đồng|khách|nhân viên|kg|kí|ký|gam|lít|mét|cm|km|m2|m²|users?|seats?|licen[cs]es?|items?|units?|pieces?|pcs|orders?|people|hours?|minutes?|days?|weeks?|months?|giờ|phút|ngày|tuần|tháng(?!\s*\d))`;

const AMOUNT_PERCENT_RE = new RegExp(String.raw`(?:${AMOUNT})\s*(?:%|phần trăm|percent)`, 'iu');
const NUMBER_WORD_PERCENT_RE = new RegExp(String.raw`${NUMBER_WORDS}\s+phần trăm`, 'giu');
const DOLLAR_PREFIX_RE = new RegExp(String.raw`\$\s*(?:${AMOUNT})`, 'iu');
const DOLLAR_SUFFIX_RE = new RegExp(String.raw`(?:${AMOUNT})\s*\$`, 'iu');
const AMOUNT_CURRENCY_RE = new RegExp(String.raw`(?:${AMOUNT})\s*${CURRENCY_UNIT}`, 'giu');
const AMOUNT_MAGNITUDE_RE = new RegExp(String.raw`(?:${AMOUNT})\s*${MAGNITUDE}`, 'giu');
// Any 1..7 whitespace-separated number words before a magnitude word always ends with one
// number word preceded by non-word/whitespace; matching the adjacent pair is equivalent and O(n).
const WORD_MAGNITUDE_RE = new RegExp(
  String.raw`${NUMBER_WORDS}\s+(?:triệu|tỷ|tỉ|nghìn|ngàn)`,
  'giu',
);
const AMOUNT_QUANTITY_RE = new RegExp(String.raw`(?:${AMOUNT})\s*${QUANTITY_UNIT}`, 'giu');

function hasBoundedMatch(
  text: string,
  re: RegExp,
  leftAllowed: (cp: number) => boolean,
  rightAllowed: (cp: number) => boolean,
): boolean {
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (!leftAllowed(codePointBefore(text, start))) {
      re.lastIndex = skipWordCodePoints(text, start);
      continue;
    }
    if (rightAllowed(codePointAtIndex(text, end))) {
      return true;
    }
  }
  return false;
}

const allowAnyCodePoint = (): boolean => true;
const disallowWordCodePoint = (cp: number): boolean => !isWordCodePoint(cp);
const disallowLetterCodePoint = (cp: number): boolean =>
  cp === -1 || !isUnicodeLetterCodePoint(cp);
const disallowQuantityLeftCodePoint = (cp: number): boolean => !isQuantityLeftDisallowed(cp);

function matchesFigureRule(text: string): boolean {
  if (AMOUNT_PERCENT_RE.test(text)) return true;
  if (hasBoundedMatch(text, NUMBER_WORD_PERCENT_RE, disallowWordCodePoint, disallowWordCodePoint)) {
    return true;
  }
  if (DOLLAR_PREFIX_RE.test(text) || DOLLAR_SUFFIX_RE.test(text)) return true;
  if (hasBoundedMatch(text, AMOUNT_CURRENCY_RE, allowAnyCodePoint, disallowWordCodePoint)) {
    return true;
  }
  if (hasBoundedMatch(text, AMOUNT_MAGNITUDE_RE, allowAnyCodePoint, disallowLetterCodePoint)) {
    return true;
  }
  if (hasBoundedMatch(text, WORD_MAGNITUDE_RE, disallowWordCodePoint, disallowLetterCodePoint)) {
    return true;
  }
  if (
    hasBoundedMatch(
      text,
      AMOUNT_QUANTITY_RE,
      disallowQuantityLeftCodePoint,
      disallowWordCodePoint,
    )
  ) {
    return true;
  }
  return false;
}

// A bare number that is clearly a figure: a thousands or decimal separator, or at least three digits;
// not a date, a time, or a year after "năm".
const DATE_LIKE_SCAN_RE =
  /(?:(\d{4})([/.-])\d{2}\2\d{2}(?!\d)|(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{1,2}\.\d{1,2}\.\d{2,4}))/gu;
const TIME_LIKE = /\d{1,2}(?::\d{2}){1,2}|\d{1,2}h\d{0,2}/giu;
// Guard branch 1 with (?!\d) so 4+ decimal-place numbers like "0.1234567890123456" backtrack to branch 2.
const BARE_AMOUNT_RE = /\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?(?!\d)|\d{1,15}(?:[.,]\d+)?/gu;
const YEAR_LEAD_RE = /(?:^|\s)(?:năm|in|since|until|đến|từ|vào)$/u;

function scrubDateLike(text: string): string {
  DATE_LIKE_SCAN_RE.lastIndex = 0;
  let out = '';
  let chunkStart = 0;
  let match: RegExpExecArray | null;
  while ((match = DATE_LIKE_SCAN_RE.exec(text)) !== null) {
    const start = match.index;
    if (match[1] !== undefined && start > 0 && isAsciiDigit(text.charCodeAt(start - 1))) {
      DATE_LIKE_SCAN_RE.lastIndex = start + 1;
      continue;
    }
    out += `${text.slice(chunkStart, start)} `;
    chunkStart = start + match[0].length;
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

function isAmountChar(code: number): boolean {
  return isAsciiDigit(code) || code === 0x2e || code === 0x2c;
}

function bareFigure(text: string): boolean {
  const scrubbed = scrubDateLike(text).replace(TIME_LIKE, ' ');
  let i = 0;
  while (i < scrubbed.length) {
    if (!isAmountChar(scrubbed.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const runStart = i;
    while (i < scrubbed.length && isAmountChar(scrubbed.charCodeAt(i))) {
      i += 1;
    }
    const runEnd = i;
    let subStart = runStart;
    if (isWordCodePoint(codePointBefore(scrubbed, runStart))) {
      while (subStart < runEnd && isAsciiDigit(scrubbed.charCodeAt(subStart))) {
        subStart += 1;
      }
    }
    let subEnd = runEnd;
    if (isWordCodePoint(codePointAtIndex(scrubbed, runEnd))) {
      while (subEnd > subStart && isAsciiDigit(scrubbed.charCodeAt(subEnd - 1))) {
        subEnd -= 1;
      }
    }
    if (subStart >= subEnd) continue;
    const sub = scrubbed.slice(subStart, subEnd);
    BARE_AMOUNT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BARE_AMOUNT_RE.exec(sub)) !== null) {
      const value = match[0];
      const mStart = match.index;
      const mEnd = mStart + value.length;
      if (
        (mStart > 0 && isAsciiDigit(sub.charCodeAt(mStart - 1))) ||
        (mEnd < sub.length && isAsciiDigit(sub.charCodeAt(mEnd)))
      ) {
        let nextPos = mStart + 1;
        while (nextPos < sub.length && isAsciiDigit(sub.charCodeAt(nextPos))) {
          nextPos += 1;
        }
        BARE_AMOUNT_RE.lastIndex = nextPos;
        continue;
      }
      if (value.length === 4 && /^\d{4}$/u.test(value)) {
        let ws = subStart + mStart;
        while (ws > 0 && isWhitespaceCodePoint(scrubbed.charCodeAt(ws - 1))) {
          ws -= 1;
        }
        const beforeWindow = scrubbed.slice(Math.max(0, ws - 8), ws).toLowerCase();
        if (YEAR_LEAD_RE.test(beforeWindow)) continue;
      }
      if (/[.,]/u.test(value) || value.length >= 3) return true;
    }
  }
  return false;
}

/**
 * True when the line holds a money amount, a percentage, a quantity with its unit, or a plain figure.
 * Amounts are matched as text tokens only and never converted to JS numbers.
 */
export function hasFigure(text: string): boolean {
  const raw = safeText(text);
  if (raw.trim() === '') return false;
  return matchesFigureRule(raw) || bareFigure(raw);
}

// ---------------------------------------------------------------------------
// Dates and deadlines

const WEEKDAYS: readonly string[] = [
  'thứ hai',
  'thứ ba',
  'thứ tư',
  'thứ năm',
  'thứ sáu',
  'thứ bảy',
  'chủ nhật',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
];

const RELATIVE: readonly string[] = [
  'hôm nay',
  'hôm qua',
  'hôm kia',
  'ngày mai',
  'ngày kia',
  'sáng mai',
  'chiều mai',
  'tối mai',
  'sáng nay',
  'chiều nay',
  'tối nay',
  'tuần sau',
  'tuần tới',
  'tuần này',
  'tuần trước',
  'tháng sau',
  'tháng tới',
  'tháng này',
  'tháng trước',
  'cuối tuần',
  'cuối tháng',
  'đầu tháng',
  'cuối quý',
  'cuối năm',
  'năm sau',
  'năm tới',
  'today',
  'tomorrow',
  'yesterday',
  'tonight',
  'next week',
  'next month',
  'next quarter',
  'last week',
  'last month',
  'end of the week',
  'end of the month',
  'end of the quarter',
  'end of the year',
  'this week',
  'this month',
];

const DEADLINE: readonly string[] = [
  'hạn chót',
  'hạn cuối',
  'hạn nộp',
  'hạn thanh toán',
  'đến hạn',
  'quá hạn',
  'trước hạn',
  'deadline',
  'due date',
  'due by',
  'due on',
];

const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// Parses a 1-4 ASCII digit calendar field (day, month, year) without JS numeric coercion calls.
// Never used on monetary amounts.
function parseCalendarDigits(token: string): number {
  if (token.length === 0 || token.length > 4) return -1;
  let value = 0;
  for (let i = 0; i < token.length; i += 1) {
    const digit = token.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return -1;
    value = value * 10 + digit;
  }
  return value;
}

function parseCalendarYear(token: string): number {
  const value = parseCalendarDigits(token);
  if (value < 0) return -1;
  if (token.length === 2) return 2000 + value;
  if (token.length === 4) return value >= 1 ? value : -1;
  return -1;
}

/**
 * Pure Gregorian calendar check. Applies leap-year rules when year is provided;
 * allows Feb 29 when year is omitted (e.g. "29/02" or "Feb 29").
 */
function isValidDayMonth(day: number, month: number, year?: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  if (month === 2) {
    if (year === undefined) return day <= 29;
    if (year < 1) return false;
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return day <= (isLeap ? 29 : 28);
  }
  const maxDay = DAYS_IN_MONTH[month - 1] ?? 0;
  return day <= maxDay;
}

const MONTHS_EN = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;

const EN_MONTH_MAP: Readonly<Record<string, number>> = Object.assign(
  Object.create(null) as Record<string, number>,
  {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12,
  },
);

const VI_MONTH_WORDS: Readonly<Record<string, number>> = Object.assign(
  Object.create(null) as Record<string, number>,
  {
    'một': 1,
    'hai': 2,
    'ba': 3,
    'bốn': 4,
    'tư': 4,
    'năm': 5,
    'sáu': 6,
    'bảy': 7,
    'tám': 8,
    'chín': 9,
    'mười': 10,
    'mười một': 11,
    'mười hai': 12,
  },
);

const VI_SINGLE_MONTH_WORDS: readonly string[] = [
  'một',
  'hai',
  'ba',
  'bốn',
  'tư',
  'năm',
  'sáu',
  'bảy',
  'tám',
  'chín',
];

function parseViMonthOrQuarter(raw: string): number {
  const key = raw.toLowerCase().replace(/\s+/gu, ' ').trim();
  if (Object.hasOwn(VI_MONTH_WORDS, key)) return VI_MONTH_WORDS[key] ?? -1;
  return parseCalendarDigits(key);
}

function parseViMonthTokenAt(text: string, pos: number): { month: number; end: number } | null {
  if (pos >= text.length) return null;
  if (isAsciiDigit(text.charCodeAt(pos))) {
    let end = pos + 1;
    if (end < text.length && isAsciiDigit(text.charCodeAt(end))) {
      end += 1;
    }
    if (isWordCodePoint(codePointAtIndex(text, end))) return null;
    return { month: parseCalendarDigits(text.slice(pos, end)), end };
  }
  if (text.slice(pos, pos + 4).toLowerCase() === 'mười') {
    const afterMuoi = pos + 4;
    const p2 = skipWhitespace(text, afterMuoi);
    if (p2 > afterMuoi) {
      const nextWord = text.slice(p2, p2 + 3).toLowerCase();
      if (nextWord === 'một' && !isWordCodePoint(codePointAtIndex(text, p2 + 3))) {
        return { month: 11, end: p2 + 3 };
      }
      if (nextWord === 'hai' && !isWordCodePoint(codePointAtIndex(text, p2 + 3))) {
        return { month: 12, end: p2 + 3 };
      }
    }
    if (!isWordCodePoint(codePointAtIndex(text, afterMuoi))) {
      return { month: 10, end: afterMuoi };
    }
    return null;
  }
  for (const word of VI_SINGLE_MONTH_WORDS) {
    const end = pos + word.length;
    if (
      text.slice(pos, end).toLowerCase() === word &&
      !isWordCodePoint(codePointAtIndex(text, end))
    ) {
      return { month: VI_MONTH_WORDS[word] ?? -1, end };
    }
  }
  return null;
}

function startsWithViThangMonth(text: string, from: number): boolean {
  let p = skipWhitespace(text, from);
  if (p === from) return false;
  if (text.slice(p, p + 5).toLowerCase() !== 'tháng') return false;
  p += 5;
  const afterThang = p;
  p = skipWhitespace(text, p);
  if (p === afterThang || p >= text.length) return false;
  if (isAsciiDigit(text.charCodeAt(p))) {
    while (p < text.length && isAsciiDigit(text.charCodeAt(p))) {
      p += 1;
    }
    return !isWordCodePoint(codePointAtIndex(text, p));
  }
  if (text.slice(p, p + 4).toLowerCase() === 'mười') {
    const afterMuoi = p + 4;
    if (!isWordCodePoint(codePointAtIndex(text, afterMuoi))) {
      return true;
    }
    return false;
  }
  for (const word of VI_SINGLE_MONTH_WORDS) {
    const end = p + word.length;
    if (
      text.slice(p, end).toLowerCase() === word &&
      !isWordCodePoint(codePointAtIndex(text, end))
    ) {
      return true;
    }
  }
  return false;
}

function isPrecededByDay(text: string, thangStart: number): boolean {
  let p = thangStart;
  while (p > 0 && isWhitespaceCodePoint(text.charCodeAt(p - 1))) {
    p -= 1;
  }
  if (p === thangStart || p === 0) return false;
  const digitEnd = p;
  while (p > 0 && isAsciiDigit(text.charCodeAt(p - 1)) && digitEnd - p < 2) {
    p -= 1;
  }
  if (p === digitEnd) return false;
  return !isDateLeftDisallowed(codePointBefore(text, p));
}

// 15/12/2026, 15-12-2026, 15.12.2026 (consistent separators)
const DMY_DATE_RE = /(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})/gu;
// 2026-12-15, 2026/12/15, 2026.12.15 (consistent separators)
const YMD_DATE_RE = /(\d{4})([/.-])(\d{2})\2(\d{2})/gu;

// 15 tháng 12, ngày 15 tháng 12, 29 tháng 2 năm 2024, 15 tháng hai
const VI_DAY_MONTH_PREFIX_RE = /(\d{1,2})\s+tháng\s+/giu;

// ngày 15, mùng 5, mồng 5
const VI_DAY_ONLY_RE = /(?:ngày|mùng|mồng)\s+(\d{1,2})/giu;
const DAY_RANGE_DATE_TAIL_RE = /^[-.]\d{1,2}[-.]\d{2,4}/u;

// tháng 1..12, tháng một..mười hai
const VI_MONTH_PREFIX_RE = /tháng\s+/giu;

// quý 1..4, quý một..tư
const VI_QUARTER_RE = /quý\s+(\d{1,2}|một|hai|ba|bốn|tư)/giu;

// thứ 2 .. thứ 7
const VI_WEEKDAY_NUM_RE = /thứ\s+[2-7]/giu;

// 15 December, December 15, Dec 15th, Feb 29, 2024, 29 Feb 2025
const EN_MONTH_DAY_BASE_RE = new RegExp(
  String.raw`(?:(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTHS_EN})|(${MONTHS_EN})\s+(\d{1,2})(?:st|nd|rd|th)?)`,
  'giu',
);
const EN_SPACE_YEAR_RE = /^(?:19|20|21)\d{2}$/u;

function hasFullNumericDate(text: string): boolean {
  DMY_DATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DMY_DATE_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isDateLeftDisallowed(codePointBefore(text, start)) || isDateRightDisallowed(text, end)) {
      continue;
    }
    const day = parseCalendarDigits(match[1] ?? '');
    const month = parseCalendarDigits(match[3] ?? '');
    const year = parseCalendarYear(match[4] ?? '');
    if (year >= 1 && isValidDayMonth(day, month, year)) return true;
  }
  YMD_DATE_RE.lastIndex = 0;
  while ((match = YMD_DATE_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isDateLeftDisallowed(codePointBefore(text, start)) || isDateRightDisallowed(text, end)) {
      continue;
    }
    const year = parseCalendarYear(match[1] ?? '');
    const month = parseCalendarDigits(match[3] ?? '');
    const day = parseCalendarDigits(match[4] ?? '');
    if (year >= 1 && isValidDayMonth(day, month, year)) return true;
  }
  return false;
}

function parseOptionalViYear(text: string, from: number): number | undefined {
  let p = skipWhitespace(text, from);
  if (p === from) return undefined;
  if (text.slice(p, p + 3).toLowerCase() !== 'năm') return undefined;
  p += 3;
  const afterNam = p;
  p = skipWhitespace(text, p);
  if (p === afterNam || p >= text.length) return undefined;
  const digitStart = p;
  while (p < text.length && isAsciiDigit(text.charCodeAt(p))) {
    p += 1;
  }
  if (p - digitStart < 4) return undefined;
  if (isWordCodePoint(codePointAtIndex(text, p))) return undefined;
  return parseCalendarYear(text.slice(digitStart, p));
}

function hasVietnameseDate(text: string): boolean {
  if (hasBoundedMatch(text, VI_WEEKDAY_NUM_RE, disallowWordCodePoint, disallowWordCodePoint)) {
    return true;
  }

  VI_DAY_MONTH_PREFIX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VI_DAY_MONTH_PREFIX_RE.exec(text)) !== null) {
    const start = match.index;
    if (isDateLeftDisallowed(codePointBefore(text, start))) continue;
    const day = parseCalendarDigits(match[1] ?? '');
    const parsedMonth = parseViMonthTokenAt(text, start + match[0].length);
    if (!parsedMonth) continue;
    const year = parseOptionalViYear(text, parsedMonth.end);
    if (year !== -1 && isValidDayMonth(day, parsedMonth.month, year)) return true;
  }

  VI_DAY_ONLY_RE.lastIndex = 0;
  while ((match = VI_DAY_ONLY_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isWordCodePoint(codePointBefore(text, start))) {
      VI_DAY_ONLY_RE.lastIndex = skipWordCodePoints(text, start);
      continue;
    }
    if (isWordCodePoint(codePointAtIndex(text, end))) continue;
    if (
      text.charCodeAt(end) === 0x2f &&
      end + 1 < text.length &&
      isAsciiDigit(text.charCodeAt(end + 1))
    ) {
      continue;
    }
    if (DAY_RANGE_DATE_TAIL_RE.test(text.slice(end, end + 10))) continue;
    if (startsWithViThangMonth(text, end)) continue;
    const day = parseCalendarDigits(match[1] ?? '');
    if (day >= 1 && day <= 31) return true;
  }

  VI_MONTH_PREFIX_RE.lastIndex = 0;
  while ((match = VI_MONTH_PREFIX_RE.exec(text)) !== null) {
    const start = match.index;
    if (isWordCodePoint(codePointBefore(text, start))) {
      VI_MONTH_PREFIX_RE.lastIndex = skipWordCodePoints(text, start);
      continue;
    }
    if (isPrecededByDay(text, start)) continue;
    const parsedMonth = parseViMonthTokenAt(text, start + match[0].length);
    if (parsedMonth && parsedMonth.month >= 1 && parsedMonth.month <= 12) return true;
  }

  VI_QUARTER_RE.lastIndex = 0;
  while ((match = VI_QUARTER_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isWordCodePoint(codePointBefore(text, start))) {
      VI_QUARTER_RE.lastIndex = skipWordCodePoints(text, start);
      continue;
    }
    if (isWordCodePoint(codePointAtIndex(text, end))) continue;
    const quarter = parseViMonthOrQuarter(match[1] ?? '');
    if (quarter >= 1 && quarter <= 4) return true;
  }

  return false;
}

// Comma-separated years accept any 4+ digit year token (rejecting 5+ digit malformed years);
// space-separated years match plausible 19xx-21xx years so unrelated counts like "Feb 29 1500 units" stay valid.
function parseOptionalEnYear(text: string, from: number): number | undefined {
  let p = skipWhitespace(text, from);
  if (p < text.length && text.charCodeAt(p) === 0x2c) {
    p = skipWhitespace(text, p + 1);
    const digitStart = p;
    while (p < text.length && isAsciiDigit(text.charCodeAt(p))) {
      p += 1;
    }
    if (p - digitStart >= 4 && !isWordCodePoint(codePointAtIndex(text, p))) {
      return parseCalendarYear(text.slice(digitStart, p));
    }
    return undefined;
  }
  if (p > from && p + 4 <= text.length) {
    const token = text.slice(p, p + 4);
    if (EN_SPACE_YEAR_RE.test(token) && !isWordCodePoint(codePointAtIndex(text, p + 4))) {
      return parseCalendarYear(token);
    }
  }
  return undefined;
}

function hasEnglishMonthDay(text: string): boolean {
  EN_MONTH_DAY_BASE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EN_MONTH_DAY_BASE_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isWordCodePoint(codePointBefore(text, start))) {
      EN_MONTH_DAY_BASE_RE.lastIndex = skipWordCodePoints(text, start);
      continue;
    }
    if (isWordCodePoint(codePointAtIndex(text, end))) continue;
    let day = -1;
    let month = -1;
    if (match[1] !== undefined && match[2] !== undefined) {
      day = parseCalendarDigits(match[1]);
      month = EN_MONTH_MAP[match[2].toLowerCase()] ?? -1;
    } else if (match[3] !== undefined && match[4] !== undefined) {
      month = EN_MONTH_MAP[match[3].toLowerCase()] ?? -1;
      day = parseCalendarDigits(match[4]);
    }
    const year = parseOptionalEnYear(text, end);
    if (year !== -1 && isValidDayMonth(day, month, year)) return true;
  }
  return false;
}

// The words before a bare "15/12" that say it is a date; a day above 12 ("20/10") needs none.
const DATE_LEAD: readonly string[] = [
  'ngày',
  'mùng',
  'mồng',
  'vào',
  'trước',
  'đến',
  'tới',
  'hạn',
  'chốt',
  'hẹn',
  'on',
  'by',
  'before',
  'until',
  'due',
  'from',
  'từ',
];

// "1/2 ngày", "10/10 người": a slash pair followed by a count word is a ratio.
// Month branch puts 1[0-2] before 0?[1-9] with (?!\d) so /10, /11, /12 are never split on "1".
const SLASH_PAIR =
  /(0?[1-9]|[12]\d|3[01])\/(1[0-2]|0?[1-9])(?!\d)(?!\s*(?:%|ngày|tuần|tháng|người|giờ|phút|days?|weeks?|months?|people|hours?))/gu;

function previousWordBefore(text: string, beforeIndex: number): string {
  let end = beforeIndex;
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    let cp = code;
    let step = 1;
    let loneSurrogate = false;
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (end >= 2) {
        const prev = text.charCodeAt(end - 2);
        if (prev >= 0xd800 && prev <= 0xdbff) {
          cp = 0x10000 + ((prev - 0xd800) << 10) + (code - 0xdc00);
          step = 2;
        } else {
          loneSurrogate = true;
        }
      } else {
        loneSurrogate = true;
      }
    } else if (code >= 0xd800 && code <= 0xdbff) {
      loneSurrogate = true;
    }
    if (!loneSurrogate && isWordCodePoint(cp)) break;
    end -= step;
  }
  if (end <= 0) return '';
  let start = end;
  while (start > 0) {
    const code = text.charCodeAt(start - 1);
    let cp = code;
    let step = 1;
    let loneSurrogate = false;
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (start >= 2) {
        const prev = text.charCodeAt(start - 2);
        if (prev >= 0xd800 && prev <= 0xdbff) {
          cp = 0x10000 + ((prev - 0xd800) << 10) + (code - 0xdc00);
          step = 2;
        } else {
          loneSurrogate = true;
        }
      } else {
        loneSurrogate = true;
      }
    } else if (code >= 0xd800 && code <= 0xdbff) {
      loneSurrogate = true;
    }
    if (loneSurrogate || !isWordCodePoint(cp)) break;
    start -= step;
  }
  return text.slice(start, end).toLowerCase();
}

function slashDate(text: string): boolean {
  SLASH_PAIR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SLASH_PAIR.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isDateLeftDisallowed(codePointBefore(text, start)) || isDateRightDisallowed(text, end)) {
      continue;
    }
    const day = parseCalendarDigits(match[1] ?? '');
    const month = parseCalendarDigits(match[2] ?? '');
    if (!isValidDayMonth(day, month)) continue;
    if (day > 12) return true;
    const lead = previousWordBefore(text, start);
    if (lead !== '' && DATE_LEAD.includes(lead)) return true;
  }
  return false;
}

function stripStandalone247(text: string): string {
  let out = '';
  let chunkStart = 0;
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf('24/7', pos);
    if (idx === -1) break;
    const prevCp = codePointBefore(text, idx);
    const nextCp = codePointAtIndex(text, idx + 4);
    const prevBlocked = isWordCodePoint(prevCp) || prevCp === 0x2f;
    const nextBlocked = isWordCodePoint(nextCp) || nextCp === 0x2f;
    if (!prevBlocked && !nextBlocked) {
      out += `${text.slice(chunkStart, idx)} `;
      chunkStart = idx + 4;
    }
    pos = idx + 4;
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

/**
 * True when the line names a day, a date or a deadline: a weekday, "ngày mai", "15/12",
 * "ngày 15", "cuối tháng", "hạn chót", "next week".
 */
export function hasDate(text: string): boolean {
  const raw = safeText(text);
  if (raw.trim() === '') return false;
  // "24/7" is a round-the-clock service, not the 24th of July.
  const flat = stripStandalone247(raw);
  if (
    hasFullNumericDate(flat) ||
    hasVietnameseDate(flat) ||
    hasEnglishMonthDay(flat) ||
    slashDate(flat)
  ) {
    return true;
  }
  const words = wordsOf(flat);
  return hasAny(words, WEEKDAYS) || hasAny(words, RELATIVE) || hasAny(words, DEADLINE);
}

// ---------------------------------------------------------------------------

const DETECTORS: Readonly<Record<LineFilter, (text: string) => boolean>> = Object.assign(
  Object.create(null) as Record<LineFilter, (text: string) => boolean>,
  {
    question: looksLikeQuestion,
    figure: hasFigure,
    date: hasDate,
  },
);

function getDetector(filter: unknown): ((text: string) => boolean) | undefined {
  if (typeof filter !== 'string' || !Object.hasOwn(DETECTORS, filter)) return undefined;
  return DETECTORS[filter as LineFilter];
}

/** True when the line text passes the filter. Fails closed on unknown or prototype keys. */
export function lineMatches(filter: LineFilter, text: string): boolean {
  const detector = getDetector(filter);
  return detector ? detector(text) : false;
}

/** Counts how many lines pass each deterministic filter in a single pass. */
export function filterCounts(lines: readonly { text: string }[]): Record<LineFilter, number> {
  const counts: Record<LineFilter, number> = { question: 0, figure: 0, date: 0 };
  if (!Array.isArray(lines)) return counts;
  for (const line of lines) {
    if (!line || typeof line.text !== 'string') continue;
    for (const filter of LINE_FILTERS) {
      if (DETECTORS[filter](line.text)) counts[filter] += 1;
    }
  }
  return counts;
}

/** Filters transcript segments using the active L30 filter, or returns all segments when null. */
export function filterTranscriptSegments<T extends { text: string }>(
  segments: readonly T[],
  activeFilter: LineFilter | null,
): T[] {
  if (!Array.isArray(segments)) return [];
  if (activeFilter === null || activeFilter === undefined) return [...segments];
  const detector = getDetector(activeFilter);
  if (!detector) return [];
  return segments.filter(
    (segment) =>
      segment !== null &&
      segment !== undefined &&
      typeof segment.text === 'string' &&
      detector(segment.text),
  );
}
