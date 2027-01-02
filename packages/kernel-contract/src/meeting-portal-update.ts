// SPDX-License-Identifier: AGPL-3.0-only
// Contract and deterministic client portal status update draft builder for linked published project meetings (#6674, Round 4 #932).
// Pure schemas + deterministic formatter (works 100% with AI off from published minutes, decisions, and accepted action items only).
import { z } from 'zod';
import { foldDecimalDigits } from './meeting-labels.ts';
import { plainLine, plainText } from './plain-line.ts';
import { isCalendarDate, zId } from './schemas.ts';

export const MEETING_PORTAL_UPDATE_TITLE_MAX = 200;
export const MEETING_PORTAL_UPDATE_BODY_MAX = 4000;
export const MEETING_PORTAL_UPDATE_PROJECTS_MAX = 10;
export const MEETING_PORTAL_UPDATE_LINKS_MAX = 50;
export const MEETING_PORTAL_UPDATE_DECISIONS_MAX = 10;
export const MEETING_PORTAL_UPDATE_ITEMS_MAX = 15;
export const MEETING_PORTAL_UPDATE_ESTIMATE = { inputTokens: 1_200, outputTokens: 450 } as const;

export const MEETING_PORTAL_UPDATE_AI_REASONS = ['off', 'paused', 'budget'] as const;
export type MeetingPortalUpdateAiReason = (typeof MEETING_PORTAL_UPDATE_AI_REASONS)[number];

export const MEETING_PORTAL_UPDATE_AI_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'empty',
  'refused',
  'failed',
] as const;
export type MeetingPortalUpdateAiState = (typeof MEETING_PORTAL_UPDATE_AI_STATES)[number];

export const zMeetingPortalUpdateSourceInput = z.strictObject({
  meetingId: zId,
});
export type MeetingPortalUpdateSourceInput = z.infer<typeof zMeetingPortalUpdateSourceInput>;

export const zMeetingPortalUpdateLink = z.strictObject({
  portalLinkId: zId,
  label: z.string().max(120),
});
export type MeetingPortalUpdateLink = z.infer<typeof zMeetingPortalUpdateLink>;

export const zMeetingPortalUpdateProject = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  links: z.array(zMeetingPortalUpdateLink).max(MEETING_PORTAL_UPDATE_LINKS_MAX),
});
export type MeetingPortalUpdateProject = z.infer<typeof zMeetingPortalUpdateProject>;

export const zMeetingPortalUpdateDraftContent = z.strictObject({
  title: z.string().max(MEETING_PORTAL_UPDATE_TITLE_MAX),
  bodyMd: z.string().max(MEETING_PORTAL_UPDATE_BODY_MAX),
  // What the default draft left out of the minutes (#7194): the free-text summary is internal talk and is not prefilled, and a decision or an item that holds a way to reach someone or an amount is not either.
  // The person is told, and writes in what the customer should read.
  leftOut: z
    .strictObject({
      summary: z.boolean(),
      // Present (true) only when the meeting title held an amount or a way to reach someone and the heading says no title (#7249).
      title: z.literal(true).optional(),
      lines: z.number().int().min(0).max(MEETING_PORTAL_UPDATE_DECISIONS_MAX + MEETING_PORTAL_UPDATE_ITEMS_MAX),
    })
    .optional(),
});
export type MeetingPortalUpdateDraftContent = z.infer<typeof zMeetingPortalUpdateDraftContent>;

export const zMeetingPortalUpdateAiEstimate = z.strictObject({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cost: z.string().nullable(),
});
export type MeetingPortalUpdateAiEstimate = z.infer<typeof zMeetingPortalUpdateAiEstimate>;

export const zMeetingPortalUpdateAiInfo = z.strictObject({
  enabled: z.boolean(),
  reason: z.enum(MEETING_PORTAL_UPDATE_AI_REASONS).nullable(),
  estimate: zMeetingPortalUpdateAiEstimate.nullable(),
});
export type MeetingPortalUpdateAiInfo = z.infer<typeof zMeetingPortalUpdateAiInfo>;

// A day that exists: the shape alone would take 2026-02-31 (#11591).
const zPortalDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine(isCalendarDate, 'YYYY-MM-DD calendar date');

