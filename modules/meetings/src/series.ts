// SPDX-License-Identifier: AGPL-3.0-only
// A series of meetings (#3542, owner decision 2026-11-17). Two meetings are in one series when they come from the same recurring calendar event (the series id the sweep keeps on the
// calendar cache, copied onto the meeting when the recorder links the two, see agenda.ts) or when the recorder says one follows the other (meetings.series.set). No guess from titles.
//
// meetings.series.open_items   what the caller may read of the PREVIOUS meeting of the series that is still open: its published items, the accepted ones with the live status of their
//                              task (a done or cancelled task is not shown; one the caller cannot read has no status to show, so the card lists it without one, marked `taskHidden`, #7448),
//                              the ones nobody accepted as "chưa giao". The list stops at SERIES_ITEMS_MAX and `cut` says so. Nothing here is stored: it is a read. Row security shows the previous meeting
//                              only to a caller who reads it, so a reader of the new meeting who did not read the old one gets nothing of it, not even its title.
// meetings.series.set          the recorder's own click: this meeting follows an earlier one they also recorded, or (null) leaves its series.
//
// meetings.series.nudge        the worker's one in-app notice, about 30 minutes before the next meeting of a series: to a person with open items from the previous meeting, how many and a link.
//                              No title, no text (the notice's subject is the previous meeting; the app shows its title only to someone who reads it).
//
// No model is used and nothing here writes to Projects: the task is read, never changed.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { notifyMembers, uploaderEntity } from '@ludy/kernel';
import { SERIES_ITEMS_MAX, SERIES_TASK_STATUSES, zSeriesNudge, zSeriesOpenItems, zSeriesOpenItemsInput, zSeriesSet, zSeriesSetResult, type SeriesOpenItem, type SeriesOpenItems } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
export const SERIES_ITEMS_SQL_BOUND = SERIES_ITEMS_MAX + 1;

function parseFiniteDate(raw: unknown, message: string): Date {
  const parsed = raw instanceof Date ? raw : typeof raw === 'string' && raw.trim() !== '' ? new Date(raw) : new Date(Number.NaN);
  if (!Number.isFinite(parsed.getTime())) {
    throw new DomainError('INVALID', 400, message);
  }
  return parsed;
}

function safeOptionalIso(raw: Date | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

// The latest earlier meeting of a series that THIS caller reads (the meeting policy hides the others, so nothing of an unread meeting, not even that it exists, is told). `excludeId` is the meeting
// the question is about, when it is a recorded one; a calendar event not recorded yet has none.
export async function previousMeetingOf(
  trx: Trx,
  orgId: string,
  seriesId: string,
  before: Date,
  excludeId: string | null,
  now?: Date,
): Promise<{ id: string; title: string; at: Date } | undefined> {
  const beforeDate = parseFiniteDate(before, 'Invalid meeting timestamp');
  const clock = clockNow({ trx, orgId, now });
  let q = trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'title', sql<Date>`coalesce(started_at, created_at)`.as('at')])
    .where('org_id', '=', orgId)
    .where('series_id', '=', seriesId)
    .where(sql<boolean>`coalesce(started_at, created_at) < ${beforeDate}`)
    // A meeting whose text period has ended is gone for every reader, as for the current one (openMeeting); the nightly purge may not have run yet.
    .where(sql<boolean>`(text_retention_date IS NULL OR text_retention_date > ${vnDay(clock)}::date)`);
  if (excludeId !== null) q = q.where('id', '<>', excludeId);
  return q.orderBy(sql`coalesce(started_at, created_at)`, 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
}

// What the reader found: the items by meeting id, and the meetings whose list stopped at SERIES_ITEMS_MAX with more behind it.
interface OpenItemsRead {
  items: Map<string, SeriesOpenItem[]>;
  cut: Set<string>;
}

interface OpenItemRow {
  meeting_id: string;
  id: string;
  title: string;
  who_drafted: string;
  who_parsed: string | null;
  when_drafted: string;
  when_parsed: string | null;
  status: string;
  task_id: string | null;
  task_status: string | null;
  task_due: Date | string | null;
  seat_title: string | null;
  seat_holder: string | null;
}

