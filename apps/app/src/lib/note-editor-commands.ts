// SPDX-License-Identifier: AGPL-3.0-only
// Pure slash (/) block commands, [[ wikilink filtering, and 1-click Daily Note helpers
// for the Notes workspace (Wave 14D Slice 2, #6954).
import { DEFAULT_TIME_ZONE, isTimeZone, zonedDate, type NoteSummary } from '@ludy/kernel-contract';
import {
  fenceMarkerOfLine,
  findActiveWikiAutocomplete,
  isClosingFenceLine,
  matchesNotesBucket,
  normalizeWikiTitle,
} from './notes.ts';

export type NoteSlashCommandId = 'h1' | 'h2' | 'h3' | 'todo' | 'callout' | 'table' | 'code' | 'wikilink';

export interface NoteSlashCommandSpec {
  id: NoteSlashCommandId;
  shortcut: string;
  keywords: readonly string[];
}

export interface NoteSlashCommandItem extends NoteSlashCommandSpec {
  label: string;
  description: string;
}

export const NOTE_SLASH_COMMANDS: readonly NoteSlashCommandSpec[] = [
  { id: 'h1', shortcut: '# ', keywords: ['h1', 'heading', 'heading1', 'tieu de', 'tieu de 1', 'title'] },
  { id: 'h2', shortcut: '## ', keywords: ['h2', 'heading', 'heading2', 'tieu de', 'tieu de 2', 'subtitle'] },
  { id: 'h3', shortcut: '### ', keywords: ['h3', 'heading', 'heading3', 'tieu de', 'tieu de 3', 'subheading'] },
  { id: 'todo', shortcut: '- [ ] ', keywords: ['todo', 'task', 'check', 'checklist', 'viec', 'danh sach viec'] },
  { id: 'callout', shortcut: '> [!NOTE]', keywords: ['callout', 'note', 'quote', 'ghi chu', 'khoi ghi chu', 'luu y'] },
  { id: 'table', shortcut: '| | |', keywords: ['table', 'bang', 'grid', 'columns'] },
  { id: 'code', shortcut: '```', keywords: ['code', 'snippet', 'ma', 'khoi ma', 'pre'] },
  { id: 'wikilink', shortcut: '[[', keywords: ['link', 'wiki', 'wikilink', 'lien ket', 'lien ket ghi chu', 'note'] },
] as const;

export function foldSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .trim()
    .toLowerCase();
}

const SLASH_QUERY_MAX = 32;

/**
 * Finds an active `/query` trigger before `cursor` on the current line when outside fenced code,
 * inline backticks, or an active `[[` wikilink query. `/` must start the line or follow whitespace.
 */
export function findActiveSlashCommand(body: string, cursor: number): { from: number; query: string } | null {
  const pos = Math.max(0, Math.min(cursor, body.length));
  if (findActiveWikiAutocomplete(body, pos) !== null) return null;

  const lineStart = pos === 0 ? 0 : body.lastIndexOf('\n', pos - 1) + 1;
  const prefix = body.slice(0, lineStart);
  if (prefix.includes('```') || prefix.includes('~~~')) {
    const prevLines = prefix.split('\n');
    let fence: { char: '`' | '~'; len: number } | null = null;
    for (let idx = 0; idx < prevLines.length - 1; idx++) {
      const l = prevLines[idx]!.endsWith('\r') ? prevLines[idx]!.slice(0, -1) : prevLines[idx]!;
      if (fence !== null) {
        if (isClosingFenceLine(l, fence)) fence = null;
      } else {
        fence = fenceMarkerOfLine(l);
      }
    }
    if (fence !== null) return null;
  }

  const lineBeforeCursor = body.slice(lineStart, pos);
  if (fenceMarkerOfLine(lineBeforeCursor) !== null) return null;

  // Reject if cursor is inside an unclosed inline backtick span.
  let i = 0;
  let lastValidSlash = -1;
  while (i < lineBeforeCursor.length) {
    const ch = lineBeforeCursor[i];
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < lineBeforeCursor.length && lineBeforeCursor[i + ticks] === '`') ticks++;
      const delim = '`'.repeat(ticks);
      const close = lineBeforeCursor.indexOf(delim, i + ticks);
      if (close === -1) return null;
      i = close + ticks;
      continue;
    }
    if (ch === '/') {
      const prev = i === 0 ? '' : lineBeforeCursor[i - 1]!;
      if (i === 0 || prev === ' ' || prev === '\t') {
        lastValidSlash = i;
      }
    }
    i++;
  }

  if (lastValidSlash === -1) return null;
  const query = lineBeforeCursor.slice(lastValidSlash + 1);
  if (query.length > SLASH_QUERY_MAX) return null;
  if (/[\s/[\]]/.test(query)) return null;
  return { from: lineStart + lastValidSlash, query };
}

/** Filters slash commands case-insensitively and Vietnamese-diacritic-insensitively. */
export function filterSlashCommands(
  query: string,
  commands: readonly NoteSlashCommandItem[],
): NoteSlashCommandItem[] {
  const q = foldSearchText(query);
  if (q === '') return [...commands];
  return commands.filter((cmd) => {
    if (cmd.id.includes(q)) return true;
    if (foldSearchText(cmd.label).includes(q)) return true;
    if (foldSearchText(cmd.description).includes(q)) return true;
    return cmd.keywords.some((kw) => foldSearchText(kw).includes(q));
  });
}

