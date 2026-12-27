// SPDX-License-Identifier: AGPL-3.0-only
// A member's own Google Calendar meetings, read to suggest "record this meeting" (Meetings B1, #3165, plan docs/plan/meetings-integrations.md section 5.1). The cache is
// ludy_meetings.calendar_agenda: the member's own rows (title, start, end, time zone, a Meet, Zoom or Teams address and the number of invitees; never an invitee address, a description or
// an attachment), read by the member alone (row security refuses an owner, an admin, another member, an agent context and the system context), deleted at once when the member switches the
// read off or disconnects the calendar, and written by nobody but the worker's sweep through ludy_meetings.agenda_replace, a definer that returns a count and never text.
//
// Nothing here uses a model and nothing starts a recording or joins a call. Code finds the event a recording overlaps (within 15 minutes, and only when exactly one does) and a person confirms
// with a click; "Ghi cuộc họp này" only fills the title of the normal new-meeting form, whose consent step always runs.
import { sql } from 'kysely';
import {
  AGENDA_LIST_MAX,
  AGENDA_NEXT_MAX,
  AGENDA_NEXT_MINUTES,
  AGENDA_OVERLAP_MINUTES,
  AGENDA_PREP_ACTIONS_MAX,
  AGENDA_PREP_DECISIONS_MAX,
  AGENDA_PREP_LINE_MAX,
  AGENDA_UPCOMING_DAYS,
  SERIES_TASK_STATUSES,
  meetingOverlapWindow,
  scrubContactDetails,
  zAgendaClear,
  zAgendaCleared,
  zAgendaLink,
  zAgendaLinked,
  zAgendaList,
  zAgendaNext,
  zAgendaNextInput,
  zAgendaPrep,
  zAgendaPrepInput,
  zAgendaReadEventsSet,
  zAgendaReplace,
  zAgendaReplaced,
  zAgendaSetReadEvents,
  zAgendaSuggestInput,
  zAgendaSuggestion,
  zAgendaListInput,
  zMeetingsAttendeeHashesInput,
  zMeetingsAttendeeHashesOutput,
  type AgendaEvent,
  type AgendaList,
  type AgendaNext,
  type AgendaPrep,
  type AgendaPrepActionItem,
  type AgendaPrepItem,
  type AgendaSuggestion,
  type MeetingsAttendeeHashesOutput,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { dayText, vnDay, vnDayStart } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];
const DAY_MS = 86_400_000;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
const ERROR_CAUSE_MAX_DEPTH = 8;
const UNIQUE_VIOLATION_PG_CODES = new Set(['23505']);

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

function isMeetingTextExpired(textDay: string | null, now: Date): boolean {
  return textDay !== null && dayText(textDay) <= vnDay(now);
}

/** Formats a linked task due timestamp into a Vietnam calendar day, returning null on empty, unparseable, or out-of-range dates. */
export function formatTaskDueDay(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (!isValidDate(parsed)) return null;
  return vnDay(parsed);
}

function hasPgErrorCode(error: unknown, codes: ReadonlySet<string>): boolean {
  let current: unknown = error;
  const visited = new Set<object>();
  for (let depth = 0; depth <= ERROR_CAUSE_MAX_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (visited.has(current)) return false;
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && codes.has(candidate.code)) return true;
    current = candidate.cause;
  }
  return false;
}

interface AgendaRow {
  id: string;
  external_id: string;
  title: string;
  starts_at: Date;
  ends_at: Date;
  time_zone: string;
  join_url: string | null;
  invitee_count: number;
  meeting_id: string | null;
}
const toEvent = (r: AgendaRow): AgendaEvent => ({
  id: r.id,
  title: r.title,
  startsAt: r.starts_at.toISOString(),
  endsAt: r.ends_at.toISOString(),
  timeZone: r.time_zone,
  joinUrl: r.join_url,
  invitees: r.invitee_count,
  meetingId: r.meeting_id,
});

