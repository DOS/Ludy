// SPDX-License-Identifier: AGPL-3.0-only
// The popup's "Sắp họp" card (Meetings B2, #3166): the member's next calendar meetings, read from their own Ludy calendar cache through the extension token's `agenda` scope. The scope is
// asked for only when the member chooses it (one button, one more line on Ludy's consent page); a token without it never reads the calendar. Nothing here reads a page, starts a recording or
// joins a call: "Ghi cuộc họp này" only puts the event's title in the title field of the recording form, whose consent step runs as always.

// The scope the kernel knows. Not a Feature of the shell (it needs no browser permission and no module screen of its own), so the plain sign-in never asks for it.
import { ludyUrl, parseAddress } from './ludy-address.ts';

export const AGENDA_SCOPE = 'agenda';

const AGENDA_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/i;
const MAX_DNS_HOST_LENGTH = 253;
const ZOOM_SUBDOMAIN_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+zoom\.us$/;
const MAX_EVENT_TITLE_CODEPOINTS = 200;
const MAX_JOIN_HOST_CODEPOINTS = 100;
const MAX_SHORT_DATE_CODEPOINTS = 16;
const MAX_PREP_ITEMS = 5;
const MAX_PREP_DECISIONS = 3;
const MAX_PREP_ACTIONS = 3;
const MAX_PREP_TEXT_CODEPOINTS = 140;

export interface AgendaEvent {
  id?: string;
  title: string;
  startsAt: string;
  endsAt: string;
  // The host of the join address, never the address (meet.google.com, zoom.us, teams.microsoft.com), or null.
  joinHost: string | null;
}

export interface AgendaNext {
  // The member's own switch for reading their calendar is on (Ludy's Settings), so an empty list can be told from "not switched on".
  enabled: boolean;
  events: AgendaEvent[];
}

export interface AgendaPrepActionItem {
  title: string;
  dueDate: string | null;
}

export interface AgendaPrepItem {
  agendaId: string;
  previousMeetingId: string;
  previousMeetingTitle: string;
  previousMeetingDate: string;
  decisions: string[];
  openActions: AgendaPrepActionItem[];
}

export interface AgendaPrep {
  enabled: boolean;
  items: AgendaPrepItem[];
}

export type AgendaCountdownTone = 'in_progress' | 'imminent' | 'upcoming';

export interface AgendaCountdownBadge {
  readonly tone: AgendaCountdownTone;
  readonly label: string;
}

export interface AgendaCountdownLabels {
  readonly inProgress: string;
  readonly startingSoon: string;
  readonly inMinutes: string;
  readonly inHours: string;
  readonly inHoursMinutes: string;
}

const MINUTE_MS = 60_000;
const IMMINENT_THRESHOLD_MS = 5 * MINUTE_MS;
const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const ISO_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))?$/i;

export interface AgendaPrepCountLabels {
  readonly actionOne: string;
  readonly actionMany: string;
  readonly decisionOne: string;
  readonly decisionMany: string;
}

export interface AgendaPrepCopyLabels {
  readonly title: string;
  readonly from: string;
  readonly actionsHeading: string;
  readonly decisionsHeading: string;
  readonly due: string;
  readonly overdue: string;
}

export interface RecordingOptionsSummaryInput {
  readonly templateLabel: string;
  readonly languageLabel: string;
  readonly visibilityLabel: string;
  readonly projectName?: string | null;
  readonly partyName?: string | null;
}

function isLineBreakOrTabCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0x0d ||
    cp === 0x85 ||
    cp === 0x2028 ||
    cp === 0x2029
  );
}

function isControlOrInvisibleCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  );
}

const SCOPE_DISALLOWED_RE = /[\s\p{White_Space}\p{Cc}\p{Cf}]/u;

function toRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function trimAsciiSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 0x20) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 0x20) end -= 1;
  return value.slice(start, end);
}

function hasDisallowedScopeChar(value: string): boolean {
  if (SCOPE_DISALLOWED_RE.test(value)) return true;
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) return true;
    if (isLineBreakOrTabCodePoint(cp) || isControlOrInvisibleCodePoint(cp)) return true;
  }
  return false;
}

