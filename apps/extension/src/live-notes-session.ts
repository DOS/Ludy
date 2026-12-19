// SPDX-License-Identifier: AGPL-3.0-only
// Session-only local list of live quick notes and timestamp bookmarks added from the Chrome Extension (#8827).
// Keyed strictly by active meetingId in chrome.storage.session (max 20 recent entries), cleared automatically on stop,
// org switch, or sign-out, and NEVER reads server notes.

export const LIVE_NOTES_SESSION_KEY = 'ludy-extension-live-notes';
export const LIVE_NOTES_SESSION_MAX = 20;
export const LIVE_NOTE_TEXT_MAX = 500;
export const LIVE_NOTE_ELAPSED_MAX = 3_599_999; // [999:59:59]

export type LiveNoteQuickTagId = 'decision' | 'action' | 'question';
export type LiveNoteQuickTagLang = 'vi' | 'en';

export interface LiveNoteQuickTagSpec {
  readonly id: LiveNoteQuickTagId;
  readonly elementId: string;
  readonly labels: Readonly<Record<LiveNoteQuickTagLang, string>>;
  readonly prefixes: Readonly<Record<LiveNoteQuickTagLang, string>>;
}

export const LIVE_NOTE_QUICK_TAGS: readonly LiveNoteQuickTagSpec[] = [
  {
    id: 'decision',
    elementId: 'rec-tag-decision',
    labels: { vi: 'Quyết định', en: 'Decision' },
    prefixes: { vi: '[Quyết định] ', en: '[Decision] ' },
  },
  {
    id: 'action',
    elementId: 'rec-tag-action',
    labels: { vi: 'Việc cần làm', en: 'Action' },
    prefixes: { vi: '[Việc cần làm] ', en: '[Action] ' },
  },
  {
    id: 'question',
    elementId: 'rec-tag-question',
    labels: { vi: 'Câu hỏi', en: 'Question' },
    prefixes: { vi: '[Câu hỏi] ', en: '[Question] ' },
  },
] as const;

const LEADING_QUICK_TAG_RE =
  /^\[(Quyết định|Việc cần làm|Câu hỏi|Decision|Action|Question)\](?:\s+|$)/;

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

const LIVE_NOTE_STAMP_MAX = 20;
const LIVE_NOTE_SAVED_AT_MAX = 64;
const LIVE_NOTES_SCAN_MAX = LIVE_NOTES_SESSION_MAX * 5;
const QUICK_TAG_BRACKET_SCAN_MAX = 64;

function isValidMeetingId(meetingId: unknown): meetingId is string {
  return typeof meetingId === 'string' && meetingId.trim() !== '';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Truncates to at most `max` valid Unicode code points without splitting surrogate pairs,
 * skipping unpaired UTF-16 surrogates, and stopping early once `max` code points are read.
 */
function clampCodePoints(value: string, max: number): string {
  if (max <= 0 || value.length === 0) return '';
  let count = 0;
  let i = 0;
  let out = '';
  let sliceStart = 0;
  while (i < value.length && count < max) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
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
    i += 1;
    count += 1;
  }
  if (sliceStart === 0) {
    return i === value.length ? value : value.slice(0, i);
  }
  if (i > sliceStart) out += value.slice(sliceStart, i);
  return out;
}

/**
 * Cleans text to a single trimmed line of at most `max` valid Unicode code points:
 * collapses whitespace runs to a single space, strips `\p{Cc}`, `\p{Cf}`, and unpaired
 * UTF-16 surrogates, and stops scanning as soon as `max` code points are collected.
 */
function cleanSingleLineText(value: string, max: number): string {
  if (max <= 0 || value.length === 0) return '';
  let out = '';
  let count = 0;
  let pendingSpace = false;
  let i = 0;

  while (i < value.length && count < max) {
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
        if (count + 1 >= max) break;
        out += ' ';
        count += 1;
        pendingSpace = false;
      }
      out += String.fromCharCode(code);
      count += 1;
      continue;
    }

    let cp: string;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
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
      if (count + 1 >= max) break;
      out += ' ';
      count += 1;
      pendingSpace = false;
    }
    out += cp;
    count += 1;
  }

  return out;
}

