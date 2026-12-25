// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for Web 1-Click Live Moment Markers & Keyboard Shortcuts During Recording (#12745):
// 5 canonical markers (Alt+1..5 with macOS e.code fallback, Windows Numpad guard, & IME guard),
// local VI/EN copy, astral-safe NOTES_APPEND_TEXT_MAX formatter & sanitizer, linear-time ReDoS-safe marker parser,
// category count/filter helpers, persistent scoped FIFO session manager, and cross-slice event dispatcher.
// Zero RPCs; works 100% with AI off.
import { NOTES_APPEND_TEXT_MAX, type NotesAppended } from '@ludy/kernel-contract';
import { isImeComposing, type ImeKeyboardEventLike } from './ime.ts';
import { foldWord } from './search-fold.ts';

type LiveMarkerLocale = 'vi' | 'en';

export const LIVE_MARKER_IDS = ['decision', 'pricing', 'action', 'risk', 'question'] as const;
export type LiveMarkerId = (typeof LIVE_MARKER_IDS)[number];

export type ParsedLiveMarkerCategory = LiveMarkerId | 'important';
export type LiveMarkerFilter = 'all' | ParsedLiveMarkerCategory;

export const PARSED_LIVE_MARKER_CATEGORIES: readonly ParsedLiveMarkerCategory[] = Object.freeze([
  'decision',
  'pricing',
  'action',
  'risk',
  'question',
  'important',
]);

export const MEETING_LIVE_MARKER_APPENDED_EVENT = 'ludy:meeting-live-marker-appended' as const;
export const LIVE_MARKER_ELAPSED_MAX_SECONDS = 86_400;
export const MAX_RENDERED_LIVE_MARKERS = 100;

interface LiveMarkerDefinition {
  readonly id: LiveMarkerId;
  readonly digit: '1' | '2' | '3' | '4' | '5';
  readonly code: 'Digit1' | 'Digit2' | 'Digit3' | 'Digit4' | 'Digit5';
  readonly shortcut: 'Alt+1' | 'Alt+2' | 'Alt+3' | 'Alt+4' | 'Alt+5';
  readonly label: Readonly<Record<LiveMarkerLocale, string>>;
}

export const LIVE_MARKER_CATALOG: readonly LiveMarkerDefinition[] = Object.freeze([
  Object.freeze({
    id: 'decision',
    digit: '1',
    code: 'Digit1',
    shortcut: 'Alt+1',
    label: Object.freeze({ vi: 'Quyết định', en: 'Decision' }),
  }),
  Object.freeze({
    id: 'pricing',
    digit: '2',
    code: 'Digit2',
    shortcut: 'Alt+2',
    label: Object.freeze({ vi: 'Giá/Chốt', en: 'Pricing/Deal' }),
  }),
  Object.freeze({
    id: 'action',
    digit: '3',
    code: 'Digit3',
    shortcut: 'Alt+3',
    label: Object.freeze({ vi: 'Việc cần làm', en: 'Action' }),
  }),
  Object.freeze({
    id: 'risk',
    digit: '4',
    code: 'Digit4',
    shortcut: 'Alt+4',
    label: Object.freeze({ vi: 'Rủi ro', en: 'Risk' }),
  }),
  Object.freeze({
    id: 'question',
    digit: '5',
    code: 'Digit5',
    shortcut: 'Alt+5',
    label: Object.freeze({ vi: 'Câu hỏi', en: 'Question' }),
  }),
]);

const LIVE_MARKER_BY_ID: Readonly<Record<LiveMarkerId, LiveMarkerDefinition>> = Object.freeze({
  decision: LIVE_MARKER_CATALOG[0]!,
  pricing: LIVE_MARKER_CATALOG[1]!,
  action: LIVE_MARKER_CATALOG[2]!,
  risk: LIVE_MARKER_CATALOG[3]!,
  question: LIVE_MARKER_CATALOG[4]!,
});

const LIVE_MARKER_CATEGORY_LABELS: Readonly<
  Record<ParsedLiveMarkerCategory, Readonly<Record<LiveMarkerLocale, string>>>
> = Object.freeze({
  decision: LIVE_MARKER_BY_ID.decision.label,
  pricing: LIVE_MARKER_BY_ID.pricing.label,
  action: LIVE_MARKER_BY_ID.action.label,
  risk: LIVE_MARKER_BY_ID.risk.label,
  question: LIVE_MARKER_BY_ID.question.label,
  important: Object.freeze({ vi: 'Quan trọng', en: 'Important' }),
});

/** Shared semantic @ludy/ui border/text tone class for each parsed moment marker category. */
export function liveMarkerToneClass(category: ParsedLiveMarkerCategory): string {
  if (category === 'decision') return 'border-primary/30 text-foreground';
  if (category === 'pricing') return 'border-success/40 text-foreground';
  if (category === 'action') return 'border-label-blue/40 text-foreground';
  if (category === 'risk') return 'border-warning/50 text-foreground';
  if (category === 'question') return 'border-label-purple/40 text-foreground';
  return 'border-border text-foreground';
}

interface LiveMarkerCopy {
  readonly barTitle: string;
  readonly chipsGroupLabel: string;
  readonly legendToggleShow: string;
  readonly legendToggleHide: string;
  readonly legendHeading: string;
  readonly legendHint: string;
  readonly noteInputLabel: string;
  readonly noteInputPlaceholder: (activeMarkerLabel: string) => string;
  readonly savingCount: (count: number) => string;
  readonly savedAnnouncement: (label: string, timeLabel: string) => string;
  readonly notesTooLongError: string;
  readonly failedSummary: (count: number, reason: string) => string;
  readonly retryFailed: string;
  readonly dismissFailed: string;
  readonly timelineHeading: string;
  readonly filterGroupLabel: string;
  readonly filterAll: (count: number) => string;
  readonly filterCategory: (label: string, count: number) => string;
  readonly hiddenMarkersNotice: (hidden: number, shown: number) => string;
  readonly postMeetingHiddenNotice: (hidden: number, shown: number) => string;
  readonly postMeetingTitle: string;
  readonly seekMarkerLabel: (timeLabel: string, categoryLabel: string, note: string) => string;
}