// The member's cached events of connections that read them now (active, switch on): a row of a connection that is on its way out, or whose switch went off, is not shown even before it is
// deleted. Row security shows the member their own rows only.
function agendaOf(trx: Trx, orgId: string, userId: string) {
  return trx
    .selectFrom('ludy_meetings.calendar_agenda as a')
    .innerJoin('ludy_kernel.calendar_connection as c', (join) => join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.connection_id'))
    .select(['a.id', 'a.external_id', 'a.title', 'a.starts_at', 'a.ends_at', 'a.time_zone', 'a.join_url', 'a.invitee_count', 'a.meeting_id', 'a.series_id'])
    .where('a.org_id', '=', orgId)
    .where('a.user_id', '=', userId)
    .where('a.all_day', '=', false)
    .where('a.rsvp_status', '<>', 'declined')
    .where('c.status', '=', 'active')
    .where('c.read_events', '=', true);
}

export async function hasReadableCalendar(trx: Trx, orgId: string, userId: string): Promise<boolean> {
  const enabled = await trx
    .selectFrom('ludy_kernel.calendar_connection')
    .select('id')
    .where('org_id', '=', orgId)
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .where('read_events', '=', true)
    .limit(1)
    .executeTakeFirst();
  return enabled !== undefined;
}

// Home's "Hôm nay cần bạn" (#5978) reads two counts of the same cache under the same rules (the member's own rows, connections that read events now). They live here, beside `agendaOf`, so that query builder
// stays private (an exported query builder has an inferred type that declaration emit cannot name) and these two answer in plain types.

// A meeting someone else is part of, or that has a join address: a solo block ("focus time") is neither asked about nor counted as left today.
const MEETING_LIKE = sql<boolean>`(a.join_url IS NOT NULL OR a.invitee_count > 0)`;
// An event longer than this is a block of the day (a trip, a conference), not a meeting to record.
const HOME_EVENT_MAX_HOURS = 12;
// Counts read at most this far (a longer list is a number that says "many", not a list).
const HOME_COUNT_MAX = 200;

/**
 * How many of the member's calendar events that ended earlier today (Vietnam day) are meetings with nothing recorded: no meeting linked to the event, and none the member recorded or was added to as a reader that
 * started or ended within AGENDA_OVERLAP_MINUTES of it (the overlap rule `meetings.agenda.suggest` uses to find the event of a recording). A colleague's recording of the call the member was invited to counts as recorded
 * (#7506: the member reads it on their list); a meeting the member merely could read, such as an org-wide one nobody added them to, does not, so an unrelated meeting of the same hour never hides their own call.
 * The read runs as the member, so row security still decides which of those meetings they see. `now` is the clock.
 */
export async function unrecordedEventsToday(trx: Trx, orgId: string, userId: string, now: Date): Promise<number> {
  const dayStart = new Date(vnDayStart(vnDay(now)));
  const overlap = `${AGENDA_OVERLAP_MINUTES} minutes`;
  const rows = await agendaOf(trx, orgId, userId)
    .where('a.starts_at', '>=', dayStart)
    .where('a.ends_at', '<=', now)
    .where(MEETING_LIKE)
    .where(sql<boolean>`a.ends_at - a.starts_at <= ${`${HOME_EVENT_MAX_HOURS} hours`}::interval`)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ludy_meetings.meeting m
      WHERE m.org_id = a.org_id AND m.started_at IS NOT NULL
        AND (m.recorder_user_id = ${userId}::uuid
          OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = m.org_id AND r.meeting_id = m.id AND r.user_id = ${userId}::uuid))
        AND m.started_at < a.ends_at + ${overlap}::interval
        AND coalesce(m.ended_at, m.started_at + pg_catalog.make_interval(secs => coalesce(m.length_seconds, 0))) > a.starts_at - ${overlap}::interval)`)
    .orderBy('a.starts_at')
    .orderBy('a.id')
    .limit(HOME_COUNT_MAX * 2 + 1)
    .execute();
  // An invite two connected calendars hold is one event (#7505, the same rule as the Today card and the brief, #7310): the copies are merged first, keeping the one already linked to a meeting, and only then is
  // an event with no meeting counted, so a linked copy hides its unlinked twin. The read holds room for every event twice and one more; the count says "many" past HOME_COUNT_MAX, it is not a list.
  return Math.min(dedupeCachedEvents(rows).filter((row) => row.meeting_id === null).length, HOME_COUNT_MAX);
}

/** The member's meetings that start later today (Vietnam day) after `now`: when the next one starts and how many are left, the next one included; null when none is. */
export async function nextMeetingToday(trx: Trx, orgId: string, userId: string, now: Date): Promise<{ at: Date; left: number } | null> {
  const dayEnd = new Date(new Date(vnDayStart(vnDay(now))).getTime() + DAY_MS);
  const rows = await agendaOf(trx, orgId, userId)
    .where('a.starts_at', '>', now)
    .where('a.starts_at', '<', dayEnd)
    .where(MEETING_LIKE)
    .where(sql<boolean>`a.ends_at - a.starts_at <= ${`${HOME_EVENT_MAX_HOURS} hours`}::interval`)
    .orderBy('a.starts_at')
    .orderBy('a.id')
    .limit(HOME_COUNT_MAX * 2 + 1)
    .execute();
  // One event once, as above (#7505): an invite on two connected calendars is not "2 left".
  const events = dedupeCachedEvents(rows);
  const first = events[0];
  return first ? { at: first.starts_at, left: Math.min(events.length, HOME_COUNT_MAX) } : null;
}

// Today's (Vietnam time) or rolling next 7 days' meetings of the member's own calendar, earliest first, with the ones already recorded marked by their meeting.
export const agendaList = defineQuery({
  name: 'meetings.agenda.list',
  input: zAgendaListInput,
  access: ROLES,
  handler: async (ctx, input): Promise<AgendaList> => {
    const now = clockNow(ctx);
    return input.range === 'upcoming'
      ? upcomingAgenda(ctx.trx, ctx.orgId, userOf(ctx.actor), now)
      : todaysAgenda(ctx.trx, ctx.orgId, userOf(ctx.actor), { now });
  },
});

/**
 * The same event cached on two connections of the member (an invite both calendars hold) is one event: rows with the same external id and start are kept once, the one already recorded when only one of the two is
 * (#7310; the daily brief and the morning count read it the same way). Order is kept.
 */
export function dedupeCachedEvents<T extends { external_id: string; starts_at: Date; meeting_id: string | null }>(rows: readonly T[]): T[] {
  const at = new Map<string, number>();
  const out: T[] = [];
  for (const row of rows) {
    const externalId = row.external_id.trim().normalize('NFC');
    const startMs = row.starts_at instanceof Date ? row.starts_at.getTime() : Number.NaN;
    if (externalId === '' || !Number.isFinite(startMs)) {
      out.push(row);
      continue;
    }
    const key = `${externalId}\0${startMs}`;
    const seen = at.get(key);
    if (seen === undefined) {
      at.set(key, out.length);
      out.push(row);
      continue;
    }
    const kept = out[seen];
    if (kept !== undefined && kept.meeting_id === null && row.meeting_id !== null) out[seen] = row;
  }
  return out;
}

/**
 * The body of `meetings.agenda.list`, for the Today view (#3955) to read the same events under the same rules: an empty, disabled answer when no calendar of the member reads events. The events are those that
 * overlap the Vietnam day (one that began yesterday and is still running is there; #7310), each once. `meetingsOnly` (the Today view) also leaves out what Home leaves out: a solo block (no join address and
 * no invitee) and an event longer than HOME_EVENT_MAX_HOURS (a trip or a conference is a block of the day, not a meeting).
 */
export async function todaysAgenda(trx: Trx, orgId: string, userId: string, opts: { meetingsOnly?: boolean; now?: Date } = {}): Promise<AgendaList> {
  if (!(await hasReadableCalendar(trx, orgId, userId))) return zAgendaList.parse({ enabled: false, events: [] });
  const now = opts.now instanceof Date && isValidDate(opts.now) ? opts.now : new Date();
  const start = new Date(vnDayStart(vnDay(now)));
  const end = new Date(start.getTime() + DAY_MS);
  let query = agendaOf(trx, orgId, userId)
    .where('a.starts_at', '<', end)
    .where((eb) => eb.or([eb('a.starts_at', '>=', start), eb('a.ends_at', '>', start)]));
  if (opts.meetingsOnly) {
    query = query.where(MEETING_LIKE).where(sql<boolean>`a.ends_at - a.starts_at <= ${`${HOME_EVENT_MAX_HOURS} hours`}::interval`);
  }
  // The copies of an event are merged after the read, so the read holds room for every event twice (an invite on two connections) and one more: AGENDA_LIST_MAX * 2 + 1 rows at most, one read, no
  // read per event (#7309). "More" is said only when more than AGENDA_LIST_MAX distinct events remain after the merge, so a duplicate at the edge neither hides an event nor makes a day look cut. A third copy of
  // many events, or a day with over AGENDA_LIST_MAX duplicated events, can still use up the room: the list is then cut at what the read held, and says "more" whenever the room itself ran out.
  const room = AGENDA_LIST_MAX * 2 + 1;
  const rows = await query.orderBy('a.starts_at').orderBy('a.id').limit(room).execute();
  const events = dedupeCachedEvents(rows);
  const more = events.length > AGENDA_LIST_MAX || rows.length >= room;
  return zAgendaList.parse({ enabled: true, events: events.slice(0, AGENDA_LIST_MAX).map(toEvent), ...(more ? { more: true } : {}) });
}

// In-progress and upcoming meetings over the next AGENDA_UPCOMING_DAYS rolling 24h window (#4477).
export async function upcomingAgenda(trx: Trx, orgId: string, userId: string, now: Date = new Date()): Promise<AgendaList> {
  if (!(await hasReadableCalendar(trx, orgId, userId))) return zAgendaList.parse({ enabled: false, events: [] });
  const clock = now instanceof Date && isValidDate(now) ? now : new Date();
  // Same twin-calendar deduplication and truncation rule as todaysAgenda: room for every event on two connections plus one more.
  const room = AGENDA_LIST_MAX * 2 + 1;
  const rows = await agendaOf(trx, orgId, userId)
    .where('a.starts_at', '<', new Date(clock.getTime() + AGENDA_UPCOMING_DAYS * DAY_MS))
    .where('a.ends_at', '>', clock)
    .orderBy('a.starts_at')
    .orderBy('a.id')
    .limit(room)
    .execute();
  const events = dedupeCachedEvents(rows);
  const more = events.length > AGENDA_LIST_MAX || rows.length >= room;
  return zAgendaList.parse({ enabled: true, events: events.slice(0, AGENDA_LIST_MAX).map(toEvent), ...(more ? { more: true } : {}) });
}

// The host of a join address (meet.google.com, zoom.us, teams.microsoft.com): all the extension is told of it, so a stolen token learns no meeting link.
export function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '').slice(0, 100).replace(/\.+$/, '');
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

const AGENDA_PREP_FALLBACK_TITLE = 'Cuộc họp trước';
// Per-meeting scan cap for agendaPrep action items: leaves headroom for titles scrubbed empty while bounding total rows across AGENDA_NEXT_MAX meetings.
const AGENDA_PREP_ACTIONS_SCAN_MAX = 20;
// Explicit upper bound on published meeting_result rows read by agendaPrep across AGENDA_NEXT_MAX meetings.
export const AGENDA_PREP_RESULTS_SCAN_MAX = AGENDA_NEXT_MAX * 4;

// The calling member's own active upcoming calendar events within the 30-minute window (shared by meetings.agenda.next and meetings.agenda.prep).
async function readNextAgendaRows(trx: Trx, orgId: string, userId: string, now: Date) {
  const rows = await agendaOf(trx, orgId, userId)
    .where(MEETING_LIKE)
    .where(sql<boolean>`a.ends_at - a.starts_at <= ${`${HOME_EVENT_MAX_HOURS} hours`}::interval`)
    // Not one the member already recorded: the extension cannot link an event, so a meeting this member started within the event's time (from 15 minutes before it) hides it from the card.
    .where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = a.org_id AND m.recorder_user_id = ${userId}::uuid AND m.started_at >= a.starts_at - interval '15 minutes' AND m.started_at < a.ends_at)`,
    )
    .where('a.ends_at', '>', now)
    .where('a.starts_at', '<=', new Date(now.getTime() + AGENDA_NEXT_MINUTES * 60_000))
    .orderBy('a.starts_at')
    .orderBy('a.id')
    .limit(AGENDA_NEXT_MAX * 4)
    .execute();
  return dedupeCachedEvents(rows).filter((r) => r.meeting_id === null).slice(0, AGENDA_NEXT_MAX);
}

