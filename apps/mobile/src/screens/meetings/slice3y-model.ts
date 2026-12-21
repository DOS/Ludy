// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers, sanitizers, builders, and role gates for Mobile Meetings Slice 3y (#9817, Refs #4889):
// (1) Overdue Action-Item Reminder Composer (Zalo 2,000-char safe, AI-off deterministic + optional Vy wording),
// (2) Speaker Talk-Time & Speaking Style Card (strictly factual transcript metrics, AI-off),
// (3) Owner/Admin Meetings Governance (Org Glossary CRUD up to 60 terms & Org External Minutes Links).

import type { Locale } from '../approvals/format.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';

// ---------------------------------------------------------------------------
// Shared constants (locked against contract schemas in meetings-contract-sync.test.ts)
// ---------------------------------------------------------------------------

export const REMINDER_ITEMS_MAX = 50;
export const REMINDER_MAX_CHARS = 2000;
export const REMINDER_GREETING_MAX = 100;
export const REMINDER_CLOSING_MAX = 200;
export const REMINDER_WORDS_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed'] as const;

export const SPEAKING_STYLE_SPEAKERS_MAX = 100;
export const SPEAKING_STYLE_TOP = 3;

export const GLOSSARY_TERM_MAX = 40;
export const GLOSSARY_TERMS_MAX = 60;
export const GLOSSARY_TERM_DIGITS_MAX = 4;

export const ORG_MINUTES_LINKS_MAX = 100;

// Sorted Unicode code-point ranges for Hermes-safe character classification (matching model.ts #11131).
// React Native Hermes rejects ES2018 Unicode property escapes and regex lookbehinds, so all helpers
// below use explicit UTF-16 code-unit loops and binary search over sorted code-point tables.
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

