// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting, proposed from the published minutes (Meetings #6186). A team agrees "họp lại thứ Ba tuần sau" in the room and forgets it: the minutes already hold the day, as the `whenDate` of an
// action item whose words name a meeting. The recorder sees it as a card and, on their click, one block is added to their OWN Ludy calendar (the existing kernel.calendar.event.add).
//
//   meetings.next.status    the recorder of a meeting with published minutes: the days worth proposing, the default time and length, the agenda (the still-open published items) and the title the block would carry.
//   meetings.next.confirm   the recorder's click: re-reads the minutes under the meeting lock, allows only a day an item of the minutes carries, and adds the block. A repeat adds nothing.
//
// WHEN NO ITEM GAVE A DAY (#7679) the card offers up to NEXT_MEETING_FREE_DAYS_MAX free days from the recorder's OWN calendar (their working hours, public holidays skipped, their busy time), each marked as a suggestion
// by the app. It is the same pure free-slot function the booking pages use (calendar.ts `freeSlots`); no model, no other member's calendar, nothing written before the click.
//
// THE DAY COMES FROM `whenDate` ONLY: the date the meeting's own parser read from an item's words and the recorder saw and published. A meeting word in a title or in the "when" words only chooses WHICH of the
// items with such a day is about a meeting; it never makes a day. No model is used, so the card works with AI off, and nothing is written before the click.
import { z } from 'zod';
import { freeSlots, zonedDate, zonedInstant, type Interval, type WorkingHours } from './calendar.ts';
import { foldVietnameseText, foldedTextHasWord } from './hr-self-coworker.ts';
import { zMeetingRef } from './meetings.ts';
import { zId } from './schemas.ts';

// How far ahead a proposed day may be, in days from today (Vietnam).
export const NEXT_MEETING_DAYS_MAX = 180;
export const NEXT_MEETING_CANDIDATES_MAX = 5;
export const NEXT_MEETING_AGENDA_MAX = 8;
export const NEXT_MEETING_LENGTH_MIN = 15;
export const NEXT_MEETING_LENGTH_MAX = 240;
export const NEXT_MEETING_STEP = 5;
export const NEXT_MEETING_TIME_ZONE = 'Asia/Ho_Chi_Minh';
// Free days from the recorder's own calendar (#7679): at most this many are offered, looked for from tomorrow up to this many days ahead (Vietnam days).
export const NEXT_MEETING_FREE_DAYS_MAX = 3;
export const NEXT_MEETING_FREE_DAYS_AHEAD = 14;
// The title when the meeting is not readable by the whole organization: the meeting's own title stays out of a calendar block (the block is the member's own, but its title is a row of the org's tenant table).
export const NEXT_MEETING_TITLE_FIXED = { vi: 'Họp tiếp', en: 'Next meeting' } as const;
const TITLE_PREFIX = { vi: 'Họp tiếp: ', en: 'Next meeting: ' } as const;
const TITLE_MAX = 200;