/** Inserts the markdown snippet for a slash command replacing `[from, cursor]` and positions the caret. */
export function applySlashCommand(
  body: string,
  from: number,
  cursor: number,
  commandId: NoteSlashCommandId,
  opts?: { tableCol1?: string; tableCol2?: string },
): { value: string; caret: number } {
  const col1 = opts?.tableCol1 ?? 'Cột 1';
  const col2 = opts?.tableCol2 ?? 'Cột 2';
  let snippet: string;
  let caretOffset: number;

  switch (commandId) {
    case 'h1':
      snippet = '# ';
      caretOffset = snippet.length;
      break;
    case 'h2':
      snippet = '## ';
      caretOffset = snippet.length;
      break;
    case 'h3':
      snippet = '### ';
      caretOffset = snippet.length;
      break;
    case 'todo':
      snippet = '- [ ] ';
      caretOffset = snippet.length;
      break;
    case 'callout':
      snippet = '> [!NOTE]\n> ';
      caretOffset = snippet.length;
      break;
    case 'table': {
      const headerRow = `| ${col1} | ${col2} |`;
      const sepRow = '| --- | --- |';
      const dataRow = '|  |  |';
      snippet = `${headerRow}\n${sepRow}\n${dataRow}`;
      // Place caret inside the first data cell (`| |`).
      caretOffset = headerRow.length + 1 + sepRow.length + 1 + 2;
      break;
    }
    case 'code':
      snippet = '```\n\n```';
      // Place caret on the blank line inside the code fence.
      caretOffset = 4;
      break;
    case 'wikilink':
      snippet = '[[';
      caretOffset = snippet.length;
      break;
  }

  const nextValue = `${body.slice(0, from)}${snippet}${body.slice(cursor)}`;
  return { value: nextValue, caret: from + caretOffset };
}

/** Filters candidate notes for the live `[[` wikilink picker with Vietnamese diacritic folding. */
export function filterWikilinkNotes(
  candidates: readonly NoteSummary[],
  query: string,
  limit = 8,
): NoteSummary[] {
  const normQuery = normalizeWikiTitle(query);
  if (normQuery === '') return candidates.slice(0, limit);
  const foldedQuery = foldSearchText(normQuery);
  return candidates
    .filter((note) => {
      const normTitle = normalizeWikiTitle(note.title);
      if (normTitle.includes(normQuery)) return true;
      return foldSearchText(normTitle).includes(foldedQuery);
    })
    .slice(0, limit);
}

/** Returns today's local `YYYY-MM-DD` date string in `timeZone` (defaults to Vietnam time). */
export function todayLocalDate(timeZone?: string, nowMs: number = Date.now()): string {
  const zone = timeZone && isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  return zonedDate(zone, nowMs);
}

export interface DailyNoteCandidate {
  id: string;
  title: string;
  tags: readonly string[];
  deletedAt: string | null;
  archivedAt: string | null;
}

/**
 * Finds today's existing non-trashed Daily Note idempotently:
 * matches notes whose title contains `today` (`YYYY-MM-DD`) and belong to the daily bucket,
 * preferring active (non-archived) notes and notes tagged `daily` / `nhat-ky`.
 */
export function findTodayDailyNote<T extends DailyNoteCandidate>(
  notes: readonly T[],
  today: string,
): T | null {
  const candidates = notes.filter(
    (note) =>
      note.deletedAt === null &&
      note.title.includes(today) &&
      matchesNotesBucket({ title: note.title, tags: note.tags }, 'daily'),
  );
  if (candidates.length === 0) return null;

  const hasDailyTag = (note: T) =>
    note.tags.some((tag) => {
      const folded = foldSearchText(tag);
      return folded === 'daily' || folded === 'nhat-ky' || folded === 'nhat ky' || folded === 'daily-note';
    });

  const active = candidates.filter((n) => n.archivedAt === null);
  const pool = active.length > 0 ? active : candidates;
  return pool.find(hasDailyTag) ?? pool[0] ?? null;
}

export interface DailyNotePayload {
  title: string;
  body: string;
  tags: string[];
  visibility: 'private';
}

/** Builds a structured zero-setup Daily Note payload for `today` (`YYYY-MM-DD`) in `vi` or `en`. */
export function buildDailyNotePayload(
  today: string,
  locale: 'vi' | 'en',
): DailyNotePayload {
  if (locale === 'en') {
    return {
      title: `Daily Note ${today}`,
      body: ["## Today's goals", '- [ ] ', '', '## Quick notes', '', '## Follow-ups', '- [ ] '].join('\n'),
      tags: ['daily'],
      visibility: 'private',
    };
  }
  return {
    title: `Nhật ký ${today}`,
    body: ['## Mục tiêu hôm nay', '- [ ] ', '', '## Ghi chú nhanh', '', '## Việc cần theo dõi', '- [ ] '].join('\n'),
    tags: ['daily'],
    visibility: 'private',
  };
}