// Published open items across a batch of meetings in one SQL round-trip, keyed by meeting id with identical ordering and per-meeting cap. An accepted item whose task the caller cannot read (row security hides
// it, as for a private project they are not part of) has no status to show, and its task may be done. Every reader keeps listing it, as before (the digest and the weekly notice count it as open on purpose, and
// a test pins that they agree); only the series card asks for it to be MARKED (`markHidden`), so it shows no status and says why instead of looking like an open task (#7448).
async function readOpenItems(trx: Trx, orgId: string, meetingIds: readonly string[], markHidden: boolean): Promise<OpenItemsRead> {
  const uniqueIds = [...new Set(meetingIds.map((id) => id.trim().toLowerCase()).filter((id) => id !== ''))];
  const out = new Map<string, SeriesOpenItem[]>();
  const cut = new Set<string>();
  if (uniqueIds.length === 0) return { items: out, cut };
  const { rows } = await sql<OpenItemRow>`
    WITH ranked AS (
      SELECT
        i.meeting_id,
        i.id,
        i.title,
        i.who_drafted,
        i.who_parsed,
        i.when_drafted,
        i.when_parsed::text AS when_parsed,
        i.status,
        i.task_id,
        t.status AS task_status,
        t.due AS task_due,
        p.title AS seat_title,
        p.holder_user_id AS seat_holder,
        pg_catalog.row_number() OVER (
          PARTITION BY i.meeting_id
          ORDER BY i.transcript_seconds, i.created_at, i.id
        ) AS rn
      FROM "ludy_meetings"."action_item" AS "i"
      LEFT JOIN "ludy_kernel"."task" AS "t"
        ON t.org_id = i.org_id AND t.id = i.task_id
      LEFT JOIN "ludy_kernel"."position" AS "p"
        ON p.org_id = t.org_id AND p.id = t.assignee_position_id AND p.status = 'active'
      WHERE i.org_id = ${orgId}::uuid
        AND i.meeting_id = ANY(${sql.val(uniqueIds)}::uuid[])
        AND i.stage = 'published'
        AND i.status <> 'dismissed'
        AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
    )
    SELECT
      meeting_id,
      id,
      title,
      who_drafted,
      who_parsed,
      when_drafted,
      when_parsed,
      status,
      task_id,
      task_status,
      task_due,
      seat_title,
      seat_holder
    FROM ranked
    WHERE rn <= ${SERIES_ITEMS_SQL_BOUND}
    ORDER BY meeting_id, rn
  `.execute(trx);
  for (const r of rows) {
    if (!(r.task_status === null || r.task_status === undefined || (SERIES_TASK_STATUSES as readonly string[]).includes(r.task_status))) continue;
    // A task the item points at and the caller cannot read: its status is unknown.
    const hidden = r.task_id !== null && (r.task_status === null || r.task_status === undefined);
    const list = out.get(r.meeting_id) ?? [];
    if (list.length >= SERIES_ITEMS_MAX) {
      cut.add(r.meeting_id);
      continue;
    }
    list.push({
      id: r.id,
      title: r.title,
      who: r.who_drafted,
      // The person the task is with now: the holder of its seat when it has one, else the attendee the item was parsed to.
      whoUserId: r.seat_holder ?? r.who_parsed,
      assigneeSeat: r.seat_title ?? null,
      // The task's seat holder is not the person the item was parsed to (or no one was parsed): the drafted name no longer says who has it (#7315).
      whoMoved: r.seat_holder !== null && (r.who_parsed === null || r.seat_holder.toLowerCase() !== r.who_parsed.toLowerCase()),
      when: r.when_drafted,
      // The date spoken in the meeting stands for the item's day only while no task the caller can read decides it: once one does, its own due date (NULL when it was cleared on accept) is the day, as the Open actions list, the
      // overdue automation and the weekly notice read it (#8856, #8869). The day every reader takes is briefItemDue(item): `due` when there is a task, else this.
      whenDate: r.task_status === null || r.task_status === undefined ? r.when_parsed : null,
      assigned: r.status === 'accepted',
      taskStatus: (r.task_status ?? null) as SeriesOpenItem['taskStatus'],
      due: safeOptionalIso(r.task_due),
      ...(markHidden && hidden ? { taskHidden: true } : {}),
    });
    out.set(r.meeting_id, list);
  }
  return { items: out, cut };
}

export async function openItemsOfBatch(trx: Trx, orgId: string, meetingIds: readonly string[]): Promise<Map<string, SeriesOpenItem[]>> {
  return (await readOpenItems(trx, orgId, meetingIds, false)).items;
}

// A meeting's published items that are still open, with the live task of an accepted one read in the caller's own context (a task the caller may not read has no visible status and stays listed).
export async function openItemsOf(trx: Trx, orgId: string, meetingId: string): Promise<SeriesOpenItem[]> {
  const map = await openItemsOfBatch(trx, orgId, [meetingId]);
  return map.get(meetingId) ?? map.get(meetingId.toLowerCase()) ?? [];
}