// How an item's words are read for a meeting. Vietnamese "họp" (to meet), "hợp" (to suit: "phù hợp", "hợp đồng", "hợp lý", "hợp quy") and "hộp" (a box) all fold to "hop", so the folded text alone cannot tell them apart:
// - the word "họp" with its dot below (the one letter that "hợp" and "hộp" do not have) names a meeting by itself, in any case and any normalization;
// - a text typed with no accents at all ("hop lai voi khach") is read by the folded phrases of HOP_PHRASES, except where "phu hop" (phù hợp) is in it;
// - "giao ban" (the weekly meeting) is read on the letters as written: "giao bản" (a drawing), "giao bàn" (a table) and "giao bán" (to sell) fold to the same letters, so a text with those accents is not a meeting, while "giao ban" with
//   no accent on "ban", and a text typed with no accents at all, is (#7564);
// - the other phrases do not collide and are read folded; whole words only, every run of spaces, hyphens and other marks counts as one space ("stand-up", a non-breaking space).
// English "review", "sync", "check in" and "catch up" are not listed because they are as often a task as a meeting; "gặp" is listed only in the phrases that mean meeting someone ("gặp khó khăn", "gặp lỗi" are not meetings);
// a bare "hẹn" is not listed ("hẹn trả lời khách" is a promise to reply). An item about the paperwork of a meeting (the minutes, notes, documents, preparing it) is not the meeting: its due day is not the meeting's.
const HOP_PHRASES: readonly string[] = ['cuoc hop', 'buoi hop', 'hop lai', 'hop tiep', 'hop voi', 'hop giao ban', 'hop tuan', 'hop thang', 'hop team', 'hop nhom', 'hop khach', 'hop vao'];
const OTHER_PHRASES: readonly string[] = ['hen gap', 'hen hop', 'gap lai', 'gap mat', 'gap khach', 'gap doi tac', 'gap nha cung cap', 'meeting', 'stand up', 'standup', 'call with'];
const PAPERWORK: readonly string[] = ['bien ban', 'minutes', 'notes', 'tai lieu', 'chuan bi', 'prepare'];
// "họp" with the dot below, as a whole word, in the text as written (NFC, lower case).
const HOP_DOT_BELOW = new RegExp(`(?:^|[^\\p{L}\\p{N}])h${String.fromCodePoint(0x1ecd)}p(?:[^\\p{L}\\p{N}]|$)`, 'u');
// "giao ban" as whole words in the text as written: the letters of "ban" carry no accent, so "bản", "bàn" and "bán" (letters of their own) are not it. A combining mark counts as part of a word, like a letter:
// a tone mark that cannot be composed with its letter ("n" and a hook above) stays a separate mark after NFC, and it must not end "ban" as a space would (#7585).
const GIAO_BAN = /(?:^|[^\p{L}\p{N}\p{M}])giao[^\p{L}\p{N}\p{M}]+ban(?:[^\p{L}\p{N}\p{M}]|$)/u;

/** Whether the words of an item (its title or its "when" words) name a meeting. See the notes above for what is and is not read as one. */
export function nextMeetingWordIn(text: string): boolean {
  const raw = text.normalize('NFC').toLowerCase();
  // Folded as search folds, then every run of marks and spaces is one space.
  const folded = foldVietnameseText(text).replace(/[^a-z0-9]+/gu, ' ').trim();
  if (folded === '') return false;
  if (PAPERWORK.some((word) => foldedTextHasWord(folded, word))) return false;
  if (HOP_DOT_BELOW.test(raw)) return true;
  if (GIAO_BAN.test(raw)) return true;
  // A text with no accent at all, typed so: the folded phrases of "hop", unless it says "phù hợp".
  const unaccented = raw.replace(/[^a-z0-9]+/gu, ' ').trim() === folded;
  if (unaccented && !foldedTextHasWord(folded, 'phu hop') && HOP_PHRASES.some((phrase) => foldedTextHasWord(folded, phrase))) return true;
  return OTHER_PHRASES.some((phrase) => foldedTextHasWord(folded, phrase));
}

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const DAY_MS = 86_400_000;

export interface NextMeetingItem {
  title: string;
  when: string;
  // The calendar day the meeting's parser read from the item's words and the recorder published, or null.
  whenDate: string | null;
}
export interface NextMeetingCandidate {
  day: string;
  // The title of the first item of that day that names a meeting (shown to the recorder; never put on the calendar).
  itemTitle: string;
}

/** The days worth proposing: each is the `whenDate` of a published item whose words name a meeting, from `today` up to NEXT_MEETING_DAYS_MAX days ahead, earliest first, one per day, at most NEXT_MEETING_CANDIDATES_MAX. `today` is a Vietnam calendar day. */
export function nextMeetingCandidates(items: readonly NextMeetingItem[], today: string): NextMeetingCandidate[] {
  if (!DAY_RE.test(today)) return [];
  const from = Date.parse(`${today}T00:00:00Z`);
  const byDay = new Map<string, string>();
  for (const item of items) {
    const day = item.whenDate;
    if (day === null || !DAY_RE.test(day)) continue;
    const at = Date.parse(`${day}T00:00:00Z`);
    // A day that is not on the calendar (2026-02-31 reads as 2026-03-03) is not a day.
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== day || at < from || at - from > NEXT_MEETING_DAYS_MAX * DAY_MS) continue;
    if (!nextMeetingWordIn(item.title) && !nextMeetingWordIn(item.when)) continue;
    if (!byDay.has(day)) byDay.set(day, item.title);
  }
  return [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, NEXT_MEETING_CANDIDATES_MAX)
    .map(([day, itemTitle]) => ({ day, itemTitle }));
}

