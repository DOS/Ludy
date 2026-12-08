// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting, proposed from the published minutes (Meetings #6186; the contract file packages/kernel-contract/src/meeting-next.ts says what and why).
//
// meetings.next.status    the recorder of a meeting: the days a published action item of it gives for a meeting (the item's `whenDate` and its words naming a meeting), the default time and length (this meeting's
//                         own), the title the block would carry and the still-open published items as an agenda. Empty for anyone else, and when nothing qualifies. A read: nothing is stored.
// meetings.next.confirm   the recorder's click. Holds the meeting, re-reads the published items (an item redacted or unpublished since the card was shown no longer gives a day), allows only a day that is still
//                         one of them, and runs the existing kernel.calendar.event.add for the recorder: one `manual` block on their own Ludy calendar. No attendee, no invite, no Google or Outlook write, no
//                         message. A block of this meeting, for this member, with the same start and length that is already there is returned and nothing is added (a double click is one block).
// No model is used and no budget: it works with AI off. The agenda is shown and copied by the app, never stored here. The audit row holds ids, the day and the length; no title, no item text.
import { sql } from 'kysely';
import {
  NEXT_MEETING_AGENDA_MAX,
  NEXT_MEETING_TIME_ZONE,
  nextMeetingCandidates,
  nextMeetingDefaults,
  nextMeetingTitle,
  zNextMeetingConfirm,
  zNextMeetingConfirmed,
  zNextMeetingStatus,
  zNextMeetingStatusInput,
  zonedInstant,
  type NextMeetingItem,
  type NextMeetingStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vnDay, vnDayStart } from './retention.ts';
import { openItemsOf } from './series.ts';
import { ROLES, lockMeeting, openMeeting, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];

const DAY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const DAY_MS = 86_400_000;
// A meeting holds at most this many published items to read; the minutes of a real meeting hold a few dozen.
const ITEMS_READ_MAX = 300;