function cleanSingleLine(value: string): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (isLineBreakOrTabCodePoint(cp)) {
      out += ' ';
    } else if (!isControlOrInvisibleCodePoint(cp)) {
      out += ch;
    }
  }
  return out.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function cleanLabel(value: unknown): string {
  return typeof value === 'string' ? cleanSingleLine(value) : '';
}

function parseTimestampMs(raw: string): number {
  if (typeof raw !== 'string') return Number.NaN;
  const trimmed = raw.trim();
  if (trimmed === '') return Number.NaN;
  if (ISO_YMD_RE.test(trimmed)) {
    return isValidYmd(trimmed) ? Date.parse(trimmed) : Number.NaN;
  }
  const tsMatch = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!tsMatch?.[1] || !isValidYmd(tsMatch[1])) return Number.NaN;
  const hour = Number(tsMatch[2]);
  const minute = Number(tsMatch[3]);
  const second = tsMatch[4] === undefined ? 0 : Number(tsMatch[4]);
  if (hour > 23 || minute > 59 || second > 59) return Number.NaN;
  if (tsMatch[5] !== undefined && tsMatch[6] !== undefined) {
    const offsetHour = Number(tsMatch[5]);
    const offsetMinute = Number(tsMatch[6]);
    if (offsetHour > 23 || offsetMinute > 59) return Number.NaN;
  }
  return Date.parse(trimmed);
}

function normalizePrepDueDate(raw: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (ISO_YMD_RE.test(trimmed)) {
    return isValidYmd(trimmed) ? trimmed : null;
  }
  const parsedMs = parseTimestampMs(trimmed);
  if (Number.isNaN(parsedMs) || vietnamTodayIso(parsedMs) === '') return null;
  return trimmed;
}