// What the series card shows of a batch of meetings: open items per meeting, with tasks the caller cannot read flagged `taskHidden` (#7448) and meetings whose list stopped at SERIES_ITEMS_MAX recorded in `cut`.
export async function seriesCardItemsOfBatch(trx: Trx, orgId: string, meetingIds: readonly string[]): Promise<{ items: Map<string, SeriesOpenItem[]>; cut: Set<string> }> {
  return readOpenItems(trx, orgId, meetingIds, true);
}

// What the series card shows of a meeting: its open items, the ones whose task the caller cannot read flagged `taskHidden` (no status, a muted line), and whether the list was cut at SERIES_ITEMS_MAX.
export async function seriesCardItemsOf(trx: Trx, orgId: string, meetingId: string): Promise<{ items: SeriesOpenItem[]; cut: boolean }> {
  const read = await seriesCardItemsOfBatch(trx, orgId, [meetingId]);
  const lowered = meetingId.toLowerCase();
  return {
    items: read.items.get(meetingId) ?? read.items.get(lowered) ?? [],
    cut: read.cut.has(meetingId) || read.cut.has(lowered),
  };
}

// What the caller may read of the previous meeting of this meeting's series that is still open (see the header).
export const seriesOpenItems = defineQuery({
  name: 'meetings.series.open_items',
  input: zSeriesOpenItemsInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<SeriesOpenItems> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const current = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['series_id', sql<Date | string>`coalesce(started_at, created_at)`.as('at')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!current) throw notFound();
    const none = (inSeries: boolean) => zSeriesOpenItems.parse({ meetingId: input.meetingId, inSeries, previous: null, items: [] });
    if (current.series_id === null) return none(false);
    const currentAt = parseFiniteDate(current.at, 'Meeting has an invalid timestamp');
    const previous = await previousMeetingOf(ctx.trx, ctx.orgId, current.series_id, currentAt, input.meetingId, now);
    if (!previous) return none(true);
    const previousAt = parseFiniteDate(previous.at, 'Previous meeting has an invalid timestamp');
    const card = await seriesCardItemsOf(ctx.trx, ctx.orgId, previous.id);
    return zSeriesOpenItems.parse({
      meetingId: input.meetingId,
      inSeries: true,
      previous: { meetingId: previous.id, title: previous.title, startedAt: previousAt.toISOString() },
      items: card.items,
      ...(card.cut ? { cut: true } : {}),
    });
  },
});

