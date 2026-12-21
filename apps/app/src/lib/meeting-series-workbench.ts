// SPDX-License-Identifier: AGPL-3.0-only
// The workbench of a recurring meeting series (#9743): which carried-over items are overdue in Vietnam (UTC+7), the
// "All / Mine / Overdue" triage, the plain-text checklist and prior-context copies, carrying every visible item into
// the recorder's notes in one save, and a Vietnamese diacritic-insensitive search of the earlier-meetings picker.
// Pure text and dates: nothing here reads or writes anything, and no AI is used.
import { NOTES_BODY_MAX, vnDateOf, type MeetingContextHistoryMeeting, type SeriesOpenItem } from '@ludy/kernel-contract';
import { noteLineFor } from './series-notes.ts';

export const SERIES_TRIAGE_FILTERS = ['all', 'mine', 'overdue'] as const;
export type SeriesTriageFilter = (typeof SERIES_TRIAGE_FILTERS)[number];

type Item = Pick<SeriesOpenItem, 'due' | 'whenDate' | 'whoUserId' | 'taskHidden'>;

const GREGORIAN_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;
const INLINE_BREAK_PATTERN = /(?:\r\n|[\t\n\r\v\f\u0085\u2028\u2029])+/g;
const INVISIBLE_UNICODE_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u180B-\u180E\u{E0000}-\u{E007F}]/gu;

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 ? (isLeap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
  return day <= maxDay;
}

function parseGregorianDay(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = GREGORIAN_DAY_PATTERN.exec(trimmed);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return isValidGregorianDate(year, month, day) ? trimmed : null;
}

function safeVnDateOf(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const plainDay = parseGregorianDay(trimmed);
  if (plainDay !== null) return plainDay;
  const match = ISO_DATETIME_PATTERN.exec(trimmed);
  if (match === null) return null;
  const [, rawYear, rawMonth, rawDay, rawHour, rawMinute, rawSecond, rawFrac, rawSign, rawTzHour, rawTzMinute] = match;
  if (rawYear === undefined || rawMonth === undefined || rawDay === undefined || rawHour === undefined || rawMinute === undefined) {
    return null;
  }
  const year = Number(rawYear);
  const month = Number(rawMonth);
  const day = Number(rawDay);
  const hour = Number(rawHour);
  const minute = Number(rawMinute);
  const second = rawSecond !== undefined ? Number(rawSecond) : 0;
  if (!isValidGregorianDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offset = 'Z';
  if (rawSign !== undefined) {
    if (rawTzHour === undefined || rawTzMinute === undefined) return null;
    const tzHour = Number(rawTzHour);
    const tzMinute = Number(rawTzMinute);
    if (tzHour > 23 || tzMinute > 59) return null;
    offset = `${rawSign}${rawTzHour}:${rawTzMinute}`;
  }
  const frac = rawFrac !== undefined ? `.${rawFrac.slice(0, 3).padEnd(3, '0')}` : '';
  const canonical = `${rawYear}-${rawMonth}-${rawDay}T${rawHour}:${rawMinute}:${rawSecond ?? '00'}${frac}${offset}`;
  if (!Number.isFinite(Date.parse(canonical))) return null;
  try {
    return parseGregorianDay(vnDateOf(canonical));
  } catch {
    return null;
  }
}

function normalizeUserId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.toLowerCase();
}

function stripInvisible(text: string): string {
  return text.replace(INLINE_BREAK_PATTERN, ' ').replace(INVISIBLE_UNICODE_PATTERN, '').normalize('NFC');
}

function resolveWho(whoOf: (item: SeriesOpenItem) => string, item: SeriesOpenItem): string | null {
  if (typeof whoOf !== 'function') return null;
  try {
    const raw: unknown = whoOf(item);
    if (typeof raw !== 'string') return null;
    const scrubbed = scrubIds(raw);
    return scrubbed === '' ? null : scrubbed;
  } catch {
    return null;
  }
}

function resolveNoteMax(max: number): number {
  if (typeof max !== 'number' || !Number.isFinite(max)) return NOTES_BODY_MAX;
  const floored = Math.floor(max);
  return floored > 0 ? floored : NOTES_BODY_MAX;
}

function sanitizeNoteLine(line: string): string {
  if (typeof line !== 'string' || line === '') return '';
  return stripInvisible(line).replace(/\s+/g, ' ').trim();
}

