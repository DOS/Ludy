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
import { freeSlots, isTimeZone, zonedDate, zonedInstant, type Interval, type WorkingHours, type WorkingWindow } from './calendar.ts';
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
const MAX_START_MINUTE = 24 * 60 - NEXT_MEETING_STEP;
const MAX_ITEMS_SCAN = 10_000;
const MAX_WINDOWS_SCAN = 256;
// Year >= 100 avoids Date.UTC(0..99) +1900 coercion in calendar.ts helpers; upper bound keeps +14d within year 9999.
const MIN_RANGE_NOW_MS = Date.UTC(100, 0, 3);
const MAX_RANGE_NOW_MS = Date.UTC(9999, 11, 1);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !safeIsArray(value);
}

function readProp(target: unknown, key: string): { ok: true; value: unknown } | { ok: false } {
  if (!isRecord(target)) return { ok: false };
  try {
    return { ok: true, value: target[key] };
  } catch {
    return { ok: false };
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Hermes-safe explicit combining-mark ranges (no Unicode property-escape regexes).
function isCombiningMarkCode(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x0483 && code <= 0x0489) ||
    (code >= 0x0591 && code <= 0x05bd) ||
    code === 0x05bf ||
    code === 0x05c1 ||
    code === 0x05c2 ||
    code === 0x05c4 ||
    code === 0x05c5 ||
    code === 0x05c7 ||
    (code >= 0x0610 && code <= 0x061a) ||
    (code >= 0x064b && code <= 0x065f) ||
    code === 0x0670 ||
    (code >= 0x06d6 && code <= 0x06dc) ||
    (code >= 0x06df && code <= 0x06e4) ||
    code === 0x06e7 ||
    code === 0x06e8 ||
    (code >= 0x06ea && code <= 0x06ed) ||
    code === 0x0e31 ||
    (code >= 0x0e34 && code <= 0x0e3a) ||
    (code >= 0x0e47 && code <= 0x0e4e) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xfe20 && code <= 0xfe2f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

// Hermes-safe classifier for invisible/BiDi/zero-width/filler/tag format characters.
function isStrippedInvisibleCode(code: number): boolean {
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return (
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

function isDigitCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    code === 0x00b2 ||
    code === 0x00b3 ||
    code === 0x00b9 ||
    (code >= 0x0660 && code <= 0x0669) ||
    (code >= 0x06f0 && code <= 0x06f9) ||
    (code >= 0x0966 && code <= 0x096f) ||
    (code >= 0x0e50 && code <= 0x0e59) ||
    (code >= 0xff10 && code <= 0xff19)
  );
}

function isLetterChar(ch: string, code: number): boolean {
  if (code >= 0x24b6 && code <= 0x24e9) return false;
  if (ch.toLowerCase() !== ch.toUpperCase()) return true;
  return (
    code === 0x00aa ||
    code === 0x00ba ||
    (code >= 0x02b0 && code <= 0x02c1) ||
    (code >= 0x02c6 && code <= 0x02d1) ||
    (code >= 0x02e0 && code <= 0x02e4) ||
    (code >= 0x05d0 && code <= 0x05ea) ||
    (code >= 0x05ef && code <= 0x05f2) ||
    (code >= 0x0620 && code <= 0x064a) ||
    code === 0x066e ||
    code === 0x066f ||
    (code >= 0x0671 && code <= 0x06d3) ||
    code === 0x06d5 ||
    code === 0x06ee ||
    code === 0x06ef ||
    (code >= 0x06fa && code <= 0x06fc) ||
    code === 0x06ff ||
    (code >= 0x0904 && code <= 0x0939) ||
    code === 0x093d ||
    code === 0x0950 ||
    (code >= 0x0958 && code <= 0x0961) ||
    (code >= 0x0971 && code <= 0x0980) ||
    (code >= 0x0e01 && code <= 0x0e30) ||
    code === 0x0e32 ||
    code === 0x0e33 ||
    (code >= 0x0e40 && code <= 0x0e46) ||
    (code >= 0x3005 && code <= 0x3007) ||
    (code >= 0x3041 && code <= 0x3096) ||
    (code >= 0x309d && code <= 0x309f) ||
    (code >= 0x30a1 && code <= 0x30fa) ||
    (code >= 0x30fc && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff66 && code <= 0xffbe) ||
    (code >= 0xffc2 && code <= 0xffc7) ||
    (code >= 0xffca && code <= 0xffcf) ||
    (code >= 0xffd2 && code <= 0xffd7) ||
    (code >= 0xffda && code <= 0xffdc) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  );
}

// Hermes-safe word/mark boundary check: letters, digits, and combining marks stay attached to words (#7564, #7585).
function isWordOrMarkChar(ch: string | undefined): boolean {
  if (ch === undefined || ch === '') return false;
  const code = ch.codePointAt(0) ?? -1;
  if (code < 0) return false;
  return isCombiningMarkCode(code) || isDigitCode(code) || isLetterChar(ch, code);
}

function isEmojiCode(code: number): boolean {
  return (
    code === 0x200d ||
    code === 0x20e3 ||
    (code >= 0x2600 && code <= 0x27bf) ||
    code === 0xfe0f ||
    (code >= 0x1f000 && code <= 0x1faff)
  );
}

function isEmojiJoinStart(code: number): boolean {
  return (code >= 0x2600 && code <= 0x27bf) || (code >= 0x1f000 && code <= 0x1faff);
}

// Strip C0/C1 controls (turning whitespace controls and line/paragraph separators into spaces), BiDi overrides,
// zero-width characters, invisible fillers, Unicode tags, and lone surrogates, then normalize NFC so decomposed
// Vietnamese diacritics compose cleanly. When `keepEmojiZwj` is true, U+200D stays only between emoji code points.
function sanitizeText(text: string, keepEmojiZwj = false): string {
  const points: { cp: number; raw: string }[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (isHighSurrogate(unit)) {
      if (i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (isLowSurrogate(low)) {
          const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          points.push({ cp, raw: text.slice(i, i + 2) });
          i += 1;
        }
      }
      continue;
    }
    if (isLowSurrogate(unit)) continue;
    points.push({ cp: unit, raw: text[i] as string });
  }

  let out = '';
  for (let i = 0; i < points.length; i += 1) {
    const entry = points[i] as { cp: number; raw: string };
    const cp = entry.cp;
    if (cp === 0x09 || cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x0d || cp === 0x2028 || cp === 0x2029) {
      out += ' ';
      continue;
    }
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue;
    if (cp === 0x200d && keepEmojiZwj) {
      const prev = i > 0 ? (points[i - 1] as { cp: number; raw: string }).cp : -1;
      const next = i + 1 < points.length ? (points[i + 1] as { cp: number; raw: string }).cp : -1;
      if (prev !== 0x200d && isEmojiCode(prev) && isEmojiJoinStart(next)) {
        out += '\u200d';
      }
      continue;
    }
    if (isStrippedInvisibleCode(cp)) continue;
    out += entry.raw;
  }
  return out.normalize('NFC');
}

function foldVietnameseHermes(nfcText: string): string {
  const nfd = nfcText.replace(/[\u2013\u2014]/gu, '-').normalize('NFD');
  let out = '';
  for (let i = 0; i < nfd.length; i += 1) {
    const unit = nfd.charCodeAt(i);
    if (isHighSurrogate(unit) && i + 1 < nfd.length) {
      const low = nfd.charCodeAt(i + 1);
      if (isLowSurrogate(low)) {
        const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
        if (!isCombiningMarkCode(cp)) out += nfd.slice(i - 1, i + 1);
        continue;
      }
    }
    if (isCombiningMarkCode(unit)) continue;
    if (unit === 0x0111 || unit === 0x0110) {
      out += 'd';
      continue;
    }
    out += nfd[i] as string;
  }
  return out.toLowerCase();
}

function foldedWordIn(foldedText: string, word: string): boolean {
  if (word.length === 0) return false;
  let pos = 0;
  while (pos <= foldedText.length - word.length) {
    const idx = foldedText.indexOf(word, pos);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || foldedText[idx - 1] === ' ';
    const afterIdx = idx + word.length;
    const afterOk = afterIdx === foldedText.length || foldedText[afterIdx] === ' ';
    if (beforeOk && afterOk) return true;
    pos = idx + 1;
  }
  return false;
}

// "họp" with the dot below (U+1ECD), as a whole word, in the text as written (NFC, lower case), Hermes-safe.
const O_DOT_BELOW = String.fromCodePoint(0x1ecd);
function hasHopDotBelow(chars: readonly string[]): boolean {
  for (let i = 0; i + 2 < chars.length; i += 1) {
    if (chars[i] !== 'h' || chars[i + 1] !== O_DOT_BELOW || chars[i + 2] !== 'p') continue;
    if (i > 0 && isWordOrMarkChar(chars[i - 1])) continue;
    if (i + 3 < chars.length && isWordOrMarkChar(chars[i + 3])) continue;
    return true;
  }
  return false;
}

// "giao ban" as whole words in the text as written: the letters of "ban" carry no accent, so "bản", "bàn" and "bán" (letters of their own) are not it. A combining mark counts as part of a word, like a letter:
// a tone mark that cannot be composed with its letter ("n" and a hook above) stays a separate mark after NFC, and it must not end "ban" as a space would (#7585).
function hasGiaoBan(chars: readonly string[]): boolean {
  for (let i = 0; i + 7 < chars.length; i += 1) {
    if (chars[i] !== 'g' || chars[i + 1] !== 'i' || chars[i + 2] !== 'a' || chars[i + 3] !== 'o') continue;
    if (i > 0 && isWordOrMarkChar(chars[i - 1])) continue;
    let j = i + 4;
    while (j < chars.length && !isWordOrMarkChar(chars[j])) j += 1;
    if (j === i + 4 || j + 2 >= chars.length) continue;
    if (chars[j] !== 'b' || chars[j + 1] !== 'a' || chars[j + 2] !== 'n') continue;
    if (j + 3 < chars.length && isWordOrMarkChar(chars[j + 3])) continue;
    return true;
  }
  return false;
}

/** Whether the words of an item (its title or its "when" words) name a meeting. See the notes above for what is and is not read as one. */
export function nextMeetingWordIn(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const cleaned = sanitizeText(text);
  if (cleaned === '') return false;
  const raw = cleaned.toLowerCase();
  // Folded as search folds, then every run of marks and spaces is one space.
  const folded = foldVietnameseHermes(cleaned).replace(/[^a-z0-9]+/gu, ' ').trim();
  if (folded === '') return false;
  if (PAPERWORK.some((word) => foldedWordIn(folded, word))) return false;
  const chars = Array.from(raw);
  if (hasHopDotBelow(chars)) return true;
  if (hasGiaoBan(chars)) return true;
  // A text with no accent at all, typed so: the folded phrases of "hop", unless it says "phù hợp".
  const unaccented = raw.replace(/[^a-z0-9]+/gu, ' ').trim() === folded;
  if (unaccented && !foldedWordIn(folded, 'phu hop') && HOP_PHRASES.some((phrase) => foldedWordIn(folded, phrase))) return true;
  return OTHER_PHRASES.some((phrase) => foldedWordIn(folded, phrase));
}

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const DAY_MS = 86_400_000;

function parseGregorianDayUtcMs(value: unknown): number | null {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  const at = probe.getTime();
  if (!Number.isFinite(at)) return null;
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return at;
}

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
  const from = parseGregorianDayUtcMs(today);
  if (from === null || !safeIsArray(items)) return [];
  let len: number;
  try {
    len = items.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) return [];
  const limit = Math.min(Math.floor(len), MAX_ITEMS_SCAN);
  const byDay = new Map<string, string>();
  for (let i = 0; i < limit; i += 1) {
    let item: unknown;
    try {
      item = items[i];
    } catch {
      continue;
    }
    const dayProp = readProp(item, 'whenDate');
    if (!dayProp.ok || typeof dayProp.value !== 'string') continue;
    const day = dayProp.value;
    const at = parseGregorianDayUtcMs(day);
    // A day that is not on the calendar (2026-02-31 reads as 2026-03-03) is not a day.
    if (at === null || at < from || at - from > NEXT_MEETING_DAYS_MAX * DAY_MS) continue;
    const titleProp = readProp(item, 'title');
    if (!titleProp.ok || typeof titleProp.value !== 'string') continue;
    const whenProp = readProp(item, 'when');
    if (!whenProp.ok) continue;
    const when = typeof whenProp.value === 'string' ? whenProp.value : '';
    if (!nextMeetingWordIn(titleProp.value) && !nextMeetingWordIn(when)) continue;
    if (!byDay.has(day)) byDay.set(day, titleProp.value);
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

function isValidRangeNow(now: unknown): now is number {
  return typeof now === 'number' && Number.isFinite(now) && now >= MIN_RANGE_NOW_MS && now <= MAX_RANGE_NOW_MS;
}

/** The range of instants a free day is looked for in: from the start of tomorrow (Vietnam) for NEXT_MEETING_FREE_DAYS_AHEAD days. The caller reads the recorder's busy time over it. */
export function nextMeetingFreeRange(now: number): { from: number; to: number } {
  if (!isValidRangeNow(now)) return { from: 0, to: 0 };
  try {
    const today = zonedDate(NEXT_MEETING_TIME_ZONE, now);
    const todayMs = parseGregorianDayUtcMs(today);
    if (todayMs === null) return { from: 0, to: 0 };
    const tomorrowDate = new Date(todayMs + DAY_MS);
    if (!Number.isFinite(tomorrowDate.getTime())) return { from: 0, to: 0 };
    const tomorrow = tomorrowDate.toISOString().slice(0, 10);
    if (parseGregorianDayUtcMs(tomorrow) === null) return { from: 0, to: 0 };
    const from = zonedInstant(NEXT_MEETING_TIME_ZONE, tomorrow, 0);
    const to = from + NEXT_MEETING_FREE_DAYS_AHEAD * DAY_MS;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { from: 0, to: 0 };
    return { from: from === 0 ? 0 : from, to: to === 0 ? 0 : to };
  } catch {
    return { from: 0, to: 0 };
  }
}

function sanitizeWorkingHours(raw: unknown): WorkingHours | null {
  const tzProp = readProp(raw, 'timeZone');
  if (!tzProp.ok || typeof tzProp.value !== 'string' || !isTimeZone(tzProp.value)) return null;
  const windowsProp = readProp(raw, 'windows');
  if (!windowsProp.ok || !safeIsArray(windowsProp.value)) return null;
  let len: number;
  try {
    len = windowsProp.value.length;
  } catch {
    return null;
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len < 0 || len > MAX_WINDOWS_SCAN) return null;
  const limit = Math.floor(len);
  const windows: WorkingWindow[] = [];
  for (let i = 0; i < limit; i += 1) {
    let w: unknown;
    try {
      w = windowsProp.value[i];
    } catch {
      return null;
    }
    const wd = readProp(w, 'weekday');
    const st = readProp(w, 'start');
    const en = readProp(w, 'end');
    if (
      !wd.ok ||
      !st.ok ||
      !en.ok ||
      typeof wd.value !== 'number' ||
      typeof st.value !== 'number' ||
      typeof en.value !== 'number' ||
      !Number.isInteger(wd.value) ||
      wd.value < 1 ||
      wd.value > 7 ||
      !Number.isInteger(st.value) ||
      st.value < 0 ||
      st.value > 1439 ||
      !Number.isInteger(en.value) ||
      en.value < 1 ||
      en.value > 1440 ||
      en.value <= st.value
    ) {
      return null;
    }
    windows.push({ weekday: wd.value, start: st.value, end: en.value });
  }
  return { timeZone: tzProp.value, windows };
}

function sanitizeBusyIntervals(raw: unknown): Interval[] | null {
  if (!safeIsArray(raw)) return null;
  let len: number;
  try {
    len = raw.length;
  } catch {
    return null;
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len < 0 || len > MAX_ITEMS_SCAN) return null;
  const limit = Math.floor(len);
  const out: Interval[] = [];
  for (let i = 0; i < limit; i += 1) {
    let entry: unknown;
    try {
      entry = raw[i];
    } catch {
      return null;
    }
    const st = readProp(entry, 'start');
    const en = readProp(entry, 'end');
    if (
      !st.ok ||
      !en.ok ||
      typeof st.value !== 'number' ||
      typeof en.value !== 'number' ||
      !Number.isFinite(st.value) ||
      !Number.isFinite(en.value)
    ) {
      return null;
    }
    out.push({ start: st.value, end: en.value });
  }
  return out;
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
  if (typeof max !== 'number' || !Number.isFinite(max)) return [];
  const limit = Math.floor(max);
  if (limit <= 0) return [];

  const hoursProp = readProp(input, 'hours');
  const busyProp = readProp(input, 'busy');
  const nowProp = readProp(input, 'now');
  const lengthProp = readProp(input, 'lengthMinutes');
  const preferredProp = readProp(input, 'preferredStartMinute');
  if (!hoursProp.ok || !busyProp.ok || !nowProp.ok || !lengthProp.ok || !preferredProp.ok) return [];

  const now = nowProp.value;
  const lengthMinutes = lengthProp.value;
  const preferredStartMinute = preferredProp.value;
  if (
    !isValidRangeNow(now) ||
    typeof lengthMinutes !== 'number' ||
    !Number.isFinite(lengthMinutes) ||
    lengthMinutes <= 0 ||
    lengthMinutes > 24 * 60 ||
    typeof preferredStartMinute !== 'number' ||
    !Number.isFinite(preferredStartMinute)
  ) {
    return [];
  }

  const hours = sanitizeWorkingHours(hoursProp.value);
  const busy = sanitizeBusyIntervals(busyProp.value);
  if (hours === null || hours.windows.length === 0 || busy === null) return [];

  const { from, to } = nextMeetingFreeRange(now);
  if (to <= from) return [];

  let slots: Interval[];
  try {
    slots = freeSlots({
      hours,
      busy,
      skipVietnamHolidays: true,
      rules: {
        durationMin: lengthMinutes,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: NEXT_MEETING_FREE_DAYS_AHEAD + 2,
        dailyLimit: null,
        stepMin: NEXT_MEETING_STEP,
      },
      from,
      to,
      now,
    });
  } catch {
    return [];
  }

  const best = new Map<string, { startMinute: number; distance: number }>();
  for (const slot of slots) {
    if (slot.start < from || slot.start >= to) continue;
    const day = zonedDate(NEXT_MEETING_TIME_ZONE, slot.start);
    const rawMinute = (slot.start - zonedInstant(NEXT_MEETING_TIME_ZONE, day, 0)) / 60_000;
    if (!Number.isInteger(rawMinute) || rawMinute < 0 || rawMinute % NEXT_MEETING_STEP !== 0 || rawMinute > MAX_START_MINUTE) continue;
    const startMinute = rawMinute === 0 ? 0 : rawMinute;
    const distance = Math.abs(startMinute - preferredStartMinute);
    const held = best.get(day);
    if (held === undefined || distance < held.distance || (distance === held.distance && startMinute < held.startMinute)) {
      best.set(day, { startMinute, distance });
    }
  }
  return [...best.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([day, v]) => ({ day, startMinute: v.startMinute }));
}

const roundTo = (value: number, step: number): number => {
  const rounded = Math.round(value / step) * step;
  return rounded === 0 ? 0 : rounded;
};

/** The start (minutes after midnight in Vietnam, to 5 minutes) and the length (minutes, to 30, between 30 and 120, 60 when unknown) the card offers: this meeting's own. */
export function nextMeetingDefaults(startedAt: Date | null, lengthSeconds: number | null): { startMinute: number; lengthMinutes: number } {
  let startMinute = 9 * 60;
  if (startedAt instanceof Date) {
    let ms: number;
    try {
      ms = startedAt.getTime();
    } catch {
      ms = Number.NaN;
    }
    if (Number.isFinite(ms)) {
      const vn = new Date(ms + 7 * 3_600_000);
      if (Number.isFinite(vn.getTime())) {
        const rawMinute = roundTo(vn.getUTCHours() * 60 + vn.getUTCMinutes(), NEXT_MEETING_STEP);
        if (Number.isFinite(rawMinute)) {
          const clamped = Math.min(MAX_START_MINUTE, Math.max(0, rawMinute));
          startMinute = clamped === 0 ? 0 : clamped;
        }
      }
    }
  }
  let lengthMinutes = 60;
  if (typeof lengthSeconds === 'number' && Number.isFinite(lengthSeconds) && lengthSeconds > 0) {
    lengthMinutes = Math.min(120, Math.max(30, roundTo(lengthSeconds / 60, 30)));
  }
  return { startMinute, lengthMinutes };
}

function prevCodePoint(text: string, end: number): { cp: number; size: number } {
  const last = text.charCodeAt(end - 1);
  if (isLowSurrogate(last) && end >= 2) {
    const prev = text.charCodeAt(end - 2);
    if (isHighSurrogate(prev)) {
      return { cp: ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000, size: 2 };
    }
  }
  return { cp: last, size: 1 };
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || text.length === 0) return '';
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  // Never cut inside a UTF-16 surrogate pair.
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  // If the cut lands before a combining mark or inside a ZWJ-joined emoji sequence, back off the split cluster.
  const nextCp = end < text.length ? (text.codePointAt(end) ?? -1) : -1;
  if (isCombiningMarkCode(nextCp) || nextCp === 0x200d || (end > 0 && text.charCodeAt(end - 1) === 0x200d)) {
    while (end > 0) {
      const prev = prevCodePoint(text, end);
      if (isCombiningMarkCode(prev.cp) || prev.cp === 0x200d) {
        end -= prev.size;
        continue;
      }
      // Step past the base code point of the split cluster; keep backing off if another ZWJ immediately precedes it.
      end -= prev.size;
      if (end > 0 && text.charCodeAt(end - 1) === 0x200d) continue;
      break;
    }
  }
  // Drop trailing whitespace and any orphan combining marks that sit after whitespace or at position 0.
  while (end > 0) {
    let k = end;
    while (k > 0) {
      const prev = prevCodePoint(text, k);
      if (!isCombiningMarkCode(prev.cp)) break;
      k -= prev.size;
    }
    if (k < end && (k === 0 || (text[k - 1] ?? '').trim() === '')) {
      end = k;
      continue;
    }
    if ((text[end - 1] ?? '').trim() === '' || text.charCodeAt(end - 1) === 0x200d) {
      end -= 1;
      continue;
    }
    break;
  }
  return text.slice(0, end).trimEnd();
}

/** The title of the calendar block. The meeting's own title only when the meeting is readable by the whole organization; for an attendees-only meeting the fixed words, so no private title lands in a row anyone's query could read. */
export function nextMeetingTitle(meeting: { visibility: string; language: string; title: string }): string {
  const langProp = readProp(meeting, 'language');
  const language = langProp.ok && langProp.value === 'en' ? 'en' : 'vi';
  const visProp = readProp(meeting, 'visibility');
  if (!visProp.ok || visProp.value !== 'org') return NEXT_MEETING_TITLE_FIXED[language];
  const titleProp = readProp(meeting, 'title');
  if (!titleProp.ok || typeof titleProp.value !== 'string') return NEXT_MEETING_TITLE_FIXED[language];
  const title = sanitizeText(titleProp.value, true).replace(/\s+/gu, ' ').trim();
  if (title === '') return NEXT_MEETING_TITLE_FIXED[language];
  const prefix = TITLE_PREFIX[language];
  const sliced = sliceUtf16Safe(title, TITLE_MAX - prefix.length);
  if (sliced === '') return NEXT_MEETING_TITLE_FIXED[language];
  return `${prefix}${sliced}`;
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
