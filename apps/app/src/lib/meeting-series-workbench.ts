// SPDX-License-Identifier: AGPL-3.0-only
// The workbench of a recurring meeting series (#9743): which carried-over items are overdue in Vietnam (UTC+7), the
// "All / Mine / Overdue" triage, the plain-text checklist and prior-context copies, carrying every visible item into
// the recorder's notes in one save, and a Vietnamese diacritic-insensitive search of the earlier-meetings picker.
// Pure text and dates: nothing here reads or writes anything, and no AI is used.
import { NOTES_BODY_MAX, briefItemDue, vnDateOf, type MeetingContextHistoryMeeting, type SeriesOpenItem } from '@ludy/kernel-contract';
import { noteLineFor } from './series-notes.ts';

export const SERIES_TRIAGE_FILTERS = ['all', 'mine', 'overdue'] as const;
export type SeriesTriageFilter = (typeof SERIES_TRIAGE_FILTERS)[number];

type Item = Pick<SeriesOpenItem, 'due' | 'whenDate' | 'whoUserId' | 'taskHidden'>;

/** The item's day in Vietnam ('YYYY-MM-DD'), from its task's due date, else the date said in the meeting; null when it has none. A hidden task has no day the caller may see. */
export function seriesItemDay(item: Item): string | null {
  if (item.taskHidden === true) return null;
  return briefItemDue(item);
}

/** True when the item's day is before today in Vietnam. `today` is `vietnamToday()` (injectable for tests). */
export function isSeriesItemOverdue(item: Item, today: string): boolean {
  const day = seriesItemDay(item);
  return day !== null && day < today;
}

/** True when the item is with the caller. */
export function isSeriesItemMine(item: Pick<SeriesOpenItem, 'whoUserId'>, userId: string | null): boolean {
  return userId !== null && item.whoUserId === userId;
}

export function matchesSeriesTriage(item: Item, filter: SeriesTriageFilter, userId: string | null, today: string): boolean {
  if (filter === 'mine') return isSeriesItemMine(item, userId);
  if (filter === 'overdue') return isSeriesItemOverdue(item, today);
  return true;
}

export function seriesTriageCounts(items: readonly Item[], userId: string | null, today: string): Record<SeriesTriageFilter, number> {
  let mine = 0;
  let overdue = 0;
  for (const item of items) {
    if (isSeriesItemMine(item, userId)) mine += 1;
    if (isSeriesItemOverdue(item, today)) overdue += 1;
  }
  return { all: items.length, mine, overdue };
}

// A raw id never leaves the page in a copy: a title or name that holds one (pasted from a link) gets it cut out.
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
export function scrubIds(text: string): string {
  return text.replace(UUID_PATTERN, '').replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * The lines of the visible carried-over items, as they go into the notes or the clipboard: "- title (who)", with
 * no item whose task the caller cannot read, no raw id and no item twice.
 */
export function seriesChecklistLines(items: readonly SeriesOpenItem[], whoOf: (item: SeriesOpenItem) => string): string[] {
  const lines: string[] = [];
  for (const item of items) {
    if (item.taskHidden === true) continue;
    const title = scrubIds(item.title);
    if (title === '') continue;
    const line = noteLineFor(title, scrubIds(whoOf(item)));
    if (!lines.includes(line)) lines.push(line);
  }
  return lines;
}

/** The checklist copied to the clipboard: one line a visible item, and the day when it has one ("- Gửi báo giá (Anh Nam) · 2026-12-01"). */
export function formatSeriesChecklist(items: readonly SeriesOpenItem[], whoOf: (item: SeriesOpenItem) => string): string {
  const out: string[] = [];
  for (const item of items) {
    if (item.taskHidden === true) continue;
    const title = scrubIds(item.title);
    if (title === '') continue;
    const day = seriesItemDay(item);
    const line = `${noteLineFor(title, scrubIds(whoOf(item)))}${day === null ? '' : ` · ${day}`}`;
    if (!out.includes(line)) out.push(line);
  }
  return out.join('\n');
}

export type AppendLinesResult = { kind: 'ok'; body: string; added: number } | { kind: 'full' };

/** The notes with every line not already there added at the end, in one body; `full` when that would pass the limit a note may have (nothing is cut). Code points, as the server counts. */
export function appendNoteLines(body: string, lines: readonly string[], max: number = NOTES_BODY_MAX): AppendLinesResult {
  const present = new Set(body.split('\n').map((line) => line.trim()));
  const fresh: string[] = [];
  for (const line of lines) {
    if (present.has(line)) continue;
    present.add(line);
    fresh.push(line);
  }
  if (fresh.length === 0) return { kind: 'ok', body, added: 0 };
  const next = body.trim() === '' ? fresh.join('\n') : `${body.trimEnd()}\n${fresh.join('\n')}`;
  return Array.from(next).length > max ? { kind: 'full' } : { kind: 'ok', body: next, added: fresh.length };
}

/** Folds Vietnamese text for search: no marks, đ as d, lower case, single spaces. */
export function foldSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** The earlier meetings whose title or date holds every word of the query, marks ignored ("giao ban" finds "Giao ban tuần"). An empty query keeps them all. */
export function searchEarlierMeetings<M extends { title: string; startedAt: string | null }>(meetings: readonly M[], query: string): M[] {
  const words = foldSearchText(query).split(' ').filter((w) => w !== '');
  if (words.length === 0) return [...meetings];
  return meetings.filter((m) => {
    const day = m.startedAt !== null && Number.isFinite(Date.parse(m.startedAt)) ? vnDateOf(m.startedAt) : (m.startedAt ?? '').slice(0, 10);
    const hay = `${foldSearchText(m.title)} ${day}`;
    return words.every((w) => hay.includes(w));
  });
}

/** The prior context copied to the clipboard: each earlier meeting's title and day, its published decisions and its visible open items. No raw id, no item whose task the caller cannot read. */
export function formatContextHistory(
  meetings: readonly MeetingContextHistoryMeeting[],
  whoOf: (item: SeriesOpenItem) => string,
  labels: { decisions: string; openItems: string },
): string {
  const blocks: string[] = [];
  for (const meeting of meetings) {
    const lines: string[] = [`${scrubIds(meeting.title)} (${vnDateOf(meeting.startedAt)})`];
    const decisions = meeting.decisions.map(scrubIds).filter((d) => d !== '');
    if (decisions.length > 0) {
      lines.push(`${labels.decisions}:`);
      for (const decision of decisions) lines.push(`- ${decision}`);
    }
    const items = seriesChecklistLines(meeting.openItems, whoOf);
    if (items.length > 0) {
      lines.push(`${labels.openItems}:`);
      lines.push(...items);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}
