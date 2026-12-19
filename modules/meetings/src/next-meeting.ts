// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting, proposed from the published minutes (Meetings #6186; the contract file packages/kernel-contract/src/meeting-next.ts says what and why).
//
// meetings.next.status    the recorder of a meeting: the days a published action item of it gives for a meeting (the item's `whenDate` and its words naming a meeting), the default time and length (this meeting's
//                         own), the title the block would carry and the still-open published items as an agenda. Empty for anyone else, and when nothing qualifies. A read: nothing is stored.
// meetings.next.confirm   the recorder's click. Holds the meeting, re-reads the published items (an item redacted or unpublished since the card was shown no longer gives a day), allows only a day that is still
//                         one of them, and runs the existing kernel.calendar.event.add for the recorder: one `manual` block on their own Ludy calendar. No attendee, no invite, no Google or Outlook write, no
//                         message. A block of this meeting, for this member, with the same start and length that is already there is returned and nothing is added (a double click is one block).
// When no item gave a day (#7679) the status offers up to three free days from the recorder's OWN calendar (their saved working hours and the busy time of a connected calendar that was read; nobody else's is read) as suggestions, and the confirm
// accepts such a day only if it has a free slot of the chosen length and the chosen time is clear of the recorder's busy time. A recorder with no saved working hours, or with no active connected calendar that was read, gets none: the card stays as it was.
// No model is used and no budget: it works with AI off. The agenda is shown and copied by the app, never stored here. The audit row holds ids, the day and the length; no title, no item text.
import { sql } from 'kysely';
import {
  NEXT_MEETING_AGENDA_MAX,
  NEXT_MEETING_FREE_DAYS_AHEAD,
  NEXT_MEETING_TIME_ZONE,
  nextMeetingFreeDays,
  nextMeetingFreeRange,
  nextMeetingCandidates,
  nextMeetingDefaults,
  nextMeetingTitle,
  zNextMeetingConfirm,
  zNextMeetingConfirmed,
  zNextMeetingStatus,
  zNextMeetingStatusInput,
  zonedInstant,
  type NextMeetingFreeDay,
  type NextMeetingItem,
  type NextMeetingStatus,
} from '@ludy/kernel-contract';
import { busyOf, workingHoursOf } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { dayText, vnDay, vnDayStart } from './retention.ts';
import { openItemsOf } from './series.ts';
import { ROLES, lockMeeting, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];

const DAY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const DAY_MS = 86_400_000;
// A meeting holds at most this many published items to read; the minutes of a real meeting hold a few dozen.
const ITEMS_READ_MAX = 300;

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const forbiddenRecorder = () => new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới thêm được cuộc họp tiếp theo vào lịch');

// The non-dismissed published action items of a meeting, whatever the state of their tasks: a meeting that was agreed is agreed even when an accepted item's task is done, while dismissed items are excluded.
async function publishedItemsOf(trx: Trx, orgId: string, meetingId: string): Promise<NextMeetingItem[]> {
  const rows = await trx
    .selectFrom('ludy_meetings.action_item')
    .select(['title', 'when_drafted', sql<string | null>`when_parsed::text`.as('when_parsed')])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .where('status', '<>', 'dismissed')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .limit(ITEMS_READ_MAX)
    .execute();
  return rows.map((r) => ({ title: r.title, when: r.when_drafted ?? '', whenDate: r.when_parsed !== null && DAY.test(r.when_parsed) ? r.when_parsed : null }));
}

async function meetingFacts(trx: Trx, orgId: string, meetingId: string) {
  return trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'title',
      'visibility',
      'language',
      'started_at',
      'length_seconds',
      'recorder_user_id',
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
}

// Serializes concurrent next-meeting confirms for the same recorder across different meetings so two clicks cannot double-book the same free calendar slot.
async function lockNextMeetingConfirm(trx: Trx, orgId: string, userId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.next.confirm:${orgId.toLowerCase()}:${userId.toLowerCase()}`}, 0))`.execute(trx);
}

async function blocksInRange(
  trx: Trx,
  orgId: string,
  meetingId: string,
  userId: string,
  from: Date,
  to: Date,
): Promise<Array<{ id: string; starts_at: Date | string; ends_at: Date | string }>> {
  return trx
    .selectFrom('ludy_meetings.next_meeting_block as b')
    .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.calendar_event_id'))
    .select(['e.id', 'e.starts_at', 'e.ends_at'])
    .where('b.org_id', '=', orgId)
    .where('b.meeting_id', '=', meetingId)
    .where('b.user_id', '=', userId)
    .where('e.user_id', '=', userId)
    .where('e.kind', '=', 'manual')
    .where('e.status', '=', 'active')
    .where('e.starts_at', '>=', from)
    .where('e.starts_at', '<', to)
    .execute();
}

// The active `manual` blocks linked to this meeting and member that start on a Vietnam day: confirm does not add a second block of the same time range.
async function blocksOn(trx: Trx, orgId: string, meetingId: string, userId: string, day: string): Promise<Array<{ id: string; starts_at: Date | string; ends_at: Date | string }>> {
  const from = new Date(vnDayStart(day));
  return blocksInRange(trx, orgId, meetingId, userId, from, new Date(from.getTime() + DAY_MS));
}

