// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic [[Wikilink]] parser and RLS-scoped target ID resolver for ludy_notes.note.linked_note_ids
// (Wave 18A Slice 1, Refs #8532, Refs #8531; #3559).
import { sql } from 'kysely';
import { NOTE_LINKS_MAX, NOTE_TITLE_MAX, type NoteVisibility } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';

const WIKI_TOKEN_MAX = 260;

export interface ParsedWikiLink {
  noteId?: string;
  title: string;
}

function isHexChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

// Fixed-width 36-char UUID check in O(1) without regex backtracking.
export function isUuidString(value: string): boolean {
  if (value.length !== 36) return false;
  for (let i = 0; i < 36; i++) {
    const c = value.charCodeAt(i);
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (c !== 45) return false;
    } else if (!isHexChar(c)) {
      return false;
    }
  }
  return true;
}

// Collapses whitespace runs in O(n) and folds case for deterministic title matching.
export function normalizeWikiTitle(value: string): string {
  let out = '';
  let inSpace = false;
  const trimmed = value.trim();
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (!inSpace) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += ch;
      inSpace = false;
    }
  }
  return out.toLowerCase();
}

function fenceMarkerOf(line: string): { char: '`' | '~'; len: number } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === ' ') i++;
  const ch = line[i];
  if (ch !== '`' && ch !== '~') return null;
  let len = 0;
  while (i + len < line.length && line[i + len] === ch) len++;
  if (len < 3) return null;
  if (ch === '`') {
    for (let k = i + len; k < line.length; k++) {
      if (line[k] === '`') return null;
    }
  }
  return { char: ch, len };
}

function isClosingFence(line: string, fence: { char: '`' | '~'; len: number }): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === ' ') i++;
  let len = 0;
  while (i + len < line.length && line[i + len] === fence.char) len++;
  if (len < fence.len) return false;
  for (let k = i + len; k < line.length; k++) {
    if (line[k] !== ' ' && line[k] !== '\t') return false;
  }
  return true;
}

// Extracts [[Note Title]] and [[noteId|Title]] links in deterministic O(n) linear time,
// skipping fenced code blocks and inline backtick code spans.
export function extractWikiLinks(body: string): ParsedWikiLink[] {
  if (!body.includes('[[')) return [];
  const out: ParsedWikiLink[] = [];
  const lines = body.split('\n');
  let activeFence: { char: '`' | '~'; len: number } | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx]!;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (activeFence !== null) {
      if (isClosingFence(line, activeFence)) activeFence = null;
      continue;
    }
    const opened = fenceMarkerOf(line);
    if (opened !== null) {
      activeFence = opened;
      continue;
    }
    if (!line.includes('[[')) continue;

    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '`') {
        let ticks = 1;
        while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
        const delimiter = '`'.repeat(ticks);
        const closeIdx = line.indexOf(delimiter, i + ticks);
        if (closeIdx !== -1) {
          i = closeIdx + ticks;
          continue;
        }
        i += ticks;
        continue;
      }
      if (ch === '[' && line[i + 1] === '[') {
        const closeIdx = line.indexOf(']]', i + 2);
        if (closeIdx === -1) break;
        if (closeIdx - (i + 2) <= WIKI_TOKEN_MAX) {
          const inner = line.slice(i + 2, closeIdx);
          if (inner.length > 0 && !inner.includes('[')) {
            const pipeIdx = inner.indexOf('|');
            if (pipeIdx !== -1) {
              const left = inner.slice(0, pipeIdx).trim();
              const right = inner.slice(pipeIdx + 1).trim();
              if (isUuidString(left)) {
                out.push({ noteId: left.toLowerCase(), title: right.slice(0, NOTE_TITLE_MAX) });
              } else if (left.length > 0 && left.length <= NOTE_TITLE_MAX) {
                out.push({ title: left });
              }
            } else {
              const trimmed = inner.trim();
              if (isUuidString(trimmed)) {
                out.push({ noteId: trimmed.toLowerCase(), title: '' });
              } else if (trimmed.length > 0 && trimmed.length <= NOTE_TITLE_MAX) {
                out.push({ title: trimmed });
              }
            }
          }
        }
        i = closeIdx + 2;
        continue;
      }
      i++;
    }
  }
  return out;
}