// Exact Unicode General_Category=Letter ranges across major living scripts (Latin, Vietnamese,
// Greek/Extended, Cyrillic/Extended, Armenian, Georgian, Hebrew, Arabic, Syriac, Thaana,
// Devanagari/Indic, Thai, Lao, Tibetan, Myanmar, Hangul Jamo U+1100..U+11FF inside 0x10fc..0x1248,
// Ethiopic, Cherokee, Khmer, Mongolian, Coptic, CJK iteration marks, Kana, Bopomofo, Hangul,
// and CJK Unified + Extensions B-I). Every range is strictly Unicode Letter (zero non-letters).
const UNICODE_LETTER_RANGES: readonly (readonly [number, number])[] = [
  [0x0041, 0x005a], [0x0061, 0x007a], [0x00aa, 0x00aa], [0x00b5, 0x00b5],
  [0x00ba, 0x00ba], [0x00c0, 0x00d6], [0x00d8, 0x00f6], [0x00f8, 0x02c1],
  [0x02c6, 0x02d1], [0x02e0, 0x02e4], [0x02ec, 0x02ec], [0x02ee, 0x02ee],
  [0x0370, 0x0374], [0x0376, 0x0377], [0x037a, 0x037d], [0x037f, 0x037f],
  [0x0386, 0x0386], [0x0388, 0x038a], [0x038c, 0x038c], [0x038e, 0x03a1],
  [0x03a3, 0x03f5], [0x03f7, 0x0481], [0x048a, 0x052f], [0x0531, 0x0556],
  [0x0559, 0x0559], [0x0560, 0x0588], [0x05d0, 0x05ea], [0x05ef, 0x05f2],
  [0x0620, 0x064a], [0x066e, 0x066f], [0x0671, 0x06d3], [0x06d5, 0x06d5],
  [0x06e5, 0x06e6], [0x06ee, 0x06ef], [0x06fa, 0x06fc], [0x06ff, 0x06ff],
  [0x0710, 0x0710], [0x0712, 0x072f], [0x074d, 0x07a5], [0x07b1, 0x07b1],
  [0x0904, 0x0939], [0x093d, 0x093d], [0x0950, 0x0950], [0x0958, 0x0961],
  [0x0971, 0x0980], [0x0985, 0x098c], [0x098f, 0x0990], [0x0993, 0x09a8],
  [0x09aa, 0x09b0], [0x09b2, 0x09b2], [0x09b6, 0x09b9], [0x09bd, 0x09bd],
  [0x09ce, 0x09ce], [0x09dc, 0x09dd], [0x09df, 0x09e1], [0x09f0, 0x09f1],
  [0x09fc, 0x09fc], [0x0a05, 0x0a0a], [0x0a0f, 0x0a10], [0x0a13, 0x0a28],
  [0x0a2a, 0x0a30], [0x0a32, 0x0a33], [0x0a35, 0x0a36], [0x0a38, 0x0a39],
  [0x0a59, 0x0a5c], [0x0a5e, 0x0a5e], [0x0a72, 0x0a74], [0x0a85, 0x0a8d],
  [0x0a8f, 0x0a91], [0x0a93, 0x0aa8], [0x0aaa, 0x0ab0], [0x0ab2, 0x0ab3],
  [0x0ab5, 0x0ab9], [0x0abd, 0x0abd], [0x0ad0, 0x0ad0], [0x0ae0, 0x0ae1],
  [0x0af9, 0x0af9], [0x0b05, 0x0b0c], [0x0b0f, 0x0b10], [0x0b13, 0x0b28],
  [0x0b2a, 0x0b30], [0x0b32, 0x0b33], [0x0b35, 0x0b39], [0x0b3d, 0x0b3d],
  [0x0b5c, 0x0b5d], [0x0b5f, 0x0b61], [0x0b71, 0x0b71], [0x0b83, 0x0b83],
  [0x0b85, 0x0b8a], [0x0b8e, 0x0b90], [0x0b92, 0x0b95], [0x0b99, 0x0b9a],
  [0x0b9c, 0x0b9c], [0x0b9e, 0x0b9f], [0x0ba3, 0x0ba4], [0x0ba8, 0x0baa],
  [0x0bae, 0x0bb9], [0x0bd0, 0x0bd0], [0x0c05, 0x0c0c], [0x0c0e, 0x0c10],
  [0x0c12, 0x0c28], [0x0c2a, 0x0c39], [0x0c3d, 0x0c3d], [0x0c58, 0x0c5a],
  [0x0c5c, 0x0c5d], [0x0c60, 0x0c61], [0x0c80, 0x0c80], [0x0c85, 0x0c8c],
  [0x0c8e, 0x0c90], [0x0c92, 0x0ca8], [0x0caa, 0x0cb3], [0x0cb5, 0x0cb9],
  [0x0cbd, 0x0cbd], [0x0cdc, 0x0cde], [0x0ce0, 0x0ce1], [0x0cf1, 0x0cf2],
  [0x0d04, 0x0d0c], [0x0d0e, 0x0d10], [0x0d12, 0x0d3a], [0x0d3d, 0x0d3d],
  [0x0d4e, 0x0d4e], [0x0d54, 0x0d56], [0x0d5f, 0x0d61], [0x0d7a, 0x0d7f],
  [0x0d85, 0x0d96], [0x0d9a, 0x0db1], [0x0db3, 0x0dbb], [0x0dbd, 0x0dbd],
  [0x0dc0, 0x0dc6], [0x0e01, 0x0e30], [0x0e32, 0x0e33], [0x0e40, 0x0e46],
  [0x0e81, 0x0e82], [0x0e84, 0x0e84], [0x0e86, 0x0e8a], [0x0e8c, 0x0ea3],
  [0x0ea5, 0x0ea5], [0x0ea7, 0x0eb0], [0x0eb2, 0x0eb3], [0x0ebd, 0x0ebd],
  [0x0ec0, 0x0ec4], [0x0ec6, 0x0ec6], [0x0edc, 0x0edf], [0x0f00, 0x0f00],
  [0x0f40, 0x0f47], [0x0f49, 0x0f6c], [0x0f88, 0x0f8c], [0x1000, 0x102a],
  [0x103f, 0x103f], [0x1050, 0x1055], [0x105a, 0x105d], [0x1061, 0x1061],
  [0x1065, 0x1066], [0x106e, 0x1070], [0x1075, 0x1081], [0x108e, 0x108e],
  [0x10a0, 0x10c5], [0x10c7, 0x10c7], [0x10cd, 0x10cd], [0x10d0, 0x10fa],
  [0x10fc, 0x1248], [0x124a, 0x124d], [0x1250, 0x1256], [0x1258, 0x1258],
  [0x125a, 0x125d], [0x1260, 0x1288], [0x128a, 0x128d], [0x1290, 0x12b0],
  [0x12b2, 0x12b5], [0x12b8, 0x12be], [0x12c0, 0x12c0], [0x12c2, 0x12c5],
  [0x12c8, 0x12d6], [0x12d8, 0x1310], [0x1312, 0x1315], [0x1318, 0x135a],
  [0x1380, 0x138f], [0x13a0, 0x13f5], [0x13f8, 0x13fd], [0x1780, 0x17b3],
  [0x17d7, 0x17d7], [0x17dc, 0x17dc], [0x1820, 0x1878], [0x1880, 0x1884],
  [0x1887, 0x18a8], [0x18aa, 0x18aa], [0x1c80, 0x1c8a], [0x1c90, 0x1cba],
  [0x1cbd, 0x1cbf], [0x1ce9, 0x1cec], [0x1cee, 0x1cf3], [0x1cf5, 0x1cf6],
  [0x1cfa, 0x1cfa], [0x1d00, 0x1dbf], [0x1e00, 0x1f15], [0x1f18, 0x1f1d],
  [0x1f20, 0x1f45], [0x1f48, 0x1f4d], [0x1f50, 0x1f57], [0x1f59, 0x1f59],
  [0x1f5b, 0x1f5b], [0x1f5d, 0x1f5d], [0x1f5f, 0x1f7d], [0x1f80, 0x1fb4],
  [0x1fb6, 0x1fbc], [0x1fbe, 0x1fbe], [0x1fc2, 0x1fc4], [0x1fc6, 0x1fcc],
  [0x1fd0, 0x1fd3], [0x1fd6, 0x1fdb], [0x1fe0, 0x1fec], [0x1ff2, 0x1ff4],
  [0x1ff6, 0x1ffc], [0x2c60, 0x2ce4], [0x2ceb, 0x2cee], [0x2cf2, 0x2cf3],
  [0x3005, 0x3006], [0x3041, 0x3096], [0x309d, 0x309f], [0x30a1, 0x30fa],
  [0x30fc, 0x30ff], [0x3105, 0x312f], [0x3131, 0x318e], [0x31a0, 0x31bf],
  [0x31f0, 0x31ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa640, 0xa66e],
  [0xa67f, 0xa69d], [0xa6a0, 0xa6e5], [0xa717, 0xa71f], [0xa722, 0xa788],
  [0xa78b, 0xa7dc], [0xa7f1, 0xa7ff], [0xab30, 0xab5a], [0xab5c, 0xab69],
  [0xac00, 0xd7a3], [0xf900, 0xfa6d], [0xfa70, 0xfad9], [0xff21, 0xff3a],
  [0xff41, 0xff5a], [0xff66, 0xff9d], [0x20000, 0x2a6df], [0x2a700, 0x2b81d],
  [0x2b820, 0x2cead], [0x2ceb0, 0x2ebe0], [0x2ebf0, 0x2ee5d], [0x2f800, 0x2fa1d],
  [0x30000, 0x3134a], [0x31350, 0x323af],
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

// Exact code-point predicate matching the shared server invisible/control sanitization class.
function isInvisibleCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f)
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