function isValidYmd(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const match = ISO_YMD_RE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Returns the Vietnam (UTC+7, fixed offset with no DST) calendar date as YYYY-MM-DD.
 * Returns an empty string when nowMs is not finite or its Vietnam year is outside 0001..9999.
 */
export function vietnamTodayIso(nowMs: number = Date.now()): string {
  if (!Number.isFinite(nowMs)) return '';
  const vn = new Date(nowMs + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return '';
  const year = vn.getUTCFullYear();
  if (year < 1 || year > 9999) return '';
  const y = String(year).padStart(4, '0');
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseCalendarYmd(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (ISO_YMD_RE.test(trimmed)) {
    return isValidYmd(trimmed) ? trimmed : null;
  }
  const parsedMs = parseTimestampMs(trimmed);
  if (Number.isNaN(parsedMs)) return null;
  return vietnamTodayIso(parsedMs) || null;
}

/**
 * Checks whether an action item due date is strictly before the given Vietnam YYYY-MM-DD date.
 */
export function isPrepActionOverdue(dueDate: string | null | undefined, todayIso: string): boolean {
  if (typeof dueDate !== 'string' || typeof todayIso !== 'string') return false;
  const today = todayIso.trim();
  if (!isValidYmd(today)) return false;
  const dueYmd = parseCalendarYmd(dueDate);
  if (!dueYmd) return false;
  return dueYmd < today;
}

/**
 * Formats a YYYY-MM-DD date or ISO timestamp as DD/MM in Vietnam UTC+7.
 */
export function formatPrepShortDate(raw: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const ymd = ISO_YMD_RE.exec(trimmed);
  if (ymd) {
    return isValidYmd(trimmed) ? `${ymd[3]}/${ymd[2]}` : trimCodePoints(trimmed, MAX_SHORT_DATE_CODEPOINTS);
  }
  const parsedMs = parseTimestampMs(trimmed);
  if (Number.isNaN(parsedMs)) return trimCodePoints(trimmed, MAX_SHORT_DATE_CODEPOINTS);
  const vn = new Date(parsedMs + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return trimCodePoints(trimmed, MAX_SHORT_DATE_CODEPOINTS);
  const year = vn.getUTCFullYear();
  if (year < 1 || year > 9999) return trimCodePoints(trimmed, MAX_SHORT_DATE_CODEPOINTS);
  const day = String(vn.getUTCDate()).padStart(2, '0');
  const month = String(vn.getUTCMonth() + 1).padStart(2, '0');
  return `${day}/${month}`;
}

function collectVisiblePrepActions(rawActions: unknown): AgendaPrepActionItem[] {
  if (!Array.isArray(rawActions)) return [];
  const actions: AgendaPrepActionItem[] = [];
  for (let i = 0; i < rawActions.length; i += 1) {
    if (actions.length >= MAX_PREP_ACTIONS) break;
    if (!Object.hasOwn(rawActions, i)) continue;
    const entry = toRecord(rawActions[i]);
    if (!entry) continue;
    const rawTitle = entry.title;
    if (typeof rawTitle !== 'string') continue;
    const title = trimCodePoints(rawTitle, MAX_PREP_TEXT_CODEPOINTS);
    if (title === '') continue;
    const rawDueDate = entry.dueDate;
    const dueDate = typeof rawDueDate === 'string' ? normalizePrepDueDate(rawDueDate) : null;
    actions.push({ title, dueDate });
  }
  return actions;
}

function collectVisiblePrepDecisions(rawDecisions: unknown): string[] {
  if (!Array.isArray(rawDecisions)) return [];
  const decisions: string[] = [];
  for (let i = 0; i < rawDecisions.length; i += 1) {
    if (decisions.length >= MAX_PREP_DECISIONS) break;
    if (!Object.hasOwn(rawDecisions, i)) continue;
    const entry: unknown = rawDecisions[i];
    if (typeof entry !== 'string') continue;
    const text = trimCodePoints(entry, MAX_PREP_TEXT_CODEPOINTS);
    if (text === '') continue;
    decisions.push(text);
  }
  return decisions;
}

/**
 * Formats compact open-action and prior-decision counts for the prep card <summary>.
 */
export function formatAgendaPrepCounts(
  item: Pick<AgendaPrepItem, 'openActions' | 'decisions'>,
  labels: AgendaPrepCountLabels,
): string {
  try {
    const itemRec = toRecord(item);
    const labelRec = toRecord(labels);
    if (!itemRec || !labelRec) return '';
    const actionCount = collectVisiblePrepActions(itemRec.openActions).length;
    const decisionCount = collectVisiblePrepDecisions(itemRec.decisions).length;
    const parts: string[] = [];
    if (actionCount > 0) {
      const tpl = cleanLabel(actionCount === 1 ? labelRec.actionOne : labelRec.actionMany);
      if (tpl !== '') parts.push(tpl.replace('{count}', () => String(actionCount)));
    }
    if (decisionCount > 0) {
      const tpl = cleanLabel(decisionCount === 1 ? labelRec.decisionOne : labelRec.decisionMany);
      if (tpl !== '') parts.push(tpl.replace('{count}', () => String(decisionCount)));
    }
    return parts.join(' · ');
  } catch {
    return '';
  }
}

/**
 * Formats a pre-meeting prep card into clean plain text suitable for Zalo, Slack, or Meet chat.
 * Deterministic with AI off; returns an empty string when there are no actions or decisions.
 */
export function formatAgendaPrepForCopy(
  item: AgendaPrepItem,
  labels: AgendaPrepCopyLabels,
  options?: { readonly todayIso?: string },
): string {
  try {
    const itemRec = toRecord(item);
    const labelRec = toRecord(labels);
    if (!itemRec || !labelRec) return '';
    const actions = collectVisiblePrepActions(itemRec.openActions);
    const decisions = collectVisiblePrepDecisions(itemRec.decisions);
    if (actions.length === 0 && decisions.length === 0) return '';

    const optionsRec = toRecord(options);
    const rawTodayIso = optionsRec && typeof optionsRec.todayIso === 'string' ? optionsRec.todayIso.trim() : '';
    const todayIso = isValidYmd(rawTodayIso) ? rawTodayIso : vietnamTodayIso();
    const titleLabel = cleanLabel(labelRec.title);
    const fromTemplate = cleanLabel(labelRec.from);
    const actionsHeading = cleanLabel(labelRec.actionsHeading);
    const decisionsHeading = cleanLabel(labelRec.decisionsHeading);
    const dueTemplate = cleanLabel(labelRec.due);
    const overdueLabel = cleanLabel(labelRec.overdue);

    const rawPrevDate = itemRec.previousMeetingDate;
    const validPrevDate = typeof rawPrevDate === 'string' ? normalizePrepDueDate(rawPrevDate) : null;
    const prevDate = validPrevDate ? formatPrepShortDate(validPrevDate) : '';
    const rawPrevTitle = itemRec.previousMeetingTitle;
    const cleanTitle = typeof rawPrevTitle === 'string' ? trimCodePoints(rawPrevTitle, MAX_PREP_TEXT_CODEPOINTS) : '';
    const fromArg = cleanTitle && prevDate ? `${cleanTitle} (${prevDate})` : cleanTitle || prevDate;
    const fromLine = fromArg !== '' && fromTemplate !== '' ? fromTemplate.replace('{title}', () => fromArg) : '';
    const header = titleLabel && fromLine ? `${titleLabel} - ${fromLine}` : titleLabel || fromLine;
    const sections: string[] = header ? [header] : [];

    if (actions.length > 0) {
      const lines = actions.map((action) => {
        if (!action.dueDate) return `- ${action.title}`;
        const formattedDue = formatPrepShortDate(action.dueDate);
        if (!formattedDue) return `- ${action.title}`;
        const dueLabel = dueTemplate ? dueTemplate.replace('{date}', () => formattedDue) : formattedDue;
        const overdue = isPrepActionOverdue(action.dueDate, todayIso);
        return overdue && overdueLabel ? `- ${action.title} (${dueLabel}, ${overdueLabel})` : `- ${action.title} (${dueLabel})`;
      });
      sections.push(actionsHeading ? `${actionsHeading}:\n${lines.join('\n')}` : lines.join('\n'));
    }

    if (decisions.length > 0) {
      const lines = decisions.map((decision) => `- ${decision}`);
      sections.push(decisionsHeading ? `${decisionsHeading}:\n${lines.join('\n')}` : lines.join('\n'));
    }

    return sections.join('\n\n');
  } catch {
    return '';
  }
}

/**
 * Builds the collapsed recording options summary strip shown on #recording-options <summary>.
 */
export function formatRecordingOptionsSummary(input: RecordingOptionsSummaryInput): string {
  try {
    const rec = toRecord(input);
    if (!rec) return '';
    const parts = [
      cleanLabel(rec.templateLabel),
      cleanLabel(rec.languageLabel),
      cleanLabel(rec.visibilityLabel),
      cleanLabel(rec.projectName),
      cleanLabel(rec.partyName),
    ].filter((part) => part !== '');
    return parts.join(' · ');
  } catch {
    return '';
  }
}

/**
 * Computes a deterministic countdown badge for an upcoming or in-progress calendar event.
 * Returns null if the event has ended or its timestamps are invalid.
 */
export function formatAgendaCountdown(
  startsAt: string,
  endsAt: string,
  nowMs: number,
  labels: AgendaCountdownLabels,
): AgendaCountdownBadge | null {
  try {
    const labelRec = toRecord(labels);
    if (
      typeof startsAt !== 'string' ||
      typeof endsAt !== 'string' ||
      typeof nowMs !== 'number' ||
      !Number.isFinite(nowMs) ||
      !labelRec
    ) {
      return null;
    }
    const startsAtMs = parseTimestampMs(startsAt);
    const endsAtMs = parseTimestampMs(endsAt);
    if (Number.isNaN(startsAtMs) || Number.isNaN(endsAtMs) || endsAtMs < startsAtMs) return null;

    if (nowMs >= startsAtMs) {
      if (nowMs < endsAtMs) {
        const label = cleanLabel(labelRec.inProgress);
        return label === '' ? null : { tone: 'in_progress', label };
      }
      return null;
    }

    const deltaMs = startsAtMs - nowMs;
    if (deltaMs < MINUTE_MS) {
      const label = cleanLabel(labelRec.startingSoon);
      return label === '' ? null : { tone: 'imminent', label };
    }

    const totalMinutes = Math.ceil(deltaMs / MINUTE_MS);
    let label: string;
    if (totalMinutes < 60) {
      const tpl = cleanLabel(labelRec.inMinutes);
      if (tpl === '') return null;
      label = tpl.replace('{minutes}', () => String(totalMinutes));
    } else {
      const hours = Math.floor(totalMinutes / 60);
      const mins = totalMinutes % 60;
      if (mins === 0) {
        const tpl = cleanLabel(labelRec.inHours);
        if (tpl === '') return null;
        label = tpl.replace('{hours}', () => String(hours));
      } else {
        const tpl = cleanLabel(labelRec.inHoursMinutes);
        if (tpl === '') return null;
        label = tpl
          .replace('{hours}', () => String(hours))
          .replace('{minutes}', () => String(mins));
      }
    }

    return {
      tone: deltaMs <= IMMINENT_THRESHOLD_MS ? 'imminent' : 'upcoming',
      label,
    };
  } catch {
    return null;
  }
}

function trimCodePoints(value: string, max: number): string {
  if (typeof value !== 'string' || !Number.isFinite(max) || max <= 0) return '';
  return [...cleanSingleLine(value)].slice(0, Math.floor(max)).join('').trim();
}

// The answer of meetings.agenda.next, checked, not trusted: a damaged answer is no card at all (null). At most 5 events, every field the right kind.
export function readAgendaNext(raw: unknown): AgendaNext | null {
  try {
    const rawRec = toRecord(raw);
    const body = rawRec && Object.hasOwn(rawRec, 'json') ? rawRec.json : raw;
    const bodyRec = toRecord(body);
    if (!bodyRec) return null;
    const enabled = readOwn(bodyRec, 'enabled');
    const events = readOwn(bodyRec, 'events');
    if (typeof enabled !== 'boolean' || !Array.isArray(events)) return null;
    const eventCount = events.length;
    if (eventCount > 5) return null;
    const out: AgendaEvent[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < eventCount; i += 1) {
      if (!Object.hasOwn(events, i)) return null;
      const eventRec = toRecord(events[i]);
      if (!eventRec) return null;
      const id = readOwn(eventRec, 'id');
      const title = readOwn(eventRec, 'title');
      const startsAt = readOwn(eventRec, 'startsAt');
      const endsAt = readOwn(eventRec, 'endsAt');
      const joinHost = readOwn(eventRec, 'joinHost');
      if (id !== undefined && (typeof id !== 'string' || !AGENDA_UUID_RE.test(id))) return null;
      if (typeof title !== 'string' || typeof startsAt !== 'string' || typeof endsAt !== 'string') return null;
      const startsAtMs = parseTimestampMs(startsAt);
      const endsAtMs = parseTimestampMs(endsAt);
      if (Number.isNaN(startsAtMs) || Number.isNaN(endsAtMs) || endsAtMs < startsAtMs) return null;
      if (joinHost !== null && typeof joinHost !== 'string') return null;
      const normalizedId = typeof id === 'string' ? id.toLowerCase() : undefined;
      if (normalizedId !== undefined) {
        if (seenIds.has(normalizedId)) continue;
        seenIds.add(normalizedId);
      }
      const cleanedHost = joinHost === null ? null : trimCodePoints(joinHost, MAX_JOIN_HOST_CODEPOINTS);
      out.push({
        ...(normalizedId !== undefined ? { id: normalizedId } : {}),
        title: trimCodePoints(title, MAX_EVENT_TITLE_CODEPOINTS),
        startsAt: startsAt.trim(),
        endsAt: endsAt.trim(),
        joinHost: cleanedHost === null || cleanedHost === '' ? null : cleanedHost,
      });
    }
    return { enabled, events: out };
  } catch {
    return null;
  }
}

// The answer of meetings.agenda.prep (#8914), strictly parsed and bounded: malformed payloads return null and empty items are omitted.
export function readAgendaPrep(raw: unknown): AgendaPrep | null {
  try {
    const rawRec = toRecord(raw);
    const body = rawRec && Object.hasOwn(rawRec, 'json') ? rawRec.json : raw;
    const bodyRec = toRecord(body);
    if (!bodyRec) return null;
    const enabled = readOwn(bodyRec, 'enabled');
    const items = readOwn(bodyRec, 'items');
    if (typeof enabled !== 'boolean' || !Array.isArray(items)) return null;
    const itemCount = items.length;
    if (itemCount > MAX_PREP_ITEMS) return null;
    const out: AgendaPrepItem[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < itemCount; i += 1) {
      if (!Object.hasOwn(items, i)) return null;
      const rec = toRecord(items[i]);
      if (!rec) return null;
      const rawAgendaId = readOwn(rec, 'agendaId');
      const rawPreviousMeetingId = readOwn(rec, 'previousMeetingId');
      const rawPreviousMeetingTitle = readOwn(rec, 'previousMeetingTitle');
      const rawPreviousMeetingDate = readOwn(rec, 'previousMeetingDate');
      const rawDecisions = readOwn(rec, 'decisions');
      const rawOpenActions = readOwn(rec, 'openActions');
      if (typeof rawAgendaId !== 'string' || !AGENDA_UUID_RE.test(rawAgendaId)) return null;
      if (typeof rawPreviousMeetingId !== 'string' || !AGENDA_UUID_RE.test(rawPreviousMeetingId)) return null;
      if (
        typeof rawPreviousMeetingTitle !== 'string' ||
        typeof rawPreviousMeetingDate !== 'string' ||
        Number.isNaN(parseTimestampMs(rawPreviousMeetingDate))
      ) {
        return null;
      }
      if (!Array.isArray(rawDecisions)) return null;
      const decisionCount = rawDecisions.length;
      if (decisionCount > MAX_PREP_DECISIONS) return null;
      if (!Array.isArray(rawOpenActions)) return null;
      const actionCount = rawOpenActions.length;
      if (actionCount > MAX_PREP_ACTIONS) return null;

      const decisions: string[] = [];
      for (let j = 0; j < decisionCount; j += 1) {
        if (!Object.hasOwn(rawDecisions, j)) return null;
        const d: unknown = rawDecisions[j];
        if (typeof d !== 'string') return null;
        const clean = trimCodePoints(d, MAX_PREP_TEXT_CODEPOINTS);
        if (clean !== '') decisions.push(clean);
      }

      const openActions: AgendaPrepActionItem[] = [];
      for (let j = 0; j < actionCount; j += 1) {
        if (!Object.hasOwn(rawOpenActions, j)) return null;
        const itemRec = toRecord(rawOpenActions[j]);
        if (!itemRec) return null;
        const rawTitle = readOwn(itemRec, 'title');
        const rawDueDate = readOwn(itemRec, 'dueDate');
        if (typeof rawTitle !== 'string') return null;
        if (rawDueDate !== null && typeof rawDueDate !== 'string') return null;
        const cleanTitle = trimCodePoints(rawTitle, MAX_PREP_TEXT_CODEPOINTS);
        if (cleanTitle === '') continue;
        const dueDate = normalizePrepDueDate(rawDueDate);
        openActions.push({ title: cleanTitle, dueDate });
      }

      const previousMeetingTitle = trimCodePoints(rawPreviousMeetingTitle, MAX_PREP_TEXT_CODEPOINTS);
      if (previousMeetingTitle === '' || (decisions.length === 0 && openActions.length === 0)) continue;
      const agendaId = rawAgendaId.toLowerCase();
      if (seen.has(agendaId)) continue;
      seen.add(agendaId);
      out.push({
        agendaId,
        previousMeetingId: rawPreviousMeetingId.toLowerCase(),
        previousMeetingTitle,
        previousMeetingDate: rawPreviousMeetingDate.trim(),
        decisions,
        openActions,
      });
    }
    return { enabled, items: out };
  } catch {
    return null;
  }
}

// Builds a safe Ludy deep link to the prior meeting after strict UUID, org slug, and origin validation via ludyUrl (#8914).
export function agendaPrepUrl(baseAddress: string, previousMeetingId: string, orgSlug?: string): string | null {
  if (typeof baseAddress !== 'string' || typeof previousMeetingId !== 'string') return null;
  const id = previousMeetingId.trim().toLowerCase();
  if (!AGENDA_UUID_RE.test(id)) return null;
  const parsed = parseAddress(baseAddress, { allowLoopbackIp: true });
  if ('problem' in parsed || parsed.origin !== baseAddress) return null;
  if (typeof orgSlug !== 'string' || !ORG_SLUG_RE.test(orgSlug)) return null;
  if (orgSlug.toLowerCase() === 'o') return null;
  try {
    return ludyUrl(parsed.origin, `/${encodeURIComponent(orgSlug)}/meetings/${encodeURIComponent(id)}`);
  } catch {
    return null;
  }
}

// The name of the service a join host belongs to, or null for a host the card does not name.
export function serviceOfHost(host: string | null): 'meet' | 'zoom' | 'teams' | null {
  if (typeof host !== 'string') return null;
  const h = host.trim().toLowerCase();
  if (h === '') return null;
  if (h === 'meet.google.com') return 'meet';
  if (h === 'zoom.us' || (h.length <= MAX_DNS_HOST_LENGTH && ZOOM_SUBDOMAIN_HOST_RE.test(h))) return 'zoom';
  if (h === 'teams.microsoft.com' || h === 'teams.live.com') return 'teams';
  return null;
}

// Brand names, the same in both languages.
export const SERVICE_NAMES = { meet: 'Google Meet', zoom: 'Zoom', teams: 'Microsoft Teams' } as const;

function formatLocalTime(date: Date, locale?: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
  try {
    return date.toLocaleTimeString(locale, options);
  } catch {
    try {
      return date.toLocaleTimeString(undefined, options);
    } catch {
      const h = String(date.getHours()).padStart(2, '0');
      const m = String(date.getMinutes()).padStart(2, '0');
      return `${h}:${m}`;
    }
  }
}

// The line of one card: "Sắp họp: <title> 09:00 (Google Meet)", the place only when the host is one of the three the card names. `time` is the start in the browser's own clock.
export function agendaLine(template: string, untitled: string, event: AgendaEvent, locale?: string): string {
  try {
    const eventRec = toRecord(event);
    if (typeof template !== 'string' || !eventRec) return '';
    const rawJoinHost = eventRec.joinHost;
    const service = serviceOfHost(typeof rawJoinHost === 'string' ? rawJoinHost : null);
    const rawStartsAt = eventRec.startsAt;
    const parsedMs = typeof rawStartsAt === 'string' ? parseTimestampMs(rawStartsAt) : Number.NaN;
    const parsedDate = Number.isFinite(parsedMs) ? new Date(parsedMs) : null;
    const safeLocale = typeof locale === 'string' ? locale : undefined;
    const time = parsedDate && !Number.isNaN(parsedDate.getTime()) ? formatLocalTime(parsedDate, safeLocale) : '';
    const rawTitle = eventRec.title;
    const cleanedTitle = typeof rawTitle === 'string' ? cleanSingleLine(rawTitle) : '';
    const cleanUntitled = typeof untitled === 'string' ? cleanSingleLine(untitled) : '';
    const normalizedTemplate =
      time === ''
        ? template.replace(/([ \t]+)\{time\}([ \t]+)/g, ' ').replace(/[ \t]*\{time\}[ \t]*/g, '')
        : template;
    // One pass with function replacers: a title is data, so a `$&`, a `$'` or a `{time}` in it is shown as written and never read as part of the template.
    const values: Record<string, string> = {
      title: cleanedTitle === '' ? cleanUntitled : cleanedTitle,
      time,
      where: service ? ` (${SERVICE_NAMES[service]})` : '',
    };
    const rendered = normalizedTemplate.replace(/\{(title|time|where)\}/g, (_match, key: string) => values[key] ?? '');
    return time === '' ? rendered.trim() : rendered;
  } catch {
    return '';
  }
}

// The scopes a sign-in asks for: the features' own, plus the agenda scope only when the member chose it.
export function signInScopes(featureScopes: readonly string[], withAgenda: boolean): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const appendScope = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const scope = trimAsciiSpaces(raw);
    if (scope === '' || hasDisallowedScopeChar(scope) || seen.has(scope)) return;
    seen.add(scope);
    out.push(scope);
  };
  if (Array.isArray(featureScopes)) {
    let count = 0;
    try {
      count = featureScopes.length;
    } catch {
      count = 0;
    }
    for (let i = 0; i < count; i += 1) {
      let raw: unknown;
      try {
        if (!Object.hasOwn(featureScopes, i)) continue;
        raw = featureScopes[i];
      } catch {
        continue;
      }
      appendScope(raw);
    }
  }
  if (withAgenda === true) {
    appendScope(AGENDA_SCOPE);
  }
  return out;
}