export const zMeetingPortalUpdateAcceptedItem = z.strictObject({
  id: zId,
  title: z.string().max(300),
  whenDate: zPortalDay.nullable(),
});
export type MeetingPortalUpdateAcceptedItem = z.infer<typeof zMeetingPortalUpdateAcceptedItem>;

export const zMeetingPortalUpdateMinutes = z.strictObject({
  title: z.string().max(300),
  date: zPortalDay,
  language: z.enum(['vi', 'en']),
  summary: z.string().max(8000),
  decisions: z.array(z.string().max(500)).max(MEETING_PORTAL_UPDATE_DECISIONS_MAX),
  items: z.array(zMeetingPortalUpdateAcceptedItem).max(MEETING_PORTAL_UPDATE_ITEMS_MAX),
});
export type MeetingPortalUpdateMinutes = z.infer<typeof zMeetingPortalUpdateMinutes>;

export const zMeetingPortalUpdateSource = z.strictObject({
  meetingId: zId,
  hasPublishedMinutes: z.boolean(),
  projects: z.array(zMeetingPortalUpdateProject).max(MEETING_PORTAL_UPDATE_PROJECTS_MAX),
  defaultDraft: zMeetingPortalUpdateDraftContent.nullable(),
  ai: zMeetingPortalUpdateAiInfo,
  minutes: zMeetingPortalUpdateMinutes.nullable(),
});
export type MeetingPortalUpdateSource = z.infer<typeof zMeetingPortalUpdateSource>;

