// SPDX-License-Identifier: AGPL-3.0-only
// Vy proposing the update of a deal after a meeting linked to it (#4766, ADR-0048, ADR-0049): once a meeting linked to a deal has published minutes, the recorder may ask their own Vy for the
// deal's next step (what, and the day when the meeting wrote one) and a short note. Nothing is written until the recorder confirms the proposal, edited or not, with the exact text on screen:
//   meetings.deal_update.status   whether the button shows (a deal linked, minutes published, the deal open, Vy allowed now)
//   meetings.deal_update.propose  the one model call (apps/kernel member-vy-ports.ts), the answer checked by code, nothing stored but counts
//   meetings.deal_update.confirm  the recorder's command: re-reads the minutes and the link, checks the texts again, then crm.deal.meeting_update.apply writes the next step as a task, the note
//                                 as the description of that task, and closes the stale-deal reminder
// The model never writes the day: it is the parsed date of the action item the next step is about.
import { z } from 'zod';
import { FOLLOWUP_NOTE_STATES, followupClean, followupNoteProblem, type FollowupTextProblem } from './meeting-followup.ts';
import { ITEM_TITLE_MAX, zMeetingRef } from './meetings.ts';
import { zId } from './schemas.ts';

export const DEAL_UPDATE_STEP_MAX = 160;
export const DEAL_UPDATE_NOTE_MAX = 500;
// The kind of the one line of fixed words the update leaves on the contact's timeline.
export const DEAL_UPDATE_ACTIVITY_KIND = 'crm.deal.meeting_update';

const lengthOf = (text: string): number => Array.from(text).length;

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidGregorianDay(value: string): boolean {
  if (!ISO_DAY_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : (MONTH_DAYS[month - 1] as number);
  return day <= maxDay;
}

const zGregorianDay = z.string().regex(ISO_DAY_RE).refine(isValidGregorianDay, { message: 'Invalid calendar day' });

function isValidMinutesKey(value: string): boolean {
  if (value.trim() === '') return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return false;
  }
  return followupClean(value, true) !== '';
}

/** Why a next step or a note typed or edited by the recorder may not be saved, or null (the text is the cleaned one, one line). The checks the follow-up note has, with the bounds of a deal update. */
export function dealUpdateTextProblem(clean: string, max: number): FollowupTextProblem | null {
  if (typeof clean !== 'string') return 'EMPTY';
  const normalized = followupClean(clean, true);
  if (normalized === '') return 'EMPTY';
  if (typeof max !== 'number' || !Number.isFinite(max)) return 'TOO_LONG';
  const limit = Math.floor(max);
  if (limit <= 0 || lengthOf(normalized) > limit) return 'TOO_LONG';
  return followupNoteProblem(normalized);
}

export const DEAL_UPDATE_STATUS_REASONS = ['off', 'forbidden', 'paused', 'budget', 'not_recorder', 'no_crm', 'no_deal', 'no_minutes', 'deal_closed'] as const;
export const zDealUpdateStatus = z.strictObject({
  meetingId: zId,
  // Whether the card shows at all: a deal is linked, the minutes are published and the deal is open. False: nothing to offer (reason says why).
  available: z.boolean(),
  // Whether Vy may be asked now.
  enabled: z.boolean(),
  reason: z.enum(DEAL_UPDATE_STATUS_REASONS).nullable(),
  deal: z.strictObject({ id: zId, title: z.string(), stage: z.string() }).nullable(),
  // The published minutes as they stand now (a hash), for a recorder who writes the update by hand: confirm refuses it when the minutes changed since.
  minutesKey: z.string().max(80).nullable(),
  // Whether the meeting is open to the whole organization. False (an attendees-only meeting): the task and its description a save makes can be read by every member, so the card asks for a tick first and confirm refuses without it (#6109).
  orgVisible: z.boolean(),
});
export type DealUpdateStatus = z.infer<typeof zDealUpdateStatus>;

