// SPDX-License-Identifier: AGPL-3.0-only
// Session-only local list of live quick notes and timestamp bookmarks added from the Chrome Extension (#8827).
// Keyed strictly by active meetingId in chrome.storage.session (max 20 recent entries), cleared automatically on stop,
// org switch, or sign-out, and NEVER reads server notes.

export const LIVE_NOTES_SESSION_KEY = 'ludy-extension-live-notes';
export const LIVE_NOTES_SESSION_MAX = 20;
export const LIVE_NOTE_TEXT_MAX = 500;
export const LIVE_NOTE_ELAPSED_MAX = 3_599_999; // [999:59:59]

export type CanonicalLiveMomentTagId = 'decision' | 'pricing' | 'action' | 'risk' | 'question';
export type LiveNoteQuickTagId = CanonicalLiveMomentTagId | 'important';
export type LiveNoteQuickTagLang = 'vi' | 'en';
export type LiveMomentShortcutDigit = 1 | 2 | 3 | 4 | 5;

export interface LiveNoteQuickTagSpec {
  readonly id: LiveNoteQuickTagId;
  readonly elementId: string;
  readonly shortcutDigit?: LiveMomentShortcutDigit;
  readonly labels: Readonly<Record<LiveNoteQuickTagLang, string>>;
  readonly prefixes: Readonly<Record<LiveNoteQuickTagLang, string>>;
}

export interface CanonicalLiveMomentTagSpec extends LiveNoteQuickTagSpec {
  readonly id: CanonicalLiveMomentTagId;
  readonly shortcutDigit: LiveMomentShortcutDigit;
}

const DECISION_TAG: CanonicalLiveMomentTagSpec = Object.freeze({
  id: 'decision',
  elementId: 'rec-tag-decision',
  shortcutDigit: 1,
  labels: Object.freeze({ vi: 'Quyết định', en: 'Decision' }),
  prefixes: Object.freeze({ vi: '[Quyết định] ', en: '[Decision] ' }),
});

const PRICING_TAG: CanonicalLiveMomentTagSpec = Object.freeze({
  id: 'pricing',
  elementId: 'rec-tag-pricing',
  shortcutDigit: 2,
  labels: Object.freeze({ vi: 'Giá/Chốt', en: 'Pricing/Deal' }),
  prefixes: Object.freeze({ vi: '[Giá/Chốt] ', en: '[Pricing/Deal] ' }),
});

const ACTION_TAG: CanonicalLiveMomentTagSpec = Object.freeze({
  id: 'action',
  elementId: 'rec-tag-action',
  shortcutDigit: 3,
  labels: Object.freeze({ vi: 'Việc cần làm', en: 'Action' }),
  prefixes: Object.freeze({ vi: '[Việc cần làm] ', en: '[Action] ' }),
});

const RISK_TAG: CanonicalLiveMomentTagSpec = Object.freeze({
  id: 'risk',
  elementId: 'rec-tag-risk',
  shortcutDigit: 4,
  labels: Object.freeze({ vi: 'Rủi ro', en: 'Risk' }),
  prefixes: Object.freeze({ vi: '[Rủi ro] ', en: '[Risk] ' }),
});

const QUESTION_TAG: CanonicalLiveMomentTagSpec = Object.freeze({
  id: 'question',
  elementId: 'rec-tag-question',
  shortcutDigit: 5,
  labels: Object.freeze({ vi: 'Câu hỏi', en: 'Question' }),
  prefixes: Object.freeze({ vi: '[Câu hỏi] ', en: '[Question] ' }),
});

const IMPORTANT_TAG: LiveNoteQuickTagSpec = Object.freeze({
  id: 'important',
  elementId: 'rec-tag-important',
  labels: Object.freeze({ vi: 'Quan trọng', en: 'Important' }),
  prefixes: Object.freeze({ vi: '[Quan trọng] ', en: '[Important] ' }),
});

