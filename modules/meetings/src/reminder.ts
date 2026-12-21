// SPDX-License-Identifier: AGPL-3.0-only
// A reminder for an overdue action item (Meetings #6055, plan docs/plan/meetings-integrations.md): the module's side is one read, `meetings.reminder.overdue_items`: the published items of a meeting
// the caller reads that are still open and past their due day, each with its title and its due day. Nothing is stored and nothing is sent: the screen builds the text from one item's title and due
// day (packages/kernel-contract/src/meeting-reminder.ts), and the person hands it to the customer's reply box in Hộp thư, edits it and presses that box's own Send.
//
// "Open" and "overdue" are the rules of the morning notice and the series' open items, read the same way: an item is open when it has no task or its task is todo, in progress, waiting or in review
// (the series card's read, in the caller's own context); the due day is the task's due day in Vietnam when it has one, else the day the
// item was parsed to; it is overdue when that day is before today in Vietnam. An item whose task the caller cannot read (a private project they are not part of) has no status the caller can see and the task
// may be done, so no reminder is offered for it: the reminder ends in a message to a customer, and a chase for finished work is worse than a missed one (#7503; the counts of the digest and the weekly notice
// keep counting such an item as open, #7458). The rows are read under row security (a published item is read by the readers of its meeting), so a caller who does not
// read the meeting gets MEETING_NOT_FOUND and no title. A sensitive read: it returns item text, so it leaves an audit row naming the meeting and never the text.
import { REMINDER_ITEMS_MAX, zAskEmpty, zMeetingRef, zReminderOverdueItems, type AskStatus, type ReminderOverdueItems } from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { vnDay } from './retention.ts';
import { seriesCardItemsOf } from './series.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay stays within 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

function parseDueDay(value: string | null): string | null {
  if (value === null) return null;
  const parsed = new Date(value);
  const ms = parsed.getTime();
  if (!Number.isFinite(ms) || ms < MIN_VALID_DATE_MS || ms > MAX_VALID_DATE_MS) return null;
  return vnDay(parsed);
}

function validCalendarDay(value: string | null): string | null {
  if (value === null) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1) return null;
  const parsedMs = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsedMs)) return null;
  const probe = new Date(parsedMs);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return value;
}

/** Resolves an overdue reminder's Vietnam due day from a task due timestamp, falling back to `whenDate` (or null) when malformed or out of range. */
export function resolveReminderDueDay(due: string | null, whenDate: string | null): string | null {
  return parseDueDay(due) ?? validCalendarDay(whenDate);
}

export const reminderOverdueItems = defineQuery({
  name: 'meetings.reminder.overdue_items',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ReminderOverdueItems> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const today = vnDay(now);
    const read = await seriesCardItemsOf(ctx.trx, ctx.orgId, input.meetingId);
    const items = read.items.flatMap((item) => {
      if (item.taskHidden === true) return [];
      const dueOn = resolveReminderDueDay(item.due, item.whenDate);
      return dueOn !== null && dueOn < today ? [{ itemId: item.id, title: item.title, dueOn }] : [];
    });
    return zReminderOverdueItems.parse({ meetingId: input.meetingId, items: items.slice(0, REMINDER_ITEMS_MAX) });
  },
});

// Who may ask the coworker to word the reminder (#6055 step 2, #7502): the roles that may use the read of the overdue items (owner, admin, member), a user and not the system, and whether Vy may be used now by
// this member: the deployment's switch, vy.use, a kill switch and the budget (the same `vyReason` as every other Vy box of Meetings, so a member whose vy.use was taken away cannot spend the org's budget
// here either). It reads no meeting and answers `reason` (null when Vy may be used): the route calls it first, so a viewer, an agent or a member Vy may not serve is refused or answered before a ticket of
// the budget is taken or the model is asked. The request holds no text of any meeting, so there is nothing to read access to; the cost is bounded by the member's own ticket of the budget. The wording
// itself runs on the API side (apps/kernel meeting-reminder-ai.ts).
export const reminderWordsAccess = defineQuery({
  name: 'meetings.reminder.words_access',
  input: zAskEmpty,
  access: ROLES,
  handler: async (ctx): Promise<{ ok: true; reason: AskStatus['reason'] }> => {
    userOf(ctx.actor);
    return { ok: true, reason: await vyReason(ctx) };
  },
});

export const reminderQueries = [reminderOverdueItems, reminderWordsAccess];