// The extension's "Sắp họp" card (B2, #3166): the member's own next meetings, at most 5 starting within 30 minutes or running now, none already recorded, with id, title, times and join host
// only. Like Home and Today (#7595), it keeps only meeting-like events (a join address or at least one invitee) lasting at most 12 hours and merges twin invites across connected calendars before
// dropping linked ones, so a linked copy hides its unlinked twin too. It runs for a browser member too (the same rows, the same row security) and for an extension token holding the `agenda` scope
// and no other; a read is audited naming the token. Nothing is matched, suggested or started, and the recording's consent step is the extension's own.
export const agendaNext = defineQuery({
  name: 'meetings.agenda.next',
  input: zAgendaNextInput,
  access: ROLES,
  extension: { scope: 'agenda' },
  sensitive: true,
  handler: async (ctx): Promise<AgendaNext> => {
    const userId = userOf(ctx.actor);
    if (!(await hasReadableCalendar(ctx.trx, ctx.orgId, userId))) return zAgendaNext.parse({ enabled: false, events: [] });
    const events = await readNextAgendaRows(ctx.trx, ctx.orgId, userId, clockNow(ctx));
    return zAgendaNext.parse({
      enabled: true,
      events: events.map((r) => ({
        id: r.id,
        title: r.title,
        startsAt: r.starts_at.toISOString(),
        endsAt: r.ends_at.toISOString(),
        joinHost: hostOf(r.join_url),
      })),
    });
  },
});