/** 5 canonical live moment markers matching Web 4H-1 / Mobile 4H-3 in Alt+1..5 order. */
export const CANONICAL_LIVE_MOMENT_TAGS: readonly CanonicalLiveMomentTagSpec[] = Object.freeze([
  DECISION_TAG,
  PRICING_TAG,
  ACTION_TAG,
  RISK_TAG,
  QUESTION_TAG,
]);

/** Canonical 5 markers plus legacy `important` kept backward-compatible for popup and existing tests. */
export const LIVE_NOTE_QUICK_TAGS: readonly LiveNoteQuickTagSpec[] = Object.freeze([
  DECISION_TAG,
  PRICING_TAG,
  ACTION_TAG,
  RISK_TAG,
  QUESTION_TAG,
  IMPORTANT_TAG,
]);

export interface MomentShortcutEventLike {
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly key?: string;
  readonly code?: string;
}

/** Resolves an IME-safe Alt+1..5 keyboard shortcut to its canonical moment tag, or null when not applicable. */
export function resolveMomentShortcutTag(
  event: MomentShortcutEventLike | null | undefined,
): CanonicalLiveMomentTagSpec | null {
  if (!event || typeof event !== 'object') return null;
  if (event.isComposing === true || event.keyCode === 229) return null;
  if (event.altKey !== true || event.ctrlKey === true || event.metaKey === true || event.shiftKey === true) {
    return null;
  }
  let digit: number | null = null;
  if (typeof event.code === 'string' && /^Digit[1-5]$/.test(event.code)) {
    digit = Number(event.code.charAt(5));
  } else if (typeof event.key === 'string' && /^[1-5]$/.test(event.key)) {
    digit = Number(event.key);
  }
  if (digit === null) return null;
  return CANONICAL_LIVE_MOMENT_TAGS.find((tag) => tag.shortcutDigit === digit) ?? null;
}

export interface MomentTagStringCatalog {
  readonly recMomentTags: {
    readonly important: string;
    readonly action: string;
    readonly decision: string;
    readonly pricing: string;
  };
  readonly recMomentRisk: string;
  readonly recMomentQuestion: string;
}

/** Returns the localized display label for any canonical 5+1 live moment tag without mutating legacy string maps. */
export function momentTagLabel(tagId: LiveNoteQuickTagId, strings: MomentTagStringCatalog): string {
  if (tagId === 'risk') return strings.recMomentRisk;
  if (tagId === 'question') return strings.recMomentQuestion;
  return strings.recMomentTags[tagId];
}

// Recognizes all 5 canonical Moment Tags plus legacy [Quan trọng]/[Important] in both VI and EN.
const LEADING_QUICK_TAG_RE =
  /^\[(Quyết định|Giá\/Chốt|Việc cần làm|Rủi ro|Câu hỏi|Quan trọng|Decision|Pricing\/Deal|Action|Risk|Question|Important)\](?:\s+|$)/;

export interface LiveNoteSessionEntry {
  elapsedSeconds: number;
  stamp: string;
  text: string;
  isBookmark: boolean;
  savedAt: string;
}

export interface LiveNoteSessionStore {
  meetingId: string;
  entries: LiveNoteSessionEntry[];
}

export interface SessionStorageLike {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

const WHITESPACE_CHAR_RE = /^[\s\u0085]$/u;
const FORMAT_CHAR_RE = /^\p{Cf}$/u;
const COMBINING_MARK_RE = /^\p{M}$/u;
const VALID_STAMP_RE = /^\[(?:[0-5]\d|\d{1,3}:[0-5]\d):[0-5]\d\]$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;

const LIVE_NOTE_MEETING_ID_MAX = 256;
const MEETING_ID_DISALLOWED_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\p{Variation_Selector})/u;
const MEETING_ID_WHITESPACE_RE = /\s/u;

const LIVE_NOTE_STAMP_MAX = 20;
const LIVE_NOTE_SAVED_AT_MAX = 64;
const LIVE_NOTES_SCAN_MAX = LIVE_NOTES_SESSION_MAX * 5;
const QUICK_TAG_BRACKET_SCAN_MAX = 64;
const RAW_SCAN_MIN = 4096;