function isUnicodeLetterCodePoint(cp: number): boolean {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return true;
  if (cp < 0xaa) return false;
  return inCodePointRanges(cp, UNICODE_LETTER_RANGES);
}

function isUnicodeDecimalDigitCodePoint(cp: number): boolean {
  if (cp >= 0x30 && cp <= 0x39) return true;
  if (cp < 0x0660) return false;
  return inCodePointRanges(cp, UNICODE_DECIMAL_DIGIT_RANGES);
}

function hasControlOrLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      if (isInvisibleCodePoint(cp)) return true;
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (isInvisibleCodePoint(code)) return true;
  }
  return false;
}

function replaceUnsafeCharsWithSpace(
  raw: string,
  options: { keepNewline: boolean; includeFormat: boolean; stripBraces: boolean },
): string {
  if (raw.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isInvisibleCodePoint(cp) || (options.includeFormat && isFormatCodePoint(cp))) {
            out += `${raw.slice(chunkStart, i)} `;
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      out += `${raw.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += `${raw.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (options.keepNewline && code === 0x0a) {
      continue;
    }
    if (
      isInvisibleCodePoint(code) ||
      (options.includeFormat && isFormatCodePoint(code)) ||
      (options.stripBraces && (code === 0x7b || code === 0x7d))
    ) {
      out += `${raw.slice(chunkStart, i)} `;
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return raw;
  return out + raw.slice(chunkStart);
}

function hasUnicodeLetter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isUnicodeLetterCodePoint(cp)) return true;
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (isUnicodeLetterCodePoint(code)) return true;
  }
  return false;
}

function countUnicodeDecimalDigits(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isUnicodeDecimalDigitCodePoint(cp)) count += 1;
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (isUnicodeDecimalDigitCodePoint(code)) count += 1;
  }
  return count;
}

const UUID_PATTERN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const NAME_PLACEHOLDER_RE = /\{\{\s*name\s*\}\}/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveExpectedMeetingId(rawMeetingId: unknown, expectedMeetingId: string): string | null {
  const expected =
    typeof expectedMeetingId === 'string' ? expectedMeetingId.trim().toLowerCase() : '';
  if (!isValidUuid(expected)) return null;
  if (rawMeetingId === undefined || rawMeetingId === null) return expected;
  if (typeof rawMeetingId !== 'string') return null;
  const trimmed = rawMeetingId.trim();
  if (trimmed === '') return expected;
  if (!isValidUuid(trimmed)) return null;
  if (trimmed.toLowerCase() !== expected) return null;
  return expected;
}

function parseCalendarYmd(raw: string): { year: string; month: string; day: string } | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const match = ISO_DAY_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const time = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(time)) return null;
  const probe = new Date(time);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year: match[1], month: match[2], day: match[3] };
}

function sanitizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || hasControlOrLoneSurrogate(value)) return null;
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) return null;
  if (parseCalendarYmd(match[1]) === null) return null;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[7] !== undefined) {
    const offsetHour = Number(match[7]);
    const offsetMinute = match[8] !== undefined ? Number(match[8]) : 0;
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  return trimmed;
}

function cleanOneLine(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return replaceUnsafeCharsWithSpace(raw, {
    keepNewline: false,
    includeFormat: false,
    stripBraces: false,
  })
    .replace(/\s+/gu, ' ')
    .trim()
    .normalize('NFC');
}