// Pre-meeting prep card (#8914, ADR-0047 point 10): for each of the calling member's own next 5 upcoming calendar events in the next 30 minutes
// that belong to a series, reads the latest previous readable non-expired meeting in that series under caller RLS (zero SECURITY DEFINER, zero N+1)
// and returns ONLY up to 3 published decisions and 3 published open action items, scrubbed of contact PII and invisible/control characters.
export const agendaPrep = defineQuery({
  name: 'meetings.agenda.prep',
  input: zAgendaPrepInput,
  access: ROLES,
  extension: { scope: 'agenda' },
  sensitive: true,
  handler: async (ctx): Promise<AgendaPrep> => {
    const userId = userOf(ctx.actor);
    if (!(await hasReadableCalendar(ctx.trx, ctx.orgId, userId))) return zAgendaPrep.parse({ enabled: false, items: [] });
    const now = clockNow(ctx);
    const upcoming = await readNextAgendaRows(ctx.trx, ctx.orgId, userId, now);
    const withSeries = upcoming.filter((r): r is typeof r & { series_id: string } => r.series_id !== null);
    if (withSeries.length === 0) return zAgendaPrep.parse({ enabled: true, items: [] });

    const seriesIds = [...new Set(withSeries.map((r) => r.series_id))];
    const maxStartsAt = new Date(Math.max(...withSeries.map((r) => r.starts_at.getTime())));
    const todayVn = vnDay(now);

    // Single batched query under caller RLS (meeting_read): at most AGENDA_NEXT_MAX latest readable non-expired meetings per series.
    const { rows: prevRows } = await sql<{
      id: string;
      series_id: string;
      title: string;
      at: Date;
    }>`
      SELECT id, series_id, title, at
      FROM (
        SELECT
          m.id,
          m.series_id,
          m.title,
          coalesce(m.started_at, m.created_at) AS at,
          row_number() OVER (
            PARTITION BY m.series_id
            ORDER BY coalesce(m.started_at, m.created_at) DESC, m.id DESC
          ) AS rn
        FROM ludy_meetings.meeting m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.series_id = ANY(${sql.val(seriesIds)}::uuid[])
          AND coalesce(m.started_at, m.created_at) < ${maxStartsAt}::timestamptz
          AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)
      ) ranked
      WHERE rn <= ${AGENDA_NEXT_MAX}
      ORDER BY at DESC, id DESC
    `.execute(ctx.trx);

    const matched: Array<{ agendaId: string; previous: { id: string; title: string; at: Date } }> = [];
    for (const ev of withSeries) {
      const prev = prevRows.find((m) => m.series_id === ev.series_id && new Date(m.at).getTime() < ev.starts_at.getTime());
      if (prev) matched.push({ agendaId: ev.id, previous: prev });
    }
    if (matched.length === 0) return zAgendaPrep.parse({ enabled: true, items: [] });

    const prevMeetingIds = [...new Set(matched.map((m) => m.previous.id))];

    // Batch 1: published decisions only (NEVER drafts, NEVER summary or tainted drafts).
    const resultRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', prevMeetingIds)
      .orderBy('meeting_id')
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(AGENDA_PREP_RESULTS_SCAN_MAX)
      .execute();

    const decisionsByMeeting = new Map<string, string[]>();
    for (const row of resultRows) {
      const bucket = decisionsByMeeting.get(row.meeting_id) ?? [];
      if (bucket.length >= AGENDA_PREP_DECISIONS_MAX) continue;
      const rawDecisions = Array.isArray(row.decisions) ? (row.decisions as unknown[]) : [];
      for (const entry of rawDecisions) {
        if (bucket.length >= AGENDA_PREP_DECISIONS_MAX) break;
        if (typeof entry !== 'string') continue;
        const scrubbed = scrubContactDetails(entry, AGENDA_PREP_LINE_MAX);
        if (scrubbed !== '') bucket.push(scrubbed);
      }
      if (bucket.length > 0) decisionsByMeeting.set(row.meeting_id, bucket);
    }

    // Batch 2: published open action items only (excluding drafts, dismissed items, and done/cancelled linked tasks under caller RLS).
    // Bounded per meeting via row_number() so a noisy meeting cannot crowd out other upcoming series or return unbounded rows.
    const { rows: actionRows } = await sql<{
      meeting_id: string;
      title: string;
      when_parsed: string | null;
      task_id: string | null;
      task_due: Date | string | null;
    }>`
      SELECT meeting_id, title, when_parsed, task_id, task_due
      FROM (
        SELECT
          i.meeting_id,
          i.title,
          i.when_parsed::text AS when_parsed,
          t.id AS task_id,
          t.due AS task_due,
          row_number() OVER (
            PARTITION BY i.meeting_id
            ORDER BY i.transcript_seconds, i.created_at, i.id
          ) AS rn
        FROM ludy_meetings.action_item i
        LEFT JOIN ludy_kernel.task t
          ON t.org_id = i.org_id AND t.id = i.task_id
        WHERE i.org_id = ${ctx.orgId}::uuid
          AND i.meeting_id = ANY(${sql.val(prevMeetingIds)}::uuid[])
          AND i.stage = 'published'
          AND i.status <> 'dismissed'
          AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
      ) ranked
      WHERE rn <= ${AGENDA_PREP_ACTIONS_SCAN_MAX}
      ORDER BY meeting_id, rn
    `.execute(ctx.trx);

    const actionsByMeeting = new Map<string, AgendaPrepActionItem[]>();
    for (const row of actionRows) {
      const bucket = actionsByMeeting.get(row.meeting_id) ?? [];
      if (bucket.length >= AGENDA_PREP_ACTIONS_MAX) continue;
      const scrubbedTitle = scrubContactDetails(row.title, AGENDA_PREP_LINE_MAX);
      if (scrubbedTitle === '') continue;
      // Once a readable linked task exists, its own due date (null when cleared) wins over the spoken date, matching open-action-items.ts and series.ts.
      const dueDate = row.task_id !== null ? formatTaskDueDay(row.task_due) : (row.when_parsed ?? null);
      bucket.push({ title: scrubbedTitle, dueDate });
      actionsByMeeting.set(row.meeting_id, bucket);
    }

    const items: AgendaPrepItem[] = [];
    for (const entry of matched) {
      const decisions = decisionsByMeeting.get(entry.previous.id) ?? [];
      const openActions = actionsByMeeting.get(entry.previous.id) ?? [];
      if (decisions.length === 0 && openActions.length === 0) continue;
      const previousMeetingTitle = scrubContactDetails(entry.previous.title, AGENDA_PREP_LINE_MAX) || AGENDA_PREP_FALLBACK_TITLE;
      items.push({
        agendaId: entry.agendaId,
        previousMeetingId: entry.previous.id,
        previousMeetingTitle,
        previousMeetingDate: new Date(entry.previous.at).toISOString(),
        decisions,
        openActions,
      });
    }

    return zAgendaPrep.parse({ enabled: true, items });
  },
});

