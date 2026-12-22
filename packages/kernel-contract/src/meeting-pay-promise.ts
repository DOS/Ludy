// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic payment-promise detection from published meeting minutes (#6098 step 1, AI off compatible):
// reads only published decisions and action items, verifies that any proposed pause date is
// literally written in the cited line and within Finance's pause bound (730 days), and never carries money amounts.
import { z } from 'zod';
import { zId } from './schemas.ts';

// The most linked customer parties checked for a single meeting.
export const PAY_PROMISE_PARTIES_MAX = 20;
// Mirrors Finance's PAUSE_MAX_DAYS (modules/finance/src/collection-settings.ts).
export const PAY_PROMISE_PAUSE_MAX_DAYS = 730;
// Covers RESULT_DECISION_MAX (500) cleanly without truncating a date at the boundary.
export const PAY_PROMISE_CITED_LINE_MAX = 600;
// The most published lines passed to the member-Vy pay-promise check (#6098 step 2).
export const PAY_PROMISE_LINES_MAX = 40;
// Raw UTF-16 length read from one line before any normalization: a 600-character line fits in decomposed form with room for invisible characters.
const RAW_TEXT_MAX = 4_096;
// Well above the published decisions and action items one meeting can hold. A longer list is refused as a whole, never cut: a cut could hide a second, conflicting date.
const LINES_SCAN_MAX = 2_000;
const AMOUNT_TEXT_MAX = 256;

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isRealDay(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= (month === 2 && leap ? 29 : (MONTH_DAYS[month - 1] as number));
}

// A YYYY-MM-DD text that names a day of the Gregorian calendar ('2026-02-31' does not).
function isValidCalendarDay(day: unknown): day is string {
  if (typeof day !== 'string' || !ISO_DAY_RE.test(day)) return false;
  return isRealDay(Number(day.slice(0, 4)), Number(day.slice(5, 7)), Number(day.slice(8, 10)));
}

const zCalendarDay = z.string().regex(ISO_DAY_RE).refine(isValidCalendarDay, 'Not a calendar day');

export const zPayPromiseParty = z.strictObject({
  partyId: zId,
  name: z.string().min(1),
  pausedUntil: zCalendarDay.nullable(),
});
export type PayPromiseParty = z.infer<typeof zPayPromiseParty>;

export const zPayPromiseSourceKind = z.enum(['decision', 'action_item']);
export type PayPromiseSourceKind = z.infer<typeof zPayPromiseSourceKind>;

export const zPayPromiseProposal = z.strictObject({
  promisedOn: zCalendarDay,
  citedLine: z.string().min(1).max(PAY_PROMISE_CITED_LINE_MAX),
  sourceKind: zPayPromiseSourceKind,
  sourceIndex: z.number().int().min(0).nullable(),
  itemId: zId.nullable(),
});
export type PayPromiseProposal = z.infer<typeof zPayPromiseProposal>;

export const zPayPromiseCheckOutput = z.strictObject({
  meetingId: zId,
  parties: z.array(zPayPromiseParty).max(PAY_PROMISE_PARTIES_MAX),
  proposal: zPayPromiseProposal.nullable(),
});
export type PayPromiseCheckOutput = z.infer<typeof zPayPromiseCheckOutput>;

export const zPayPromiseFactsLine = z.strictObject({
  sourceKind: zPayPromiseSourceKind,
  sourceIndex: z.number().int().min(0).nullable(),
  itemId: zId.nullable(),
  text: z.string(),
  whenDrafted: z.string().nullable().optional(),
});
export type PayPromiseFactsLine = z.infer<typeof zPayPromiseFactsLine>;

export const zPayPromiseFacts = z.strictObject({
  meetingDay: zCalendarDay,
  today: zCalendarDay,
  maxDay: zCalendarDay,
  language: z.enum(['vi', 'en']),
  overdueInvoiceCount: z.number().int().min(0),
  lines: z.array(zPayPromiseFactsLine).max(PAY_PROMISE_LINES_MAX),
  parties: z.array(zPayPromiseParty).max(PAY_PROMISE_PARTIES_MAX),
});
export type PayPromiseFacts = z.infer<typeof zPayPromiseFacts>;