export const zDealUpdateAsk = zMeetingRef;
export type DealUpdateAsk = z.infer<typeof zDealUpdateAsk>;

export const zDealUpdateNextStep = z.strictObject({
  text: z.string().max(DEAL_UPDATE_STEP_MAX * 4),
  // A calendar day (YYYY-MM-DD) the meeting itself wrote for the action item, or null.
  dueOn: zGregorianDay.nullable(),
});
export type DealUpdateNextStep = z.infer<typeof zDealUpdateNextStep>;
// The step as Vy proposes it: the same, with the title of the action item the day comes from (null when there is no day), so the card shows which item the date is taken from (#7185). Confirm never takes it back.
export const zDealUpdateProposedStep = zDealUpdateNextStep.extend({ dueItemTitle: z.string().max(ITEM_TITLE_MAX).nullable() });
export type DealUpdateProposedStep = z.infer<typeof zDealUpdateProposedStep>;

export const zDealUpdateAnswer = z.strictObject({
  ai: z.enum(FOLLOWUP_NOTE_STATES),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u).nullable(),
  dealId: zId.nullable(),
  // The minutes the proposal was written from (a hash): confirm refuses it when the minutes changed since.
  minutesKey: z.string().max(80).nullable(),
  nextStep: zDealUpdateProposedStep.nullable(),
  note: z.string().nullable(),
  dropped: z.number().int().min(0).max(100),
});
export type DealUpdateAnswer = z.infer<typeof zDealUpdateAnswer>;

// Confirm input accepts shape-only YYYY-MM-DD on dueOn so meetings.deal_update.confirm can return the localized DEAL_UPDATE_DATE_INVALID error after isValidCalendarDay rejects impossible dates, while still bounding text length.
const zDealUpdateConfirmNextStep = z.strictObject({
  text: z.string().max(DEAL_UPDATE_STEP_MAX * 4),
  dueOn: z.string().regex(ISO_DAY_RE).nullable(),
});

export const zDealUpdateConfirm = zMeetingRef.extend({
  dealId: zId,
  minutesKey: z.string().min(1).max(80).refine(isValidMinutesKey, { message: 'Invalid minutes key' }),
  nextStep: zDealUpdateConfirmNextStep.nullable(),
  note: z.string().max(DEAL_UPDATE_NOTE_MAX * 4).nullable(),
  // The recorder's tick that the next step and the note will be read by the whole organization although the meeting is for attendees only. Needed only then (#6109); the server decides, not the card.
  orgVisibleAck: z.boolean().optional(),
});
export type DealUpdateConfirm = z.infer<typeof zDealUpdateConfirm>;
// The route's input: one idempotency key per confirm click, so a double click or a retry gets the first answer and never a second task.
export const zDealUpdateConfirmCall = zDealUpdateConfirm.extend({ idempotencyKey: zId });

// What the CRM command takes: the recorder's confirmed texts, already cleaned and checked by the meetings command. It has no route of its own.
export const zDealMeetingUpdateApply = z.strictObject({
  dealId: zId,
  meetingId: zId,
  nextStep: zDealUpdateNextStep.nullable(),
  note: z.string().nullable(),
  // The offset-bearing instant the task is due, from the day above (set by the meetings command).
  due: z.iso.datetime({ offset: true }).nullable(),
  // The recorder's tick that the whole organization may read the step and the note, carried from the meetings command; the CRM command checks it against the meeting's audience too (#6109).
  orgVisibleAck: z.boolean(),
});
export type DealMeetingUpdateApply = z.infer<typeof zDealMeetingUpdateApply>;

export const zDealUpdateConfirmed = z.strictObject({
  dealId: zId,
  // The task the update became (the next step, or a task of fixed title that holds the note as its description).
  taskId: zId,
  noteSaved: z.boolean(),
  // How many open stale-deal reminders the update closed.
  remindersClosed: z.number().int().min(0).max(100),
});
export type DealUpdateConfirmed = z.infer<typeof zDealUpdateConfirmed>;