// The recorder's click: this meeting follows an earlier one they also recorded (both then carry one series id), or, with null, leaves its series (the other meetings keep it).
export const seriesSet = defineCommand({
  name: 'meetings.series.set',
  input: zSeriesSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const todayVn = vnDay(now);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can set its series');
    }
    if (input.previousMeetingId === null) {
      const locked = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) throw notFound();
      if (locked.text_day !== null && locked.text_day !== undefined && dayText(locked.text_day) <= todayVn) throw notFound();
      if (typeof locked.recorder_user_id !== 'string' || locked.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
        throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can set its series');
      }
      await ctx.trx.updateTable('ludy_meetings.meeting').set({ series_id: null }).where('org_id', '=', ctx.orgId).where('id', '=', input.meetingId).execute();
      ctx.audit({ meetingId: input.meetingId, inSeries: false });
      return zSeriesSetResult.parse({ meetingId: input.meetingId, inSeries: false });
    }
    const meetingIdLower = input.meetingId.toLowerCase();
    const previousIdLower = input.previousMeetingId.toLowerCase();
    if (previousIdLower === meetingIdLower) throw new DomainError('SERIES_SELF', 422, 'A meeting cannot follow itself');
    // The earlier meeting must be one the recorder also recorded: the answer for one they cannot read is the same as for one that is not there.
    const earlier = await openMeeting(ctx.trx, ctx.orgId, input.previousMeetingId, now);
    if (earlier.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'You can only follow a meeting you recorded');
    }
    // Lock both meeting rows in deterministic ascending id order inside the transaction so concurrent calls serialize without split-brain or lock-order deadlocks (#10145).
    const sortedIds = [meetingIdLower, previousIdLower].sort();
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select([
        'id',
        'series_id',
        'recorder_user_id',
        sql<string | null>`text_retention_date::text`.as('text_day'),
        sql<Date | string>`coalesce(started_at, created_at)`.as('at'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', sortedIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    const curRow = locked.find((r) => r.id.toLowerCase() === meetingIdLower);
    const prevRow = locked.find((r) => r.id.toLowerCase() === previousIdLower);
    if (!curRow || !prevRow) throw notFound();
    if (
      (curRow.text_day !== null && curRow.text_day !== undefined && dayText(curRow.text_day) <= todayVn) ||
      (prevRow.text_day !== null && prevRow.text_day !== undefined && dayText(prevRow.text_day) <= todayVn)
    ) {
      throw notFound();
    }
    if (typeof curRow.recorder_user_id !== 'string' || curRow.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can set its series');
    }
    if (typeof prevRow.recorder_user_id !== 'string' || prevRow.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'You can only follow a meeting you recorded');
    }
    // It must have started before this one: a series runs forward in time, and the open items of a later meeting are no "previous".
    const prevAt = parseFiniteDate(prevRow.at, 'Previous meeting has an invalid timestamp');
    const curAt = parseFiniteDate(curRow.at, 'Meeting has an invalid timestamp');
    if (prevAt.getTime() >= curAt.getTime()) {
      throw new DomainError('SERIES_ORDER', 422, 'The earlier meeting must have started before this one');
    }
    const mine = curRow.series_id;
    const theirs = prevRow.series_id;
    // Two different series are not merged by one click: the recorder takes this meeting out of its own first.
    if (mine !== null && theirs !== null && mine.toLowerCase() !== theirs.toLowerCase()) {
      throw new DomainError('SERIES_CONFLICT', 409, 'These two meetings already belong to different series');
    }
    const targetId = mine ?? theirs ?? randomUUID();
    for (const row of locked) {
      if (row.series_id !== null && row.series_id.toLowerCase() === targetId.toLowerCase()) continue;
      await ctx.trx.updateTable('ludy_meetings.meeting').set({ series_id: targetId }).where('org_id', '=', ctx.orgId).where('id', '=', row.id).execute();
    }
    ctx.audit({ meetingId: input.meetingId, previousMeetingId: input.previousMeetingId, inSeries: true });
    return zSeriesSetResult.parse({ meetingId: input.meetingId, inSeries: true });
  },
});

// The notification kind of the nudge; members turn it off like any kind (#671). Its detail holds the count only.
export const SERIES_OPEN_ITEMS = 'meetings.series_open_items';

// One nudge the sweep found: a notice for one member, once per series and day of the next meeting (the notice's key, so a replayed job or a second pass writes nothing). The job's ids are
// not trusted: ludy_meetings.series_nudges_due derives the row again for this member, series and start (the event in their own calendar, the previous meeting they read, the open items that are
// theirs now), and a nudge that is no longer due (the event moved, the items done or given to someone else since the sweep) writes nothing.
export const seriesNudge = defineCommand({
  name: 'meetings.series.nudge',
  input: zSeriesNudge,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ sent: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới nhắc việc của chuỗi cuộc họp');
    const startsAtDate = parseFiniteDate(input.startsAt, 'Invalid meeting start time');
    let vnStartDay: string;
    try {
      vnStartDay = vnDay(startsAtDate);
    } catch {
      throw new DomainError('INVALID', 400, 'Meeting start time is out of valid calendar range');
    }
    const startsAt = startsAtDate.toISOString();
    const { rows } = await sql<{ previous_meeting_id: string; open_count: number }>`
      SELECT previous_meeting_id, open_count
      FROM ludy_meetings.series_nudges_due(1::int, ${ctx.orgId}::uuid, ${input.userId}::uuid, ${input.seriesId}::uuid, ${startsAt}::timestamptz)`.execute(ctx.trx);
    const due = rows[0];
    // Nothing due any more (done since the sweep, already told, muted): nothing is written, not even an audit row.
    if (!due) return { sent: 0 };
    const sent = await notifyMembers(ctx, {
      kind: SERIES_OPEN_ITEMS,
      users: [input.userId],
      // The series and the Vietnam day of the start (the same text ludy_meetings.series_nudges_due leaves out): an occurrence moved by minutes is one notice.
      key: `series:${input.seriesId.toLowerCase()}:${vnStartDay}`,
      subject: { type: 'meetings.meeting', id: due.previous_meeting_id },
      detail: { count: String(due.open_count) },
      legalEntityId: await uploaderEntity(ctx, input.userId),
    });
    ctx.audit({ seriesId: input.seriesId, startsAt, count: due.open_count, sent });
    return { sent };
  },
});

export const seriesCommands = [seriesSet, seriesNudge];
export const seriesQueries = [seriesOpenItems];
