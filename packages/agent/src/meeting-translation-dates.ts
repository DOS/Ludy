// SPDX-License-Identifier: AGPL-3.0-only
// The dates and weekdays of a translation against its original (meetings, #7157), a check of the member's Vy translating a meeting summary or transcript (meeting-translation.ts). The digit rules of
// that file read the groups of a figure, so "5/11" and "11/5" (or "14.11.2026" and "11.14.2026") hold the same groups and pass; a weekday is not a figure at all, so "thứ hai" written as "Tuesday" passes.
// Here a date is read as (day, month, year) from the numeric forms (dd/mm/yyyy, dd.mm.yyyy, dd-mm, yyyy-mm-dd), from Vietnamese "ngày 5 tháng 11 năm 2026" and from English month names ("November 5,
// 2026", "5th of November", "Nov 5"), and a weekday as an index (Monday is 1) from Vietnamese ("thứ hai", "thứ 2", "chủ nhật") and English. A numeric date is always read day first, on both sides: a
// translation that writes it month first reads as another date, which is the point (an ambiguous date in a meeting summary is a wrong one for half its readers). A translation that writes it month first is
// still marked, even when its numbers say so ("11.14.2026"). A SOURCE whose own numbers say the order is read that way when asked (`readOrder`, used for the source of a translation only): "11/25" can only be
// month first, so it is 25 November (#7173). A day or month of zero, a day past 31 and a dash pair with no year ("5-10 người") are no date.
// The check only says what it can see: a translation date that no source date holds, or a weekday the source does not hold, when each text has one. A date or weekday the translation leaves out is the
// digit rule's to find, and a form this file cannot read is silent. Linear scans and bounded patterns only: the text is a model's, and no pattern runs more than linearly on it.
import { safeNormalize } from './mark-run-cap.ts';

export interface DateMention {
  day: number;
  month: number;
  // Absent when the text does not write one; a two-digit year is read as 20xx.
  year?: number;
}

const MONTHS: Readonly<Record<string, number>> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};
const MONTH_WORDS = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join('|');