function normalizeMeetingId(meetingId: unknown): string {
  if (typeof meetingId !== 'string' || meetingId.length === 0 || meetingId.length > LIVE_NOTE_MEETING_ID_MAX) {
    return '';
  }
  const trimmed = meetingId.replace(/^[ \t]+|[ \t]+$/g, '');
  if (
    trimmed.length === 0 ||
    MEETING_ID_WHITESPACE_RE.test(trimmed) ||
    MEETING_ID_DISALLOWED_RE.test(trimmed)
  ) {
    return '';
  }
  return trimmed.toLowerCase();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function getOwnProp(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeArrayLength(value: unknown): number | null {
  try {
    if (!Array.isArray(value)) return null;
    const length = value.length;
    return typeof length === 'number' && Number.isInteger(length) && length >= 0 && length <= 0xffff_ffff
      ? length
      : null;
  } catch {
    return null;
  }
}

function readOwnArrayItem(
  arr: readonly unknown[],
  index: number,
): { present: true; value: unknown } | { present: false } {
  try {
    if (!Object.hasOwn(arr, index)) return { present: false };
    return { present: true, value: arr[index] };
  } catch {
    return { present: false };
  }
}

function isInvisibleFillerCode(code: number): boolean {
  return (
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xffa0 ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInGregorianMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function backOffTrailingCombiningMarks(value: string): string {
  let end = value.length;
  while (end > 0) {
    const last = value.charCodeAt(end - 1);
    let step = 1;
    if (last >= 0xdc00 && last <= 0xdfff && end >= 2) {
      const prev = value.charCodeAt(end - 2);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        step = 2;
      }
    }
    const cp = value.slice(end - step, end);
    if (!COMBINING_MARK_RE.test(cp)) break;
    end -= step;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Truncates to at most `max` valid Unicode code points without splitting surrogate pairs,
 * skipping unpaired UTF-16 surrogates, and backing off trailing combining marks (`\p{M}`)
 * when truncation occurs so diacritics are never orphaned mid-grapheme.
 */
function clampCodePointsGraphemeSafe(value: string, max: number): string {
  if (max <= 0 || value.length === 0) return '';
  let count = 0;
  let i = 0;
  let out = '';
  let sliceStart = 0;
  let truncated = false;
  while (i < value.length) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (count >= max) {
            truncated = true;
            break;
          }
          i += 2;
          count += 1;
          continue;
        }
      }
      if (i > sliceStart) out += value.slice(sliceStart, i);
      i += 1;
      sliceStart = i;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > sliceStart) out += value.slice(sliceStart, i);
      i += 1;
      sliceStart = i;
      continue;
    }
    if (count >= max) {
      truncated = true;
      break;
    }
    i += 1;
    count += 1;
  }
  const result =
    sliceStart === 0
      ? i === value.length
        ? value
        : value.slice(0, i)
      : `${out}${i > sliceStart ? value.slice(sliceStart, i) : ''}`;
  return truncated ? backOffTrailingCombiningMarks(result) : result;
}

/**
 * Strips `\p{Cc}`, `\p{Cf}` (including bidi overrides), invisible fillers, and unpaired UTF-16
 * surrogates from `value` starting at `from`, collecting at most `maxCodePoints` code points
 * within a bounded raw UTF-16 scan window.
 */