// The Vietnam days within `days` that already have an active `manual` block linked to this meeting and member, read in one range query over the min-to-max day span.
async function blocksOnDays(trx: Trx, orgId: string, meetingId: string, userId: string, days: readonly string[]): Promise<Set<string>> {
  const uniqueDays = [...new Set(days)].sort();
  const minDay = uniqueDays[0];
  const maxDay = uniqueDays[uniqueDays.length - 1];
  if (minDay === undefined || maxDay === undefined) return new Set();
  const from = new Date(vnDayStart(minDay));
  const to = new Date(new Date(vnDayStart(maxDay)).getTime() + DAY_MS);
  const rows = await blocksInRange(trx, orgId, meetingId, userId, from, to);
  const wanted = new Set(uniqueDays);
  const added = new Set<string>();
  for (const row of rows) {
    const day = vnDay(new Date(row.starts_at));
    if (wanted.has(day)) added.add(day);
  }
  return added;
}

// The recorder's own free days for a meeting of `lengthMinutes` (never another member's calendar: `userId` is the caller). A day is called free only from real data (Meetings PO, #7683): the recorder saved
// working hours AND has a connected calendar that is active and whose busy times were read (a sync finished). With the default hours, or no busy data, a "free" day would be a guess, so nothing is offered.
async function freeDaysOf(trx: Trx, orgId: string, userId: string, now: Date, lengthMinutes: number, preferredStartMinute: number, max?: number): Promise<NextMeetingFreeDay[]> {
  const reader = { trx, orgId };
  const { hours, saved } = await workingHoursOf(reader, userId);
  if (!saved) return [];
  const connected = await trx
    .selectFrom('ludy_kernel.calendar_connection')
    .select('id')
    .where('org_id', '=', orgId)
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .where('last_synced_at', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  if (!connected) return [];
  const { from, to } = nextMeetingFreeRange(now.getTime());
  const busy = await busyOf(reader, userId, new Date(from), new Date(to));
  return nextMeetingFreeDays({ hours, busy, now: now.getTime(), lengthMinutes, preferredStartMinute }, max);
}

const isRealDay = (day: string): boolean => {
  const at = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day;
};

export const nextMeetingStatus = defineQuery({
  name: 'meetings.next.status',
  input: zNextMeetingStatusInput,
  access: ROLES,
  // It returns the titles of published items (the meeting's text), so a read leaves an audit row, as meetings.series.open_items does.
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NextMeetingStatus> => {
    const userId = userOf(ctx.actor);
    const now = new Date();
    const today = vnDay(now);
    const meeting = await meetingFacts(ctx.trx, ctx.orgId, input.meetingId);
    if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= today)) throw notFound();
    const title = nextMeetingTitle({ visibility: meeting.visibility, language: meeting.language, title: meeting.title });
    const defaults = nextMeetingDefaults(meeting.started_at === null ? null : new Date(meeting.started_at), meeting.length_seconds);
    const empty = zNextMeetingStatus.parse({ meetingId: input.meetingId, candidates: [], suggestions: [], ...defaults, title, agenda: [] });
    // Only the recorder is offered it (slice 1): a reader of the meeting reads the minutes but does not plan the recorder's calendar.
    if (meeting.recorder_user_id !== userId) return empty;
    const items = await publishedItemsOf(ctx.trx, ctx.orgId, input.meetingId);
    const candidates = nextMeetingCandidates(items, today);
    // No item gave a day: the recorder's own free days, offered only once the minutes are published (the confirm refuses a meeting with none).
    const freeDays =
      candidates.length === 0 && items.length > 0
        ? await freeDaysOf(ctx.trx, ctx.orgId, userId, now, defaults.lengthMinutes, defaults.startMinute)
        : [];
    if (candidates.length === 0 && freeDays.length === 0) return empty;
    const addedDays = await blocksOnDays(
      ctx.trx,
      ctx.orgId,
      input.meetingId,
      userId,
      candidates.length > 0 ? candidates.map((c) => c.day) : freeDays.map((f) => f.day),
    );
    const withFlags = candidates.map((c) => ({ ...c, added: addedDays.has(c.day) }));
    const suggestions = freeDays.map((f) => ({ ...f, added: addedDays.has(f.day) }));
    // The agenda: the published items still open, as the previous meeting of a series is read for the next one (a done or cancelled task is not listed).
    const agenda = (await openItemsOf(ctx.trx, ctx.orgId, input.meetingId)).slice(0, NEXT_MEETING_AGENDA_MAX).map((i) => i.title);
    return zNextMeetingStatus.parse({ meetingId: input.meetingId, candidates: withFlags, suggestions, ...defaults, title, agenda });
  },
});

