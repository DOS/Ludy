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