export interface NextMeetingFreeDay {
  // A Vietnam calendar day and the start (minutes after midnight in Vietnam, a multiple of 5) of the free slot nearest the preferred start.
  day: string;
  startMinute: number;
}

/** The range of instants a free day is looked for in: from the start of tomorrow (Vietnam) for NEXT_MEETING_FREE_DAYS_AHEAD days. The caller reads the recorder's busy time over it. */
export function nextMeetingFreeRange(now: number): { from: number; to: number } {
  const tomorrow = new Date(Date.parse(`${zonedDate(NEXT_MEETING_TIME_ZONE, now)}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  const from = zonedInstant(NEXT_MEETING_TIME_ZONE, tomorrow, 0);
  return { from, to: from + NEXT_MEETING_FREE_DAYS_AHEAD * DAY_MS };
}

/**
 * The days a recorder is free for a meeting of `lengthMinutes`, from their own working hours and busy time: the free slots of `freeSlots` (the booking pages' function, public holidays skipped, no buffers, no notice
 * rule), one per Vietnam day, the slot whose start is nearest `preferredStartMinute` (the earlier one on a tie), earliest day first, at most `max` days. A slot that does not start on the 5-minute step the confirm
 * command takes is not offered. Pure: the caller reads the hours and the busy time (the recorder's own, nobody else's).
 */
export function nextMeetingFreeDays(
  input: { hours: WorkingHours; busy: readonly Interval[]; now: number; lengthMinutes: number; preferredStartMinute: number },
  max: number = NEXT_MEETING_FREE_DAYS_MAX,
): NextMeetingFreeDay[] {
  const { from, to } = nextMeetingFreeRange(input.now);
  const slots = freeSlots({
    hours: input.hours,
    busy: input.busy,
    skipVietnamHolidays: true,
    rules: { durationMin: input.lengthMinutes, bufferBeforeMin: 0, bufferAfterMin: 0, minNoticeMin: 0, horizonDays: NEXT_MEETING_FREE_DAYS_AHEAD + 2, dailyLimit: null, stepMin: NEXT_MEETING_STEP },
    from,
    to,
    now: input.now,
  });
  const best = new Map<string, { startMinute: number; distance: number }>();
  for (const slot of slots) {
    if (slot.start < from || slot.start >= to) continue;
    const day = zonedDate(NEXT_MEETING_TIME_ZONE, slot.start);
    const startMinute = (slot.start - zonedInstant(NEXT_MEETING_TIME_ZONE, day, 0)) / 60_000;
    if (!Number.isInteger(startMinute) || startMinute % NEXT_MEETING_STEP !== 0 || startMinute > 24 * 60 - NEXT_MEETING_STEP) continue;
    const distance = Math.abs(startMinute - input.preferredStartMinute);
    const held = best.get(day);
    if (held === undefined || distance < held.distance) best.set(day, { startMinute, distance });
  }
  return [...best.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, Math.max(0, max))
    .map(([day, v]) => ({ day, startMinute: v.startMinute }));
}

const roundTo = (value: number, step: number): number => Math.round(value / step) * step;

/** The start (minutes after midnight in Vietnam, to 5 minutes) and the length (minutes, to 30, between 30 and 120, 60 when unknown) the card offers: this meeting's own. */
export function nextMeetingDefaults(startedAt: Date | null, lengthSeconds: number | null): { startMinute: number; lengthMinutes: number } {
  let startMinute = 9 * 60;
  if (startedAt !== null && Number.isFinite(startedAt.getTime())) {
    const vn = new Date(startedAt.getTime() + 7 * 3_600_000);
    startMinute = Math.min(24 * 60 - NEXT_MEETING_STEP, roundTo(vn.getUTCHours() * 60 + vn.getUTCMinutes(), NEXT_MEETING_STEP));
  }
  let lengthMinutes = 60;
  if (lengthSeconds !== null && Number.isFinite(lengthSeconds) && lengthSeconds > 0) lengthMinutes = Math.min(120, Math.max(30, roundTo(lengthSeconds / 60, 30)));
  return { startMinute, lengthMinutes };
}

/** The title of the calendar block. The meeting's own title only when the meeting is readable by the whole organization; for an attendees-only meeting the fixed words, so no private title lands in a row anyone's query could read. */
export function nextMeetingTitle(meeting: { visibility: string; language: string; title: string }): string {
  const language = meeting.language === 'en' ? 'en' : 'vi';
  if (meeting.visibility !== 'org') return NEXT_MEETING_TITLE_FIXED[language];
  const title = meeting.title.replace(/\s+/gu, ' ').trim();
  if (title === '') return NEXT_MEETING_TITLE_FIXED[language];
  // Cut to the units a calendar title is counted in (UTF-16), never inside a surrogate pair.
  let cut = `${TITLE_PREFIX[language]}${title}`.slice(0, TITLE_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trim();
}

export const zNextMeetingStatus = z.strictObject({
  meetingId: zId,
  // Empty when the caller is not the recorder, the minutes are not published, or no item of them names a meeting on a day in the window (the card then shows `suggestions`, or is absent when there are none).
  candidates: z.array(z.strictObject({ day: z.string().regex(DAY_RE), itemTitle: z.string(), added: z.boolean() })).max(NEXT_MEETING_CANDIDATES_MAX),
  // Only when `candidates` is empty (#7679): free days from the recorder's own calendar, each with the start of its free slot. Suggestions, not agreements: the app says so.
  suggestions: z.array(z.strictObject({ day: z.string().regex(DAY_RE), startMinute: z.number().int().min(0).max(24 * 60 - NEXT_MEETING_STEP), added: z.boolean() })).max(NEXT_MEETING_FREE_DAYS_MAX),
  startMinute: z.number().int().min(0).max(24 * 60 - NEXT_MEETING_STEP),
  lengthMinutes: z.number().int().min(NEXT_MEETING_LENGTH_MIN).max(NEXT_MEETING_LENGTH_MAX),
  // What the block would be called, and the still-open published items of this meeting, for an invite the recorder sends themselves (nothing of it is stored or sent by Ludy).
  title: z.string().max(TITLE_MAX),
  agenda: z.array(z.string()).max(NEXT_MEETING_AGENDA_MAX),
});
export type NextMeetingStatus = z.infer<typeof zNextMeetingStatus>;

export const zNextMeetingStatusInput = zMeetingRef;

export const zNextMeetingConfirm = z.strictObject({
  meetingId: zId,
  day: z.string().regex(DAY_RE),
  startMinute: z.number().int().min(0).max(24 * 60 - NEXT_MEETING_STEP).refine((v) => v % NEXT_MEETING_STEP === 0, 'a multiple of 5 minutes'),
  lengthMinutes: z.number().int().min(NEXT_MEETING_LENGTH_MIN).max(NEXT_MEETING_LENGTH_MAX).refine((v) => v % NEXT_MEETING_STEP === 0, 'a multiple of 5 minutes'),
  // The recorder's own click, never defaulted.
  confirmed: z.literal(true),
});
export type NextMeetingConfirm = z.infer<typeof zNextMeetingConfirm>;

export const zNextMeetingConfirmed = z.strictObject({
  eventId: zId,
  day: z.string().regex(DAY_RE),
  startsAt: z.string(),
  endsAt: z.string(),
  // True when the same block for this meeting (same day, start and length) was already on the calendar and nothing was added.
  alreadyAdded: z.boolean(),
});
export type NextMeetingConfirmed = z.infer<typeof zNextMeetingConfirmed>;
