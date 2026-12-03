// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting, proposed from the published minutes (Meetings #6186). A team agrees "họp lại thứ Ba tuần sau" in the room and forgets it: the minutes already hold the day, as the `whenDate` of an
// action item whose words name a meeting. The recorder sees it as a card and, on their click, one block is added to their OWN Ludy calendar (the existing kernel.calendar.event.add).
//
//   meetings.next.status    the recorder of a meeting with published minutes: the days worth proposing, the default time and length, the agenda (the still-open published items) and the title the block would carry.
//   meetings.next.confirm   the recorder's click: re-reads the minutes under the meeting lock, allows only a day an item of the minutes carries, and adds the block. A repeat adds nothing.
//
// THE DAY COMES FROM `whenDate` ONLY: the date the meeting's own parser read from an item's words and the recorder saw and published. A meeting word in a title or in the "when" words only chooses WHICH of the
// items with such a day is about a meeting; it never makes a day. No model is used, so the card works with AI off, and nothing is written before the click.
import { z } from 'zod';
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
// The title when the meeting is not readable by the whole organization: the meeting's own title stays out of a calendar block (the block is the member's own, but its title is a row of the org's tenant table).
export const NEXT_MEETING_TITLE_FIXED = { vi: 'Họp tiếp', en: 'Next meeting' } as const;
const TITLE_PREFIX = { vi: 'Họp tiếp: ', en: 'Next meeting: ' } as const;
const TITLE_MAX = 200;

// The phrases that say an item is about a meeting, folded (no accents, lower case). Whole words only. A bare "họp" is not listed because "hợp đồng" (a contract), "hợp lý" and "hợp tác" fold to "hop" too;
// "gặp" is listed only in the phrases that mean meeting someone ("gặp khó khăn" and "gặp lỗi" are not meetings); English "review", "sync", "check in" and "catch up" are not listed because they are as often a task as a meeting.
const MEETING_PHRASES: readonly string[] = [
  'cuoc hop',
  'buoi hop',
  'hop lai',
  'hop tiep',
  'hop voi',
  'hop giao ban',
  'hop tuan',
  'hop thang',
  'hop quy',
  'hop team',
  'hop nhom',
  'hop khach',
  'hop de',
  'hop vao',
  'hop luc',
  'hen',
  'hen gap',
  'giao ban',
  'gap lai',
  'gap mat',
  'gap khach',
  'gap doi tac',
  'gap nha cung cap',
  'meeting',
  'stand up',
  'standup',
];

/** Whether the words of an item (its title or its "when" words) name a meeting. Folded as search folds, whole words only. */
export function nextMeetingWordIn(text: string): boolean {
  const folded = foldVietnameseText(text);
  return MEETING_PHRASES.some((phrase) => foldedTextHasWord(folded, phrase));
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
    if (!Number.isFinite(at) || at < from || at - from > NEXT_MEETING_DAYS_MAX * DAY_MS) continue;
    if (!nextMeetingWordIn(item.title) && !nextMeetingWordIn(item.when)) continue;
    if (!byDay.has(day)) byDay.set(day, item.title);
  }
  return [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, NEXT_MEETING_CANDIDATES_MAX)
    .map(([day, itemTitle]) => ({ day, itemTitle }));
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
  return Array.from(`${TITLE_PREFIX[language]}${title}`).slice(0, TITLE_MAX).join('').trim();
}

export const zNextMeetingStatus = z.strictObject({
  meetingId: zId,
  // Empty when the caller is not the recorder, the minutes are not published, or no item of them names a meeting on a day in the window: the card is absent then.
  candidates: z.array(z.strictObject({ day: z.string().regex(DAY_RE), itemTitle: z.string(), added: z.boolean() })).max(NEXT_MEETING_CANDIDATES_MAX),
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
  // True when the same block (same day, start and title) was already on the calendar and nothing was added.
  alreadyAdded: z.boolean(),
});
export type NextMeetingConfirmed = z.infer<typeof zNextMeetingConfirmed>;
