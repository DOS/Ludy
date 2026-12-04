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

export const zPayPromiseParty = z.strictObject({
  partyId: zId,
  name: z.string().min(1),
  pausedUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).nullable(),
});
export type PayPromiseParty = z.infer<typeof zPayPromiseParty>;

export const zPayPromiseSourceKind = z.enum(['decision', 'action_item']);
export type PayPromiseSourceKind = z.infer<typeof zPayPromiseSourceKind>;

export const zPayPromiseProposal = z.strictObject({
  promisedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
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
  meetingDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  maxDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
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
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;

const INTERNAL_REMINDER_PHRASES = [
  'gui nhac',
  'goi nhac',
  'nhan nhac',
  'nhac nho',
  'loi nhac',
  'tin nhac',
  'thu nhac',
  'email nhac',
  'thong bao nhac',
  'lich nhac',
  'tao nhac',
  'dat nhac',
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
  /\b(?:remind(?:er|ers|ing|ed)?|chase|nhac\s+(?:nho|khach|ben mua|doi tac|thanh toan|chuyen khoan|chuyen tien|tra|nop|tat toan|no|cong no|thu|hoa don|han|lai|viec))\b/u;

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
  const beforeWords = folded
    .slice(0, matchIndex)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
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

function stripInvisibleAndSelectors(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/[\uFE00-\uFE0F]/gu, '')
    .replace(/[\u{E0100}-\u{E01EF}]/gu, '');
}

function oneLine(text: string): string {
  return stripInvisibleAndSelectors(text).replace(/\s+/gu, ' ').trim();
}

function foldForMatch(text: string): string {
  return stripInvisibleAndSelectors(text)
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

function paddedWords(folded: string): string {
  return ` ${folded.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

function validCalendarDay(year: number, month: number, day: number): string | null {
  if (year < 2000 || year > 2100) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d.toISOString().slice(0, 10);
}

function addDays(day: string, days: number): string | null {
  if (!ISO_DAY_RE.test(day)) return null;
  const [y, mo, d] = day.split('-').map(Number);
  if (y === undefined || mo === undefined || d === undefined) return null;
  if (validCalendarDay(y, mo, d) === null) return null;
  const ms = Date.UTC(y, mo - 1, d) + days * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

// String-only positive decimal amount check (avoids IEEE-754 floating point on money).
export function hasPositiveDecimalAmount(amount: string): boolean {
  const trimmed = amount.trim();
  return /^\+?\d+(?:\.\d+)?$/u.test(trimmed) && /[1-9]/u.test(trimmed);
}

function hasInternalReminderWording(nfcLower: string, nfcWords: string, words: string): boolean {
  const hasViDiacritics = HAS_VI_DIACRITICS_RE.test(nfcLower);
  if (nfcWords.includes(' nhắc ') || (!hasViDiacritics && words.includes(' nhac ')) || words.startsWith(' nhac ')) {
    return true;
  }
  for (const phrase of INTERNAL_REMINDER_PHRASES) {
    if (words.includes(` ${phrase} `)) return true;
  }
  return INTERNAL_REMINDER_RE.test(words) || INTERNAL_TASK_CHECK_RE.test(words);
}

export function isPayPromiseLine(text: string): boolean {
  const nfcLower = stripInvisibleAndSelectors(text).toLowerCase();
  const nfcWords = paddedWords(nfcLower);
  const words = paddedWords(foldForMatch(text));
  if (words.trim() === '') return false;
  if (hasInternalReminderWording(nfcLower, nfcWords, words)) return false;
  for (const neg of NEGATED_PAYMENT_PHRASES) {
    if (words.includes(` ${neg} `)) return false;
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

export function extractDatesFromPayLine(text: string, meetingDay: string): { dates: string[]; invalid: boolean } {
  if (!ISO_DAY_RE.test(meetingDay)) return { dates: [], invalid: true };
  const [my, mmo, md] = meetingDay.split('-').map(Number);
  if (my === undefined || mmo === undefined || md === undefined || validCalendarDay(my, mmo, md) === null) {
    return { dates: [], invalid: true };
  }

  const folded = foldForMatch(text);
  const explicitSet = new Set<string>();
  let invalid = false;

  for (const m of folded.matchAll(/(?<![\d/-])(\d{4})-(\d{1,2})-(\d{1,2})(?![\d/-])/gu)) {
    const parsed = validCalendarDay(Number(m[1]), Number(m[2]), Number(m[3]));
    if (parsed === null) invalid = true;
    else explicitSet.add(parsed);
  }

  for (const m of folded.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?![\d/])/gu)) {
    const dayNum = Number(m[1]);
    const monthNum = Number(m[2]);
    if (!m[3] && isLikelyFractionMatch(folded, m.index ?? 0, dayNum, monthNum)) {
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

function candidateTextForLine(line: PayPromiseLineInput, meetingDay: string): string | null {
  const cleaned = oneLine(line.text);
  if (cleaned === '') return null;
  if (!isPayPromiseLine(cleaned)) return null;

  const extracted = extractDatesFromPayLine(cleaned, meetingDay);
  let combined = cleaned;
  if (!extracted.invalid && extracted.dates.length === 0 && line.sourceKind === 'action_item' && typeof line.whenDrafted === 'string') {
    const whenClean = oneLine(line.whenDrafted);
    if (whenClean !== '') {
      combined = `${cleaned} (${whenClean})`;
    }
  }

  // Reject lines whose untruncated normalized text exceeds PAY_PROMISE_CITED_LINE_MAX instead of slicing
  // in the middle of a date or negation, and verify payment intent on the combined string as well.
  if (Array.from(combined).length > PAY_PROMISE_CITED_LINE_MAX) return null;
  if (!isPayPromiseLine(combined)) return null;
  return combined;
}

function resolveMaxDay(opts: { today: string; maxDays?: number; maxDay?: string }): string | null {
  const computed = addDays(opts.today, opts.maxDays ?? PAY_PROMISE_PAUSE_MAX_DAYS);
  if (computed === null) return null;
  if (opts.maxDay === undefined) return computed;
  if (!ISO_DAY_RE.test(opts.maxDay)) return null;
  return opts.maxDay < computed ? opts.maxDay : computed;
}

export function detectPayPromise(
  lines: readonly PayPromiseLineInput[],
  opts: { meetingDay: string; today: string; maxDays?: number; maxDay?: string },
): PayPromiseProposal | null {
  const maxDay = resolveMaxDay(opts);
  if (maxDay === null || !ISO_DAY_RE.test(opts.meetingDay)) return null;

  const uniqueDates = new Set<string>();
  let picked: PayPromiseProposal | null = null;

  for (const line of lines) {
    const citedLine = candidateTextForLine(line, opts.meetingDay);
    if (citedLine === null) continue;

    const extracted = extractDatesFromPayLine(citedLine, opts.meetingDay);
    if (extracted.invalid || extracted.dates.length > 1) return null;
    if (extracted.dates.length === 0) continue;

    const promisedOn = extracted.dates[0] as string;
    if (promisedOn < opts.today || promisedOn > maxDay) continue;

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

  return uniqueDates.size === 1 ? picked : null;
}

export function verifyPayPromiseProposal(
  proposal: PayPromiseProposal,
  lines: readonly PayPromiseLineInput[],
  opts: { meetingDay: string; today: string; maxDays?: number; maxDay?: string },
): boolean {
  const parsed = zPayPromiseProposal.safeParse(proposal);
  if (!parsed.success) return false;

  const maxDay = resolveMaxDay(opts);
  if (maxDay === null || !ISO_DAY_RE.test(opts.meetingDay)) return false;

  if (proposal.promisedOn < opts.today || proposal.promisedOn > maxDay) return false;

  const lineMatches = lines.some((line) => candidateTextForLine(line, opts.meetingDay) === proposal.citedLine);
  if (!lineMatches) return false;
  if (!isPayPromiseLine(proposal.citedLine)) return false;

  const extracted = extractDatesFromPayLine(proposal.citedLine, opts.meetingDay);
  if (extracted.invalid || extracted.dates.length !== 1) return false;

  return extracted.dates[0] === proposal.promisedOn;
}