// The published action items of a meeting, whatever the state of their tasks: a meeting that was agreed is agreed even when the task of the item is done. The caller is the recorder, who reads all of them.
async function publishedItemsOf(trx: Trx, orgId: string, meetingId: string): Promise<NextMeetingItem[]> {
  const rows = await trx
    .selectFrom('ludy_meetings.action_item')
    .select(['title', 'when_drafted', sql<string | null>`when_parsed::text`.as('when_parsed')])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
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
    .select(['title', 'visibility', 'language', 'started_at', 'length_seconds', 'recorder_user_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirstOrThrow();
}

// The active `manual` blocks linked to this meeting and member that start on a Vietnam day: the proposal says a day is already on the calendar for this meeting, and confirm does not add a second block of the same time range.
async function blocksOn(trx: Trx, orgId: string, meetingId: string, userId: string, day: string): Promise<Array<{ id: string; starts_at: Date | string; ends_at: Date | string }>> {
  const from = new Date(vnDayStart(day));
  return trx
    .selectFrom('ludy_meetings.next_meeting_block as b')
    .innerJoin('ludy_kernel.calendar_event as e', (join) => join.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.calendar_event_id'))
    .select(['e.id', 'e.starts_at', 'e.ends_at'])
    .where('b.org_id', '=', orgId)
    .where('b.meeting_id', '=', meetingId)
    .where('b.user_id', '=', userId)
    .where('e.kind', '=', 'manual')
    .where('e.status', '=', 'active')
    .where('e.starts_at', '>=', from)
    .where('e.starts_at', '<', new Date(from.getTime() + DAY_MS))
    .execute();
}

export const nextMeetingStatus = defineQuery({
  name: 'meetings.next.status',
  input: zNextMeetingStatusInput,
  access: ROLES,
  // It returns the titles of published items (the meeting's text), so a read leaves an audit row, as meetings.series.open_items does.
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NextMeetingStatus> => {
    const userId = userOf(ctx.actor);
    const open = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const meeting = await meetingFacts(ctx.trx, ctx.orgId, input.meetingId);
    const title = nextMeetingTitle({ visibility: meeting.visibility, language: meeting.language, title: meeting.title });
    const defaults = nextMeetingDefaults(meeting.started_at === null ? null : new Date(meeting.started_at), meeting.length_seconds);
    const empty = zNextMeetingStatus.parse({ meetingId: input.meetingId, candidates: [], ...defaults, title, agenda: [] });
    // Only the recorder is offered it (slice 1): a reader of the meeting reads the minutes but does not plan the recorder's calendar.
    if (open.recorder_user_id !== userId) return empty;
    const candidates = nextMeetingCandidates(await publishedItemsOf(ctx.trx, ctx.orgId, input.meetingId), vnDay(new Date()));
    if (candidates.length === 0) return empty;
    const withFlags = [];
    for (const c of candidates) withFlags.push({ ...c, added: (await blocksOn(ctx.trx, ctx.orgId, input.meetingId, userId, c.day)).length > 0 });
    // The agenda: the published items still open, as the previous meeting of a series is read for the next one (a done or cancelled task is not listed).
    const agenda = (await openItemsOf(ctx.trx, ctx.orgId, input.meetingId)).slice(0, NEXT_MEETING_AGENDA_MAX).map((i) => i.title);
    return zNextMeetingStatus.parse({ meetingId: input.meetingId, candidates: withFlags, ...defaults, title, agenda });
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
    const open = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (open.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới thêm được cuộc họp tiếp theo vào lịch');
    // The meeting is held while its items are read, so a redaction or an unpublish cannot land between the check and the block.
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const items = await publishedItemsOf(ctx.trx, ctx.orgId, input.meetingId);
    if (items.length === 0) throw new DomainError('NEXT_MEETING_NO_MINUTES', 409, 'Chia sẻ biên bản của cuộc họp trước khi thêm cuộc họp tiếp theo vào lịch');
    // The day is one a published item of the meeting gives for a meeting, never one typed or made up: the minutes are the only source of a date.
    const candidates = nextMeetingCandidates(items, vnDay(ctx.now));
    if (!candidates.some((c) => c.day === input.day)) throw new DomainError('NEXT_MEETING_DATE_INVALID', 422, 'Ngày này không có trong biên bản của cuộc họp');
    const meeting = await meetingFacts(ctx.trx, ctx.orgId, input.meetingId);
    const title = nextMeetingTitle({ visibility: meeting.visibility, language: meeting.language, title: meeting.title });
    const startsAt = new Date(zonedInstant(NEXT_MEETING_TIME_ZONE, input.day, input.startMinute));
    const endsAt = new Date(startsAt.getTime() + input.lengthMinutes * 60_000);
    if (startsAt.getTime() <= ctx.now.getTime()) throw new DomainError('NEXT_MEETING_PAST', 422, 'Giờ này đã qua, hãy chọn giờ khác');
    const existing = (await blocksOn(ctx.trx, ctx.orgId, input.meetingId, userId, input.day)).find(
      (b) => new Date(b.starts_at).getTime() === startsAt.getTime() && new Date(b.ends_at).getTime() === endsAt.getTime(),
    );
    if (existing) {
      ctx.audit({ meetingId: input.meetingId, day: input.day, lengthMinutes: input.lengthMinutes, eventId: existing.id, alreadyAdded: true });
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
    ctx.audit({ meetingId: input.meetingId, day: input.day, lengthMinutes: input.lengthMinutes, eventId: added.id, alreadyAdded: false });
    return zNextMeetingConfirmed.parse({ eventId: added.id, day: input.day, startsAt: added.startsAt, endsAt: added.endsAt, alreadyAdded: false });
  },
});

export const nextMeetingCommands = [nextMeetingConfirm];
export const nextMeetingQueries = [nextMeetingStatus];