export const zMeetingPortalUpdateDraftWithVyInput = z.strictObject({
  meetingId: zId,
  portalLinkId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type MeetingPortalUpdateDraftWithVyInput = z.infer<typeof zMeetingPortalUpdateDraftWithVyInput>;

export const zMeetingPortalUpdateDraftWithVyResult = z.strictObject({
  ai: z.enum(MEETING_PORTAL_UPDATE_AI_STATES),
  title: z.string().max(MEETING_PORTAL_UPDATE_TITLE_MAX).nullable(),
  bodyMd: z.string().max(MEETING_PORTAL_UPDATE_BODY_MAX).nullable(),
  tainted: z.literal(true),
});
export type MeetingPortalUpdateDraftWithVyResult = z.infer<typeof zMeetingPortalUpdateDraftWithVyResult>;

export interface DeterministicPortalUpdateDraftInput {
  language: 'vi' | 'en';
  meetingTitle: string;
  meetingDate: string;
  summary: string;
  decisions: readonly string[];
  items: readonly { title: string; whenDate: string | null }[];
  // Decisions already held back before the draft was built (for instance by the neighbour guard on the server): counted into `leftOut.lines` so the screen still says that lines were left out (#9110).
  decisionsKeptOut?: number;
  // Accepted action items already held back before the draft was built (for instance by the contact or neighbour guard on the server): counted into `leftOut.lines` alongside `decisionsKeptOut` (#13352).
  itemsKeptOut?: number;
}

// A way to reach someone (an address, a link, a long run of digits such as a phone number) or an amount (a figure with a currency, a percent or a scale word): a line that holds one is not copied into text a customer
// reads, because minutes of an internal meeting carry prices, discounts and contacts that were agreed for someone else. A line the team means to share is written in by the person, who sees what was left out.
// Some JavaScript engines (Hermes) refuse Unicode property classes and lookbehind, so the patterns below use neither (#11591): a word edge is "the start, or a character that is not a letter", taken into the match.
// LETTER is Latin (Vietnamese included), Greek and Cyrillic. A letter of another script counts as an edge, so an amount glued to one is caught, not missed.
const LETTER = 'a-z\\u00aa\\u00b5\\u00ba\\u00c0-\\u00d6\\u00d8-\\u00f6\\u00f8-\\u02af\\u0370-\\u0373\\u0376-\\u037d\\u037f-\\u0481\\u048a-\\u052f\\u1e00-\\u1fff';
// The last character of a host name before its ending: a letter or a digit of any script, or a hyphen.
const HOST_CHAR = `${LETTER}0-9\\-\\u0530-\\u1dff\\u2c00-\\u2dff\\u3005-\\u3007\\u3040-\\ud7ff\\uf900-\\ufdff\\ufe70-\\ufefe\\u{10000}-\\u{1efff}\\u{20000}-\\u{3ffff}`;
const WORD_START = `(?:^|[^${LETTER}])`;
const WORD_END = `(?![${LETTER}])`;
const NUMBER_WORD = '(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|mấy|vài|nhiều|one|two|three|four|five|six|seven|eight|nine|ten)';
const unitPattern = (exempt: string): string =>
  `(?:%|đồng(?!\\s+${exempt}${WORD_END})|dong|đ|₫|vnd|vnđ|usd|eur|k|tr|triệu|tỷ|tỉ|nghìn|ngàn|trăm|million|billion|thousand|bn|đô|dollars?|euro)`;
const UNIT = unitPattern('ý');
// Links and addresses are checked before date tokens are removed so a host whose label ends in a date ("event2026-10-15.com", in ASCII or another script's digits) stays caught (#12257).
const CONTACT_LINK = new RegExp(['@', 'https?:\\/\\/', 'www\\.', `[${HOST_CHAR}]\\.(?:com|vn|net|org|io|app|ly|me|co)${WORD_END}`].join('|'), 'iu');
const AMOUNT_PATTERN = new RegExp(
  [
    '[$€₫£¥]\\s*\\d',
    // (#11603) The sign after the figure ("500$", "500 €") and the unit in brackets after it ("10.00-12.00 (USD)", "500 [vnd]").
    '\\d\\s*[$€₫£¥]',
    `\\d\\s*[(\\[]\\s*${UNIT}\\s*[)\\]]`,
    // The unit before the figure may close a bracket or a colon first: "(USD) 500", "USD: 500".
    `${WORD_START}(?:usd|eur|vnd|vnđ)\\s*(?:[:)\\]]\\s*)?\\d`,
    `\\d\\s*${UNIT}${WORD_END}`,
    `${WORD_START}phần\\s+trăm${WORD_END}`,
    `${WORD_START}(?:nghìn|ngàn|million|billion|thousand)${WORD_END}`,
    `${WORD_START}${NUMBER_WORD}\\s+(?:triệu|tỷ|tỉ|trăm)${WORD_END}`,
  ].join('|'),
  'iu',
);
// Arabic-Indic percent, decimal and thousands signs (U+066A..U+066C) have no NFKC mapping (#12257).
const ARABIC_NUM_PUNCT = /[\u066a-\u066c]/gu;
const ARABIC_NUM_PUNCT_MAP: Record<string, string> = { '\u066a': '%', '\u066b': '.', '\u066c': ',' };
// Digits alone: a long run such as a phone number, or thousands in groups.
const BARE_DIGITS = /\d{6,}|\d(?:[ .-]?\d){6,}|\d{1,3}(?:[.,]\d{3})+(?!\d)/u;

// Characters a reader does not see: controls (the ones that are white space stay), format and bidi characters, fillers, variation selectors, tag characters and, under the u flag, a surrogate without its pair.
const UNSEEN_CHARS = new RegExp(
  '[\\u0000-\\u0008\\u000e-\\u001f\\u007f-\\u0084\\u0086-\\u009f\\u00ad\\u034f\\u0600-\\u0605\\u061c\\u06dd\\u070f\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e' +
    '\\u2060-\\u206f\\u2800\\u3164\\ud800-\\udfff\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufffb\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}]',
  'gu',
);
// A mark drawn over or around a digit (a keycap, a strike) leaves the digit readable.
const DIGIT_MARKS = new RegExp('(\\d)[\\u0300-\\u036f\\u20d0-\\u20f0]+', 'gu');

// A phone prefix in brackets, (0912) or (+84). Other brackets stay: 200 (2014) is two numbers.
const PHONE_PREFIX = /\((0\d{1,3}|\+?84)\)(?=[ .-]?\d)/gu;
const DASHES = /[\u2010-\u2015\u2212]/gu;

// Digits joined by dots, slashes or hyphens, read as one token: 09.12.20.12.34 is a phone number, not the date 09.12.20 with something after it.
const DIGIT_RUN = /\d+(?:[./-]\d+)+/gu;

// A year a meeting would name. A number such as 09.12.3456 is not read as a day in the year 3456.
function isPlausibleDay(year: string, month: string, day: string): boolean {
  const fullYear = year.length === 2 ? `20${year}` : year;
  if (fullYear < '1900' || fullYear > '2199') return false;
  return isCalendarDate(`${fullYear}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`);
}

// A date such as 20.10.2026, 15-10-2026, 10-15-2026 or 2026-10-15.
function isDateToken(token: string): boolean {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(token);
  if (iso) return isPlausibleDay(iso[1] ?? '', iso[2] ?? '', iso[3] ?? '');
  const local = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})$/u.exec(token);
  if (!local) return false;
  const [first, second, year] = [local[1] ?? '', local[2] ?? '', local[3] ?? ''];
  return isPlausibleDay(year, second, first) || isPlausibleDay(year, first, second);
}

