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
export const zReminderOverdueItem = z.strictObject({
  itemId: zId,
  title: z.string().min(1),
  dueOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/u)
    .refine((value) => dayText(value) !== null, { message: 'invalid calendar date' }),
});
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

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isControlCodePoint(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

// Hermes-safe code-point classifier (no \p{...} regexes): strips lone UTF-16 surrogates, Unicode Tags (U+E0000..U+E007F),
// U+FFFD, invisible fillers (CGJ, Hangul fillers, Mongolian vowel separator, Braille blank, interlinear annotations),
// and all Unicode Format (Cf) code points (BiDi controls, zero-width chars, soft hyphen, BOM, script format controls).
function isStrippedCodePoint(code: number): boolean {
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (code === 0xfffd) return true;
  if (
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x180e ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return (
    code === 0x00ad ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

// One line of someone else's words: strip invisible/format/surrogate/tag chars first so decomposed Vietnamese diacritics
// compose cleanly into NFC, replace C0/C1 controls and braces {/} with a space, then NFC, collapse whitespace and trim.
function oneLine(text: unknown): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (isStrippedCodePoint(code)) continue;
    if (isControlCodePoint(code) || code === 0x7b || code === 0x7d) {
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

// "2026-12-31" as "31/12/2026", or null for anything that is not a real Gregorian calendar day (year >= 100).
function dayText(date: unknown): string | null {
  if (typeof date !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!m) return null;
  const [, y, mo, d] = m;
  if (!y || !mo || !d) return null;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day ? `${d}/${mo}/${y}` : null;
}

function resolveMax(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : fallback;
}

function emptyDraft(): MeetingReminderDraft {
  return { text: '', ok: false, length: 0, fits: true };
}

function invokeLabel(call: () => unknown): string | null {
  try {
    const out = call();
    return typeof out === 'string' ? oneLine(out) : null;
  } catch {
    return null;
  }
}

export function buildMeetingReminderDraft(input: MeetingReminderInput): MeetingReminderDraft {
  if (!isObject(input) || !isObject(input.labels)) return emptyDraft();
  const { labels } = input;
  const max = resolveMax(input.max, MEETING_REMINDER_DRAFT_MAX);
  const title = oneLine(input.title);
  const day = dayText(input.dueOn);
  if (title === '' || day === null) return emptyDraft();
  const greeting = oneLine(labels.greeting);
  const line = invokeLabel(() => (typeof labels.line === 'function' ? labels.line(title, day) : null));
  const closing = oneLine(labels.closing);
  if (line === null || line === '') return emptyDraft();
  const text = [greeting, line, closing].filter((block) => block !== '').join('\n\n');
  // The send command refuses a reply that still holds the name placeholder; the braces are gone, so this holds, and the check keeps it that way if a label ever changes.
  if (hasNamePlaceholder(text)) return emptyDraft();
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
  if (typeof daysOverdue !== 'number' || !Number.isFinite(daysOverdue) || daysOverdue <= 3) return 'days';
  return daysOverdue <= 10 ? 'week' : 'weeks';
}

export const REMINDER_GREETING_MAX = 100;
export const REMINDER_CLOSING_MAX = 200;

const boundedLine = (max: number) =>
  z
    .string()
    .min(1)
    .refine((value) => value.length <= max * 2 && Array.from(value).length <= max, { message: `at most ${max} characters`, abort: true })
    .refine((value) => oneLine(value) !== '', { message: 'must contain visible text' });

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