// For a meeting the member recorded: the event it is linked to, else the one event that overlaps the recording within 15 minutes, when exactly one does. Time overlap is the whole rule (a
// title is never compared with anything); a person confirms with a click. Another member's meeting is refused, as the cache shows them none of this member's events.
export const agendaSuggest = defineQuery({
  name: 'meetings.agenda.suggest',
  input: zAgendaSuggestInput,
  access: ROLES,
  handler: async (ctx, input): Promise<AgendaSuggestion> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['recorder_user_id', 'started_at', 'ended_at', 'length_seconds', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meeting || meeting.recorder_user_id !== userId || isMeetingTextExpired(meeting.text_day, now)) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    const linked = await agendaOf(ctx.trx, ctx.orgId, userId)
      .where('a.meeting_id', '=', input.meetingId)
      .orderBy('a.starts_at')
      .orderBy('a.id')
      .executeTakeFirst();
    if (linked) return zAgendaSuggestion.parse({ meetingId: input.meetingId, linked: toEvent(linked), suggestion: null });
    const startedAt = meeting.started_at;
    if (!startedAt) return zAgendaSuggestion.parse({ meetingId: input.meetingId, linked: null, suggestion: null });
    const { windowStart, windowEnd } = meetingOverlapWindow({ startedAt, endedAt: meeting.ended_at, lengthSeconds: meeting.length_seconds });
    // Read both linked and unlinked overlapping rows before merging twin invites across connected calendars, so a twin invite does not cancel the suggestion (two raw rows for one event) and a linked copy hides its unlinked twin.
    const room = AGENDA_LIST_MAX * 2 + 1;
    const rows = await agendaOf(ctx.trx, ctx.orgId, userId)
      .where('a.starts_at', '<', windowEnd)
      .where('a.ends_at', '>', windowStart)
      .orderBy('a.starts_at')
      .orderBy('a.id')
      .limit(room)
      .execute();
    const candidates = dedupeCachedEvents(rows).filter((r) => r.meeting_id === null);
    const suggestion = rows.length < room && candidates.length === 1 && candidates[0] ? toEvent(candidates[0]) : null;
    return zAgendaSuggestion.parse({ meetingId: input.meetingId, linked: null, suggestion });
  },
});