// A numeric date: year first (2026-11-14) or day first with the same separator twice or once. A separator is a slash, a dot or a dash; neither end touches another digit or a separator (so
// 1.250.000, 2024-2025 and a range of days like 5-10/11 are no dates). A dot date needs a four-digit year (14.11 is a figure), the others may leave the year out.
const NUMERIC = /(?<![\d.,/-])(?:(\d{4})([/.-])(\d{1,2})\2(\d{1,2})|(\d{1,2})([/.-])(\d{1,2})(?:\6(\d{4}|\d{2}))?)(?!\d|[/.-]\d)/gu;
const VIETNAMESE = /(?<!\d)(\d{1,2}) {1,3}tháng {1,3}(\d{1,2})(?: {1,3}năm {1,3}(\d{4}))?(?!\d)/gu;
const DAY_FIRST = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?(?: {1,3}of)? {1,3}(${MONTH_WORDS})\\b\\.?(?:,? {1,3}(\\d{4})(?!\\d))?`, 'giu');
const MONTH_FIRST = new RegExp(`\\b(${MONTH_WORDS})\\b\\.? {1,3}(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,? {1,3}(\\d{4})(?!\\d))?`, 'giu');

const asYear = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const year = Number(raw);
  return raw.length === 2 ? 2000 + year : year;
};
const mention = (day: string, month: number, year: string | undefined): DateMention => {
  const y = asYear(year);
  return y === undefined ? { day: Number(day), month } : { day: Number(day), month, year: y };
};

/** The dates a text writes, in the order of the forms (numeric, Vietnamese, English), as (day, month, year). NFKC, so full-width digits read as digits. */
export function datesIn(rawText: string, readOrder = false): DateMention[] {
  const text = safeNormalize(rawText, 'NFKC');
  const found: DateMention[] = [];
  for (const m of text.matchAll(NUMERIC)) {
    if (m[1] !== undefined) {
      found.push({ day: Number(m[4]), month: Number(m[3]), year: Number(m[1]) });
      continue;
    }
    const separator = m[6];
    const year = m[8];
    // 14.11 and 3.5 are figures; only a dot date with its year is a date. A dash pair with no year ("5-10 người") is a range, not a date (#7173).
    if (separator === '.' && (year === undefined || year.length !== 4)) continue;
    if (separator === '-' && year === undefined) continue;
    let day = Number(m[5]);
    let month = Number(m[7]);
    // A source's numbers can say the order: a second number past 12 is a day ("11/25"), so the first is the month, and two numbers past 12 are no date. A translation is read day first as before, so one that
    // writes a date month first is still another date. A zero or a day past 31 is no date on either side.
    if (readOrder && month > 12 && day <= 12) [day, month] = [month, day];
    if (day < 1 || day > 31 || month < 1 || (readOrder && month > 12)) continue;
    found.push(mention(String(day), month, year));
  }
  for (const m of text.matchAll(VIETNAMESE)) found.push(mention(m[1] as string, Number(m[2]), m[3]));
  for (const m of text.matchAll(DAY_FIRST)) found.push(mention(m[1] as string, MONTHS[(m[2] as string).toLowerCase()] as number, m[3]));
  for (const m of text.matchAll(MONTH_FIRST)) found.push(mention(m[2] as string, MONTHS[(m[1] as string).toLowerCase()] as number, m[3]));
  return found;
}

const sameDate = (a: DateMention, b: DateMention): boolean => a.day === b.day && a.month === b.month && (a.year === undefined || b.year === undefined || a.year === b.year);

const ENGLISH_WEEKDAYS: Readonly<Record<string, number>> = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7 };
const VIETNAMESE_WEEKDAYS: Readonly<Record<string, number>> = { hai: 1, ba: 2, tư: 3, năm: 4, sáu: 5, bảy: 6, '2': 1, '3': 2, '4': 3, '5': 4, '6': 5, '7': 6 };
const ENGLISH_WEEKDAY = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/gu;
// A noun an ordinal follows ("lần thứ ba" is the third time, "bước thứ hai" the second step): "thứ ba" after one is a number in a series, not Tuesday (#7173). Any other "thứ hai" is read as the weekday, as before.
const ORDINAL_NOUNS = 'lần|bước|đợt|vòng|hạng|phần|mục|điều|khoản|giải|hồi|chương|tập|câu|cấp|người|đứa|vị {1,3}trí|lý {1,3}do|tuần|tháng|năm|quý';
const VIETNAMESE_WEEKDAY = new RegExp(`(?<![\\p{L}\\p{N}])(?:(${ORDINAL_NOUNS}) {1,3})?thứ {1,3}(hai|ba|tư|năm|sáu|bảy|[2-7])(?![\\p{L}\\p{N}])`, 'gu');
const SUNDAY_VI = /(?<![\p{L}\p{N}])chủ {1,3}nhật(?![\p{L}\p{N}])/u;

/** The weekdays a text writes as indexes (Monday 1 to Sunday 7), from Vietnamese ("thứ hai", "thứ 2", "chủ nhật") and English (full names). */
export function weekdaysIn(rawText: string): Set<number> {
  const text = safeNormalize(rawText, 'NFKC').toLowerCase();
  const found = new Set<number>();
  for (const m of text.matchAll(ENGLISH_WEEKDAY)) found.add(ENGLISH_WEEKDAYS[m[1] as string] as number);
  for (const m of text.matchAll(VIETNAMESE_WEEKDAY)) {
    if (m[1] === undefined) found.add(VIETNAMESE_WEEKDAYS[m[2] as string] as number);
  }
  if (SUNDAY_VI.test(text)) found.add(7);
  return found;
}

/**
 * Whether a translation writes a date or a weekday the original does not hold: a date of the translation that no date of the original matches (day and month equal, years equal or one absent),
 * when both texts write at least one; or a weekday of the translation that the original does not write, when both write at least one. Silent when either text writes none of the kind.
 */
export function datesOrWeekdaysDiffer(source: string, translation: string): boolean {
  const written = datesIn(source, true);
  const claimed = datesIn(translation);
  if (written.length > 0 && claimed.some((date) => !written.some((w) => sameDate(w, date)))) return true;
  const sourceDays = weekdaysIn(source);
  const translatedDays = weekdaysIn(translation);
  return sourceDays.size > 0 && [...translatedDays].some((day) => !sourceDays.has(day));
}

/**
 * The same eyes for a line written from a transcript (#7180): one source against many sentences. Built once per source, it says of a line whether it writes a date with day and month swapped (the source
 * writes (month, day) and never (day, month)) or a weekday the source does not write, when the source writes at least one of the kind. A date the source does not hold in either order is not this check's
 * (the digit rules already look at figures), and a form this file cannot read is silent, so a line is refused only for the swap a reader cannot see.
 */
export function swappedDateGuard(source: string): (line: string, strictWeekday?: boolean) => boolean {
  return swappedDateGuardOver(heldDatesOf(source));
}

/** (#11460) The dates and weekdays of a source, read once: for guards that share a source (the recorder's notes) and add their own (the cited lines). */
export interface HeldDates {
  readonly written: readonly DateMention[];
  readonly days: ReadonlySet<number>;
}
export function heldDatesOf(source: string): HeldDates {
  return { written: datesIn(source), days: weekdaysIn(source) };
}

/** The same check as `swappedDateGuard`, over what several sources hold (each read once, by `heldDatesOf`). A date or a weekday that no single source writes is not held: the sources are not joined. */
export function swappedDateGuardOver(...held: readonly HeldDates[]): (line: string, strictWeekday?: boolean) => boolean {
  const written = held.flatMap((h) => h.written);
  const sourceDays = new Set<number>(held.flatMap((h) => [...h.days]));
  const has = (day: number, month: number): boolean => written.some((w) => w.day === day && w.month === month);
  return (line, strictWeekday = false) => {
    if (written.length > 0 && datesIn(line).some((d) => d.day !== d.month && !has(d.day, d.month) && has(d.month, d.day))) return true;
    return (sourceDays.size > 0 || strictWeekday) && [...weekdaysIn(line)].some((day) => !sourceDays.has(day));
  };
}