function stripUnsafeCharsBounded(value: string, from: number, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || from >= value.length) return '';
  const rawScanLimit = Math.min(value.length, from + Math.max(maxCodePoints * 4, RAW_SCAN_MIN));
  let out = '';
  let count = 0;
  let i = from;

  while (i < rawScanLimit && count < maxCodePoints) {
    const code = value.charCodeAt(i);
    if (code <= 0x9f) {
      i += 1;
      if (code < 0x20 || code >= 0x7f) {
        continue;
      }
      out += String.fromCharCode(code);
      count += 1;
      continue;
    }

    if (isInvisibleFillerCode(code)) {
      i += 1;
      continue;
    }

    let cp: string;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < rawScanLimit) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const codePoint = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
          if (isInvisibleFillerCode(codePoint)) {
            i += 2;
            continue;
          }
          cp = value.slice(i, i + 2);
          i += 2;
        } else {
          i += 1;
          continue;
        }
      } else {
        i += 1;
        continue;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    } else {
      cp = value.charAt(i);
      i += 1;
    }

    if (FORMAT_CHAR_RE.test(cp)) {
      continue;
    }
    out += cp;
    count += 1;
  }

  return out;
}

/**
 * Cleans text to a single trimmed NFC line of at most `max` valid Unicode code points:
 * collapses whitespace runs to a single space, strips `\p{Cc}`, `\p{Cf}`, invisible fillers,
 * and unpaired UTF-16 surrogates within an O(1)-bounded raw scan, normalizes to NFC before
 * enforcing the cap, and backs off trailing combining marks on truncation.
 */
function cleanSingleLineText(value: string, max: number): string {
  if (max <= 0 || value.length === 0) return '';
  const maxCollected = max * 4 + 4;
  const rawScanLimit = Math.min(value.length, Math.max(max * 16, RAW_SCAN_MIN));
  let out = '';
  let count = 0;
  let pendingSpace = false;
  let i = 0;

  while (i < rawScanLimit && count < maxCollected) {
    const code = value.charCodeAt(i);
    if (code <= 0x9f) {
      i += 1;
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x85) {
        if (count > 0) pendingSpace = true;
        continue;
      }
      if (code < 0x20 || code >= 0x7f) {
        continue;
      }
      if (pendingSpace) {
        if (count + 1 >= maxCollected) break;
        out += ' ';
        count += 1;
        pendingSpace = false;
      }
      out += String.fromCharCode(code);
      count += 1;
      continue;
    }

    if (isInvisibleFillerCode(code)) {
      i += 1;
      continue;
    }

    let cp: string;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < rawScanLimit) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const codePoint = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
          if (isInvisibleFillerCode(codePoint)) {
            i += 2;
            continue;
          }
          cp = value.slice(i, i + 2);
          i += 2;
        } else {
          i += 1;
          continue;
        }
      } else {
        i += 1;
        continue;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    } else {
      cp = value.charAt(i);
      i += 1;
    }

    // Strip \p{Cf} before whitespace so U+FEFF (BOM/ZWNBSP) is removed instead of becoming a space.
    if (FORMAT_CHAR_RE.test(cp)) {
      continue;
    }
    if (WHITESPACE_CHAR_RE.test(cp)) {
      if (count > 0) pendingSpace = true;
      continue;
    }

    if (pendingSpace) {
      if (count + 1 >= maxCollected) break;
      out += ' ';
      count += 1;
      pendingSpace = false;
    }
    out += cp;
    count += 1;
  }

  if (out.length === 0) return '';
  const clamped = clampCodePointsGraphemeSafe(out.normalize('NFC'), max);
  return clamped.endsWith(' ') ? clamped.replace(/ +$/, '') : clamped;
}

/** Skips leading whitespace, `\p{Cc}`, `\p{Cf}`, invisible fillers, and unpaired surrogates starting at `from`. */
function scanLeadingWsAndFormat(value: string, from: number): { index: number; sawWhitespace: boolean } {
  let i = from;
  const limit = Math.min(value.length, from + Math.max(LIVE_NOTE_TEXT_MAX * 16, RAW_SCAN_MIN));
  let sawWhitespace = false;
  while (i < limit) {
    const code = value.charCodeAt(i);
    if (code <= 0x9f) {
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x85) {
        sawWhitespace = true;
        i += 1;
        continue;
      }
      if (code < 0x20 || code >= 0x7f) {
        i += 1;
        continue;
      }
      break;
    }
    if (isInvisibleFillerCode(code)) {
      i += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < limit) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const codePoint = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
          if (isInvisibleFillerCode(codePoint)) {
            i += 2;
            continue;
          }
          const cp = value.slice(i, i + 2);
          if (FORMAT_CHAR_RE.test(cp)) {
            i += 2;
            continue;
          }
          if (WHITESPACE_CHAR_RE.test(cp)) {
            sawWhitespace = true;
            i += 2;
            continue;
          }
          break;
        }
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    }
    const ch = value.charAt(i);
    if (FORMAT_CHAR_RE.test(ch)) {
      i += 1;
      continue;
    }
    if (WHITESPACE_CHAR_RE.test(ch)) {
      sawWhitespace = true;
      i += 1;
      continue;
    }
    break;
  }
  return { index: i, sawWhitespace };
}