function isFullDateToken(token: string): boolean {
  return /\d{4}/u.test(token) && isDateToken(token);
}

// A clock time such as 9.30 or 14.00.
function isTimeToken(token: string): boolean {
  return /^(?:[01]?\d|2[0-3])\.[0-5]\d$/u.test(token);
}

// A day and a month with no year is read in a leap year, so 29.02 counts.
const ANY_YEAR = '2024';

// Two days or two times joined as one range: 15.10-20.10.2026, 20.10-25.10, 15-20.10.2026, 8.00-12.00, 2026-10-20/2026-10-25 or the years 2025-2026.
function isRangeToken(token: string): boolean {
  if (/^20\d{2}-20\d{2}$/u.test(token)) return true;
  // (#11603) Dates or ranges joined by a slash: 15.10.2026/16.10.2026, 7.30-11.30/13.00-17.00 (a morning and an afternoon). Each part is a date or a range of its own, so 0912/345/678 is not one.
  const parts = token.split('/');
  if (parts.length > 1 && parts.every((part) => /\d/u.test(part) && !part.includes('/') && (isDateToken(part) || isRangeToken(part)))) return true;
  const iso = token.split('/');
  if (iso.length === 2 && iso.every((day) => /^\d{4}-/u.test(day) && isDateToken(day))) return true;
  const pair = /^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{4})-(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{4})$/u.exec(token);
  if (pair) return isDateToken(pair[1] ?? '') && isDateToken(pair[2] ?? '');
  const ends = token.split('-');
  const [start, end] = [ends[0] ?? '', ends[1] ?? ''];
  if (ends.length !== 2) return false;
  // 24.00 is the end of a day (22.00-24.00); it is never a start.
  if (isTimeToken(start) && (isTimeToken(end) || end === '24.00')) return true;
  const last = /^\d{1,2}([./])(\d{1,2})(?:[./](\d{4}|\d{2}))?$/u.exec(end);
  if (!last) return false;
  const [separator, month, year] = [last[1] ?? '', last[2] ?? '', last[3] ?? ANY_YEAR];
  if (!isDateToken(last[3] ? end : `${end}${separator}${year}`)) return false;
  if (/^\d{1,2}$/u.test(start)) return isDateToken(`${start}.${month}.${year}`);
  return isDateToken(start) || (/^\d{1,2}[./]\d{1,2}$/u.test(start) && isDateToken(`${start}.${year}`));
}

// (#11603) The start of a phone number right before a token: a landline "028 " or "+84 28 " ahead of "2012-2034" or "20.10-25.10", which look like a range of years or days but are the end of the number.
// Such a token is kept as digits, so the number is read as one run (a harmless line with a code of this shape ahead of a range is left out: the fail-safe side).
const PHONE_START_BEFORE = /(?:^|[^\d])(?:\+?84[ .-]?(?:\(\d{1,2}\)|\d{1,2})|\+?84|0[ .-]?\d{1,3}|0)[ .-]$/u;

// A currency unit or sign right after a range (a blank, a bracket or a colon may come first): "15.10.2026-20.10.2026 USD", "1.5-15.10.2026 triệu", "5-15.10.2026$", "5-15.10.2026 (USD)". "đồng bộ" (sync) is no unit here, so a range then "đồng bộ dữ liệu" is still a date and a sentence; "đồng bột" is (#12257: the word after "đồng" must end there, so a longer word that starts with "bộ" or "ý" is no sync).
const UNIT_AFTER_RANGE = new RegExp(`^\\s*(?:[$€₫£¥]|[(\\[]?\\s*${unitPattern('(?:ý|bộ)')}${WORD_END})`, 'iu');

