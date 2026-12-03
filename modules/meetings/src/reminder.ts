// SPDX-License-Identifier: AGPL-3.0-only
// A reminder for an overdue action item (Meetings #6055, plan docs/plan/meetings-integrations.md): the module's side is one read, `meetings.reminder.overdue_items`: the published items of a meeting
// the caller reads that are still open and past their due day, each with its title and its due day. Nothing is stored and nothing is sent: the screen builds the text from one item's title and due
// day (packages/kernel-contract/src/meeting-reminder.ts), and the person hands it to the customer's reply box in Hộp thư, edits it and presses that box's own Send.
//
// "Open" and "overdue" are the rules of the morning notice and the series' open items, read the same way: an item is open when it has no task or its task is todo, in progress, waiting or in review
// (openItemsOf, in the caller's own context: a task the caller may not read has no visible status and the item stays open); the due day is the task's due day in Vietnam when it has one, else the day the
// item was parsed to; it is overdue when that day is before today in Vietnam. The rows are read under row security (a published item is read by the readers of its meeting), so a caller who does not
// read the meeting gets MEETING_NOT_FOUND and no title. A sensitive read: it returns item text, so it leaves an audit row naming the meeting and never the text.
import { REMINDER_ITEMS_MAX, zMeetingRef, zReminderOverdueItems, type ReminderOverdueItems } from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { vnDay } from './retention.ts';
import { openItemsOf } from './series.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

export const reminderOverdueItems = defineQuery({
  name: 'meetings.reminder.overdue_items',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ReminderOverdueItems> => {
    userOf(ctx.actor);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const today = vnDay(new Date());
    const items = (await openItemsOf(ctx.trx, ctx.orgId, input.meetingId)).flatMap((item) => {
      const dueOn = item.due !== null ? vnDay(new Date(item.due)) : item.whenDate;
      return dueOn !== null && dueOn < today ? [{ itemId: item.id, title: item.title, dueOn }] : [];
    });
    return zReminderOverdueItems.parse({ meetingId: input.meetingId, items: items.slice(0, REMINDER_ITEMS_MAX) });
  },
});

export const reminderQueries = [reminderOverdueItems];
