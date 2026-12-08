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
    const read = await seriesCardItemsOf(ctx.trx, ctx.orgId, input.meetingId);
    const items = read.items.flatMap((item) => {
      if (item.taskHidden === true) return [];
      const dueOn = item.due !== null ? vnDay(new Date(item.due)) : item.whenDate;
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