export const LIVE_MARKER_COPY: Readonly<Record<LiveMarkerLocale, LiveMarkerCopy>> = Object.freeze({
  vi: Object.freeze<LiveMarkerCopy>({
    barTitle: 'Đánh dấu khoảnh khắc',
    chipsGroupLabel: 'Nút đánh dấu khoảnh khắc cuộc họp',
    legendToggleShow: 'Phím tắt Alt+1..5',
    legendToggleHide: 'Ẩn phím tắt',
    legendHeading: 'Phím tắt gắn mốc nhanh khi đang ghi:',
    legendHint: 'Nhập ghi chú ngắn rồi nhấn nút mốc hoặc Enter để gắn ngay theo thời điểm hiện tại.',
    noteInputLabel: 'Ghi chú ngắn kèm mốc tiếp theo',
    noteInputPlaceholder: (activeMarkerLabel: string) =>
      `Ghi nhanh kèm mốc (tuỳ chọn, Enter để gắn ${activeMarkerLabel})...`,
    savingCount: (count: number) => `Đang lưu ${count} mốc...`,
    savedAnnouncement: (label: string, timeLabel: string) => `Đã gắn mốc ${label} tại ${timeLabel}.`,
    notesTooLongError: 'Ghi chú đã đạt giới hạn tối đa nên chưa thể gắn thêm mốc.',
    failedSummary: (count: number, reason: string) => `Chưa lưu được ${count} mốc: ${reason}`,
    retryFailed: 'Thử lại',
    dismissFailed: 'Bỏ qua',
    timelineHeading: 'Mốc đã gắn trong cuộc họp',
    filterGroupLabel: 'Lọc mốc khoảnh khắc theo loại',
    filterAll: (count: number) => `Tất cả (${count})`,
    filterCategory: (label: string, count: number) => `${label} (${count})`,
    hiddenMarkersNotice: (hidden: number, shown: number) => `Đang hiện ${shown} mốc mới nhất (ẩn ${hidden} mốc cũ hơn).`,
    postMeetingHiddenNotice: (hidden: number, shown: number) => `Đang hiện ${shown} mốc đầu tiên (còn ${hidden} mốc nữa).`,
    postMeetingTitle: 'Mốc khoảnh khắc đã gắn',
    seekMarkerLabel: (timeLabel: string, categoryLabel: string, note: string) =>
      note !== ''
        ? `Nhảy tới ${timeLabel} (${categoryLabel}): ${note}`
        : `Nhảy tới ${timeLabel} (${categoryLabel})`,
  }),
  en: Object.freeze<LiveMarkerCopy>({
    barTitle: 'Moment markers',
    chipsGroupLabel: 'Live meeting moment markers',
    legendToggleShow: 'Shortcuts Alt+1..5',
    legendToggleHide: 'Hide shortcuts',
    legendHeading: 'Quick live marker shortcuts while recording:',
    legendHint: 'Type an optional short note, then click a marker or press Enter to tag the current timestamp.',
    noteInputLabel: 'Optional short note for next marker',
    noteInputPlaceholder: (activeMarkerLabel: string) =>
      `Optional short note (press Enter to tag ${activeMarkerLabel})...`,
    savingCount: (count: number) => `Saving ${count} ${count === 1 ? 'marker' : 'markers'}...`,
    savedAnnouncement: (label: string, timeLabel: string) => `Tagged ${label} at ${timeLabel}.`,
    notesTooLongError: 'Notes reached the maximum length, so no additional markers can be appended.',
    failedSummary: (count: number, reason: string) =>
      `Could not save ${count} ${count === 1 ? 'marker' : 'markers'}: ${reason}`,
    retryFailed: 'Retry',
    dismissFailed: 'Dismiss',
    timelineHeading: 'Tagged moments in this recording',
    filterGroupLabel: 'Filter moment markers by category',
    filterAll: (count: number) => `All (${count})`,
    filterCategory: (label: string, count: number) => `${label} (${count})`,
    hiddenMarkersNotice: (hidden: number, shown: number) => `Showing latest ${shown} markers (${hidden} earlier hidden).`,
    postMeetingHiddenNotice: (hidden: number, shown: number) => `Showing first ${shown} markers (${hidden} more not shown).`,
    postMeetingTitle: 'Tagged moments',
    seekMarkerLabel: (timeLabel: string, categoryLabel: string, note: string) =>
      note !== ''
        ? `Jump to ${timeLabel} (${categoryLabel}): ${note}`
        : `Jump to ${timeLabel} (${categoryLabel})`,
  }),
});

const ENGLISH_BCP47_RE = /^en(?:[-_][a-z0-9]{1,8})*$/i;
const INLINE_BREAK_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const NOTE_LINE_BREAK_RE = /\r\n|\r|[\u0085\u2028\u2029]/g;
const UNSAFE_INLINE_RE =
  /(?:[\p{Cc}\p{Cf}\u{E0000}-\u{E007F}]|\u034F|\u115F|\u1160|\u180E|\u2800|\u3164|\uFFA0|[\uFFF9-\uFFFB])+/gu;
const UNSAFE_NOTE_BODY_RE = /(?:(?![\t\n])\p{Cc}|[\p{Cf}\u{E0000}-\u{E007F}]|\u034F)+/gu;
const ERROR_CHAIN_MAX = 5;

const DIGIT_TO_MARKER: Readonly<Record<string, LiveMarkerId>> = Object.freeze({
  '1': 'decision',
  '2': 'pricing',
  '3': 'action',
  '4': 'risk',
  '5': 'question',
});

const CODE_TO_MARKER: Readonly<Record<string, LiveMarkerId>> = Object.freeze({
  Digit1: 'decision',
  Digit2: 'pricing',
  Digit3: 'action',
  Digit4: 'risk',
  Digit5: 'question',
});

const TAG_ALIASES: Readonly<Record<string, ParsedLiveMarkerCategory>> = Object.freeze({
  'quyet dinh': 'decision',
  decision: 'decision',
  'gia/chot': 'pricing',
  'gia / chot': 'pricing',
  'pricing/deal': 'pricing',
  'pricing / deal': 'pricing',
  pricing: 'pricing',
  'viec can lam': 'action',
  action: 'action',
  'action item': 'action',
  'rui ro': 'risk',
  risk: 'risk',
  'cau hoi': 'question',
  question: 'question',
  'quan trong': 'important',
  important: 'important',
});

/** Resolves a BCP-47 locale string to `'en'` or `'vi'` (defaults to `'vi'`). */
export function resolveLiveMarkerLocale(locale: unknown): LiveMarkerLocale {
  if (typeof locale !== 'string') return 'vi';
  const cleaned = sanitizeLiveMarkerText(locale);
  return ENGLISH_BCP47_RE.test(cleaned) ? 'en' : 'vi';
}

export function getLiveMarkerDefinition(id: LiveMarkerId): LiveMarkerDefinition {
  return LIVE_MARKER_BY_ID[id];
}