function matchLeadingQuickTag(raw: string): { id: LiveNoteQuickTagId | null; bodyStart: number } | null {
  const { index: start } = scanLeadingWsAndFormat(raw, 0);
  if (start >= raw.length || raw.charCodeAt(start) !== 0x5b /* '[' */) return null;
  const maxEnd = Math.min(raw.length, start + QUICK_TAG_BRACKET_SCAN_MAX + 1);
  const relClose = raw.slice(start + 1, maxEnd).indexOf(']');
  if (relClose === -1) return null;
  const afterClose = start + 1 + relClose + 1;
  const { index: bodyStart, sawWhitespace } = scanLeadingWsAndFormat(raw, afterClose);
  const sep = bodyStart >= raw.length ? '' : sawWhitespace ? ' ' : 'x';
  const cleanedBracket = stripUnsafeCharsBounded(
    raw.slice(start, afterClose),
    0,
    QUICK_TAG_BRACKET_SCAN_MAX + 2,
  ).normalize('NFC');
  const sample = `${cleanedBracket}${sep}`;
  const match = LEADING_QUICK_TAG_RE.exec(sample);
  if (!match) return null;
  const label = match[1];
  const found = LIVE_NOTE_QUICK_TAGS.find((tag) => tag.labels.vi === label || tag.labels.en === label);
  return { id: found ? found.id : null, bodyStart };
}

/** Normalizes elapsed seconds to a finite integer in `[0, LIVE_NOTE_ELAPSED_MAX]`. */
function normalizeElapsedSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(LIVE_NOTE_ELAPSED_MAX, Math.max(0, Math.floor(value)));
}

/** Validates a `[mm:ss]` or `[h:mm:ss]` stamp with `mm`/`ss` in `00..59`, falling back to `formatElapsedStamp(elapsedSeconds)`. */
function normalizeStamp(rawStamp: unknown, elapsedSeconds: number): string {
  if (typeof rawStamp === 'string') {
    const cleaned = cleanSingleLineText(rawStamp, LIVE_NOTE_STAMP_MAX);
    if (VALID_STAMP_RE.test(cleaned)) {
      return cleaned;
    }
  }
  return formatElapsedStamp(elapsedSeconds);
}

/** Validates an ISO-8601 timestamp with a real Gregorian calendar date, normalizing invalid values to `''`. */
function normalizeSavedAt(rawSavedAt: unknown): string {
  if (typeof rawSavedAt !== 'string') return '';
  const cleaned = cleanSingleLineText(rawSavedAt, LIVE_NOTE_SAVED_AT_MAX);
  const match = ISO_TIMESTAMP_RE.exec(cleaned);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInGregorianMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return '';
  }
  if (match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return '';
  }
  if (!Number.isFinite(Date.parse(cleaned))) return '';
  return cleaned;
}