/** Skips leading whitespace and `\p{Cf}` / zero-width format characters starting at `from`. */
function scanLeadingWsAndFormat(value: string, from: number): { index: number; sawWhitespace: boolean } {
  let i = from;
  let sawWhitespace = false;
  while (i < value.length) {
    const code = value.charCodeAt(i);
    if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x85) {
      sawWhitespace = true;
      i += 1;
      continue;
    }
    if (code >= 0x21 && code <= 0x7e) break;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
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
        }
      }
      break;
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

function matchLeadingQuickTag(raw: string): { id: LiveNoteQuickTagId; bodyStart: number } | null {
  const { index: start } = scanLeadingWsAndFormat(raw, 0);
  if (start >= raw.length || raw.charCodeAt(start) !== 0x5b /* '[' */) return null;
  const maxEnd = Math.min(raw.length, start + QUICK_TAG_BRACKET_SCAN_MAX + 1);
  const relClose = raw.slice(start + 1, maxEnd).indexOf(']');
  if (relClose === -1) return null;
  const afterClose = start + 1 + relClose + 1;
  const { index: bodyStart, sawWhitespace } = scanLeadingWsAndFormat(raw, afterClose);
  const sep = bodyStart >= raw.length ? '' : sawWhitespace ? ' ' : 'x';
  const sample = `${raw.slice(start, afterClose).normalize('NFC')}${sep}`;
  const match = LEADING_QUICK_TAG_RE.exec(sample);
  if (!match) return null;
  const label = match[1];
  const found = LIVE_NOTE_QUICK_TAGS.find((tag) => tag.labels.vi === label || tag.labels.en === label);
  if (!found) return null;
  return { id: found.id, bodyStart };
}

/** Normalizes elapsed seconds to a finite integer in `[0, LIVE_NOTE_ELAPSED_MAX]`. */
function normalizeElapsedSeconds(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(LIVE_NOTE_ELAPSED_MAX, Math.max(0, Math.floor(value)));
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

/** Cleans quick-note text for local preview display (single line, control/format/surrogate chars stripped, bounded). */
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
  if (!tag) return typeof text === 'string' ? text : '';
  const raw = typeof text === 'string' ? text : '';
  const matched = matchLeadingQuickTag(raw);
  const bodyStart = matched ? matched.bodyStart : scanLeadingWsAndFormat(raw, 0).index;
  const boundedBody = clampCodePoints(raw.slice(bodyStart), LIVE_NOTE_TEXT_MAX * 4).normalize('NFC');
  return clampCodePoints(`${tag.prefixes[lang]}${boundedBody}`, LIVE_NOTE_TEXT_MAX);
}

/**
 * Formats session live notes and bookmarks into chronological plain text for 1-click clipboard copy.
 * Returns an empty string when there are no entries.
 */
export function formatSessionLiveNotesForCopy(
  entries: readonly LiveNoteSessionEntry[],
  bookmarkLabel?: string,
): string {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const cleanBookmarkLabel = typeof bookmarkLabel === 'string' ? cleanQuickNoteText(bookmarkLabel) : '';
  const validEntries = entries.filter(
    (entry): entry is LiveNoteSessionEntry => isPlainRecord(entry),
  );
  if (validEntries.length === 0) return '';
  const ordered = [...validEntries].sort(
    (a, b) => normalizeElapsedSeconds(a.elapsedSeconds) - normalizeElapsedSeconds(b.elapsedSeconds),
  );
  const lines: string[] = [];
  for (const entry of ordered) {
    const stamp =
      (typeof entry.stamp === 'string' ? cleanSingleLineText(entry.stamp, LIVE_NOTE_STAMP_MAX) : '') ||
      formatElapsedStamp(entry.elapsedSeconds);
    if (entry.isBookmark === true) {
      lines.push(cleanBookmarkLabel ? `${stamp} ★ ${cleanBookmarkLabel}` : `${stamp} ★`);
      continue;
    }
    const body = typeof entry.text === 'string' ? cleanQuickNoteText(entry.text) : '';
    lines.push(body ? `${stamp} ${body}` : stamp);
  }
  return lines.join('\n');
}