export const zPayPromiseVyAnswer = z.strictObject({
  state: z.enum(['found', 'none', 'failed']),
  errorCode: z.string().nullable(),
  proposal: zPayPromiseProposal.nullable(),
  parties: z.array(zPayPromiseParty).max(PAY_PROMISE_PARTIES_MAX),
  dropped: z.number().int().min(0).max(1000),
});
export type PayPromiseVyAnswer = z.infer<typeof zPayPromiseVyAnswer>;

export interface PayPromiseLineInput {
  sourceKind: PayPromiseSourceKind;
  sourceIndex: number | null;
  itemId: string | null;
  text: string;
  whenDrafted?: string | null;
}

const DAY_MS = 86_400_000;

const INTERNAL_REMINDER_PHRASES = [
  'gui nhac',
  'goi nhac',
  'nhan nhac',
  'can nhac',
  'phai nhac',
  'nho nhac',
  'tu nhac',
  'cho nhac',
  'nhac nho',
  'loi nhac',
  'tin nhac',
  'thu nhac',
  'email nhac',
  'thong bao nhac',
  'lich nhac',
  'tao nhac',
  'dat nhac',
  'nhac minh',
  'thuc giuc',
  'giuc khach',
  'doi no',
  'gui de nghi thanh toan',
  'gui yeu cau thanh toan',
  'gui thong bao thu no',
  'gui thong bao nhac no',
  'gui email nhac no',
  'send payment request',
  'request payment',
  'send dunning',
  'follow up',
  'followup',
  'following up',
] as const;

const INTERNAL_REMINDER_RE =
  /\b(?:remind(?:er|ers|ing|ed)?|chase|nhac\s+(?:nho|khach|ben\s+mua|doi\s+tac|thanh\s+toan|chuyen|tra|nop|tat\s+toan|no|cong\s+no|thu\s+(?:no|tien|cong\s+no|hoa\s+don)|hoa\s+don|han|viec|lich|ke\s+toan|nhan\s+vien|sale))\b/u;

const INTERNAL_TASK_CHECK_RE =
  /(?:^|\s)(?:can|phai|se|de|viec)?\s*(?:theo doi|kiem tra|doi soat|doi chieu|ra soat|xac minh|check|verify|reconcile|monitor|track)\s+(?:on\s+|the\s+|for\s+|viec\s+|tinh hinh\s+|tien do\s+|lai\s+|xem\s+)?(?:khach\s+|customer\s+)?(?:thanh toan|chuyen khoan|chuyen tien|tra no|tra tien|nop tien|tat toan|cong no|payment|wire|transfer|remittance|settlement|pay)\b/u;

const NEGATED_PAYMENT_PHRASES = [
  'khong thanh toan',
  'chua thanh toan',
  'tu choi thanh toan',
  'khong chuyen khoan',
  'chua chuyen khoan',
  'khong chuyen tien',
  'chua chuyen tien',
  'khong tra',
  'chua tra',
  'khong tat toan',
  'chua tat toan',
  'do not pay',
  'don t pay',
  'won t pay',
  'will not pay',
  'cannot pay',
  'can t pay',
  'unable to pay',
  'refuse to pay',
  'refused to pay',
  'not paying',
  'not pay',
] as const;

const PAYMENT_PHRASES = [
  'thanh toan',
  'chuyen khoan',
  'chuyen tien',
  'tra no',
  'tra tien',
  'hen tra',
  'tat toan',
  'nop tien',
  'tra hoa don',
  'bank transfer',
  'transfer funds',
  'payment',
  'pay',
  'wire',
  'remittance',
  'remit',
  'settlement',
  'settle',
] as const;

const VI_WEEKDAYS_NFC: ReadonlyArray<readonly [string, number]> = [
  ['thứ hai', 1],
  ['thứ ba', 2],
  ['thứ tư', 3],
  ['thứ năm', 4],
  ['thứ sáu', 5],
  ['thứ bảy', 6],
  ['thứ bẩy', 6],
  ['chủ nhật', 0],
];

