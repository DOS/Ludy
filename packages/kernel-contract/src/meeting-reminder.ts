// SPDX-License-Identifier: AGPL-3.0-only
// A reminder for an overdue action item (Meetings #6055, plan docs/plan/meetings-integrations.md, "Soạn nhắc việc"): the shapes of the read that lists a published meeting's overdue open items, and the only
// builder of the text that lands in the customer's reply box in Hộp thư. The builder is pure code and nothing is sent from here: the person reads the text in the box, edits it and presses Hộp thư's own
// Send button. The text holds fixed words (from the screen's own translation) and ONE item: its title and its due day. The input type has no field for a transcript, a summary, another item, an owner or
// an attendee, so no caller can pass one.
import { z } from 'zod';
import { CONVERSATION_PROVIDER_RULES, hasNamePlaceholder } from './conversations.ts';
import { zId } from './schemas.ts';

// The most overdue items one meeting lists: more than a person works through in one sitting.
export const REMINDER_ITEMS_MAX = 50;

// An item of a published result that is still open and past its due day: the title as the minutes show it, and the day it was due (the task's due day in Vietnam when it has one, else the day the item was parsed to).
export const zReminderOverdueItem = z.strictObject({ itemId: zId, title: z.string().min(1), dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u) });
export type ReminderOverdueItem = z.infer<typeof zReminderOverdueItem>;

export const zReminderOverdueItems = z.strictObject({ meetingId: zId, items: z.array(zReminderOverdueItem).max(REMINDER_ITEMS_MAX) });
export type ReminderOverdueItems = z.infer<typeof zReminderOverdueItems>;

// The fallback only keeps the type total (the rules table is indexed by provider name); the table has the `zalo_oa` entry, and the meeting-zalo-draft test pins that.
const ZALO_FALLBACK_MAX = 2000;

// What the reply may hold at most: the Zalo rule of the conversation core, the channel the reminder is offered on (the same rule as "Gửi qua Zalo").
export const MEETING_REMINDER_DRAFT_MAX: number = CONVERSATION_PROVIDER_RULES.zalo_oa?.replyMax ?? ZALO_FALLBACK_MAX;

// The fixed words around the item, supplied by the screen's own translation so the reminder speaks the language of the business.
export interface MeetingReminderLabels {
  greeting: string;
  // "Em xin nhắc việc "…" (hạn 31/12/2026)": the title and the due day (already written day/month/year) put in by the builder.
  line: (title: string, due: string) => string;
  closing: string;
}

export interface MeetingReminderInput {
  title: string;
  // "2026-12-31"; anything else is not a day and the reminder is not written.
  dueOn: string;
  labels: MeetingReminderLabels;
  // The channel's limit; the Zalo one when absent.
  max?: number;
}

export interface MeetingReminderDraft {
  text: string;
  // False when the item has no title or no valid due day: the screen leaves the box alone.
  ok: boolean;
  // The length the send command will count, and whether it is within the limit. A text over the limit is never cut: the screen says it does not fit.
  length: number;
  fits: boolean;
}

// One line of someone else's words: control and invisible characters and braces gone (a brace could write the contact-name placeholder that the send command refuses), one line, single spaces. NFC first.
function oneLine(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

// "2026-12-31" as "31/12/2026", or null for anything that is not a day.
function dayText(date: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!m) return null;
  const [, y, mo, d] = m;
  const probe = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  return probe.getUTCFullYear() === Number(y) && probe.getUTCMonth() === Number(mo) - 1 && probe.getUTCDate() === Number(d) ? `${d}/${mo}/${y}` : null;
}

const NONE: MeetingReminderDraft = { text: '', ok: false, length: 0, fits: true };

export function buildMeetingReminderDraft(input: MeetingReminderInput): MeetingReminderDraft {
  const max = input.max ?? MEETING_REMINDER_DRAFT_MAX;
  const title = oneLine(input.title);
  const day = dayText(input.dueOn);
  if (title === '' || day === null) return NONE;
  const greeting = oneLine(input.labels.greeting);
  const line = oneLine(input.labels.line(title, day));
  const closing = oneLine(input.labels.closing);
  if (line === '') return NONE;
  const text = [greeting, line, closing].filter((block) => block !== '').join('\n\n');
  // The send command refuses a reply that still holds the name placeholder; the braces are gone, so this holds, and the check keeps it that way if a label ever changes.
  if (hasNamePlaceholder(text)) return NONE;
  return { text, ok: true, length: text.length, fits: text.length <= max };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The words of the reminder (#6055 step 2): the meetings coworker words the greeting and the closing only. The request holds the language and how late the work is as a coarse bucket, never a count of days,
// a title, a name or any text of the business; the answer is two lines or a fixed state. The checks that keep a figure, a link, an address, a name, a brace or a line break out of the lines are code in
// packages/agent (meeting-reminder-words.ts); here are the shapes, so the screen and the route agree on them. The title and the due day stay the builder's, and with AI off the screen keeps its fixed words.

// How late the item is, as the model is told: a few days, about a week, several weeks.
export const zReminderLate = z.enum(['days', 'week', 'weeks']);
export type ReminderLate = z.infer<typeof zReminderLate>;

export function reminderLateOf(daysOverdue: number): ReminderLate {
  return daysOverdue <= 3 ? 'days' : daysOverdue <= 10 ? 'week' : 'weeks';
}

export const REMINDER_GREETING_MAX = 100;
export const REMINDER_CLOSING_MAX = 200;

const boundedLine = (max: number) => z.string().min(1).refine((value) => Array.from(value).length <= max, { message: `at most ${max} characters` });

export const zReminderWordsAsk = z.strictObject({ late: zReminderLate, language: z.enum(['vi', 'en']) });
export type ReminderWordsAsk = z.infer<typeof zReminderWordsAsk>;

// `used`: the two lines passed the checks. `off`: the deployment has no model. `busy`: the member asked too often. `budget`: a budget or a kill switch stopped the call. `failed`: the call failed or its text
// was refused. Every state but `used` has no words, and the screen keeps its fixed ones.
export const REMINDER_WORDS_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed'] as const;
export const zReminderWording = z.strictObject({
  ai: z.enum(REMINDER_WORDS_AI_STATES),
  // Counted in code points, as the agent's checks and the route count them (zod's max counts UTF-16 units).
  words: z.strictObject({ greeting: boundedLine(REMINDER_GREETING_MAX), closing: boundedLine(REMINDER_CLOSING_MAX) }).nullable(),
})
  // Words come with `used` and only with it: every other state has none, and the screen applies words in no other state.
  .refine((answer) => (answer.ai === 'used') === (answer.words !== null), { message: 'words only with ai used' });
export type ReminderWording = z.infer<typeof zReminderWording>;