function stripRawUuids(text: string): string {
  return text.replace(UUID_PATTERN_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

function cleanReminderLine(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return stripRawUuids(
    replaceUnsafeCharsWithSpace(raw.normalize('NFC'), {
      keepNewline: false,
      includeFormat: true,
      stripBraces: true,
    })
      .replace(/\s+/gu, ' ')
      .trim(),
  );
}

// ---------------------------------------------------------------------------
// 1. Overdue Action-Item Reminder Composer
// ---------------------------------------------------------------------------

export interface ReminderOverdueItem {
  itemId: string;
  title: string;
  dueOn: string;
}

export interface ReminderOverdueItems {
  meetingId: string;
  items: ReminderOverdueItem[];
}

export type ReminderLate = 'days' | 'week' | 'weeks';
export type ReminderLanguage = 'vi' | 'en';
export type ReminderWordsAiState = (typeof REMINDER_WORDS_AI_STATES)[number];

export interface ReminderWords {
  greeting: string;
  closing: string;
}

export interface ReminderWording {
  ai: ReminderWordsAiState;
  words: ReminderWords | null;
}

export interface MeetingReminderLabels {
  greeting: string;
  line: (title: string, due: string) => string;
  closing: string;
}

export interface MeetingReminderDraft {
  text: string;
  ok: boolean;
  length: number;
  fits: boolean;
}

export function canViewOverdueReminderCard(input: {
  role: OrgRole;
  hasPublishedMinutes: boolean;
  resultsRestricted?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return (
    input.role !== 'viewer' &&
    input.hasPublishedMinutes &&
    !input.resultsRestricted &&
    !input.accessRevoked
  );
}

/**
 * Formats an ISO calendar day ("2026-12-31") as "31/12/2026", or returns null for invalid dates.
 */
export function formatReminderDay(dueOn: string): string | null {
  const parsed = parseCalendarYmd(dueOn);
  if (parsed === null) return null;
  return `${parsed.day}/${parsed.month}/${parsed.year}`;
}

/**
 * Whole days elapsed since the due day began in Vietnam time (UTC+7); clamped to >= 0.
 */
export function computeDaysOverdue(dueOn: string, now: Date = new Date()): number {
  const parsed = parseCalendarYmd(dueOn);
  if (parsed === null) return 0;
  if (!(now instanceof Date)) return 0;
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return 0;
  const dueMs = Date.parse(`${parsed.year}-${parsed.month}-${parsed.day}T00:00:00+07:00`);
  if (!Number.isFinite(dueMs)) return 0;
  return Math.max(0, Math.floor((nowMs - dueMs) / 86_400_000));
}

/**
 * Maps overdue day count into the coarse lateness bucket sent to Vy wording (`days` | `week` | `weeks`).
 */
export function reminderLateOf(daysOverdue: number): ReminderLate {
  if (!Number.isFinite(daysOverdue)) return 'days';
  return daysOverdue <= 3 ? 'days' : daysOverdue <= 10 ? 'week' : 'weeks';
}

const EMPTY_REMINDER_DRAFT: MeetingReminderDraft = { text: '', ok: false, length: 0, fits: true };

/**
 * Pure deterministic builder mirroring the shared reminder draft rules:
 * enforces Zalo 2,000-char limit (never silently truncates), strips control/bidi/braces/UUIDs,
 * and refuses invalid due dates or unresolved name placeholders.
 */
export function buildMeetingReminderDraft(input: {
  title: string;
  dueOn: string;
  labels: MeetingReminderLabels;
  max?: number;
}): MeetingReminderDraft {
  const max =
    typeof input.max === 'number' && Number.isFinite(input.max) && input.max > 0
      ? input.max
      : REMINDER_MAX_CHARS;
  const title = cleanReminderLine(input.title);
  const day = formatReminderDay(input.dueOn);
  if (title === '' || day === null) return EMPTY_REMINDER_DRAFT;

  const greeting = cleanReminderLine(input.labels.greeting);
  const line = cleanReminderLine(input.labels.line(title, day));
  const closing = cleanReminderLine(input.labels.closing);
  if (line === '') return EMPTY_REMINDER_DRAFT;

  const text = [greeting, line, closing].filter((block) => block !== '').join('\n\n');
  if (NAME_PLACEHOLDER_RE.test(text)) return EMPTY_REMINDER_DRAFT;

  const length = Array.from(text).length;
  return {
    text,
    ok: true,
    length,
    fits: length <= max,
  };
}

/**
 * Sanitizes user-edited reminder text before copying or sharing: preserves paragraph breaks
 * while stripping control/bidi/invisible characters, braces, and accidental raw UUIDs.
 */
export function sanitizeReminderShareText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const normalized = replaceUnsafeCharsWithSpace(
    raw.normalize('NFC').replace(/\r\n?/g, '\n'),
    {
      keepNewline: true,
      includeFormat: true,
      stripBraces: true,
    },
  );
  const lines = normalized
    .split('\n')
    .map((line) => stripRawUuids(line.replace(/[ \t]+/gu, ' ').trim()));
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function sanitizeOverdueItems(
  raw: unknown,
  expectedMeetingId: string,
): ReminderOverdueItems | null {
  if (!isRecord(raw)) return null;
  const meetingId = resolveExpectedMeetingId(raw.meetingId, expectedMeetingId);
  if (meetingId === null) return null;
  if (!Array.isArray(raw.items)) return null;

  const items: ReminderOverdueItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    if (items.length >= REMINDER_ITEMS_MAX) break;
    if (!isRecord(entry)) continue;
    const itemId = typeof entry.itemId === 'string' ? entry.itemId.trim().toLowerCase() : '';
    const title = typeof entry.title === 'string' ? cleanOneLine(entry.title) : '';
    const dueOn = typeof entry.dueOn === 'string' ? entry.dueOn.trim() : '';
    if (!isValidUuid(itemId) || seen.has(itemId) || title === '' || formatReminderDay(dueOn) === null) {
      continue;
    }
    seen.add(itemId);
    items.push({ itemId, title, dueOn });
  }
  return { meetingId, items };
}

export function buildReminderWordsInput(input: {
  late: ReminderLate;
  language: ReminderLanguage;
}):
  | { ok: true; payload: { late: ReminderLate; language: ReminderLanguage } }
  | { ok: false; reason: 'invalid-input' } {
  if (input.late !== 'days' && input.late !== 'week' && input.late !== 'weeks') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.language !== 'vi' && input.language !== 'en') {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload: { late: input.late, language: input.language } };
}

export function sanitizeReminderWording(raw: unknown): ReminderWording | null {
  if (!isRecord(raw)) return null;
  const ai = raw.ai;
  if (typeof ai !== 'string' || !(REMINDER_WORDS_AI_STATES as readonly string[]).includes(ai)) {
    return null;
  }
  const state = ai as ReminderWordsAiState;
  if (state !== 'used') {
    return { ai: state, words: null };
  }
  if (!isRecord(raw.words)) {
    return { ai: 'failed', words: null };
  }
  const greeting = typeof raw.words.greeting === 'string' ? cleanReminderLine(raw.words.greeting) : '';
  const closing = typeof raw.words.closing === 'string' ? cleanReminderLine(raw.words.closing) : '';
  if (
    greeting === '' ||
    closing === '' ||
    Array.from(greeting).length > REMINDER_GREETING_MAX ||
    Array.from(closing).length > REMINDER_CLOSING_MAX
  ) {
    return { ai: 'failed', words: null };
  }
  return { ai: 'used', words: { greeting, closing } };
}

// ---------------------------------------------------------------------------
// 2. Speaker Talk-Time & Speaking Style Card
// ---------------------------------------------------------------------------

export type SpeakingStyleStage = 'draft' | 'published';
export type SpeakingStyleSort = 'talkTime' | 'wpm' | 'fillers' | 'stretch';

export interface FillerCount {
  word: string;
  count: number;
}

export interface SpeakerStyle {
  speaker: string;
  seconds: number;
  words: number;
  wordsPerMinute: number | null;
  fillerWords: number;
  fillerShare: number;
  fillerTop: FillerCount[];
  longestStretchSeconds: number;
}

export interface SpeakingStyle {
  meetingId: string;
  stage: SpeakingStyleStage;
  speakers: SpeakerStyle[];
}

export interface SpeakerStyleWithShare {
  style: SpeakerStyle;
  talkShare: number;
}

export function canViewSpeakingStyleCard(input: {
  role: OrgRole;
  hasTranscript: boolean;
  accessRevoked?: boolean;
}): boolean {
  return input.role !== 'viewer' && input.hasTranscript && !input.accessRevoked;
}

function clampNonNegNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function clampNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export function sanitizeSpeakingStyle(
  raw: unknown,
  expectedMeetingId: string,
): SpeakingStyle | null {
  if (!isRecord(raw)) return null;
  const meetingId = resolveExpectedMeetingId(raw.meetingId, expectedMeetingId);
  if (meetingId === null) return null;
  if (raw.stage !== 'draft' && raw.stage !== 'published') return null;
  if (!Array.isArray(raw.speakers)) return null;

  const speakers: SpeakerStyle[] = [];
  for (const entry of raw.speakers) {
    if (speakers.length >= SPEAKING_STYLE_SPEAKERS_MAX) break;
    if (!isRecord(entry)) continue;
    const rawSpeaker = typeof entry.speaker === 'string' ? cleanOneLine(entry.speaker) : '';
    const speaker = Array.from(rawSpeaker).slice(0, 200).join('');
    const seconds = clampNonNegNumber(entry.seconds);
    const words = clampNonNegInt(entry.words);
    const fillerWords = clampNonNegInt(entry.fillerWords);
    const rawShare = clampNonNegNumber(entry.fillerShare);
    const longestStretchSeconds = clampNonNegNumber(entry.longestStretchSeconds);
    if (
      seconds === null ||
      words === null ||
      fillerWords === null ||
      rawShare === null ||
      longestStretchSeconds === null
    ) {
      continue;
    }
    const fillerShare = Math.min(1, Math.max(0, rawShare));
    let wordsPerMinute: number | null = null;
    if (entry.wordsPerMinute !== null && entry.wordsPerMinute !== undefined) {
      const wpm = clampNonNegInt(entry.wordsPerMinute);
      if (wpm === null) continue;
      wordsPerMinute = wpm;
    }

    const fillerTop: FillerCount[] = [];
    if (Array.isArray(entry.fillerTop)) {
      for (const item of entry.fillerTop) {
        if (fillerTop.length >= SPEAKING_STYLE_TOP) break;
        if (!isRecord(item)) continue;
        const word = typeof item.word === 'string' ? cleanOneLine(item.word) : '';
        const count = clampNonNegInt(item.count);
        if (word === '' || Array.from(word).length > 40 || count === null || count < 1) continue;
        fillerTop.push({ word, count });
      }
    }

    speakers.push({
      speaker,
      seconds: Math.round(seconds * 10) / 10,
      words,
      wordsPerMinute,
      fillerWords,
      fillerShare,
      fillerTop,
      longestStretchSeconds: Math.round(longestStretchSeconds * 10) / 10,
    });
  }

  return {
    meetingId,
    stage: raw.stage,
    speakers,
  };
}

function finiteNonNegOrSentinel(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : -1;
}

function compareDesc(a: number, b: number): number {
  if (b === a) return 0;
  return b > a ? 1 : -1;
}

export function sortSpeakingStyleSpeakers(
  speakers: readonly SpeakerStyle[],
  sortBy: SpeakingStyleSort,
): SpeakerStyle[] {
  const indexed = speakers.map((style, index) => ({ style, index }));
  indexed.sort((left, right) => {
    const a = left.style;
    const b = right.style;
    if (sortBy === 'wpm') {
      const diff = compareDesc(
        finiteNonNegOrSentinel(a.wordsPerMinute),
        finiteNonNegOrSentinel(b.wordsPerMinute),
      );
      if (diff !== 0) return diff;
    } else if (sortBy === 'fillers') {
      const shareDiff = compareDesc(
        finiteNonNegOrSentinel(a.fillerShare),
        finiteNonNegOrSentinel(b.fillerShare),
      );
      if (shareDiff !== 0) return shareDiff;
      const countDiff = compareDesc(
        finiteNonNegOrSentinel(a.fillerWords),
        finiteNonNegOrSentinel(b.fillerWords),
      );
      if (countDiff !== 0) return countDiff;
    } else if (sortBy === 'stretch') {
      const stretchDiff = compareDesc(
        finiteNonNegOrSentinel(a.longestStretchSeconds),
        finiteNonNegOrSentinel(b.longestStretchSeconds),
      );
      if (stretchDiff !== 0) return stretchDiff;
    }
    const secondsDiff = compareDesc(
      finiteNonNegOrSentinel(a.seconds),
      finiteNonNegOrSentinel(b.seconds),
    );
    if (secondsDiff !== 0) return secondsDiff;
    const aSpeaker = typeof a.speaker === 'string' ? a.speaker : '';
    const bSpeaker = typeof b.speaker === 'string' ? b.speaker : '';
    const nameDiff = aSpeaker.localeCompare(bSpeaker, 'vi');
    if (nameDiff !== 0) return nameDiff;
    return left.index - right.index;
  });
  return indexed.map((entry) => entry.style);
}

function finitePosSeconds(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function attachSpeakerTalkShares(
  speakers: readonly SpeakerStyle[],
): SpeakerStyleWithShare[] {
  const totalSeconds = speakers.reduce((sum, s) => sum + finitePosSeconds(s.seconds), 0);
  const hasValidTotal = Number.isFinite(totalSeconds) && totalSeconds > 0;
  return speakers.map((style) => {
    const secs = finitePosSeconds(style.seconds);
    const ratio = hasValidTotal && secs > 0 ? secs / totalSeconds : 0;
    const talkShare = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    return { style, talkShare };
  });
}

export function formatSpeakingClock(seconds: number): string {
  const whole = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatSpeakingPercent(share: number, locale: Locale): string {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(share) ? share : 0));
  try {
    return `${new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(clamped * 100)}%`;
  } catch {
    return `${(clamped * 100).toFixed(1)}%`;
  }
}

/**
 * Formats strictly factual speaking-style metrics for 1-tap copy or native share.
 * Contains zero scoring/judgment, zero transcript text, zero control/bidi chars, and zero raw UUIDs.
 */
export function formatSpeakingStylePlainText(input: {
  meetingTitle: string;
  style: SpeakingStyle;
  locale: Locale;
  sortBy?: SpeakingStyleSort;
}): string | null {
  if (input.style.speakers.length === 0) return null;
  const sorted = sortSpeakingStyleSpeakers(input.style.speakers, input.sortBy ?? 'talkTime');
  const withShares = attachSpeakerTalkShares(sorted);
  const isVi = input.locale === 'vi';
  const cleanTitle =
    typeof input.meetingTitle === 'string' ? cleanOneLine(stripRawUuids(input.meetingTitle)) : '';
  const heading = isVi ? 'Nhịp nói & phân bổ thời lượng' : 'Talk time & speaking pace';
  const stageLabel =
    input.style.stage === 'draft'
      ? isVi
        ? 'Bản nháp'
        : 'Draft'
      : isVi
        ? 'Đã xuất bản'
        : 'Published';

  const lines: string[] = [cleanTitle ? `${heading}: ${cleanTitle} (${stageLabel})` : `${heading} (${stageLabel})`];
  for (const { style, talkShare } of withShares) {
    const name =
      (typeof style.speaker === 'string' ? cleanOneLine(stripRawUuids(style.speaker)) : '') ||
      (isVi ? 'Người nói' : 'Speaker');
    const talkTime = `${formatSpeakingClock(style.seconds)} (${formatSpeakingPercent(talkShare, input.locale)})`;
    const validWpm = clampNonNegInt(style.wordsPerMinute);
    const pace =
      validWpm === null
        ? isVi
          ? 'chưa đủ thời lượng'
          : 'not enough talk time'
        : isVi
          ? `${validWpm} từ/phút`
          : `${validWpm} wpm`;
    const safeFillerWords = clampNonNegInt(style.fillerWords) ?? 0;
    const fillers = isVi
      ? `${safeFillerWords} từ đệm (${formatSpeakingPercent(style.fillerShare, input.locale)})`
      : `${safeFillerWords} fillers (${formatSpeakingPercent(style.fillerShare, input.locale)})`;
    const safeTopEntries: string[] = [];
    if (Array.isArray(style.fillerTop)) {
      for (const f of style.fillerTop) {
        if (!isRecord(f)) continue;
        const word = typeof f.word === 'string' ? cleanOneLine(stripRawUuids(f.word)) : '';
        const count = clampNonNegInt(f.count);
        if (word === '' || count === null || count < 1) continue;
        safeTopEntries.push(`${word} x${count}`);
      }
    }
    const topPart = safeTopEntries.length > 0 ? ` [${safeTopEntries.join(', ')}]` : '';
    const stretch = isVi
      ? `đoạn dài nhất ${formatSpeakingClock(style.longestStretchSeconds)}`
      : `longest stretch ${formatSpeakingClock(style.longestStretchSeconds)}`;
    lines.push(`- ${name}: ${talkTime}, ${pace}, ${fillers}${topPart}, ${stretch}`);
  }
  lines.push(
    isVi
      ? 'Ghi chú: Số liệu khách quan đếm từ bản ghi chép, không chấm điểm cá nhân.'
      : 'Note: Factual counts from the transcript only, with no personal score or judgment.',
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 3. Owner/Admin Meetings Governance (Org Glossary & Org Minutes Links)
// ---------------------------------------------------------------------------

export interface GlossaryTermView {
  id: string;
  term: string;
  createdAt: string;
  updatedAt: string;
}

export interface GlossaryTerms {
  terms: GlossaryTermView[];
}

export interface GlossaryDone {
  termId: string;
}

export type GlossaryTermProblemCode =
  | 'empty'
  | 'too-long'
  | 'control'
  | 'no-letter'
  | 'contact-or-url'
  | 'too-many-digits'
  | 'duplicate';

export interface OrgMinutesLinkItem {
  id: string;
  meetingId: string;
  meetingTitle: string | null;
  canOpenMeeting: boolean;
  createdByName: string | null;
  createdAt: string;
  expiresAt: string;
  views: number | null;
  firstViewedAt: string | null;
}

export interface OrgMinutesLinkList {
  items: OrgMinutesLinkItem[];
}

export interface OrgMinutesLinksGovernanceState {
  enabled: boolean;
  items: OrgMinutesLinkItem[];
}

export type OrgMinutesLinkFilter = 'all' | 'readable' | 'private';

/**
 * Strictly restricts Org Meetings Governance (Glossary + Org Minutes Links) to owner/admin.
 * Always false for `member` and `viewer`.
 */
export function canManageOrgMeetingsAdmin(input: { role: OrgRole }): boolean {
  return input.role === 'owner' || input.role === 'admin';
}

export function cleanGlossaryTermText(raw: string): string {
  return cleanOneLine(raw);
}

/**
 * Mirrors server `glossaryTermProblem` validation rules cleanly on client:
 * non-empty, <= 40 code points, no invisible/control/lone-surrogate chars, at least one letter,
 * no '@' / '://' / 'www.' after NFKC folding, and at most 4 Unicode decimal digits.
 */
export function glossaryTermProblem(term: string): Exclude<GlossaryTermProblemCode, 'duplicate'> | null {
  if (typeof term !== 'string' || term === '') return 'empty';
  if (Array.from(term).length > GLOSSARY_TERM_MAX) return 'too-long';
  if (hasControlOrLoneSurrogate(term)) return 'control';
  if (!hasUnicodeLetter(term)) return 'no-letter';
  const folded = term.normalize('NFKC');
  if (folded.includes('@') || /:\/\/|www\./i.test(folded)) return 'contact-or-url';
  if (countUnicodeDecimalDigits(folded) > GLOSSARY_TERM_DIGITS_MAX) return 'too-many-digits';
  return null;
}

export function validateGlossaryTermInput(
  raw: string,
  existingTerms: readonly GlossaryTermView[],
  excludeTermId?: string | null,
): { ok: true; term: string } | { ok: false; problem: GlossaryTermProblemCode } {
  const cleaned = cleanGlossaryTermText(raw);
  const problem = glossaryTermProblem(cleaned);
  if (problem !== null) {
    return { ok: false, problem };
  }
  const lowered = cleaned.toLowerCase();
  const excludedTrimmed = typeof excludeTermId === 'string' ? excludeTermId.trim().toLowerCase() : '';
  const excluded = excludedTrimmed !== '' ? excludedTrimmed : null;
  const duplicate = existingTerms.some(
    (entry) =>
      cleanGlossaryTermText(entry.term).toLowerCase() === lowered &&
      entry.id.trim().toLowerCase() !== excluded,
  );
  if (duplicate) {
    return { ok: false, problem: 'duplicate' };
  }
  return { ok: true, term: cleaned };
}

export function buildGlossaryAddPayload(
  raw: string,
): { ok: true; payload: { term: string } } | { ok: false; problem: Exclude<GlossaryTermProblemCode, 'duplicate'> } {
  const cleaned = cleanGlossaryTermText(raw);
  const problem = glossaryTermProblem(cleaned);
  if (problem !== null) return { ok: false, problem };
  return { ok: true, payload: { term: cleaned } };
}

export function buildGlossaryUpdatePayload(input: {
  termId: string;
  term: string;
}):
  | { ok: true; payload: { termId: string; term: string } }
  | { ok: false; reason: 'invalid-input'; problem?: Exclude<GlossaryTermProblemCode, 'duplicate'> } {
  const termId = typeof input.termId === 'string' ? input.termId.trim().toLowerCase() : '';
  if (!isValidUuid(termId)) return { ok: false, reason: 'invalid-input' };
  const cleaned = cleanGlossaryTermText(input.term);
  const problem = glossaryTermProblem(cleaned);
  if (problem !== null) return { ok: false, reason: 'invalid-input', problem };
  return { ok: true, payload: { termId, term: cleaned } };
}

export function buildGlossaryRemovePayload(
  termId: string,
): { ok: true; payload: { termId: string } } | { ok: false; reason: 'invalid-input' } {
  const trimmed = typeof termId === 'string' ? termId.trim().toLowerCase() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: { termId: trimmed } };
}

export function sanitizeGlossaryTerms(raw: unknown): GlossaryTerms | null {
  if (!isRecord(raw) || !Array.isArray(raw.terms)) return null;
  const terms: GlossaryTermView[] = [];
  const seen = new Set<string>();
  for (const entry of raw.terms) {
    if (terms.length >= GLOSSARY_TERMS_MAX) break;
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
    const term = typeof entry.term === 'string' ? cleanGlossaryTermText(entry.term) : '';
    const createdAt = sanitizeIsoTimestamp(entry.createdAt);
    const updatedAt = sanitizeIsoTimestamp(entry.updatedAt);
    if (!isValidUuid(id) || seen.has(id) || term === '' || createdAt === null || updatedAt === null) {
      continue;
    }
    seen.add(id);
    terms.push({ id, term, createdAt, updatedAt });
  }
  return { terms };
}

export function sanitizeGlossaryDone(raw: unknown): GlossaryDone | null {
  if (!isRecord(raw)) return null;
  const termId = typeof raw.termId === 'string' ? raw.termId.trim().toLowerCase() : '';
  if (!isValidUuid(termId)) return null;
  return { termId };
}

export function filterGlossaryTerms(
  terms: readonly GlossaryTermView[],
  query: string,
): GlossaryTermView[] {
  const needle = cleanOneLine(query).toLowerCase();
  if (needle === '') return [...terms];
  return terms.filter((entry) => cleanGlossaryTermText(entry.term).toLowerCase().includes(needle));
}

export function buildMinutesLinkSwitchSetPayload(enabled: boolean): { enabled: boolean } {
  return { enabled: Boolean(enabled) };
}

/**
 * Sanitizes `meetings.minutesLink.orgList` output while strictly enforcing RLS privacy:
 * whenever `canOpenMeeting === false`, `meetingTitle`, `views`, and `firstViewedAt` are forced to `null`
 * so hidden attendees-only meeting metadata is never fabricated or leaked.
 */
export function sanitizeOrgMinutesLinks(raw: unknown): OrgMinutesLinkList | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  const items: OrgMinutesLinkItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    if (items.length >= ORG_MINUTES_LINKS_MAX) break;
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
    const meetingId = typeof entry.meetingId === 'string' ? entry.meetingId.trim().toLowerCase() : '';
    const createdAt = sanitizeIsoTimestamp(entry.createdAt);
    const expiresAt = sanitizeIsoTimestamp(entry.expiresAt);
    if (
      !isValidUuid(id) ||
      !isValidUuid(meetingId) ||
      seen.has(id) ||
      createdAt === null ||
      expiresAt === null
    ) {
      continue;
    }
    seen.add(id);
    const canOpenMeeting = entry.canOpenMeeting === true;
    const rawTitle =
      canOpenMeeting && typeof entry.meetingTitle === 'string'
        ? cleanOneLine(entry.meetingTitle)
        : null;
    const meetingTitle = rawTitle && rawTitle.length > 0 ? rawTitle : null;
    const rawCreator =
      typeof entry.createdByName === 'string' ? cleanOneLine(stripRawUuids(entry.createdByName)) : '';
    const createdByName = rawCreator.length > 0 ? rawCreator : null;
    const rawViews = canOpenMeeting ? clampNonNegInt(entry.views) : null;
    const firstViewedAt = canOpenMeeting ? sanitizeIsoTimestamp(entry.firstViewedAt) : null;
    items.push({
      id,
      meetingId,
      meetingTitle: canOpenMeeting ? meetingTitle : null,
      canOpenMeeting,
      createdByName,
      createdAt,
      expiresAt,
      views: canOpenMeeting ? rawViews : null,
      firstViewedAt: canOpenMeeting ? firstViewedAt : null,
    });
  }
  return { items };
}

export function summarizeOrgMinutesLinks(items: readonly OrgMinutesLinkItem[]): {
  total: number;
  readable: number;
  privateCount: number;
} {
  let readable = 0;
  let privateCount = 0;
  for (const item of items) {
    if (item.canOpenMeeting && item.meetingTitle !== null) readable += 1;
    else privateCount += 1;
  }
  return { total: items.length, readable, privateCount };
}

export function filterOrgMinutesLinks(
  items: readonly OrgMinutesLinkItem[],
  filter: OrgMinutesLinkFilter,
): OrgMinutesLinkItem[] {
  if (filter === 'all') return [...items];
  if (filter === 'readable') {
    return items.filter((item) => item.canOpenMeeting && item.meetingTitle !== null);
  }
  return items.filter((item) => !item.canOpenMeeting || item.meetingTitle === null);
}