// (#12257) A run of digits right after a date-like token ("09.12.20 1234", "09.12.20 12 34") can be the tail of a phone number,
// unless the next token is itself a date, a clock time or a range ("1.2.2026 3.4.2026", "20.10.2026 14.00").
const NEXT_DIGIT_RUN = /^[ .-]\d+(?:[./-]\d+)+/u;
const PHONE_TAIL_AFTER = /^[ .-](?:\d{3,}|\d{2}[ .-]\d{2,})(?![./-]\d)/u;
function hasPhoneTailAfter(after: string): boolean {
  const run = NEXT_DIGIT_RUN.exec(after);
  if (run) {
    const next = run[0].slice(1);
    return next.replace(/\D/gu, '').length >= 3 && !isDateToken(next) && !isTimeToken(next) && !isRangeToken(next);
  }
  return PHONE_TAIL_AFTER.test(after);
}

function withoutTokens(text: string, isToken: (token: string) => boolean, amountGuard = false, isRange?: (token: string) => boolean): string {
  return text.replace(DIGIT_RUN, (token, offset: number) => {
    if (!isToken(token)) return token;
    const before = text.slice(Math.max(0, offset - 12), offset);
    if (PHONE_START_BEFORE.test(before) || (amountGuard && AMOUNT_START_BEFORE.test(before))) return token;
    if (!amountGuard && hasPhoneTailAfter(text.slice(offset + token.length, offset + token.length + 32))) return token;
    // (#12253) A RANGE with a currency unit right after it is kept as digits, so the unit is read next to its figure as it was before the range was taken out (a single full date still goes: "20.10.2026 USD" is a date, as on dev).
    if (isRange?.(token) && UNIT_AFTER_RANGE.test(text.slice(offset + token.length, offset + token.length + 16))) return token;
    return ' ';
  });
}

// A range of days with their years, joined by a dash or a slash ("15.10.2026-20.10.2026", "15.10-20.10.2026", "15.10.2026/16.10.2026"), is never an amount either: the words after it ("đồng bộ", sync) are not a currency.
// EVERY part of it (a slash joins parts) must be full by itself, a full date or a dash range whose END carries the year, so a figure glued to a date ("15.10.2026-1.5", "15.10.2026/1.5-2.5") and a range of bare years (2025-2026, which has no date at its end: "1000-2000 đồng" is a price) are not.
const FULL_END_DATE = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})$/u;
function isFullRangePart(part: string): boolean {
  if (part.includes('/')) return false;
  if (isFullDateToken(part)) return true;
  const end = FULL_END_DATE.exec(part);
  return end !== null && isDateToken(end[1] ?? '') && isRangeToken(part);
}
function isFullRangeToken(token: string): boolean {
  return token.split('/').every(isFullRangePart) && /\d{4}/u.test(token);
}

// A sign or a currency word right before a token, with or without a blank between them (a "$", "$ ", "€", "USD", "USD:" ahead of "12-15.10.2026"): the token is a figure's tail, not a date, so it is not taken out before the units are read.
const AMOUNT_START_BEFORE = /(?:[$€₫£¥]\s*|(?:^|[^a-z])(?:usd|eur|vnd|vnđ)\s*(?:[:)\]]\s*)?)$/iu;

// A chain of digit groups joined by slashes that holds seven digits or more ("0912/345/678"): a phone number split by slashes. A date or a range has been taken out before this is read, and "15/10" or "5/10 - 20/10" holds four.
// The pattern always matches (zero slashes are allowed) and so consumes a whole run once: a long run of digits is read in one pass, not once from every digit.
const DIGIT_CHAIN = /\d+(?:\s*\/\s*\d+)*/gu;
function holdsSlashSplitNumber(text: string): boolean {
  for (const chain of text.match(DIGIT_CHAIN) ?? []) if (chain.includes('/') && chain.replace(/\D/gu, '').length >= 7) return true;
  return false;
}