const EN_WEEKDAYS: ReadonlyArray<readonly [string, number]> = [
  ['monday', 1],
  ['tuesday', 2],
  ['wednesday', 3],
  ['thursday', 4],
  ['friday', 5],
  ['saturday', 6],
  ['sunday', 0],
];

const UNACCENTED_VI_WEEKDAYS: ReadonlyArray<readonly [string, number]> = [
  ['thu hai', 1],
  ['thu ba', 2],
  ['thu tu', 3],
  ['thu nam', 4],
  ['thu sau', 5],
  ['thu bay', 6],
  ['chu nhat', 0],
];

const HAS_VI_DIACRITICS_RE =
  /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/iu;

const ORDINAL_BEFORE_WEEKDAY = new Set(['lan', 'dot', 'ky', 'muc', 'phan', 'buoc', 'theo']);
const FRACTION_BEFORE_DM = new Set(['dot', 'lan', 'ky', 'phan', 'ty', 'le', 'chiem', 'muc']);
const DATE_CUE_BEFORE_DM = new Set(['ngay', 'hom', 'vao', 'truoc', 'den', 'toi', 'han', 'tu', 'on', 'by', 'before', 'until', 'due', 'date', 'dated']);

function isLikelyFractionMatch(folded: string, matchIndex: number, dayNum: number, monthNum: number): boolean {
  const beforeWords = paddedWords(folded.slice(0, matchIndex)).trim().split(' ');
  const prevWord = beforeWords[beforeWords.length - 1] ?? '';
  if (FRACTION_BEFORE_DM.has(prevWord) && dayNum <= monthNum) return true;
  if (dayNum >= 1 && dayNum <= 4 && monthNum >= 2 && monthNum <= 5 && dayNum < monthNum) {
    return !DATE_CUE_BEFORE_DM.has(prevWord);
  }
  return false;
}

function hasNonOrdinalPhrase(foldedWords: string, unaccentedPhrase: string): boolean {
  const needle = ` ${unaccentedPhrase} `;
  let from = 0;
  while (true) {
    const idx = foldedWords.indexOf(needle, from);
    if (idx < 0) return false;
    const beforeWords = foldedWords.slice(0, idx).trim().split(/\s+/u);
    const prevWord = beforeWords[beforeWords.length - 1] ?? '';
    const afterStart = idx + needle.length;
    const afterRest = foldedWords.slice(afterStart).trim();
    const isPriorityPhrase = unaccentedPhrase === 'thu tu' && afterRest.startsWith('uu tien');
    if (!ORDINAL_BEFORE_WEEKDAY.has(prevWord) && !isPriorityPhrase) {
      return true;
    }
    from = idx + 1;
  }
}

const WEEK_MODIFIERS = ['tuan', 'next', 'last', 'previous'] as const;

// The character classes below are code-point ranges because Hermes (the mobile app's engine) has no reliable support for Unicode property escapes or lookbehind.

function inRanges(code: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  for (const [from, to] of ranges) {
    if (code < from) return false;
    if (code <= to) return true;
  }
  return false;
}

// Format characters (BiDi marks, zero-width characters, tags), variation selectors, blank fillers and lone surrogates: nothing a reader sees. Ascending.
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x0600, 0x0605],
  [0x061c, 0x061c],
  [0x06dd, 0x06dd],
  [0x070f, 0x070f],
  [0x0890, 0x0891],
  [0x08e2, 0x08e2],
  [0x115f, 0x1160],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xd800, 0xdfff],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff9, 0xfffb],
  [0x110bd, 0x110bd],
  [0x110cd, 0x110cd],
  [0x13430, 0x1343f],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];