export function getParsedMarkerCategoryLabel(category: ParsedLiveMarkerCategory, locale: LiveMarkerLocale): string {
  return LIVE_MARKER_CATEGORY_LABELS[category][locale];
}

/** Strips lone UTF-16 surrogates in linear time without regex lookbehind. */
export function stripLoneSurrogates(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = '';
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(sliceStart, i);
      sliceStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return value;
  return out + value.slice(sliceStart);
}

/**
 * Sanitizes single-line live marker text: removes lone surrogates, control chars, bidi/format chars,
 * Unicode tag block code points, and invisible fillers, composes Vietnamese text to NFC, and collapses spaces.
 */
export function sanitizeLiveMarkerText(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return stripLoneSurrogates(raw)
    .replace(INLINE_BREAK_RE, ' ')
    .replace(UNSAFE_INLINE_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Mirrors server `sanitizeNoteBody` (NFC, line-break normalization, strip unsafe control/format/tag chars, trim)
 * so client-side post-append verification matches persisted note bodies even for pasted NFD Vietnamese or zero-width chars.
 */
export function sanitizeLiveNoteBody(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return stripLoneSurrogates(raw)
    .replace(NOTE_LINE_BREAK_RE, '\n')
    .replace(UNSAFE_NOTE_BODY_RE, '')
    .normalize('NFC')
    .trim();
}

/**
 * Appends any deferred marker lines (held during IME composition) onto `body` without trimming user typing.
 * Strictly idempotent for 2+ lines by matching the longest prefix of `deferredLines` already trailing `body`.
 */
export function mergeDeferredMarkerLines(body: string, deferredLines: readonly string[]): string {
  let out = typeof body === 'string' ? body : '';
  if (deferredLines.length === 0) return out;
  const bodyLines = out === '' ? [] : out.split('\n');
  const matchLines =
    bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '' ? bodyLines.slice(0, -1) : bodyLines;
  let matchedPrefix = 0;
  const maxPrefix = Math.min(deferredLines.length, matchLines.length);
  for (let k = maxPrefix; k >= 1; k -= 1) {
    let ok = true;
    for (let i = 0; i < k; i += 1) {
      if (matchLines[matchLines.length - k + i] !== deferredLines[i]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matchedPrefix = k;
      break;
    }
  }
  for (let i = matchedPrefix; i < deferredLines.length; i += 1) {
    const line = deferredLines[i]!;
    out = out === '' ? line : out.endsWith('\n') ? `${out}${line}` : `${out}\n${line}`;
  }
  return out;
}

/** Clamps elapsed milliseconds into valid `zNotesAppend.elapsedSeconds` integers in `[0, 86400]`. */
export function clampMarkerElapsedSeconds(elapsedMs: number): number {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  return Math.min(LIVE_MARKER_ELAPSED_MAX_SECONDS, Math.floor(elapsedMs / 1000));
}

/** Formats elapsed seconds as `[mm:ss]` (or `[h:mm:ss]` when >= 3600s), matching server `meetings.notes.append`. */
export function formatMarkerClock(elapsedSeconds: number): string {
  const safeSeconds =
    typeof elapsedSeconds === 'number' && Number.isFinite(elapsedSeconds) && elapsedSeconds > 0
      ? Math.min(LIVE_MARKER_ELAPSED_MAX_SECONDS, Math.floor(elapsedSeconds))
      : 0;
  const h = Math.floor(safeSeconds / 3600);
  const m = Math.floor((safeSeconds % 3600) / 60);
  const s = safeSeconds % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `[${h}:${two(m)}:${two(s)}]` : `[${two(m)}:${two(s)}]`;
}

/**
 * Truncates `text` to at most `maxLength` UTF-16 code units without ever splitting a surrogate pair
 * (passes Zod `z.string().max(NOTES_APPEND_TEXT_MAX)` while staying astral-safe).
 */
export function boundTextToMaxUtf16AstralSafe(text: string, maxLength: number): string {
  if (typeof text !== 'string' || text === '' || !Number.isFinite(maxLength) || maxLength <= 0) return '';
  const limit = Math.floor(maxLength);
  if (text.length <= limit) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return out;
}

/**
 * Maximum user-typed note length that always fits alongside any localized `[Tag] ` prefix
 * within `NOTES_APPEND_TEXT_MAX` without silent truncation.
 */
export function maxLiveMarkerNoteLength(locale: LiveMarkerLocale): number {
  let maxPrefixLen = 0;
  for (const item of LIVE_MARKER_CATALOG) {
    const prefixLen = `[${item.label[locale]}] `.length;
    if (prefixLen > maxPrefixLen) maxPrefixLen = prefixLen;
  }
  return Math.max(0, NOTES_APPEND_TEXT_MAX - maxPrefixLen);
}

/**
 * Formats the `text` payload sent to `orpc.meetings.notesAppend`: `[Tag]` or `[Tag] <cleanNote>`,
 * sanitized and astral-safely bounded to `NOTES_APPEND_TEXT_MAX`.
 */
export function formatLiveMarkerAppendText(
  markerId: LiveMarkerId,
  locale: LiveMarkerLocale,
  note?: string | undefined,
): string {
  const def = LIVE_MARKER_BY_ID[markerId];
  const prefix = `[${def.label[locale]}]`;
  const cleanNote = sanitizeLiveMarkerText(note ?? '');
  if (cleanNote === '') return prefix;
  const combined = `${prefix} ${cleanNote}`;
  const bounded = boundTextToMaxUtf16AstralSafe(combined, NOTES_APPEND_TEXT_MAX).trimEnd();
  return bounded.length >= prefix.length ? bounded : prefix;
}

/** Formats the exact timestamped note line persisted by server `meetings.notes.append`. */
export function formatLiveMarkerNoteLine(elapsedSeconds: number, appendText: string): string {
  const stamp = formatMarkerClock(elapsedSeconds);
  const clean = sanitizeLiveMarkerText(appendText);
  return `${stamp} ${clean || '\u2605'}`;
}

/** Appends one persisted line to an existing notes body, matching server `meetings.notes.append`. */
export function appendLineToNotesBody(existingBody: string, line: string): string {
  if (typeof existingBody !== 'string' || existingBody === '') return line;
  return `${existingBody}\n${line}`;
}

interface LiveMarkerKeyEventLike extends ImeKeyboardEventLike {
  altKey?: boolean | undefined;
  ctrlKey?: boolean | undefined;
  metaKey?: boolean | undefined;
  shiftKey?: boolean | undefined;
  repeat?: boolean | undefined;
  key?: string | undefined;
  code?: string | undefined;
}

/**
 * Matches top-row `Alt+1`..`Alt+5` shortcuts, enforcing `!ctrlKey && !metaKey && !shiftKey && !repeat && !isImeComposing`,
 * excluding Windows `Numpad*` Alt-code entry, with `e.code` (`Digit1`..`Digit5`) fallback for macOS Option-key symbols.
 */
export function matchLiveMarkerShortcut(event: LiveMarkerKeyEventLike | null | undefined): LiveMarkerId | null {
  if (!event || event.altKey !== true) return null;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return null;
  if (isImeComposing(event)) return null;
  if (typeof event.code === 'string' && event.code.startsWith('Numpad')) return null;
  if (typeof event.key === 'string' && Object.hasOwn(DIGIT_TO_MARKER, event.key)) {
    return DIGIT_TO_MARKER[event.key] ?? null;
  }
  if (typeof event.code === 'string' && Object.hasOwn(CODE_TO_MARKER, event.code)) {
    return CODE_TO_MARKER[event.code] ?? null;
  }
  return null;
}

interface LiveMomentMarker {
  readonly id: string;
  readonly lineIndex: number;
  readonly timeLabel: string;
  readonly seconds: number;
  readonly category: ParsedLiveMarkerCategory;
  readonly rawTag: string;
  readonly note: string;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function parseAsciiUint(text: string, start: number, end: number): number | null {
  if (end <= start) return null;
  let value = 0;
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (!isAsciiDigit(code)) return null;
    value = value * 10 + (code - 48);
  }
  return value;
}

function parseBracketedClockSeconds(raw: string): number | null {
  const len = raw.length;
  if (len < 4 || len > 10) return null;
  const firstColon = raw.indexOf(':');
  if (firstColon < 1 || firstColon > 3) return null;
  const secondColon = raw.indexOf(':', firstColon + 1);
  if (secondColon === -1) {
    if (len - (firstColon + 1) !== 2) return null;
    const minutes = parseAsciiUint(raw, 0, firstColon);
    const seconds = parseAsciiUint(raw, firstColon + 1, len);
    if (minutes === null || seconds === null || seconds >= 60) return null;
    const total = minutes * 60 + seconds;
    return total <= LIVE_MARKER_ELAPSED_MAX_SECONDS ? total : null;
  }
  if (raw.indexOf(':', secondColon + 1) !== -1) return null;
  if (firstColon > 2 || secondColon - (firstColon + 1) !== 2 || len - (secondColon + 1) !== 2) return null;
  const hours = parseAsciiUint(raw, 0, firstColon);
  const minutes = parseAsciiUint(raw, firstColon + 1, secondColon);
  const seconds = parseAsciiUint(raw, secondColon + 1, len);
  if (hours === null || minutes === null || seconds === null || minutes >= 60 || seconds >= 60) return null;
  const total = hours * 3600 + minutes * 60 + seconds;
  return total <= LIVE_MARKER_ELAPSED_MAX_SECONDS ? total : null;
}

function indexOfCharBounded(text: string, charCode: number, start: number, maxEnd: number): number {
  for (let i = start; i < maxEnd; i += 1) {
    if (text.charCodeAt(i) === charCode) return i;
  }
  return -1;
}

/**
 * Linear-time, ReDoS-safe parser for categorized timestamped moment markers in notes:
 * `[mm:ss] [Tag] optional note` or `[h:mm:ss] [Tag] optional note`.
 * Supports all 5 canonical VI/EN tags plus legacy `[Quan trọng]` / `[Important]`.
 */
export function extractLiveMomentMarkers(body: string): LiveMomentMarker[] {
  if (typeof body !== 'string' || body === '') return [];
  const markers: LiveMomentMarker[] = [];
  let lineIndex = 0;
  let lineStart = 0;
  const bodyLen = body.length;

  while (lineStart <= bodyLen) {
    let lineEnd = body.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = bodyLen;
    let sliceEnd = lineEnd;
    if (sliceEnd > lineStart && body.charCodeAt(sliceEnd - 1) === 13) {
      sliceEnd -= 1;
    }

    let pos = lineStart;
    while (pos < sliceEnd && (body.charCodeAt(pos) === 32 || body.charCodeAt(pos) === 9)) {
      pos += 1;
    }

    if (pos < sliceEnd && body.charCodeAt(pos) === 91) {
      const closeTime = indexOfCharBounded(body, 93, pos + 1, Math.min(sliceEnd, pos + 13));
      if (closeTime > pos + 1) {
        const timeRaw = body.slice(pos + 1, closeTime);
        const seconds = parseBracketedClockSeconds(timeRaw);
        if (seconds !== null) {
          let tagStart = closeTime + 1;
          while (tagStart < sliceEnd && (body.charCodeAt(tagStart) === 32 || body.charCodeAt(tagStart) === 9)) {
            tagStart += 1;
          }
          if (tagStart > closeTime + 1 && tagStart < sliceEnd && body.charCodeAt(tagStart) === 91) {
            const closeTag = indexOfCharBounded(body, 93, tagStart + 1, Math.min(sliceEnd, tagStart + 65));
            if (closeTag > tagStart + 1) {
              const rawTag = sanitizeLiveMarkerText(body.slice(tagStart + 1, closeTag));
              if (rawTag !== '') {
                const folded = foldWord(rawTag);
                const category = Object.hasOwn(TAG_ALIASES, folded) ? TAG_ALIASES[folded] : undefined;
                if (category !== undefined) {
                  const note = sanitizeLiveMarkerText(body.slice(closeTag + 1, sliceEnd));
                  markers.push({
                    id: `${lineIndex}:${seconds}:${category}`,
                    lineIndex,
                    timeLabel: `[${timeRaw}]`,
                    seconds,
                    category,
                    rawTag,
                    note,
                  });
                }
              }
            }
          }
        }
      }
    }

    if (lineEnd === bodyLen) break;
    lineStart = lineEnd + 1;
    lineIndex += 1;
  }

  return markers;
}

type LiveMarkerCategoryCounts = Readonly<Record<ParsedLiveMarkerCategory, number>> & {
  readonly all: number;
};

/** Counts total and per-category parsed markers in one linear pass. */
export function countLiveMomentMarkers(markers: readonly LiveMomentMarker[]): LiveMarkerCategoryCounts {
  const counts: Record<ParsedLiveMarkerCategory, number> & { all: number } = {
    all: 0,
    decision: 0,
    pricing: 0,
    action: 0,
    risk: 0,
    question: 0,
    important: 0,
  };
  for (const marker of markers) {
    counts.all += 1;
    counts[marker.category] += 1;
  }
  return counts;
}

/** Filters parsed markers by category or `'all'`, returning a fresh array. */
export function filterLiveMomentMarkers(
  markers: readonly LiveMomentMarker[],
  filter: LiveMarkerFilter,
): LiveMomentMarker[] {
  if (filter === 'all') return [...markers];
  return markers.filter((marker) => marker.category === filter);
}

/** Builds a tenant- and cache-epoch-scoped key for the active recording session. */
export function buildLiveMarkerScopeKey(
  slug: string | null | undefined,
  meetingId: string | null | undefined,
  cacheEpoch: number,
): string {
  return JSON.stringify([(slug ?? '').trim(), cacheEpoch, (meetingId ?? '').trim()]);
}

interface SessionMarkerAppend {
  readonly line: string;
  readonly updatedAt: string;
}

function isNewerTimestamp(candidate: string, baseline: string | null | undefined): boolean {
  if (typeof baseline !== 'string' || baseline === '') return true;
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (Number.isFinite(candidateMs) && Number.isFinite(baselineMs)) {
    return candidateMs > baselineMs;
  }
  return candidate > baseline;
}

/**
 * Combines cached `notesGet` body with any session appends whose timestamp is newer than `notesGet.updatedAt`,
 * preventing lost markers before the authoritative `notesGet` refresh lands while avoiding duplicates afterward.
 */
export function mergeNotesBodyWithSessionAppends(
  serverNotes: { body?: string | undefined; updatedAt?: string | null | undefined } | null | undefined,
  sessionAppends: readonly SessionMarkerAppend[],
): string {
  let body = typeof serverNotes?.body === 'string' ? serverNotes.body : '';
  const serverUpdatedAt = typeof serverNotes?.updatedAt === 'string' ? serverNotes.updatedAt : null;
  for (const entry of sessionAppends) {
    if (isNewerTimestamp(entry.updatedAt, serverUpdatedAt)) {
      body = appendLineToNotesBody(body, entry.line);
    }
  }
  return body;
}

function readErrorField(value: unknown, field: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
}

/** Checks whether an error carries `code` directly, in `data`, or along its `cause` chain. */
export function hasLiveMarkerErrorCode(error: unknown, code: string): boolean {
  let current = error;
  for (let depth = 0; depth < ERROR_CHAIN_MAX && current !== undefined && current !== null; depth += 1) {
    if (readErrorField(current, 'code') === code || readErrorField(readErrorField(current, 'data'), 'code') === code) {
      return true;
    }
    current = readErrorField(current, 'cause');
  }
  return false;
}

export interface LiveMarkerAppendJob {
  readonly slug: string;
  readonly meetingId: string;
  readonly cacheEpoch: number;
  readonly elapsedSeconds: number;
  readonly markerId: LiveMarkerId;
  readonly markerLabel: string;
  readonly timeLabel: string;
  readonly appendText: string;
  readonly locale?: LiveMarkerLocale | undefined;
  readonly baselineUpdatedAt?: string | null | undefined;
}

interface FailedLiveMarkerJob {
  readonly job: LiveMarkerAppendJob;
  readonly error: unknown;
}

interface QueuedLiveMarkerItem {
  readonly job: LiveMarkerAppendJob;
  readonly isRetry: boolean;
  readonly priorError?: unknown;
}

interface LiveMarkerSessionSnapshot {
  readonly pendingCount: number;
  readonly failedJobs: readonly FailedLiveMarkerJob[];
  readonly sessionAppends: readonly SessionMarkerAppend[];
  readonly lastSaved: { readonly markerLabel: string; readonly timeLabel: string } | null;
}

export const EMPTY_LIVE_MARKER_SESSION_SNAPSHOT: LiveMarkerSessionSnapshot = Object.freeze({
  pendingCount: 0,
  failedJobs: Object.freeze([]),
  sessionAppends: Object.freeze([]),
  lastSaved: null,
});

interface LiveMarkerBeforeAppendGuard {
  readonly previousUpdatedAt?: string | null | undefined;
  readonly expectedBaseBody?: string | undefined;
  readonly skipRebase?: boolean | undefined;
  readonly flushDeferred?: (
    () => Promise<{
      readonly previousUpdatedAt?: string | null | undefined;
      readonly expectedBaseBody?: string | undefined;
      readonly skipRebase?: boolean | undefined;
    }>
  ) | undefined;
  readonly release: () => void;
}

interface LiveMarkerSessionManagerOptions {
  readonly isScopeValid: (scope: { readonly slug: string; readonly meetingId: string; readonly cacheEpoch: number }) => boolean;
  readonly beforeAppend?: (
    job: LiveMarkerAppendJob,
    opts?: { readonly skipFlush?: boolean | undefined },
  ) => Promise<LiveMarkerBeforeAppendGuard>;
  readonly runAppend: (job: LiveMarkerAppendJob) => Promise<NotesAppended>;
  readonly verifyAppendedBody?: (
    job: LiveMarkerAppendJob,
    expectedBody: string,
    expectedUpdatedAt: string,
  ) => Promise<boolean>;
  readonly checkAlreadyPersisted?: (
    job: LiveMarkerAppendJob,
    expectedLine: string,
  ) => Promise<{ persisted: boolean; updatedAt?: string | null | undefined }>;
  readonly onAppended?: ((detail: MeetingLiveMarkerAppendedDetail) => void) | undefined;
  readonly onDrainComplete?: ((scope: { readonly slug: string; readonly meetingId: string; readonly cacheEpoch: number }) => void) | undefined;
  readonly onBackgroundFailure?: (
    info: {
      readonly scopeKey: string;
      readonly failedCount: number;
      readonly error: unknown;
      readonly locale: LiveMarkerLocale;
    },
  ) => void;
  readonly onScopeRecovered?: ((scopeKey: string) => void) | undefined;
}

interface LiveMarkerSessionManager {
  readonly enqueue: (job: LiveMarkerAppendJob) => void;
  readonly retryFailed: (scopeKey: string) => void;
  readonly dismissFailed: (scopeKey: string) => void;
  readonly acknowledgeServerUpdatedAt: (scopeKey: string, serverUpdatedAt: string) => void;
  readonly clearSessionAppendsForMeeting: (meetingId: string) => void;
  readonly notifyBackgroundIfFailed: (scopeKey: string) => void;
  readonly subscribe: (scopeKey: string, listener: () => void) => () => void;
  readonly getSnapshot: (scopeKey: string) => LiveMarkerSessionSnapshot;
  readonly pruneInvalidScopes: () => void;
  readonly clearAll: () => void;
}

interface InternalSessionEntry {
  readonly scopeKey: string;
  readonly slug: string;
  readonly meetingId: string;
  readonly cacheEpoch: number;
  readonly queue: QueuedLiveMarkerItem[];
  inFlight: boolean;
  draining: boolean;
  hadSuccessSinceDrainStart: boolean;
  failedJobs: FailedLiveMarkerJob[];
  sessionAppends: SessionMarkerAppend[];
  lastSaved: { readonly markerLabel: string; readonly timeLabel: string } | null;
  snapshot: LiveMarkerSessionSnapshot;
  readonly listeners: Set<() => void>;
}

/**
 * Module-level FIFO persistence manager keyed by `(slug, cacheEpoch, meetingId)`.
 * Continues draining already-enqueued markers through component unmount (route navigation or Stop -> uploading),
 * discards work only when tenant/org/cache-epoch/active-meeting scope invalidates, retains failed jobs with
 * original timestamps and text for explicit Retry/Dismiss, and triggers a single authoritative refresh on drain.
 */
export function createLiveMarkerSessionManager(
  options: LiveMarkerSessionManagerOptions,
): LiveMarkerSessionManager {
  const sessions = new Map<string, InternalSessionEntry>();
  const orphanListeners = new Map<string, Set<() => void>>();

  const notifyScope = (scopeKey: string, entry: InternalSessionEntry | undefined): void => {
    const targets = new Set<() => void>();
    if (entry) {
      for (const listener of entry.listeners) targets.add(listener);
    }
    const waiting = orphanListeners.get(scopeKey);
    if (waiting) {
      for (const listener of waiting) targets.add(listener);
    }
    for (const listener of targets) {
      try {
        listener();
      } catch {
        // One failing subscriber must not stop other listeners or background draining.
      }
    }
  };

  const updateSnapshot = (entry: InternalSessionEntry): void => {
    entry.snapshot = Object.freeze({
      pendingCount: entry.queue.length + (entry.inFlight ? 1 : 0),
      failedJobs: Object.freeze([...entry.failedJobs]),
      sessionAppends: Object.freeze([...entry.sessionAppends]),
      lastSaved: entry.lastSaved,
    });
    notifyScope(entry.scopeKey, entry);
  };

  const dropEntry = (entry: InternalSessionEntry): void => {
    entry.queue.length = 0;
    entry.inFlight = false;
    entry.draining = false;
    entry.hadSuccessSinceDrainStart = false;
    entry.failedJobs = [];
    entry.sessionAppends = [];
    entry.lastSaved = null;
    entry.snapshot = EMPTY_LIVE_MARKER_SESSION_SNAPSHOT;
    sessions.delete(entry.scopeKey);
    options.onScopeRecovered?.(entry.scopeKey);
    notifyScope(entry.scopeKey, entry);
  };

  const pruneInvalidScopes = (): void => {
    for (const entry of Array.from(sessions.values())) {
      if (!options.isScopeValid(entry)) {
        dropEntry(entry);
      }
    }
  };

  const ensureEntry = (job: Pick<LiveMarkerAppendJob, 'slug' | 'meetingId' | 'cacheEpoch'>): InternalSessionEntry => {
    const scopeKey = buildLiveMarkerScopeKey(job.slug, job.meetingId, job.cacheEpoch);
    const existing = sessions.get(scopeKey);
    if (existing) return existing;
    const listeners = orphanListeners.get(scopeKey) ?? new Set<() => void>();
    orphanListeners.delete(scopeKey);
    const created: InternalSessionEntry = {
      scopeKey,
      slug: job.slug,
      meetingId: job.meetingId,
      cacheEpoch: job.cacheEpoch,
      queue: [],
      inFlight: false,
      draining: false,
      hadSuccessSinceDrainStart: false,
      failedJobs: [],
      sessionAppends: [],
      lastSaved: null,
      snapshot: EMPTY_LIVE_MARKER_SESSION_SNAPSHOT,
      listeners,
    };
    sessions.set(scopeKey, created);
    return created;
  };

  const drain = async (entry: InternalSessionEntry): Promise<void> => {
    if (entry.draining) return;
    entry.draining = true;
    entry.hadSuccessSinceDrainStart = false;
    try {
      while (sessions.get(entry.scopeKey) === entry && entry.queue.length > 0) {
        if (!options.isScopeValid(entry)) {
          dropEntry(entry);
          return;
        }
        const item = entry.queue.shift()!;
        const { job } = item;
        entry.inFlight = true;
        updateSnapshot(entry);
        const line = formatLiveMarkerNoteLine(job.elapsedSeconds, job.appendText);
        let guard: LiveMarkerBeforeAppendGuard | null = null;
        try {
          const shouldProbeFirst =
            item.isRetry &&
            options.checkAlreadyPersisted !== undefined &&
            !hasLiveMarkerErrorCode(item.priorError, 'NOTES_TOO_LONG');
          let previousUpdatedAt: string | null | undefined;
          let expectedBaseBody: string | undefined;
          let guardSkipRebase = false;
          if (options.beforeAppend) {
            guard = await options.beforeAppend(job, { skipFlush: shouldProbeFirst });
            if (sessions.get(entry.scopeKey) !== entry || !options.isScopeValid(entry)) {
              if (sessions.get(entry.scopeKey) === entry) dropEntry(entry);
              return;
            }
            if (Object.hasOwn(guard, 'previousUpdatedAt')) {
              previousUpdatedAt = guard.previousUpdatedAt;
            }
            expectedBaseBody = guard.expectedBaseBody;
            guardSkipRebase = guard.skipRebase === true;
          }
          let resolvedUpdatedAt: string | null = null;
          if (shouldProbeFirst && options.checkAlreadyPersisted) {
            try {
              const probe = await options.checkAlreadyPersisted(job, line);
              if (probe.persisted) {
                resolvedUpdatedAt =
                  typeof probe.updatedAt === 'string' && probe.updatedAt !== ''
                    ? probe.updatedAt
                    : new Date().toISOString();
              }
            } catch {
              // If the deduplication pre-check fails (e.g. still offline), fall through to flush + runAppend.
            }
          }
          if (resolvedUpdatedAt === null) {
            if (guard?.flushDeferred) {
              const flushed = await guard.flushDeferred();
              if (sessions.get(entry.scopeKey) !== entry || !options.isScopeValid(entry)) {
                if (sessions.get(entry.scopeKey) === entry) dropEntry(entry);
                return;
              }
              previousUpdatedAt = Object.hasOwn(flushed, 'previousUpdatedAt') ? flushed.previousUpdatedAt : undefined;
              expectedBaseBody = flushed.expectedBaseBody;
              guardSkipRebase = flushed.skipRebase === true;
            }
            try {
              const res = await options.runAppend(job);
              resolvedUpdatedAt = res.updatedAt;
            } catch (appendError) {
              const isDefiniteRefusal =
                hasLiveMarkerErrorCode(appendError, 'NOTES_TOO_LONG') ||
                hasLiveMarkerErrorCode(appendError, 'MEETING_CAPTURE_ENDED') ||
                hasLiveMarkerErrorCode(appendError, 'FORBIDDEN') ||
                hasLiveMarkerErrorCode(appendError, 'NOT_FOUND');
              if (!isDefiniteRefusal && options.checkAlreadyPersisted) {
                try {
                  const probe = await options.checkAlreadyPersisted(job, line);
                  if (probe.persisted) {
                    resolvedUpdatedAt =
                      typeof probe.updatedAt === 'string' && probe.updatedAt !== ''
                        ? probe.updatedAt
                        : new Date().toISOString();
                  }
                } catch {
                  // Probe also failed (e.g. still offline); rethrow the original append error below.
                }
              }
              if (resolvedUpdatedAt === null) {
                throw appendError;
              }
            }
          }
          let verifiedPreviousUpdatedAt: string | null | undefined = previousUpdatedAt;
          let skipRebase = guardSkipRebase;
          if (
            verifiedPreviousUpdatedAt !== undefined &&
            typeof expectedBaseBody === 'string' &&
            options.verifyAppendedBody
          ) {
            const expectedBody = appendLineToNotesBody(expectedBaseBody, line);
            let matched = false;
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                matched = await options.verifyAppendedBody(job, expectedBody, resolvedUpdatedAt);
                break;
              } catch {
                matched = false;
              }
            }
            if (!matched) {
              // Another tab or process modified the note between load and append (or verification stayed unreachable): never rebase blindly.
              verifiedPreviousUpdatedAt = undefined;
              skipRebase = true;
            }
          }
          entry.inFlight = false;
          if (sessions.get(entry.scopeKey) !== entry || !options.isScopeValid(entry)) {
            if (sessions.get(entry.scopeKey) === entry) dropEntry(entry);
            return;
          }
          entry.sessionAppends = [...entry.sessionAppends, { line, updatedAt: resolvedUpdatedAt }];
          entry.lastSaved = { markerLabel: job.markerLabel, timeLabel: job.timeLabel };
          entry.hadSuccessSinceDrainStart = true;
          updateSnapshot(entry);
          if (entry.failedJobs.length === 0) {
            options.onScopeRecovered?.(entry.scopeKey);
          }
          const detail: MeetingLiveMarkerAppendedDetail = {
            meetingId: job.meetingId,
            line,
            updatedAt: resolvedUpdatedAt,
            ...(verifiedPreviousUpdatedAt !== undefined ? { previousUpdatedAt: verifiedPreviousUpdatedAt } : {}),
            ...(skipRebase ? { skipRebase: true } : {}),
          };
          options.onAppended?.(detail);
        } catch (error) {
          entry.inFlight = false;
          if (sessions.get(entry.scopeKey) !== entry || !options.isScopeValid(entry)) {
            if (sessions.get(entry.scopeKey) === entry) dropEntry(entry);
            return;
          }
          entry.failedJobs = [...entry.failedJobs, { job, error }];
          if (hasLiveMarkerErrorCode(error, 'NOTES_TOO_LONG') && entry.queue.length > 0) {
            const overflowed = entry.queue.splice(0, entry.queue.length);
            entry.failedJobs = [...entry.failedJobs, ...overflowed.map((pending) => ({ job: pending.job, error }))];
          }
          updateSnapshot(entry);
          if (entry.listeners.size === 0) {
            options.onBackgroundFailure?.({
              scopeKey: entry.scopeKey,
              failedCount: entry.failedJobs.length,
              error,
              locale: job.locale ?? 'vi',
            });
          }
        } finally {
          guard?.release();
        }
      }
    } finally {
      entry.inFlight = false;
      entry.draining = false;
      const stillActive = sessions.get(entry.scopeKey) === entry && options.isScopeValid(entry);
      if (stillActive) {
        const shouldRefresh = entry.hadSuccessSinceDrainStart;
        entry.hadSuccessSinceDrainStart = false;
        updateSnapshot(entry);
        if (shouldRefresh) {
          options.onDrainComplete?.({
            slug: entry.slug,
            meetingId: entry.meetingId,
            cacheEpoch: entry.cacheEpoch,
          });
        }
      } else if (sessions.get(entry.scopeKey) === entry) {
        dropEntry(entry);
      }
    }
  };

  return {
    enqueue(job: LiveMarkerAppendJob): void {
      pruneInvalidScopes();
      if (!options.isScopeValid(job)) return;
      const entry = ensureEntry(job);
      entry.queue.push({ job, isRetry: false });
      updateSnapshot(entry);
      if (!entry.draining) {
        void drain(entry);
      }
    },
    retryFailed(scopeKey: string): void {
      pruneInvalidScopes();
      const entry = sessions.get(scopeKey);
      if (!entry || entry.failedJobs.length === 0) return;
      const itemsToRetry: QueuedLiveMarkerItem[] = entry.failedJobs.map((item) => ({
        job: item.job,
        isRetry: true,
        priorError: item.error,
      }));
      entry.failedJobs = [];
      entry.queue.push(...itemsToRetry);
      options.onScopeRecovered?.(scopeKey);
      updateSnapshot(entry);
      if (!entry.draining) {
        void drain(entry);
      }
    },
    dismissFailed(scopeKey: string): void {
      const entry = sessions.get(scopeKey);
      if (!entry || entry.failedJobs.length === 0) return;
      entry.failedJobs = [];
      options.onScopeRecovered?.(scopeKey);
      updateSnapshot(entry);
    },
    acknowledgeServerUpdatedAt(scopeKey: string, serverUpdatedAt: string): void {
      if (serverUpdatedAt === '') return;
      const entry = sessions.get(scopeKey);
      if (!entry || entry.sessionAppends.length === 0) return;
      const remaining = entry.sessionAppends.filter((item) => isNewerTimestamp(item.updatedAt, serverUpdatedAt));
      if (remaining.length === entry.sessionAppends.length) return;
      entry.sessionAppends = remaining;
      updateSnapshot(entry);
    },
    clearSessionAppendsForMeeting(meetingId: string): void {
      if (meetingId === '') return;
      for (const entry of sessions.values()) {
        if (entry.meetingId !== meetingId || entry.sessionAppends.length === 0) continue;
        entry.sessionAppends = [];
        updateSnapshot(entry);
      }
    },
    notifyBackgroundIfFailed(scopeKey: string): void {
      const entry = sessions.get(scopeKey);
      if (!entry || entry.failedJobs.length === 0) return;
      if (!options.isScopeValid(entry)) {
        dropEntry(entry);
        return;
      }
      if (entry.listeners.size === 0) {
        const latest = entry.failedJobs[entry.failedJobs.length - 1]!;
        options.onBackgroundFailure?.({
          scopeKey: entry.scopeKey,
          failedCount: entry.failedJobs.length,
          error: latest.error,
          locale: latest.job.locale ?? 'vi',
        });
      }
    },
    subscribe(scopeKey: string, listener: () => void): () => void {
      const entry = sessions.get(scopeKey);
      if (entry) {
        entry.listeners.add(listener);
        return () => {
          entry.listeners.delete(listener);
        };
      }
      let set = orphanListeners.get(scopeKey);
      if (!set) {
        set = new Set();
        orphanListeners.set(scopeKey, set);
      }
      set.add(listener);
      return () => {
        const activeEntry = sessions.get(scopeKey);
        activeEntry?.listeners.delete(listener);
        const waiting = orphanListeners.get(scopeKey);
        if (waiting) {
          waiting.delete(listener);
          if (waiting.size === 0) orphanListeners.delete(scopeKey);
        }
      };
    },
    getSnapshot(scopeKey: string): LiveMarkerSessionSnapshot {
      const entry = sessions.get(scopeKey);
      if (!entry) return EMPTY_LIVE_MARKER_SESSION_SNAPSHOT;
      if (!options.isScopeValid(entry)) return EMPTY_LIVE_MARKER_SESSION_SNAPSHOT;
      return entry.snapshot;
    },
    pruneInvalidScopes,
    clearAll(): void {
      for (const entry of Array.from(sessions.values())) {
        dropEntry(entry);
      }
      orphanListeners.clear();
    },
  };
}

export interface MeetingLiveMarkerAppendedDetail {
  readonly meetingId: string;
  readonly line: string;
  readonly updatedAt: string;
  readonly previousUpdatedAt?: string | null | undefined;
  readonly skipRebase?: boolean | undefined;
}

interface LiveScratchpadCoordinator {
  readonly flushBeforeMarkerAppend: () => Promise<{
    readonly ok: boolean;
    readonly dirtyFailed?: boolean | undefined;
    readonly error?: unknown;
    readonly serverUpdatedAt?: string | null | undefined;
    readonly expectedBaseBody?: string | undefined;
  }>;
  readonly readBaselineForMarkerAppend: () => {
    readonly ok: boolean;
    readonly serverUpdatedAt: string | null;
    readonly expectedBaseBody: string;
  };
  readonly setMarkerAppendInFlight: (inFlight: boolean) => void;
}

const scratchpadCoordinators = new Map<string, LiveScratchpadCoordinator>();

/** Registers an active `LiveScratchpad` instance so marker appends serialize with `notesSave` and never cause `NOTES_STALE`. */
export function registerLiveScratchpadCoordinator(
  meetingId: string,
  coordinator: LiveScratchpadCoordinator,
): () => void {
  scratchpadCoordinators.set(meetingId, coordinator);
  return () => {
    if (scratchpadCoordinators.get(meetingId) === coordinator) {
      scratchpadCoordinators.delete(meetingId);
    }
  };
}

export function getLiveScratchpadCoordinator(meetingId: string): LiveScratchpadCoordinator | undefined {
  return scratchpadCoordinators.get(meetingId);
}

/**
 * Rebases an open `LiveScratchpad` draft after a persisted marker append ONLY when the draft was based
 * on the exact server version immediately before the append, preventing silent overwrites of edits from another tab.
 */
export function applyAppendedMarkerToDraft(
  draft: { readonly text: string; readonly basedOn: string | null } | null,
  detail: MeetingLiveMarkerAppendedDetail,
): { text: string; basedOn: string | null } | null {
  if (draft === null) return null;
  if (!Object.hasOwn(detail, 'previousUpdatedAt') || detail.previousUpdatedAt === undefined) {
    return { text: draft.text, basedOn: draft.basedOn };
  }
  if (draft.basedOn !== detail.previousUpdatedAt) {
    return { text: draft.text, basedOn: draft.basedOn };
  }
  const alreadyPresent =
    draft.text === detail.line ||
    draft.text.endsWith(`\n${detail.line}`) ||
    draft.text.trimEnd() === detail.line ||
    draft.text.trimEnd().endsWith(`\n${detail.line}`);
  if (alreadyPresent) {
    return { text: draft.text, basedOn: detail.updatedAt };
  }
  // Preserve any trailing spaces or newlines the user just typed so active typing/caret is never disturbed.
  const nextText =
    draft.text === ''
      ? detail.line
      : draft.text.endsWith('\n')
        ? `${draft.text}${detail.line}`
        : `${draft.text}\n${detail.line}`;
  return { text: nextText, basedOn: detail.updatedAt };
}

const liveMarkerClearListeners = new Set<(meetingId: string) => void>();

/** Registers a listener invoked when a meeting's notes row is explicitly cleared/deleted on the server. */
export function registerLiveMarkerClearListener(listener: (meetingId: string) => void): () => void {
  liveMarkerClearListeners.add(listener);
  return () => {
    liveMarkerClearListeners.delete(listener);
  };
}

/** Notifies live marker sessions that a meeting's notes row was deleted so acknowledged appends do not reappear as ghosts. */
export function notifyLiveMarkerNotesCleared(meetingId: string): void {
  for (const listener of Array.from(liveMarkerClearListeners)) {
    listener(meetingId);
  }
}

/**
 * Dispatches the cross-slice `ludy:meeting-live-marker-appended` event contract after a marker persists,
 * enabling companion recording surfaces (`LiveScratchpad` and parallel 4H-2 extensions) to synchronize cleanly.
 */
export function dispatchMeetingLiveMarkerAppended(detail: MeetingLiveMarkerAppendedDetail): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
    return;
  }
  window.dispatchEvent(new CustomEvent<MeetingLiveMarkerAppendedDetail>(MEETING_LIVE_MARKER_APPENDED_EVENT, { detail }));
}