function parseEntry(raw: unknown): LiveNoteSessionEntry | null {
  if (!isPlainRecord(raw)) return null;
  const rec = raw;
  if (
    typeof rec.elapsedSeconds !== 'number' ||
    !Number.isFinite(rec.elapsedSeconds) ||
    rec.elapsedSeconds < 0 ||
    typeof rec.stamp !== 'string' ||
    typeof rec.text !== 'string' ||
    typeof rec.isBookmark !== 'boolean' ||
    typeof rec.savedAt !== 'string'
  ) {
    return null;
  }
  const elapsedSeconds = normalizeElapsedSeconds(rec.elapsedSeconds);
  return {
    elapsedSeconds,
    stamp: cleanSingleLineText(rec.stamp, LIVE_NOTE_STAMP_MAX) || formatElapsedStamp(elapsedSeconds),
    text: cleanSingleLineText(rec.text, LIVE_NOTE_TEXT_MAX),
    isBookmark: rec.isBookmark,
    savedAt: cleanSingleLineText(rec.savedAt, LIVE_NOTE_SAVED_AT_MAX),
  };
}

export function readSessionLiveNotes(raw: unknown, meetingId: string): LiveNoteSessionEntry[] {
  if (!isValidMeetingId(meetingId) || !isPlainRecord(raw)) return [];
  if (raw.meetingId !== meetingId || !Array.isArray(raw.entries)) return [];
  const entries = raw.entries;
  const stopAt = Math.max(0, entries.length - LIVE_NOTES_SCAN_MAX);
  const parsed: LiveNoteSessionEntry[] = [];
  for (let i = entries.length - 1; i >= stopAt && parsed.length < LIVE_NOTES_SESSION_MAX; i -= 1) {
    const entry = parseEntry(entries[i]);
    if (entry) parsed.push(entry);
  }
  parsed.reverse();
  return parsed;
}

const sessionOpQueues = new WeakMap<SessionStorageLike, Promise<void>>();

/** Runs `op` after every earlier read or mutation on the same storage object finishes, in FIFO order. */
function enqueueSessionOp<T>(sessionArea: SessionStorageLike, op: () => Promise<T>): Promise<T> {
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
  if (!sessionArea || !isValidMeetingId(meetingId)) return [];
  return enqueueSessionOp(sessionArea, async () => {
    try {
      const raw: unknown = await sessionArea.get(LIVE_NOTES_SESSION_KEY);
      if (!isPlainRecord(raw)) return [];
      return readSessionLiveNotes(raw[LIVE_NOTES_SESSION_KEY], meetingId);
    } catch {
      return [];
    }
  });
}

function sanitizeEntry(entry: LiveNoteSessionEntry): LiveNoteSessionEntry {
  const elapsedSeconds = normalizeElapsedSeconds(entry.elapsedSeconds);
  return {
    elapsedSeconds,
    stamp:
      (typeof entry.stamp === 'string' ? cleanSingleLineText(entry.stamp, LIVE_NOTE_STAMP_MAX) : '') ||
      formatElapsedStamp(elapsedSeconds),
    text: typeof entry.text === 'string' ? cleanSingleLineText(entry.text, LIVE_NOTE_TEXT_MAX) : '',
    isBookmark: entry.isBookmark === true,
    savedAt: typeof entry.savedAt === 'string' ? cleanSingleLineText(entry.savedAt, LIVE_NOTE_SAVED_AT_MAX) : '',
  };
}

export async function appendSessionLiveNote(
  sessionArea: SessionStorageLike | null | undefined,
  meetingId: string,
  entry: LiveNoteSessionEntry,
): Promise<LiveNoteSessionEntry[]> {
  const clean = sanitizeEntry(entry);
  if (!sessionArea || !isValidMeetingId(meetingId)) return [clean].slice(-LIVE_NOTES_SESSION_MAX);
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
    const existing = readSessionLiveNotes(raw[LIVE_NOTES_SESSION_KEY], meetingId);
    const next = [...existing, clean].slice(-LIVE_NOTES_SESSION_MAX);
    try {
      await sessionArea.set({
        [LIVE_NOTES_SESSION_KEY]: { meetingId, entries: next } satisfies LiveNoteSessionStore,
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
  if (!sessionArea) return;
  await enqueueSessionOp(sessionArea, async () => {
    try {
      await sessionArea.remove(LIVE_NOTES_SESSION_KEY);
    } catch {
      // ignore storage remove errors
    }
  });
}