function exceedsCodePoints(text: string, limit: number): boolean {
  if (text.length <= limit) return false;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

function formatSectionLabel(label: string): string {
  const clean = scrubIds(label).replace(/:+$/g, '').trim();
  return clean === '' ? '' : `${clean}:`;
}

/** The item's day in Vietnam ('YYYY-MM-DD'), from its task's due date, else the date said in the meeting; null when it has none. A hidden task has no day the caller may see. */
export function seriesItemDay(item: Item): string | null {
  if (item.taskHidden === true) return null;
  if (item.due !== null) {
    const dueDay = safeVnDateOf(item.due);
    if (dueDay !== null) return dueDay;
  }
  return parseGregorianDay(item.whenDate);
}

/** True when the item's day is before today in Vietnam. `today` is `vietnamToday()` (injectable for tests). */
export function isSeriesItemOverdue(item: Item, today: string): boolean {
  const validToday = parseGregorianDay(today);
  if (validToday === null) return false;
  const day = seriesItemDay(item);
  return day !== null && day < validToday;
}

/** True when the item is with the caller. */
export function isSeriesItemMine(item: Pick<SeriesOpenItem, 'whoUserId'>, userId: string | null): boolean {
  const callerId = normalizeUserId(userId);
  if (callerId === null) return false;
  const ownerId = normalizeUserId(item.whoUserId);
  return ownerId !== null && ownerId === callerId;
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
  if (typeof text !== 'string' || text === '') return '';
  let cleaned = stripInvisible(text).replace(UUID_PATTERN, '');
  while (/\(\s*\)/.test(cleaned)) {
    cleaned = cleaned.replace(/\(\s*\)/g, '');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * The lines of the visible carried-over items, as they go into the notes or the clipboard: "- title (who)", with
 * no item whose task the caller cannot read, no raw id and no item twice.
 */
export function seriesChecklistLines(items: readonly SeriesOpenItem[], whoOf: (item: SeriesOpenItem) => string): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    if (item.taskHidden === true) continue;
    const title = scrubIds(item.title);
    if (title === '') continue;
    const who = resolveWho(whoOf, item);
    const line = noteLineFor(title, who ?? '').normalize('NFC');
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

/** The checklist copied to the clipboard: one line a visible item, and the day when it has one ("- Gửi báo giá (Anh Nam) · 2026-12-01"). */
export function formatSeriesChecklist(items: readonly SeriesOpenItem[], whoOf: (item: SeriesOpenItem) => string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (item.taskHidden === true) continue;
    const title = scrubIds(item.title);
    if (title === '') continue;
    const who = resolveWho(whoOf, item);
    const day = seriesItemDay(item);
    const line = `${noteLineFor(title, who ?? '')}${day === null ? '' : ` · ${day}`}`.normalize('NFC');
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out.join('\n');
}

export type AppendLinesResult = { kind: 'ok'; body: string; added: number } | { kind: 'full' };

/** The notes with every line not already there added at the end, in one body; `full` when that would pass the limit a note may have (nothing is cut). Code points, as the server counts. */
export function appendNoteLines(body: string, lines: readonly string[], max: number = NOTES_BODY_MAX): AppendLinesResult {
  const limit = resolveNoteMax(max);
  const normalizedBody = typeof body === 'string' ? body.replace(/\r\n?/g, '\n') : '';
  const present = new Set<string>();
  for (const existing of normalizedBody.split('\n')) {
    const key = sanitizeNoteLine(existing);
    if (key !== '') present.add(key);
  }
  const fresh: string[] = [];
  for (const rawLine of lines) {
    const line = sanitizeNoteLine(rawLine);
    if (line === '' || present.has(line)) continue;
    present.add(line);
    fresh.push(line);
  }
  if (fresh.length === 0) return { kind: 'ok', body: normalizedBody, added: 0 };
  const bodyEmpty = normalizedBody.trim() === '' || (present.size === fresh.length && stripInvisible(normalizedBody).trim() === '');
  const next = bodyEmpty ? fresh.join('\n') : `${normalizedBody.trimEnd()}\n${fresh.join('\n')}`;
  return exceedsCodePoints(next, limit) ? { kind: 'full' } : { kind: 'ok', body: next, added: fresh.length };
}

/** Folds Vietnamese text for search: no marks, đ as d, lower case, single spaces. */
export function foldSearchText(text: string): string {
  if (typeof text !== 'string' || text === '') return '';
  return text
    .replace(INLINE_BREAK_PATTERN, ' ')
    .replace(INVISIBLE_UNICODE_PATTERN, '')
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
    const day = safeVnDateOf(m.startedAt) ?? '';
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
  const decisionsLabel = formatSectionLabel(labels.decisions);
  const openItemsLabel = formatSectionLabel(labels.openItems);
  const blocks: string[] = [];
  for (const meeting of meetings) {
    const title = scrubIds(meeting.title);
    const day = safeVnDateOf(meeting.startedAt);
    const header = title !== '' && day !== null ? `${title} (${day})` : title !== '' ? title : day;
    const lines: string[] = header !== null ? [header] : [];
    const seenDecisions = new Set<string>();
    const decisions: string[] = [];
    if (Array.isArray(meeting.decisions)) {
      for (const rawDecision of meeting.decisions) {
        const decision = scrubIds(rawDecision);
        if (decision === '' || seenDecisions.has(decision)) continue;
        seenDecisions.add(decision);
        decisions.push(decision);
      }
    }
    if (decisions.length > 0) {
      if (decisionsLabel !== '') lines.push(decisionsLabel);
      for (const decision of decisions) lines.push(`- ${decision}`);
    }
    const items = Array.isArray(meeting.openItems) ? seriesChecklistLines(meeting.openItems, whoOf) : [];
    if (items.length > 0) {
      if (openItemsLabel !== '') lines.push(openItemsLabel);
      lines.push(...items);
    }
    if (lines.length > 0) blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}