// Combining marks of the scripts a Ludy text is likely to hold; every Vietnamese mark is in the first range. Ascending.
const MARK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0300, 0x036f],
  [0x0483, 0x0489],
  [0x0591, 0x05bd],
  [0x05bf, 0x05bf],
  [0x05c1, 0x05c2],
  [0x05c4, 0x05c5],
  [0x05c7, 0x05c7],
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0670, 0x0670],
  [0x06d6, 0x06dc],
  [0x06df, 0x06e4],
  [0x06e7, 0x06e8],
  [0x06ea, 0x06ed],
  [0x0900, 0x0903],
  [0x093a, 0x093c],
  [0x093e, 0x094f],
  [0x0951, 0x0957],
  [0x0962, 0x0963],
  [0x0e31, 0x0e31],
  [0x0e34, 0x0e3a],
  [0x0e47, 0x0e4e],
  [0x1ab0, 0x1ace],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20f0],
  [0x302a, 0x302f],
  [0x3099, 0x309a],
  [0xfe20, 0xfe2f],
];

// Letters without an upper and lower case, and digits and other numbers past ASCII. Ascending.
const UNCASED_WORD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00aa, 0x00aa],
  [0x00b2, 0x00b3],
  [0x00b9, 0x00ba],
  [0x00bc, 0x00be],
  [0x00c0, 0x00d6],
  [0x00d8, 0x00f6],
  [0x00f8, 0x02c1],
  [0x02c6, 0x02d1],
  [0x02e0, 0x02e4],
  [0x05d0, 0x05ea],
  [0x05ef, 0x05f2],
  [0x0620, 0x064a],
  [0x0660, 0x0669],
  [0x066e, 0x066f],
  [0x0671, 0x06d3],
  [0x06d5, 0x06d5],
  [0x06e5, 0x06e6],
  [0x06ee, 0x06fc],
  [0x06ff, 0x06ff],
  [0x0904, 0x0939],
  [0x093d, 0x093d],
  [0x0950, 0x0950],
  [0x0958, 0x0961],
  [0x0966, 0x096f],
  [0x0971, 0x0980],
  [0x0e01, 0x0e30],
  [0x0e32, 0x0e33],
  [0x0e40, 0x0e46],
  [0x0e50, 0x0e59],
  [0x1100, 0x11ff],
  [0x1d00, 0x1dbf],
  [0x2070, 0x2071],
  [0x2074, 0x2079],
  [0x207f, 0x2089],
  [0x2090, 0x209c],
  [0x2150, 0x2189],
  [0x2460, 0x249b],
  [0x24ea, 0x24ff],
  [0x2776, 0x2793],
  [0x3005, 0x3007],
  [0x3021, 0x3029],
  [0x3041, 0x3096],
  [0x309d, 0x309f],
  [0x30a1, 0x30fa],
  [0x30fc, 0x30ff],
  [0x3131, 0x318e],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xff10, 0xff19],
  [0xff66, 0xffbe],
  [0x1d400, 0x1d7ff],
  [0x20000, 0x323af],
];

function isControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function isWordChar(ch: string, code: number): boolean {
  if (code < 0x80) return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
  if (inRanges(code, UNCASED_WORD_RANGES)) return true;
  // Circled letters have a case but are symbols, not letters.
  if (code >= 0x24b6 && code <= 0x24e9) return false;
  return ch.toLowerCase() !== ch.toUpperCase() && !inRanges(code, MARK_RANGES);
}

function replaceHidden(text: string, invisibleAs: '' | ' ', controlAs: '' | ' '): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (isControlCode(code)) out += controlAs;
    else if (inRanges(code, INVISIBLE_RANGES)) out += invisibleAs;
    else out += ch;
  }
  return out.normalize('NFC');
}

// Invisible characters go without leaving a space, so "kh<zero width space>ông" is read as the word a person sees, and only then is the text composed.
function stripInvisibleAndSelectors(text: string): string {
  return replaceHidden(text, '', ' ');
}

function oneLine(text: string): string {
  return stripInvisibleAndSelectors(text).replace(/\s+/gu, ' ').trim();
}

function foldClean(clean: string): string {
  let out = '';
  for (const ch of clean.normalize('NFD')) {
    if (ch === 'đ' || ch === 'Đ') out += 'd';
    else if (!inRanges(ch.codePointAt(0) as number, MARK_RANGES)) out += ch;
  }
  return out.toLowerCase();
}

function foldForMatch(text: string): string {
  return foldClean(stripInvisibleAndSelectors(text));
}