function holdsContactOrAmount(text: string): boolean {
  const seen = text.replace(UNSEEN_CHARS, '');
  // Both forms are read: the compatibility form finds fullwidth digits and letters, but it can also glue letters to a unit (USD followed by a trade mark sign), which the canonical form still shows.
  return (['NFC', 'NFKC'] as const).some((form) => {
    // (#12257) A digit of another script (Arabic-Indic, Devanagari, Thai, mathematical, ...) is read as the ASCII digit it is: \d is ASCII only, and the compatibility form folds only 80 of the 760 such digits. Folded after the form, before the marks and every figure pattern.
    const plain = foldDecimalDigits(seen.normalize(form))
      .replace(ARABIC_NUM_PUNCT, (ch) => ARABIC_NUM_PUNCT_MAP[ch] ?? ch)
      .replace(DIGIT_MARKS, '$1');
    if (CONTACT_LINK.test(plain)) return true;
    // Only a date with its whole year is never an amount: 5/10/20 or 1.5-2.5 can be days or prices, and the unit after them tells.
    if (AMOUNT_PATTERN.test(withoutTokens(plain, (token) => isFullDateToken(token) || isFullRangeToken(token), true, (token) => !isFullDateToken(token)))) return true;
    // A phone number is also written with other dashes and with its prefix in brackets. A date or a range is not one.
    const joined = plain.replace(DASHES, '-').replace(PHONE_PREFIX, '$1');
    const rest = withoutTokens(joined, (token) => isDateToken(token) || isRangeToken(token));
    return BARE_DIGITS.test(rest) || holdsSlashSplitNumber(rest);
  });
}

// The most of one title, decision or item that is read (UTF-16 units). A longer one was not read to its end, so it is left out.
const RAW_LINE_MAX = 4000;

// One line a customer may read, or null when it is not for them. The filter reads the text as it was written, before any cut could hide half of an amount (#7249), and the plain line made from it, where a control
// character became a space.
function shareableLine(raw: string, maxPoints: number, maxUnits = RAW_LINE_MAX): string | null {
  if (raw.length > RAW_LINE_MAX) return null;
  const line = plainLine(raw, RAW_LINE_MAX);
  if (line === '') return '';
  return holdsContactOrAmount(raw) || holdsContactOrAmount(line) ? null : cutText(line, maxUnits, maxPoints);
}

function isRegionalIndicator(code: number): boolean {
  return code >= 0x1f1e6 && code <= 0x1f1ff;
}