/** Formats elapsed seconds as `[mm:ss]` (or `[h:mm:ss]` when >= 3600s), matching server `meetings.notes.append`. */
export function formatElapsedStamp(elapsedSeconds: number): string {
  const total = normalizeElapsedSeconds(elapsedSeconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `[${h}:${two(m)}:${two(s)}]` : `[${two(m)}:${two(s)}]`;
}

/** Cleans quick-note text for local preview display (single line, NFC, control/format/filler/surrogate chars stripped, bounded). */
export function cleanQuickNoteText(raw: string): string {
  if (typeof raw !== 'string') return '';
  return cleanSingleLineText(raw, LIVE_NOTE_TEXT_MAX);
}

/** Detects which canonical quick-tag prefix (VI or EN, NFC or NFD) currently leads a note draft, if any. */
export function detectLiveNoteQuickTagId(
  text: string,
  _lang: LiveNoteQuickTagLang = 'vi',
): LiveNoteQuickTagId | null {
  if (typeof text !== 'string') return null;
  return matchLeadingQuickTag(text)?.id ?? null;
}

/**
 * Inserts or replaces a leading quick-tag prefix in the requested language without stacking duplicates,
 * recognizing both VI and EN canonical prefixes (NFC or NFD) while preserving unrelated [bracket] text and user body.
 */
export function applyLiveNoteQuickTagPrefix(
  text: string,
  tagId: LiveNoteQuickTagId,
  lang: LiveNoteQuickTagLang = 'vi',
): string {
  const tag = LIVE_NOTE_QUICK_TAGS.find((item) => item.id === tagId);
  if (!tag) return cleanQuickNoteText(text);
  const normalizedLang: LiveNoteQuickTagLang = lang === 'en' ? 'en' : 'vi';
  const raw = typeof text === 'string' ? text : '';
  const matched = matchLeadingQuickTag(raw);
  const bodyStart = matched ? matched.bodyStart : scanLeadingWsAndFormat(raw, 0).index;
  const boundedBody = stripUnsafeCharsBounded(raw, bodyStart, LIVE_NOTE_TEXT_MAX * 4 + 4).normalize('NFC');
  return clampCodePointsGraphemeSafe(`${tag.prefixes[normalizedLang]}${boundedBody}`, LIVE_NOTE_TEXT_MAX);
}

/**
 * Formats a 1-tap Moment Bookmark payload or toggles/applies a canonical Moment Tag prefix on a typed draft:
 * - Empty or whitespace/invisible-only `draftText`: returns `[Tag]` (no trailing space) for instant 1-tap save.
 * - Non-empty `draftText` already leading with `tagId` (VI or EN, NFC or NFD): toggles the prefix off cleanly.
 * - Non-empty `draftText` without `tagId` (or with another canonical/legacy tag): applies/replaces with `[Tag] ` without stacking.
 */
export function formatMomentBookmarkPayload(
  tagId: LiveNoteQuickTagId,
  lang: LiveNoteQuickTagLang = 'vi',
  draftText?: string,
): string {
  const raw = typeof draftText === 'string' ? draftText : '';
  const tag = LIVE_NOTE_QUICK_TAGS.find((item) => item.id === tagId);
  if (!tag) return cleanQuickNoteText(raw);
  const normalizedLang: LiveNoteQuickTagLang = lang === 'en' ? 'en' : 'vi';
  if (cleanQuickNoteText(raw) === '') {
    return `[${tag.labels[normalizedLang]}]`;
  }
  const matched = matchLeadingQuickTag(raw);
  if (matched?.id === tag.id) {
    const boundedBody = stripUnsafeCharsBounded(raw, matched.bodyStart, LIVE_NOTE_TEXT_MAX * 4 + 4).normalize('NFC');
    return clampCodePointsGraphemeSafe(boundedBody, LIVE_NOTE_TEXT_MAX);
  }
  return applyLiveNoteQuickTagPrefix(raw, tag.id, normalizedLang);
}

/**
 * Formats session live notes and bookmarks into chronological plain text for 1-click clipboard copy.
 * Bounded to at most the trailing `LIVE_NOTES_SESSION_MAX` valid entries; returns empty string when empty.
 */
export function formatSessionLiveNotesForCopy(
  entries: readonly LiveNoteSessionEntry[],
  bookmarkLabel?: string,
): string {
  const length = safeArrayLength(entries);
  if (length === null || length === 0) return '';
  const cleanBookmarkLabel = typeof bookmarkLabel === 'string' ? cleanQuickNoteText(bookmarkLabel) : '';
  const stopAt = Math.max(0, length - LIVE_NOTES_SCAN_MAX);
  const snapped: Array<{ elapsedSeconds: number; stamp: string; isBookmark: boolean; body: string }> = [];
  for (let i = length - 1; i >= stopAt && snapped.length < LIVE_NOTES_SESSION_MAX; i -= 1) {
    const item = readOwnArrayItem(entries, i);
    if (!item.present || !isPlainRecord(item.value)) continue;
    const elapsedSeconds = normalizeElapsedSeconds(getOwnProp(item.value, 'elapsedSeconds'));
    const stamp = normalizeStamp(getOwnProp(item.value, 'stamp'), elapsedSeconds);
    const isBookmark = getOwnProp(item.value, 'isBookmark') === true;
    const rawText = isBookmark ? undefined : getOwnProp(item.value, 'text');
    const body = typeof rawText === 'string' ? cleanQuickNoteText(rawText) : '';
    snapped.push({ elapsedSeconds, stamp, isBookmark, body });
  }
  if (snapped.length === 0) return '';
  snapped.reverse();
  snapped.sort((a, b) => a.elapsedSeconds - b.elapsedSeconds);
  const lines: string[] = [];
  for (const entry of snapped) {
    if (entry.isBookmark) {
      lines.push(cleanBookmarkLabel ? `${entry.stamp} ★ ${cleanBookmarkLabel}` : `${entry.stamp} ★`);
      continue;
    }
    lines.push(entry.body ? `${entry.stamp} ${entry.body}` : entry.stamp);
  }
  return lines.join('\n');
}

function parseEntry(raw: unknown): LiveNoteSessionEntry | null {
  if (!isPlainRecord(raw)) return null;
  const rawElapsed = getOwnProp(raw, 'elapsedSeconds');
  const rawStamp = getOwnProp(raw, 'stamp');
  const rawText = getOwnProp(raw, 'text');
  const rawIsBookmark = getOwnProp(raw, 'isBookmark');
  const rawSavedAt = getOwnProp(raw, 'savedAt');
  if (
    typeof rawElapsed !== 'number' ||
    !Number.isFinite(rawElapsed) ||
    rawElapsed < 0 ||
    typeof rawStamp !== 'string' ||
    typeof rawText !== 'string' ||
    typeof rawIsBookmark !== 'boolean' ||
    typeof rawSavedAt !== 'string'
  ) {
    return null;
  }
  const elapsedSeconds = normalizeElapsedSeconds(rawElapsed);
  return {
    elapsedSeconds,
    stamp: normalizeStamp(rawStamp, elapsedSeconds),
    text: cleanSingleLineText(rawText, LIVE_NOTE_TEXT_MAX),
    isBookmark: rawIsBookmark,
    savedAt: normalizeSavedAt(rawSavedAt),
  };
}

export function readSessionLiveNotes(raw: unknown, meetingId: string): LiveNoteSessionEntry[] {
  const normalizedId = normalizeMeetingId(meetingId);
  if (!normalizedId || !isPlainRecord(raw)) return [];
  const rawMeetingId = getOwnProp(raw, 'meetingId');
  const rawEntries = getOwnProp(raw, 'entries');
  if (normalizeMeetingId(rawMeetingId) !== normalizedId) return [];
  const length = safeArrayLength(rawEntries);
  if (length === null || length === 0) return [];
  const entries = rawEntries as readonly unknown[];
  const stopAt = Math.max(0, length - LIVE_NOTES_SCAN_MAX);
  const parsed: LiveNoteSessionEntry[] = [];
  for (let i = length - 1; i >= stopAt && parsed.length < LIVE_NOTES_SESSION_MAX; i -= 1) {
    const item = readOwnArrayItem(entries, i);
    if (!item.present) continue;
    const entry = parseEntry(item.value);
    if (entry) parsed.push(entry);
  }
  parsed.reverse();
  return parsed;
}

const sessionOpQueues = new WeakMap<SessionStorageLike, Promise<void>>();

function isSessionAreaObject(value: unknown): value is SessionStorageLike {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** Runs `op` after every earlier read or mutation on the same storage object finishes, in FIFO order. */
function enqueueSessionOp<T>(sessionArea: SessionStorageLike, op: () => Promise<T>): Promise<T> {
  if (!isSessionAreaObject(sessionArea)) {
    return Promise.resolve().then(op);
  }
  const tail = sessionOpQueues.get(sessionArea) ?? Promise.resolve();
  const run = tail.then(op, op);
  sessionOpQueues.set(
    sessionArea,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export async function loadSessionLiveNotes(
  sessionArea: SessionStorageLike | null | undefined,
  meetingId: string,
): Promise<LiveNoteSessionEntry[]> {
  const normalizedId = normalizeMeetingId(meetingId);
  if (!isSessionAreaObject(sessionArea) || !normalizedId) return [];
  return enqueueSessionOp(sessionArea, async () => {
    try {
      const raw: unknown = await sessionArea.get(LIVE_NOTES_SESSION_KEY);
      if (!isPlainRecord(raw)) return [];
      return readSessionLiveNotes(getOwnProp(raw, LIVE_NOTES_SESSION_KEY), normalizedId);
    } catch {
      return [];
    }
  });
}

function sanitizeEntry(entry: Record<string, unknown>): LiveNoteSessionEntry {
  const elapsedSeconds = normalizeElapsedSeconds(getOwnProp(entry, 'elapsedSeconds'));
  const rawText = getOwnProp(entry, 'text');
  return {
    elapsedSeconds,
    stamp: normalizeStamp(getOwnProp(entry, 'stamp'), elapsedSeconds),
    text: typeof rawText === 'string' ? cleanSingleLineText(rawText, LIVE_NOTE_TEXT_MAX) : '',
    isBookmark: getOwnProp(entry, 'isBookmark') === true,
    savedAt: normalizeSavedAt(getOwnProp(entry, 'savedAt')),
  };
}

export async function appendSessionLiveNote(
  sessionArea: SessionStorageLike | null | undefined,
  meetingId: string,
  entry: LiveNoteSessionEntry,
): Promise<LiveNoteSessionEntry[]> {
  const normalizedId = normalizeMeetingId(meetingId);
  if (!isPlainRecord(entry)) {
    if (!isSessionAreaObject(sessionArea) || !normalizedId) return [];
    return loadSessionLiveNotes(sessionArea, normalizedId);
  }
  const clean = sanitizeEntry(entry);
  if (!isSessionAreaObject(sessionArea) || !normalizedId) return [clean].slice(-LIVE_NOTES_SESSION_MAX);
  return enqueueSessionOp(sessionArea, async () => {
    let raw: unknown;
    try {
      raw = await sessionArea.get(LIVE_NOTES_SESSION_KEY);
    } catch {
      return [clean];
    }
    if (!isPlainRecord(raw)) {
      return [clean];
    }
    const existing = readSessionLiveNotes(getOwnProp(raw, LIVE_NOTES_SESSION_KEY), normalizedId);
    const next = [...existing, clean].slice(-LIVE_NOTES_SESSION_MAX);
    try {
      await sessionArea.set({
        [LIVE_NOTES_SESSION_KEY]: { meetingId: normalizedId, entries: next } satisfies LiveNoteSessionStore,
      });
    } catch {
      // ignore storage write errors
    }
    return next;
  });
}

export async function clearSessionLiveNotes(
  sessionArea: SessionStorageLike | null | undefined,
): Promise<void> {
  if (!isSessionAreaObject(sessionArea)) return;
  await enqueueSessionOp(sessionArea, async () => {
    try {
      await sessionArea.remove(LIVE_NOTES_SESSION_KEY);
    } catch {
      // ignore storage remove errors
    }
  });
}