// The member's switch for reading the names and times of their own meetings. On: the kernel's command checks the connection is theirs, active and carries the events-read scope. Off: the kernel
// turns it off and the member's cached rows of that connection are deleted in the same transaction (a link to a meeting goes with them).
export const agendaSetReadEvents = defineCommand({
  name: 'meetings.agenda.set_read_events',
  input: zAgendaSetReadEvents,
  risk: 'R2',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    userOf(ctx.actor);
    const done = await ctx.run<{ connectionId: string; readEvents: boolean }>('kernel.calendar.read_events.set', { connectionId: input.connectionId, enabled: input.enabled });
    let cleared = 0;
    if (!input.enabled) cleared = await deleteOwn(ctx, input.connectionId);
    ctx.audit({ connectionId: input.connectionId, readEvents: input.enabled, cleared });
    return zAgendaReadEventsSet.parse({ connectionId: done.connectionId, readEvents: done.readEvents });
  },
});

async function deleteOwn(ctx: CommandContext, connectionId: string): Promise<number> {
  const userId = userOf(ctx.actor);
  const removed = await ctx.trx
    .deleteFrom('ludy_meetings.calendar_agenda')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .where('connection_id', '=', connectionId)
    .returning('id')
    .execute();
  return removed.length;
}

// Deletes the member's cached events of a connection at once: after a disconnect, and after connecting again without the events-read scope. The member's own rows only (row security).
export const agendaClear = defineCommand({
  name: 'meetings.agenda.clear',
  input: zAgendaClear,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input) => {
    const cleared = await deleteOwn(ctx, input.connectionId);
    ctx.audit({ connectionId: input.connectionId, cleared });
    return zAgendaCleared.parse({ connectionId: input.connectionId, cleared });
  },
});

