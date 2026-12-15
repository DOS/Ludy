// SPDX-License-Identifier: AGPL-3.0-only
// Session-only local list of live quick notes and timestamp bookmarks added from the Chrome Extension (#8827).
// Keyed strictly by active meetingId in chrome.storage.session (max 20 recent entries), cleared automatically on stop,
// org switch, or sign-out, and NEVER reads server notes.

export const LIVE_NOTES_SESSION_KEY = 'ludy-extension-live-notes';
export const LIVE_NOTES_SESSION_MAX = 20;
export const LIVE_NOTE_TEXT_MAX = 500;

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