export const nextMeetingConfirm = defineCommand({
  name: 'meetings.next.confirm',
  input: zNextMeetingConfirm,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const today = vnDay(ctx.now);
    const pre = await meetingFacts(ctx.trx, ctx.orgId, input.meetingId);
    if (!pre || (pre.text_day !== null && dayText(pre.text_day) <= today)) throw notFound();
    if (pre.recorder_user_id !== userId) throw forbiddenRecorder();
    // The meeting is held while its items are read, so a redaction, deletion, retention expiry or unpublish cannot land between the check and the block.
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const meeting = await meetingFacts(ctx.trx, ctx.orgId, input.meetingId);
    if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= today)) throw notFound();
    if (meeting.recorder_user_id !== userId) throw forbiddenRecorder();
    await lockNextMeetingConfirm(ctx.trx, ctx.orgId, userId);
    const items = await publishedItemsOf(ctx.trx, ctx.orgId, input.meetingId);
    if (items.length === 0) throw new DomainError('NEXT_MEETING_NO_MINUTES', 409, 'Chia sẻ biên bản của cuộc họp trước khi thêm cuộc họp tiếp theo vào lịch');
    // The day is one a published item of the meeting gives for a meeting, never one typed or made up: the minutes are the only source of a date.
    // Only when no item gives one (the card then offered the recorder's own free days) may the day be one of those instead (#7679).
    const candidates = nextMeetingCandidates(items, today);
    const fromMinutes = candidates.some((c) => c.day === input.day);
    const range = nextMeetingFreeRange(ctx.now.getTime());
    if (!fromMinutes && (candidates.length > 0 || !isRealDay(input.day) || input.day <= today || input.day >= vnDay(new Date(range.to)))) {
      throw new DomainError('NEXT_MEETING_DATE_INVALID', 422, 'Ngày này không có trong biên bản của cuộc họp');
    }
    const title = nextMeetingTitle({ visibility: meeting.visibility, language: meeting.language, title: meeting.title });
    const startsAt = new Date(zonedInstant(NEXT_MEETING_TIME_ZONE, input.day, input.startMinute));
    const endsAt = new Date(startsAt.getTime() + input.lengthMinutes * 60_000);
    if (startsAt.getTime() <= ctx.now.getTime()) throw new DomainError('NEXT_MEETING_PAST', 422, 'Giờ này đã qua, hãy chọn giờ khác');
    const existing = (await blocksOn(ctx.trx, ctx.orgId, input.meetingId, userId, input.day)).find(
      (b) => new Date(b.starts_at).getTime() === startsAt.getTime() && new Date(b.ends_at).getTime() === endsAt.getTime(),
    );
    if (!existing && !fromMinutes) {
      // A free day of the recorder's own calendar: it has a free slot of this length, the chosen time is clear of busy time, and it falls within saved working hours (a repeat click finds its own block above and is not checked again).
      const free = await freeDaysOf(ctx.trx, ctx.orgId, userId, ctx.now, input.lengthMinutes, input.startMinute, NEXT_MEETING_FREE_DAYS_AHEAD);
      const slot = free.find((f) => f.day === input.day);
      if (!slot) throw new DomainError('NEXT_MEETING_DATE_INVALID', 422, 'Ngày này không còn trống trong lịch của bạn');
      if ((await busyOf({ trx: ctx.trx, orgId: ctx.orgId }, userId, startsAt, endsAt)).length > 0) {
        throw new DomainError('NEXT_MEETING_SLOT_BUSY', 409, 'Giờ này đã có việc trong lịch của bạn, hãy chọn giờ khác');
      }
      if (slot.startMinute !== input.startMinute) {
        throw new DomainError('NEXT_MEETING_DATE_INVALID', 422, 'Giờ này nằm ngoài giờ làm việc đã lưu của bạn');
      }
    }
    const source = fromMinutes ? {} : { daySource: 'calendar' };
    if (existing) {
      ctx.audit({ meetingId: input.meetingId, day: input.day, lengthMinutes: input.lengthMinutes, eventId: existing.id, alreadyAdded: true, ...source });
      return zNextMeetingConfirmed.parse({ eventId: existing.id, day: input.day, startsAt: startsAt.toISOString(), endsAt: new Date(existing.ends_at).toISOString(), alreadyAdded: true });
    }
    const added = await ctx.run<{ id: string; startsAt: string; endsAt: string }>('kernel.calendar.event.add', {
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      timeZone: NEXT_MEETING_TIME_ZONE,
      title,
      kind: 'manual',
    });
    const language = meeting.language === 'en' ? 'en' : 'vi';
    await ctx.trx
      .insertInto('ludy_meetings.next_meeting_block')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, calendar_event_id: added.id, user_id: userId, language })
      .execute();
    ctx.audit({ meetingId: input.meetingId, day: input.day, lengthMinutes: input.lengthMinutes, eventId: added.id, alreadyAdded: false, ...source });
    return zNextMeetingConfirmed.parse({ eventId: added.id, day: input.day, startsAt: added.startsAt, endsAt: added.endsAt, alreadyAdded: false });
  },
});

export const nextMeetingCommands = [nextMeetingConfirm];
export const nextMeetingQueries = [nextMeetingStatus];
