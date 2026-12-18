// SPDX-License-Identifier: AGPL-3.0-only
// Session-only local list of live quick notes and timestamp bookmarks added from the Chrome Extension (#8827).
// Keyed strictly by active meetingId in chrome.storage.session (max 20 recent entries), cleared automatically on stop,
// org switch, or sign-out, and NEVER reads server notes.

export const LIVE_NOTES_SESSION_KEY = 'ludy-extension-live-notes';
export const LIVE_NOTES_SESSION_MAX = 20;
export const LIVE_NOTE_TEXT_MAX = 500;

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
  /^\s*\[(Quyết định|Việc cần làm|Câu hỏi|Decision|Action|Question)\](?:\s+|$)/;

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

const WHITESPACE_RUN_RE = /[\s\u0085]+/g;
const CONTROL_CHARS_RE = /\p{Cc}/gu;

const LIVE_NOTE_STAMP_MAX = 20;
const LIVE_NOTE_SAVED_AT_MAX = 64;

/** Truncates to at most `max` code points so a surrogate pair is never split. */
function clampCodePoints(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

/** Normalizes any number to a finite, non-negative integer (`NaN`, `Infinity` and negatives become 0). */
function normalizeElapsedSeconds(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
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

/** Cleans quick-note text for local preview display (single line, control chars stripped, bounded). */
export function cleanQuickNoteText(raw: string): string {
  return clampCodePoints(
    raw.replace(WHITESPACE_RUN_RE, ' ').replace(CONTROL_CHARS_RE, '').replace(/\s+/g, ' ').trim(),
    LIVE_NOTE_TEXT_MAX,
  );
}

/** Detects which canonical quick-tag prefix (VI or EN) currently leads a note draft, if any. */
export function detectLiveNoteQuickTagId(
  text: string,
  _lang: LiveNoteQuickTagLang = 'vi',
): LiveNoteQuickTagId | null {
  const match = LEADING_QUICK_TAG_RE.exec(text);
  if (!match) return null;
  const label = match[1];
  const found = LIVE_NOTE_QUICK_TAGS.find((tag) => tag.labels.vi === label || tag.labels.en === label);
  return found ? found.id : null;
}

/**
 * Inserts or replaces a leading quick-tag prefix in the requested language without stacking duplicates,
 * recognizing both VI and EN canonical prefixes while preserving unrelated [bracket] text and user body.
 */
export function applyLiveNoteQuickTagPrefix(
  text: string,
  tagId: LiveNoteQuickTagId,
  lang: LiveNoteQuickTagLang = 'vi',
): string {
  const tag = LIVE_NOTE_QUICK_TAGS.find((item) => item.id === tagId);
  if (!tag) return text;
  const stripped = text.replace(LEADING_QUICK_TAG_RE, '').replace(/^\s+/, '');
  return clampCodePoints(`${tag.prefixes[lang]}${stripped}`, LIVE_NOTE_TEXT_MAX);
}

/**
 * Formats session live notes and bookmarks into chronological plain text for 1-click clipboard copy.
 * Returns an empty string when there are no entries.
 */
export function formatSessionLiveNotesForCopy(
  entries: readonly LiveNoteSessionEntry[],
  bookmarkLabel?: string,
): string {
  if (entries.length === 0) return '';
  const cleanBookmarkLabel = typeof bookmarkLabel === 'string' ? cleanQuickNoteText(bookmarkLabel) : '';
  const ordered = [...entries].sort(
    (a, b) => normalizeElapsedSeconds(a.elapsedSeconds) - normalizeElapsedSeconds(b.elapsedSeconds),
  );
  const lines: string[] = [];
  for (const entry of ordered) {
    const stamp =
      clampCodePoints(cleanQuickNoteText(String(entry.stamp ?? '')), LIVE_NOTE_STAMP_MAX) ||
      formatElapsedStamp(entry.elapsedSeconds);
    if (entry.isBookmark) {
      lines.push(cleanBookmarkLabel ? `${stamp} ★ ${cleanBookmarkLabel}` : `${stamp} ★`);
      continue;
    }
    const body = cleanQuickNoteText(entry.text);
    lines.push(body ? `${stamp} ${body}` : stamp);
  }
  return lines.join('\n');
}

function parseEntry(raw: unknown): LiveNoteSessionEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const rec = raw as Record<string, unknown>;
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
  return {
    elapsedSeconds: Math.floor(rec.elapsedSeconds),
    stamp: clampCodePoints(cleanQuickNoteText(rec.stamp), LIVE_NOTE_STAMP_MAX),
    text: clampCodePoints(rec.text, LIVE_NOTE_TEXT_MAX),
    isBookmark: rec.isBookmark,
    savedAt: clampCodePoints(rec.savedAt, LIVE_NOTE_SAVED_AT_MAX),
  };
}

export function readSessionLiveNotes(raw: unknown, meetingId: string): LiveNoteSessionEntry[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const rec = raw as Record<string, unknown>;
  if (rec.meetingId !== meetingId || !Array.isArray(rec.entries)) return [];
  const parsed: LiveNoteSessionEntry[] = [];
  for (const item of rec.entries) {
    const entry = parseEntry(item);
    if (entry) parsed.push(entry);
  }
  return parsed.slice(-LIVE_NOTES_SESSION_MAX);
}

export async function loadSessionLiveNotes(
  sessionArea: SessionStorageLike | null | undefined,
  meetingId: string,
): Promise<LiveNoteSessionEntry[]> {
  if (!sessionArea || !meetingId) return [];
  try {
    const raw = await sessionArea.get(LIVE_NOTES_SESSION_KEY);
    return readSessionLiveNotes(raw[LIVE_NOTES_SESSION_KEY], meetingId);
  } catch {
    return [];
  }
}

const sessionOpQueues = new WeakMap<SessionStorageLike, Promise<void>>();

/** Runs `op` after every earlier mutation on the same storage object finished, in FIFO order. */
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

function sanitizeEntry(entry: LiveNoteSessionEntry): LiveNoteSessionEntry {
  const elapsedSeconds = normalizeElapsedSeconds(entry.elapsedSeconds);
  return {
    elapsedSeconds,
    stamp:
      clampCodePoints(cleanQuickNoteText(typeof entry.stamp === 'string' ? entry.stamp : ''), LIVE_NOTE_STAMP_MAX) ||
      formatElapsedStamp(elapsedSeconds),
    text: clampCodePoints(typeof entry.text === 'string' ? entry.text : '', LIVE_NOTE_TEXT_MAX),
    isBookmark: entry.isBookmark === true,
    savedAt: clampCodePoints(typeof entry.savedAt === 'string' ? entry.savedAt : '', LIVE_NOTE_SAVED_AT_MAX),
  };
}

export async function appendSessionLiveNote(
  sessionArea: SessionStorageLike | null | undefined,
  meetingId: string,
  entry: LiveNoteSessionEntry,
): Promise<LiveNoteSessionEntry[]> {
  const clean = sanitizeEntry(entry);
  if (!sessionArea || !meetingId) return [clean].slice(-LIVE_NOTES_SESSION_MAX);
  return enqueueSessionOp(sessionArea, async () => {
    const existing = await loadSessionLiveNotes(sessionArea, meetingId);
    const next = [...existing, clean].slice(-LIVE_NOTES_SESSION_MAX);
    await sessionArea
      .set({ [LIVE_NOTES_SESSION_KEY]: { meetingId, entries: next } satisfies LiveNoteSessionStore })
      .catch(() => undefined);
    return next;
  });
}

export async function clearSessionLiveNotes(
  sessionArea: SessionStorageLike | null | undefined,
): Promise<void> {
  if (!sessionArea) return;
  await enqueueSessionOp(sessionArea, () => sessionArea.remove(LIVE_NOTES_SESSION_KEY).catch(() => undefined));
}