// A character drawn on the one before it: a combining mark, a joiner, a variation selector, a skin tone or an emoji tag.
function extendsCluster(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x0483 && code <= 0x0489) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    code === 0x200d ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xfe20 && code <= 0xfe2f) ||
    (code >= 0x1f3fb && code <= 0x1f3ff) ||
    (code >= 0xe0020 && code <= 0xe007f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

// Cuts at `max` UTF-16 units, what the schemas count, or at `maxPoints` characters (code points), and never inside a character a reader sees as one: a letter keeps its marks and an emoji its parts.
function cutText(text: string, max: number, maxPoints = max): string {
  if (text.length <= max && text.length <= maxPoints) return text;
  const kept: string[] = [];
  let units = 0;
  let next: number | null = null;
  for (const point of text) {
    if (units + point.length > max || kept.length >= maxPoints) {
      next = point.codePointAt(0) ?? 0;
      break;
    }
    kept.push(point);
    units += point.length;
  }
  if (next === null) return text;
  const codeAt = (index: number): number => kept[index]?.codePointAt(0) ?? 0;
  let end = kept.length;
  while (end > 0) {
    let flags = 0;
    if (isRegionalIndicator(next)) while (flags < end && isRegionalIndicator(codeAt(end - 1 - flags))) flags += 1;
    if (!extendsCluster(next) && codeAt(end - 1) !== 0x200d && flags % 2 === 0) break;
    end -= 1;
    next = codeAt(end);
  }
  // One character with more marks than the limit has no good cut: keep whole code points.
  return kept.slice(0, end === 0 ? kept.length : end).join('').trim();
}

// The day as the reader writes it, or nothing when it is not a real day: an impossible date, or other text in its place, is not shown to a customer.
function formatDayDisplay(date: string, language: 'vi' | 'en'): string {
  if (!isCalendarDate(date)) return '';
  if (language === 'en') return date;
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
}

// Reads that never throw: a getter or a proxy that does reads as a missing value.
function readField(source: unknown, key: string | number): unknown {
  try {
    return typeof source === 'object' && source !== null ? (source as Record<string | number, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

function readText(source: unknown, key: string | number): string {
  const value = readField(source, key);
  return typeof value === 'string' ? value : '';
}

function readLength(source: unknown, max: number): number {
  try {
    return Array.isArray(source) ? Math.min(source.length, max) : 0;
  } catch {
    return 0;
  }
}

/**
 * Builds a deterministic, AI-off client-facing status update draft from published meeting minutes,
 * published decisions, and accepted action items (never draft minutes, internal notes, or attendees).
 */
export function buildDeterministicPortalUpdateDraft(
  input: DeterministicPortalUpdateDraftInput,
): MeetingPortalUpdateDraftContent {
  const lang = readField(input, 'language') === 'en' ? 'en' : 'vi';
  const dateDisplay = formatDayDisplay(readText(input, 'meetingDate'), lang);

  // The meeting title is text a customer reads in the heading, so it passes the same filter as the lines (#7249): one that holds a contact or an amount gives the neutral heading and is reported.
  // 40 units are kept for the words and the date around it, so a title of emoji does not push the date out.
  const sharedTitle = shareableLine(readText(input, 'meetingTitle'), 140, MEETING_PORTAL_UPDATE_TITLE_MAX - 40);
  const titleLeftOut = sharedTitle === null;
  const headingTitle = sharedTitle ?? '';

  const headingText =
    lang === 'vi'
      ? headingTitle
        ? `Cập nhật sau cuộc họp: ${headingTitle}`
        : 'Cập nhật tiến độ cuộc họp'
      : headingTitle
        ? `Meeting status update: ${headingTitle}`
        : 'Project meeting update';
  const title = cutText(dateDisplay ? `${headingText} (${dateDisplay})` : headingText, MEETING_PORTAL_UPDATE_TITLE_MAX);

  const sections: string[] = [];
  // The free-text summary is the team's own account of the talk and is not prefilled (#7194); only what the meeting decided and the accepted items go in, and only when they hold no contact or amount.
  const summaryLeftOut = plainText(readText(input, 'summary'), 2400).text !== '';
  const keptOutCount = (key: 'decisionsKeptOut' | 'itemsKeptOut'): number => {
    const raw = readField(input, key);
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
  };
  let linesLeftOut = keptOutCount('decisionsKeptOut') + keptOutCount('itemsKeptOut');
  const shareable = (raw: string, max: number): string => {
    const line = shareableLine(raw, max);
    if (line === null) linesLeftOut += 1;
    return line ?? '';
  };

  const rawDecisions = readField(input, 'decisions');
  const decisions: string[] = [];
  const decisionCount = readLength(rawDecisions, MEETING_PORTAL_UPDATE_DECISIONS_MAX);
  for (let i = 0; i < decisionCount; i += 1) {
    const text = shareable(readText(rawDecisions, i), 300);
    if (text) decisions.push(`- ${text}`);
  }
  if (decisions.length > 0) {
    const header = lang === 'vi' ? 'Các nội dung đã thống nhất:' : 'Agreed decisions:';
    sections.push([header, ...decisions].join('\n'));
  }

  const rawItems = readField(input, 'items');
  const items: string[] = [];
  const itemCount = readLength(rawItems, MEETING_PORTAL_UPDATE_ITEMS_MAX);
  for (let i = 0; i < itemCount; i += 1) {
    const item = readField(rawItems, i);
    const text = shareable(readText(item, 'title'), 260);
    if (!text) continue;
    const due = formatDayDisplay(readText(item, 'whenDate'), lang);
    if (due) items.push(lang === 'vi' ? `- ${text} (dự kiến ${due})` : `- ${text} (target ${due})`);
    else items.push(`- ${text}`);
  }
  if (items.length > 0) {
    const header = lang === 'vi' ? 'Các bước tiếp theo:' : 'Next deliverables:';
    sections.push([header, ...items].join('\n'));
  }

  const bodyMd = cutText(sections.join('\n\n').trim(), MEETING_PORTAL_UPDATE_BODY_MAX);

  const maxLinesLeftOut = MEETING_PORTAL_UPDATE_DECISIONS_MAX + MEETING_PORTAL_UPDATE_ITEMS_MAX;
  return {
    title,
    bodyMd,
    leftOut: { summary: summaryLeftOut, ...(titleLeftOut ? { title: true as const } : {}), lines: Math.min(linesLeftOut, maxLinesLeftOut) },
  };
}