// "Gắn vào sự kiện lịch này": the member links a meeting they recorded to a cached event of their own (one event a meeting), or takes the link away. Row security checks that the event is theirs
// and that the meeting is one they recorded; the unique key refuses a second event for the same meeting.
export const agendaLink = defineCommand({
  name: 'meetings.agenda.link',
  input: zAgendaLink,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (input.meetingId !== null) {
      // Lock the parent meeting row FOR NO KEY UPDATE before calendar_agenda (meeting -> child order) so concurrent
      // meeting deletes or series updates cannot AB-BA deadlock with calendar_agenda FK cascades/updates.
      // Under meeting_update RLS only the recorder matches; unreadable, non-recorder, missing, or expired meetings
      // all fail closed with 404 MEETING_NOT_FOUND (no existence oracle).
      const meeting = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!meeting || meeting.recorder_user_id !== userId || isMeetingTextExpired(meeting.text_day, now)) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
      }
    }
    // Lock only the calendar_agenda row (never calendar_connection, which has its own lock order and RLS) so concurrent links to the same event serialize before checking meeting_id.
    // Unlinking (meetingId === null) also unlocks events that became declined or all-day after linking (#13243).
    const row =
      input.meetingId === null
        ? await ctx.trx
            .selectFrom('ludy_meetings.calendar_agenda as a')
            .innerJoin('ludy_kernel.calendar_connection as c', (join) =>
              join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.connection_id'),
            )
            .select(['a.id', 'a.meeting_id', 'a.series_id'])
            .where('a.org_id', '=', ctx.orgId)
            .where('a.user_id', '=', userId)
            .where('c.status', '=', 'active')
            .where('c.read_events', '=', true)
            .where('a.id', '=', input.agendaId)
            .forUpdate('a')
            .executeTakeFirst()
        : await agendaOf(ctx.trx, ctx.orgId, userId).where('a.id', '=', input.agendaId).forUpdate('a').executeTakeFirst();
    if (!row) throw new DomainError('AGENDA_NOT_FOUND', 404, 'That calendar event is not in your calendar any more');
    // An event linked to another meeting is not taken over silently (a stale address or a second tab): the member removes the old link first.
    if (input.meetingId !== null && row.meeting_id !== null && row.meeting_id !== input.meetingId) throw new DomainError('AGENDA_EVENT_LINKED', 409, 'This calendar event is already linked to another meeting');
    try {
      await ctx.trx.updateTable('ludy_meetings.calendar_agenda').set({ meeting_id: input.meetingId }).where('org_id', '=', ctx.orgId).where('id', '=', input.agendaId).execute();
    } catch (error: unknown) {
      if (hasPgErrorCode(error, UNIQUE_VIOLATION_PG_CODES)) throw new DomainError('AGENDA_MEETING_LINKED', 409, 'This meeting is already linked to a calendar event');
      throw error;
    }
    // The event is an occurrence of a recurring one: the meeting joins that series (#3542), unless the recorder already put it in another (a manual choice is not overwritten). Unlinking
    // leaves the series as it is.
    if (input.meetingId !== null && row.series_id !== null) {
      await ctx.trx
        .updateTable('ludy_meetings.meeting')
        .set({ series_id: row.series_id })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .where('series_id', 'is', null)
        .execute();
    }
    ctx.audit({ agendaId: input.agendaId, meetingId: input.meetingId });
    return zAgendaLinked.parse({ agendaId: input.agendaId, meetingId: input.meetingId });
  },
});