/** Extracts trimmed, case-insensitively deduplicated [[Title]] strings (ignoring code blocks and inline code), capped at NOTE_LINKS_MAX. */
export function extractWikilinkTitles(body: string): string[] {
  const parsed = extractWikiLinks(body);
  if (parsed.length === 0) return [];
  const seen = new Set<string>();
  const titles: string[] = [];
  for (const item of parsed) {
    const trimmed = item.title.trim();
    if (trimmed.length === 0) continue;
    const norm = normalizeWikiTitle(trimmed);
    if (seen.has(norm)) continue;
    seen.add(norm);
    titles.push(trimmed);
    if (titles.length >= NOTE_LINKS_MAX) break;
  }
  return titles;
}

export function noteMatchesBacklink(body: string, target: { id: string; title: string }): boolean {
  const targetId = target.id.toLowerCase();
  const targetTitle = normalizeWikiTitle(target.title);
  const links = extractWikiLinks(body);
  for (const link of links) {
    if (link.noteId !== undefined) {
      if (link.noteId === targetId) return true;
    } else if (targetTitle.length > 0 && normalizeWikiTitle(link.title) === targetTitle) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves `[[Title]]` and `[[noteId|Title]]` wikilinks in `body` to caller-readable, non-trashed target note IDs
 * in the same org under caller RLS.
 *
 * Privacy invariant (ADR-0037, #8532):
 * - When `sourceVisibility === 'org'`, ONLY `visibility = 'org'` notes are eligible so an org-readable note row
 *   never persists a private note's UUID in `linked_note_ids`.
 * - When `sourceVisibility === 'private'`, any caller-readable live note (caller's own private or org note) is eligible.
 * - Never includes `sourceNoteId` (no self-links) and caps output at `NOTE_LINKS_MAX` (50).
 */
export async function resolveWikilinkNoteIds(
  trx: QueryContext['trx'],
  orgId: string,
  sourceNoteId: string | null,
  sourceVisibility: NoteVisibility,
  body: string,
): Promise<string[]> {
  const parsed = extractWikiLinks(body);
  if (parsed.length === 0) return [];

  const selfId = sourceNoteId?.toLowerCase() ?? null;
  const wantedIds: string[] = [];
  const wantedIdSet = new Set<string>();
  const wantedTitles: string[] = [];
  const wantedTitleSet = new Set<string>();

  for (const item of parsed) {
    if (item.noteId !== undefined) {
      const id = item.noteId.toLowerCase();
      if (id !== selfId && !wantedIdSet.has(id) && wantedIds.length < NOTE_LINKS_MAX) {
        wantedIdSet.add(id);
        wantedIds.push(id);
      }
    } else {
      const norm = normalizeWikiTitle(item.title);
      if (norm.length > 0 && !wantedTitleSet.has(norm) && wantedTitles.length < NOTE_LINKS_MAX) {
        wantedTitleSet.add(norm);
        wantedTitles.push(norm);
      }
    }
  }

  if (wantedIds.length === 0 && wantedTitles.length === 0) return [];

  let q = trx
    .selectFrom('ludy_notes.note')
    .select(['id', 'title', 'visibility', 'updated_at'])
    .where('org_id', '=', orgId)
    .where('deleted_at', 'is', null);

  if (selfId !== null) {
    q = q.where('id', '<>', selfId);
  }
  if (sourceVisibility === 'org') {
    q = q.where('visibility', '=', 'org');
  }

  q = q.where(({ eb, or }) => {
    const conds = [];
    if (wantedIds.length > 0) {
      conds.push(eb('id', 'in', wantedIds));
    }
    if (wantedTitles.length > 0) {
      conds.push(
        sql<boolean>`pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(title, '[[:space:]]+', ' ', 'g'))) = ANY(${wantedTitles}::text[])`,
      );
    }
    return conds.length === 1 ? conds[0]! : or(conds);
  });

  const candidates = await q
    .orderBy(sql`visibility = 'org'`, 'desc')
    .orderBy('updated_at', 'desc')
    .orderBy('id')
    .limit(NOTE_LINKS_MAX * 4)
    .execute();

  if (candidates.length === 0) return [];

  const byId = new Map<string, string>();
  const byTitle = new Map<string, string>();
  for (const row of candidates) {
    const lowerId = row.id.toLowerCase();
    if (lowerId === selfId) continue;
    byId.set(lowerId, row.id);
    const normTitle = normalizeWikiTitle(row.title);
    if (normTitle.length > 0 && !byTitle.has(normTitle)) {
      byTitle.set(normTitle, row.id);
    }
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    const matched =
      item.noteId !== undefined
        ? byId.get(item.noteId.toLowerCase())
        : byTitle.get(normalizeWikiTitle(item.title));
    if (!matched || seen.has(matched)) continue;
    seen.add(matched);
    resolved.push(matched);
    if (resolved.length >= NOTE_LINKS_MAX) break;
  }
  return resolved;
}
