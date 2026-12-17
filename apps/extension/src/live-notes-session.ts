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

/** Formats elapsed seconds as `[mm:ss]` (or `[h:mm:ss]` when >= 3600s), matching server `meetings.notes.append`. */
export function formatElapsedStamp(elapsedSeconds: number): string {
  const total = Math.max(0, Math.floor(elapsedSeconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `[${h}:${two(m)}:${two(s)}]` : `[${two(m)}:${two(s)}]`;
}

/** Cleans quick-note text for local preview display (single line, control chars stripped, bounded). */
export function cleanQuickNoteText(raw: string): string {
  return raw
    .replace(WHITESPACE_RUN_RE, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LIVE_NOTE_TEXT_MAX);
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
  return `${tag.prefixes[lang]}${stripped}`.slice(0, LIVE_NOTE_TEXT_MAX);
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
  const ordered = [...entries].sort((a, b) => a.elapsedSeconds - b.elapsedSeconds);
  const lines: string[] = [];
  for (const entry of ordered) {
    const stamp = entry.stamp.trim() || formatElapsedStamp(entry.elapsedSeconds);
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
    stamp: rec.stamp.slice(0, 20),
    text: rec.text.slice(0, LIVE_NOTE_TEXT_MAX),
    isBookmark: rec.isBookmark,
    savedAt: rec.savedAt.slice(0, 64),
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

export async function appendSessionLiveNote(
  sessionArea: SessionStorageLike | null | undefined,
  meetingId: string,
  entry: LiveNoteSessionEntry,
): Promise<LiveNoteSessionEntry[]> {
  const existing = await loadSessionLiveNotes(sessionArea, meetingId);
  const next = [...existing, entry].slice(-LIVE_NOTES_SESSION_MAX);
  if (sessionArea && meetingId) {
    await sessionArea.set({ [LIVE_NOTES_SESSION_KEY]: { meetingId, entries: next } satisfies LiveNoteSessionStore }).catch(() => undefined);
  }
  return next;
}

export async function clearSessionLiveNotes(
  sessionArea: SessionStorageLike | null | undefined,
): Promise<void> {
  if (!sessionArea) return;
  await sessionArea.remove(LIVE_NOTES_SESSION_KEY).catch(() => undefined);
}
