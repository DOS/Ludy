// SPDX-License-Identifier: AGPL-3.0-only
// The popup's "Sắp họp" card (Meetings B2, #3166): the member's next calendar meetings, read from their own Ludy calendar cache through the extension token's `agenda` scope. The scope is
// asked for only when the member chooses it (one button, one more line on Ludy's consent page); a token without it never reads the calendar. Nothing here reads a page, starts a recording or
// joins a call: "Ghi cuộc họp này" only puts the event's title in the title field of the recording form, whose consent step runs as always.

// The scope the kernel knows. Not a Feature of the shell (it needs no browser permission and no module screen of its own), so the plain sign-in never asks for it.
import { ludyUrl, parseAddress } from './ludy-address.ts';

export const AGENDA_SCOPE = 'agenda';

const AGENDA_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

function cleanSingleLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function isValidYmd(raw: string): boolean {
  const match = ISO_YMD_RE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Returns the Vietnam (UTC+7, fixed offset with no DST) calendar date as YYYY-MM-DD.
 * Returns an empty string when nowMs is not finite.
 */
export function vietnamTodayIso(nowMs: number = Date.now()): string {
  if (!Number.isFinite(nowMs)) return '';
  const vn = new Date(nowMs + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return '';
  const y = String(vn.getUTCFullYear()).padStart(4, '0');
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseCalendarYmd(raw: string): string | null {
  const trimmed = raw.trim();
  if (ISO_YMD_RE.test(trimmed)) {
    return isValidYmd(trimmed) ? trimmed : null;
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return null;
  return vietnamTodayIso(parsedMs);
}

/**
 * Checks whether an action item due date is strictly before the given Vietnam YYYY-MM-DD date.
 */
export function isPrepActionOverdue(dueDate: string | null | undefined, todayIso: string): boolean {
  if (!dueDate) return false;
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
  const trimmed = raw.trim();
  const ymd = ISO_YMD_RE.exec(trimmed);
  if (ymd) return `${ymd[3]}/${ymd[2]}`;
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return trimmed.slice(0, 16);
  const vn = new Date(parsedMs + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return trimmed.slice(0, 16);
  const day = String(vn.getUTCDate()).padStart(2, '0');
  const month = String(vn.getUTCMonth() + 1).padStart(2, '0');
  return `${day}/${month}`;
}

/**
 * Formats compact open-action and prior-decision counts for the prep card <summary>.
 */
export function formatAgendaPrepCounts(
  item: Pick<AgendaPrepItem, 'openActions' | 'decisions'>,
  labels: AgendaPrepCountLabels,
): string {
  const actionCount = Math.min(item.openActions.length, MAX_PREP_ACTIONS);
  const decisionCount = Math.min(item.decisions.length, MAX_PREP_DECISIONS);
  const parts: string[] = [];
  if (actionCount > 0) {
    const tpl = actionCount === 1 ? labels.actionOne : labels.actionMany;
    parts.push(tpl.replace('{count}', () => String(actionCount)));
  }
  if (decisionCount > 0) {
    const tpl = decisionCount === 1 ? labels.decisionOne : labels.decisionMany;
    parts.push(tpl.replace('{count}', () => String(decisionCount)));
  }
  return parts.join(' · ');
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
  const actions = item.openActions
    .slice(0, MAX_PREP_ACTIONS)
    .map((a) => ({ title: cleanSingleLine(a.title), dueDate: a.dueDate?.trim() || null }))
    .filter((a) => a.title !== '');
  const decisions = item.decisions
    .slice(0, MAX_PREP_DECISIONS)
    .map((d) => cleanSingleLine(d))
    .filter((d) => d !== '');
  if (actions.length === 0 && decisions.length === 0) return '';

  const todayIso = options?.todayIso ?? vietnamTodayIso();
  const prevDate = formatPrepShortDate(item.previousMeetingDate);
  const cleanTitle = cleanSingleLine(item.previousMeetingTitle);
  const fromArg = prevDate ? `${cleanTitle} (${prevDate})` : cleanTitle;
  const fromLine = labels.from.replace('{title}', () => fromArg);
  const sections: string[] = [`${labels.title} - ${fromLine}`];

  if (actions.length > 0) {
    const lines = actions.map((action) => {
      if (!action.dueDate) return `- ${action.title}`;
      const dueLabel = labels.due.replace('{date}', () => formatPrepShortDate(action.dueDate!));
      const overdue = isPrepActionOverdue(action.dueDate, todayIso);
      return overdue ? `- ${action.title} (${dueLabel}, ${labels.overdue})` : `- ${action.title} (${dueLabel})`;
    });
    sections.push(`${labels.actionsHeading}:\n${lines.join('\n')}`);
  }

  if (decisions.length > 0) {
    const lines = decisions.map((decision) => `- ${decision}`);
    sections.push(`${labels.decisionsHeading}:\n${lines.join('\n')}`);
  }

  return sections.join('\n\n');
}

/**
 * Builds the collapsed recording options summary strip shown on #recording-options <summary>.
 */
export function formatRecordingOptionsSummary(input: RecordingOptionsSummaryInput): string {
  const parts = [
    cleanSingleLine(input.templateLabel),
    cleanSingleLine(input.languageLabel),
    cleanSingleLine(input.visibilityLabel),
    input.projectName ? cleanSingleLine(input.projectName) : '',
    input.partyName ? cleanSingleLine(input.partyName) : '',
  ].filter((part) => part !== '');
  return parts.join(' · ');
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
  if (!Number.isFinite(nowMs)) return null;
  const startsAtMs = Date.parse(startsAt);
  const endsAtMs = Date.parse(endsAt);
  if (Number.isNaN(startsAtMs) || Number.isNaN(endsAtMs) || endsAtMs < startsAtMs) return null;

  if (nowMs >= startsAtMs) {
    if (nowMs < endsAtMs) {
      return { tone: 'in_progress', label: labels.inProgress };
    }
    return null;
  }

  const deltaMs = startsAtMs - nowMs;
  if (deltaMs < MINUTE_MS) {
    return { tone: 'imminent', label: labels.startingSoon };
  }

  const totalMinutes = Math.ceil(deltaMs / MINUTE_MS);
  let label: string;
  if (totalMinutes < 60) {
    label = labels.inMinutes.replace('{minutes}', () => String(totalMinutes));
  } else {
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    label =
      mins === 0
        ? labels.inHours.replace('{hours}', () => String(hours))
        : labels.inHoursMinutes
            .replace('{hours}', () => String(hours))
            .replace('{minutes}', () => String(mins));
  }

  return {
    tone: deltaMs <= IMMINENT_THRESHOLD_MS ? 'imminent' : 'upcoming',
    label,
  };
}

function trimCodePoints(value: string, max: number): string {
  return [...value.trim()].slice(0, max).join('').trim();
}

// The answer of meetings.agenda.next, checked, not trusted: a damaged answer is no card at all (null). At most 5 events, every field the right kind.
export function readAgendaNext(raw: unknown): AgendaNext | null {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null) return null;
  const { enabled, events } = body as { enabled?: unknown; events?: unknown };
  if (typeof enabled !== 'boolean' || !Array.isArray(events) || events.length > 5) return null;
  const out: AgendaEvent[] = [];
  for (const e of events) {
    if (typeof e !== 'object' || e === null) return null;
    const { id, title, startsAt, endsAt, joinHost } = e as Record<string, unknown>;
    if (id !== undefined && (typeof id !== 'string' || !AGENDA_UUID_RE.test(id))) return null;
    if (typeof title !== 'string' || typeof startsAt !== 'string' || typeof endsAt !== 'string' || Number.isNaN(Date.parse(startsAt)) || Number.isNaN(Date.parse(endsAt))) return null;
    if (joinHost !== null && typeof joinHost !== 'string') return null;
    out.push({
      ...(typeof id === 'string' ? { id: id.toLowerCase() } : {}),
      title: title.slice(0, 200),
      startsAt,
      endsAt,
      joinHost: joinHost === null ? null : joinHost.slice(0, 100),
    });
  }
  return { enabled, events: out };
}

// The answer of meetings.agenda.prep (#8914), strictly parsed and bounded: malformed payloads return null and empty items are omitted.
export function readAgendaPrep(raw: unknown): AgendaPrep | null {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null) return null;
  const { enabled, items } = body as { enabled?: unknown; items?: unknown };
  if (typeof enabled !== 'boolean' || !Array.isArray(items) || items.length > MAX_PREP_ITEMS) return null;
  const out: AgendaPrepItem[] = [];
  const seen = new Set<string>();
  for (const row of items) {
    if (typeof row !== 'object' || row === null) return null;
    const rec = row as Record<string, unknown>;
    if (typeof rec.agendaId !== 'string' || !AGENDA_UUID_RE.test(rec.agendaId)) return null;
    if (typeof rec.previousMeetingId !== 'string' || !AGENDA_UUID_RE.test(rec.previousMeetingId)) return null;
    if (typeof rec.previousMeetingTitle !== 'string' || typeof rec.previousMeetingDate !== 'string' || Number.isNaN(Date.parse(rec.previousMeetingDate))) return null;
    if (!Array.isArray(rec.decisions) || rec.decisions.length > MAX_PREP_DECISIONS) return null;
    if (!Array.isArray(rec.openActions) || rec.openActions.length > MAX_PREP_ACTIONS) return null;

    const decisions: string[] = [];
    for (const d of rec.decisions) {
      if (typeof d !== 'string') return null;
      const clean = trimCodePoints(d, MAX_PREP_TEXT_CODEPOINTS);
      if (clean !== '') decisions.push(clean);
    }

    const openActions: AgendaPrepActionItem[] = [];
    for (const a of rec.openActions) {
      if (typeof a !== 'object' || a === null) return null;
      const itemRec = a as Record<string, unknown>;
      if (typeof itemRec.title !== 'string') return null;
      if (itemRec.dueDate !== null && typeof itemRec.dueDate !== 'string') return null;
      const cleanTitle = trimCodePoints(itemRec.title, MAX_PREP_TEXT_CODEPOINTS);
      if (cleanTitle === '') continue;
      const dueDate = typeof itemRec.dueDate === 'string' && itemRec.dueDate.trim() !== '' ? itemRec.dueDate.trim().slice(0, 32) : null;
      openActions.push({ title: cleanTitle, dueDate });
    }

    const previousMeetingTitle = trimCodePoints(rec.previousMeetingTitle, MAX_PREP_TEXT_CODEPOINTS);
    if (previousMeetingTitle === '' || (decisions.length === 0 && openActions.length === 0)) continue;
    const agendaId = rec.agendaId.toLowerCase();
    if (seen.has(agendaId)) continue;
    seen.add(agendaId);
    out.push({
      agendaId,
      previousMeetingId: rec.previousMeetingId.toLowerCase(),
      previousMeetingTitle,
      previousMeetingDate: rec.previousMeetingDate,
      decisions,
      openActions,
    });
  }
  return { enabled, items: out };
}

// Builds a safe Ludy deep link to the prior meeting after strict UUID, org slug, and origin validation via ludyUrl (#8914).
export function agendaPrepUrl(baseAddress: string, previousMeetingId: string, orgSlug?: string): string | null {
  const id = previousMeetingId.trim().toLowerCase();
  if (!AGENDA_UUID_RE.test(id)) return null;
  const parsed = parseAddress(baseAddress, { allowLoopbackIp: true });
  if ('problem' in parsed || parsed.origin !== baseAddress) return null;
  const slug = orgSlug?.trim() ?? '';
  if (slug === '' || slug.includes('/') || slug.includes('\\') || slug === '.' || slug === '..') return null;
  try {
    return ludyUrl(parsed.origin, `/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(id)}`);
  } catch {
    return null;
  }
}

// The name of the service a join host belongs to, or null for a host the card does not name.
export function serviceOfHost(host: string | null): 'meet' | 'zoom' | 'teams' | null {
  if (!host) return null;
  const h = host.toLowerCase();
  if (h === 'meet.google.com') return 'meet';
  if (h === 'zoom.us' || h.endsWith('.zoom.us')) return 'zoom';
  if (h === 'teams.microsoft.com' || h === 'teams.live.com') return 'teams';
  return null;
}

// Brand names, the same in both languages.
export const SERVICE_NAMES = { meet: 'Google Meet', zoom: 'Zoom', teams: 'Microsoft Teams' } as const;

// The line of one card: "Sắp họp: <title> 09:00 (Google Meet)", the place only when the host is one of the three the card names. `time` is the start in the browser's own clock.
export function agendaLine(template: string, untitled: string, event: AgendaEvent, locale?: string): string {
  const service = serviceOfHost(event.joinHost);
  const time = new Date(event.startsAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  // One pass with function replacers: a title is data, so a `$&`, a `$'` or a `{time}` in it is shown as written and never read as part of the template.
  const values: Record<string, string> = { title: event.title.trim() === '' ? untitled : event.title, time, where: service ? ` (${SERVICE_NAMES[service]})` : '' };
  return template.replace(/\{(title|time|where)\}/g, (_match, key: string) => values[key] ?? '');
}

// The scopes a sign-in asks for: the features' own, plus the agenda scope only when the member chose it.
export function signInScopes(featureScopes: readonly string[], withAgenda: boolean): string[] {
  return withAgenda ? [...featureScopes, AGENDA_SCOPE] : [...featureScopes];
}