function paddedWords(folded: string): string {
  let out = ' ';
  for (const ch of folded) {
    if (isWordChar(ch, ch.codePointAt(0) as number)) out += ch;
    else if (!out.endsWith(' ')) out += ' ';
  }
  return out.endsWith(' ') && out !== ' ' ? out : `${out} `;
}

function validCalendarDay(year: number, month: number, day: number): string | null {
  if (year < 2000 || year > 2100) return null;
  if (!isRealDay(year, month, day)) return null;
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

// The year of a day this file reasons about (2000 to 2100), or null.
function supportedDayYear(day: unknown): number | null {
  if (!isValidCalendarDay(day)) return null;
  const year = Number(day.slice(0, 4));
  return year >= 2000 && year <= 2100 ? year : null;
}

// Offsets stay within the pause bound, so the result is always a date that can be written as YYYY-MM-DD.
function addDays(day: string, days: number): string | null {
  if (supportedDayYear(day) === null) return null;
  if (!Number.isInteger(days) || Math.abs(days) > PAY_PROMISE_PAUSE_MAX_DAYS) return null;
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

// String-only positive decimal amount check (avoids IEEE-754 floating point on money).
export function hasPositiveDecimalAmount(amount: string): boolean {
  if (typeof amount !== 'string' || amount.length > AMOUNT_TEXT_MAX) return false;
  const trimmed = amount.trim();
  return /^\+?\d+(?:\.\d+)?$/u.test(trimmed) && /[1-9]/u.test(trimmed);
}

function hasInternalReminderWording(words: string): boolean {
  for (const phrase of INTERNAL_REMINDER_PHRASES) {
    if (words.includes(` ${phrase} `)) return true;
  }
  return INTERNAL_REMINDER_RE.test(words) || INTERNAL_TASK_CHECK_RE.test(words);
}

function isRefusedWording(words: string): boolean {
  return hasInternalReminderWording(words) || NEGATED_PAYMENT_PHRASES.some((neg) => words.includes(` ${neg} `));
}

export function isPayPromiseLine(text: string): boolean {
  if (typeof text !== 'string' || text.length > RAW_TEXT_MAX) return false;
  const clean = stripInvisibleAndSelectors(text);
  const words = paddedWords(foldClean(clean));
  if (words.trim() === '') return false;
  if (isRefusedWording(words)) return false;
  // A hidden character can also stand where a space belongs ("không<zero width space>thanh toán") or a control character inside a word: a refusal under either reading counts.
  for (const variant of [replaceHidden(text, ' ', ' '), replaceHidden(text, '', '')]) {
    if (variant !== clean && isRefusedWording(paddedWords(foldClean(variant)))) return false;
  }
  return PAYMENT_PHRASES.some((phrase) => words.includes(` ${phrase} `));
}

function explicitDatesConflictWithRelative(
  explicitSet: ReadonlySet<string>,
  dayRelativeSet: ReadonlySet<string>,
  matchedWeekdays: ReadonlySet<number>,
  modifiers: { hasPastWeek: boolean; hasNextWeek: boolean; hasThisWeek: boolean; hasAnyWeekModifier: boolean },
  meetingDay: string,
): boolean {
  if (modifiers.hasPastWeek) return true;
  if (modifiers.hasNextWeek && modifiers.hasThisWeek) return true;
  if (dayRelativeSet.size > 0) {
    if (explicitSet.size !== 1) return true;
    for (const d of dayRelativeSet) {
      if (!explicitSet.has(d)) return true;
    }
  }
  if (modifiers.hasAnyWeekModifier && !modifiers.hasNextWeek && !modifiers.hasThisWeek && matchedWeekdays.size > 0) {
    return true;
  }
  if (modifiers.hasNextWeek || modifiers.hasThisWeek) {
    const meetingDow = new Date(`${meetingDay}T12:00:00Z`).getUTCDay();
    const weekMonday = addDays(meetingDay, -((meetingDow + 6) % 7));
    if (weekMonday === null) return true;
    const rangeStart = modifiers.hasNextWeek ? addDays(weekMonday, 7) : weekMonday;
    const rangeEnd = modifiers.hasNextWeek ? addDays(weekMonday, 13) : addDays(weekMonday, 6);
    if (rangeStart === null || rangeEnd === null) return true;
    for (const d of explicitSet) {
      if (d < rangeStart || d > rangeEnd) return true;
    }
  }
  if (matchedWeekdays.size > 0) {
    const explicitDows = new Set<number>();
    for (const d of explicitSet) {
      const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
      if (!matchedWeekdays.has(dow)) return true;
      explicitDows.add(dow);
    }
    for (const w of matchedWeekdays) {
      if (!explicitDows.has(w)) return true;
    }
  }
  return false;
}

// The match continues a longer number, path or code ("INV-2026-12-15"), so it is not a date of its own.
function isDateTail(folded: string, matchIndex: number, hyphenJoins: boolean): boolean {
  if (matchIndex === 0) return false;
  const prev = folded.charAt(matchIndex - 1);
  return (prev >= '0' && prev <= '9') || prev === '/' || (hyphenJoins && prev === '-');
}

export function extractDatesFromPayLine(text: string, meetingDay: string): { dates: string[]; invalid: boolean } {
  const my = supportedDayYear(meetingDay);
  if (my === null || typeof text !== 'string' || text.length > RAW_TEXT_MAX) return { dates: [], invalid: true };

  const folded = foldForMatch(text);
  const explicitSet = new Set<string>();
  let invalid = false;

  for (const m of folded.matchAll(/(\d{4})-(\d{1,2})-(\d{1,2})(?![\d/-])/gu)) {
    if (isDateTail(folded, m.index, true)) continue;
    const parsed = validCalendarDay(Number(m[1]), Number(m[2]), Number(m[3]));
    if (parsed === null) invalid = true;
    else explicitSet.add(parsed);
  }

  for (const m of folded.matchAll(/(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?![\d/])/gu)) {
    if (isDateTail(folded, m.index, false)) continue;
    const dayNum = Number(m[1]);
    const monthNum = Number(m[2]);
    if (!m[3] && isLikelyFractionMatch(folded, m.index, dayNum, monthNum)) {
      continue;
    }
    const year = m[3] ? Number(m[3]) : my;
    const parsed = validCalendarDay(year, monthNum, dayNum);
    if (parsed === null) invalid = true;
    else explicitSet.add(parsed);
  }

  for (const m of folded.matchAll(/\bngay\s+(\d{1,2})\s+thang\s+(\d{1,2})(?:\s+nam\s+(\d{4}))?\b/gu)) {
    const year = m[3] ? Number(m[3]) : my;
    const parsed = validCalendarDay(year, Number(m[2]), Number(m[1]));
    if (parsed === null) invalid = true;
    else explicitSet.add(parsed);
  }

  if (invalid) return { dates: [], invalid: true };

  const nfcLower = stripInvisibleAndSelectors(text).toLowerCase();
  const nfcWords = paddedWords(nfcLower);
  const words = paddedWords(folded);
  const has = (phrase: string): boolean => words.includes(` ${phrase} `);
  const hasViDiacritics = HAS_VI_DIACRITICS_RE.test(nfcLower);
  const dayRelativeSet = new Set<string>();

  if (has('hom nay') || has('today')) {
    dayRelativeSet.add(meetingDay);
  }
  if (has('ngay mai') || has('tomorrow')) {
    const nextDay = addDays(meetingDay, 1);
    if (nextDay !== null) dayRelativeSet.add(nextDay);
  }
  if (has('ngay kia')) {
    const dayAfterTomorrow = addDays(meetingDay, 2);
    if (dayAfterTomorrow !== null) dayRelativeSet.add(dayAfterTomorrow);
  }

  const matchedWeekdays = new Set<number>();
  for (const [phrase, weekday] of EN_WEEKDAYS) {
    if (has(phrase)) matchedWeekdays.add(weekday);
  }

  // Match accented Vietnamese weekday tokens on NFC lowercase first so words like "thứ tự" never match "thứ tư",
  // and guard ordinal phrases like "đợt thứ hai" / "theo thứ tự ưu tiên" across both accented and unaccented text.
  for (let i = 0; i < VI_WEEKDAYS_NFC.length; i += 1) {
    const [nfcPhrase, weekday] = VI_WEEKDAYS_NFC[i] as readonly [string, number];
    const unaccented = foldForMatch(nfcPhrase);
    if (nfcWords.includes(` ${nfcPhrase} `) && hasNonOrdinalPhrase(words, unaccented)) {
      matchedWeekdays.add(weekday);
    }
  }
  if (!hasViDiacritics) {
    for (const [phrase, weekday] of UNACCENTED_VI_WEEKDAYS) {
      if (hasNonOrdinalPhrase(words, phrase)) matchedWeekdays.add(weekday);
    }
  }

  const hasPastWeek =
    has('tuan truoc') || has('last week') || has('previous week') || EN_WEEKDAYS.some(([w]) => has(`last ${w}`) || has(`previous ${w}`));
  const hasNextWeek =
    has('tuan sau') || has('tuan toi') || has('sang tuan') || has('next week') || EN_WEEKDAYS.some(([w]) => has(`next ${w}`));
  const hasThisWeek = has('tuan nay') || has('this week') || EN_WEEKDAYS.some(([w]) => has(`this ${w}`));
  const hasAnyWeekModifier = WEEK_MODIFIERS.some((mod) => has(mod));

  if (explicitSet.size > 0) {
    if (
      explicitDatesConflictWithRelative(
        explicitSet,
        dayRelativeSet,
        matchedWeekdays,
        { hasPastWeek, hasNextWeek, hasThisWeek, hasAnyWeekModifier },
        meetingDay,
      )
    ) {
      return { dates: [], invalid: true };
    }
    return { dates: [...explicitSet], invalid: false };
  }

  const relativeSet = new Set<string>(dayRelativeSet);
  const meetingDow = new Date(`${meetingDay}T12:00:00Z`).getUTCDay();
  for (const weekday of matchedWeekdays) {
    const offset = ((weekday - meetingDow + 6) % 7) + 1;
    const target = addDays(meetingDay, offset);
    if (target !== null) relativeSet.add(target);
  }

  if (hasAnyWeekModifier && relativeSet.size > 0) {
    return { dates: [], invalid: true };
  }

  return { dates: [...relativeSet], invalid: false };
}

interface PayPromiseOptions {
  meetingDay: string;
  today: string;
  maxDays?: number;
  maxDay?: string;
}

// Copies the lines once, so a value cannot change between the check and the use. One unreadable line refuses the whole list: skipping it could hide a conflicting date.
function readLines(lines: unknown): PayPromiseLineInput[] | null {
  try {
    if (!Array.isArray(lines)) return null;
    const count = lines.length;
    if (count > LINES_SCAN_MAX) return null;
    const out: PayPromiseLineInput[] = [];
    for (let i = 0; i < count; i += 1) {
      const line = lines[i] as Partial<PayPromiseLineInput> | null | undefined;
      if (typeof line !== 'object' || line === null) return null;
      const { sourceKind, sourceIndex, itemId, text, whenDrafted } = line;
      if (typeof text !== 'string' || (sourceKind !== 'decision' && sourceKind !== 'action_item')) return null;
      out.push({
        sourceKind,
        sourceIndex: sourceIndex ?? null,
        itemId: itemId ?? null,
        text,
        whenDrafted: typeof whenDrafted === 'string' ? whenDrafted : null,
      });
    }
    return out;
  } catch {
    return null;
  }
}

function readBounds(opts: PayPromiseOptions): { meetingDay: string; today: string; maxDay: string } | null {
  try {
    const { meetingDay, today, maxDays, maxDay } = opts;
    if (supportedDayYear(meetingDay) === null || supportedDayYear(today) === null) return null;
    const last = resolveMaxDay({ today, ...(maxDays !== undefined ? { maxDays } : {}), ...(maxDay !== undefined ? { maxDay } : {}) });
    return last === null ? null : { meetingDay, today, maxDay: last };
  } catch {
    return null;
  }
}

function candidateTextForLine(line: PayPromiseLineInput, meetingDay: string): string | null {
  // Intent is read from the raw text, where a hidden character inside or between words still shows.
  if (!isPayPromiseLine(line.text)) return null;
  const cleaned = oneLine(line.text);

  const extracted = extractDatesFromPayLine(cleaned, meetingDay);
  let combined = cleaned;
  let raw = line.text;
  if (!extracted.invalid && extracted.dates.length === 0 && line.sourceKind === 'action_item' && typeof line.whenDrafted === 'string') {
    if (line.whenDrafted.length > RAW_TEXT_MAX) return null;
    const whenClean = oneLine(line.whenDrafted);
    if (whenClean !== '') {
      raw = `${line.text} (${line.whenDrafted})`;
      combined = `${cleaned} (${whenClean})`;
    }
  }

  // Reject lines whose untruncated normalized text exceeds PAY_PROMISE_CITED_LINE_MAX instead of slicing
  // in the middle of a date or negation, and verify payment intent on the combined string as well.
  // The length is in UTF-16 units, as zPayPromiseProposal counts it.
  if (combined.length > PAY_PROMISE_CITED_LINE_MAX) return null;
  if (!isPayPromiseLine(raw)) return null;
  return combined;
}

function resolveMaxDay(opts: { today: string; maxDays?: number; maxDay?: string }): string | null {
  const maxDays = opts.maxDays === undefined ? PAY_PROMISE_PAUSE_MAX_DAYS : opts.maxDays;
  if (!Number.isInteger(maxDays) || maxDays < 0) return null;
  const computed = addDays(opts.today, Math.min(maxDays, PAY_PROMISE_PAUSE_MAX_DAYS));
  if (computed === null) return null;
  if (opts.maxDay === undefined) return computed;
  if (!isValidCalendarDay(opts.maxDay)) return null;
  return opts.maxDay < computed ? opts.maxDay : computed;
}

export function detectPayPromise(
  lines: readonly PayPromiseLineInput[],
  opts: PayPromiseOptions,
): PayPromiseProposal | null {
  const bounds = readBounds(opts);
  const safeLines = readLines(lines);
  if (bounds === null || safeLines === null) return null;

  const uniqueDates = new Set<string>();
  let picked: PayPromiseProposal | null = null;

  for (const line of safeLines) {
    const citedLine = candidateTextForLine(line, bounds.meetingDay);
    if (citedLine === null) continue;

    const extracted = extractDatesFromPayLine(citedLine, bounds.meetingDay);
    if (extracted.invalid || extracted.dates.length > 1) return null;
    if (extracted.dates.length === 0) continue;

    const promisedOn = extracted.dates[0] as string;
    if (promisedOn < bounds.today || promisedOn > bounds.maxDay) continue;

    uniqueDates.add(promisedOn);
    if (uniqueDates.size > 1) return null;

    if (picked === null) {
      picked = {
        promisedOn,
        citedLine,
        sourceKind: line.sourceKind,
        sourceIndex: line.sourceIndex,
        itemId: line.itemId,
      };
    }
  }

  const parsed = zPayPromiseProposal.safeParse(picked);
  return uniqueDates.size === 1 && parsed.success ? parsed.data : null;
}

export function verifyPayPromiseProposal(
  proposal: PayPromiseProposal,
  lines: readonly PayPromiseLineInput[],
  opts: PayPromiseOptions,
): boolean {
  let checked: PayPromiseProposal;
  try {
    const parsed = zPayPromiseProposal.safeParse(proposal);
    if (!parsed.success) return false;
    checked = parsed.data;
  } catch {
    return false;
  }

  const bounds = readBounds(opts);
  const safeLines = readLines(lines);
  if (bounds === null || safeLines === null) return false;

  if (checked.promisedOn < bounds.today || checked.promisedOn > bounds.maxDay) return false;

  const lineMatches = safeLines.some((line) => candidateTextForLine(line, bounds.meetingDay) === checked.citedLine);
  if (!lineMatches) return false;
  if (!isPayPromiseLine(checked.citedLine)) return false;

  const extracted = extractDatesFromPayLine(checked.citedLine, bounds.meetingDay);
  if (extracted.invalid || extracted.dates.length !== 1) return false;

  return extracted.dates[0] === checked.promisedOn;
}