// The worker's sweep writes what it read (system only; the kernel's calendar sweep calls it for a connection whose switch is on). The definer writes nothing for a connection that is gone, not
// active or switched off, keeps the rows linked to a meeting, and answers how many events it wrote.
export const agendaReplace = defineCommand({
  name: 'meetings.agenda.replace',
  input: zAgendaReplace,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Only a system actor may do this');
    const { rows } = await sql<{ n: number }>`
      SELECT ludy_meetings.agenda_replace(${input.connectionId}::uuid, ${input.from}::timestamptz, ${JSON.stringify(input.events)}::jsonb) AS n`.execute(ctx.trx);
    const written = Number(rows[0]?.n ?? 0);
    ctx.audit({ connectionId: input.connectionId, written });
    return zAgendaReplaced.parse({ connectionId: input.connectionId, written });
  },
});

// Keyed HMAC hashes of attendee emails of a caller's own calendar event or linked meeting (#4991 PM1); no raw email address leaves or is stored.
export const agendaAttendeeHashes = defineQuery({
  name: 'meetings.agenda.attendee_hashes',
  input: zMeetingsAttendeeHashesInput,
  access: ROLES,
  handler: async (ctx, input): Promise<MeetingsAttendeeHashesOutput> => {
    const userId = userOf(ctx.actor);
    if (input.targetKind === 'agenda') {
      const row = await agendaOf(ctx.trx, ctx.orgId, userId)
        .select('a.attendee_email_hashes')
        .where('a.id', '=', input.targetId)
        .executeTakeFirst();
      if (!row) {
        return zMeetingsAttendeeHashesOutput.parse({
          found: false,
          linkedMeetingId: null,
          hashes: [],
          calendarEventIds: [],
          linkedPartyIds: [],
          linkedDealIds: [],
        });
      }
      return zMeetingsAttendeeHashesOutput.parse({
        found: true,
        linkedMeetingId: row.meeting_id,
        hashes: row.attendee_email_hashes.slice(0, 50),
        calendarEventIds: [],
        linkedPartyIds: [],
        linkedDealIds: [],
      });
    }

    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.targetId)
      .executeTakeFirst();
    if (!meeting) {
      return zMeetingsAttendeeHashesOutput.parse({
        found: false,
        linkedMeetingId: null,
        hashes: [],
        calendarEventIds: [],
        linkedPartyIds: [],
        linkedDealIds: [],
      });
    }
    if (isMeetingTextExpired(meeting.text_day, clockNow(ctx))) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }

    const agendaRows = await agendaOf(ctx.trx, ctx.orgId, userId)
      .select('a.attendee_email_hashes')
      .where('a.meeting_id', '=', input.targetId)
      .orderBy('a.starts_at', 'desc')
      .orderBy('a.id', 'desc')
      .limit(5)
      .execute();

    const hashes: string[] = [];
    const seenHashes = new Set<string>();
    for (const r of agendaRows) {
      for (const h of r.attendee_email_hashes) {
        if (seenHashes.has(h)) continue;
        seenHashes.add(h);
        hashes.push(h);
        if (hashes.length >= 50) break;
      }
      if (hashes.length >= 50) break;
    }

    const calLinkRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select('calendar_event_id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.targetId)
      .where('calendar_event_id', 'is not', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(10)
      .execute();
    const partyLinkRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select('party_id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.targetId)
      .where('party_id', 'is not', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(10)
      .execute();
    const dealLinkRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select('deal_id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.targetId)
      .where('deal_id', 'is not', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(10)
      .execute();
    const calendarEventIds = [...new Set(calLinkRows.flatMap((l) => (l.calendar_event_id ? [l.calendar_event_id] : [])))].slice(0, 10);
    const linkedPartyIds = [...new Set(partyLinkRows.flatMap((l) => (l.party_id ? [l.party_id] : [])))].slice(0, 10);
    const linkedDealIds = [...new Set(dealLinkRows.flatMap((l) => (l.deal_id ? [l.deal_id] : [])))].slice(0, 10);

    return zMeetingsAttendeeHashesOutput.parse({
      found: true,
      linkedMeetingId: input.targetId,
      hashes,
      calendarEventIds,
      linkedPartyIds,
      linkedDealIds,
    });
  },
});

export const agendaCommands = [agendaSetReadEvents, agendaClear, agendaLink, agendaReplace];
export const agendaQueries = [agendaList, agendaNext, agendaPrep, agendaSuggest, agendaAttendeeHashes];
