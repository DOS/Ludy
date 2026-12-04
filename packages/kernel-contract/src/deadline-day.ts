// SPDX-License-Identifier: AGPL-3.0-only
// The last day of a tax filing or payment deadline that falls on a day off is the next working day (Decree 252/2026/NĐ-CP,
// Article 3(7), from 2026-07-01; before that the Civil Code 2015, Article 148(5)). The date shown must never be later than the real one,
// because a late return is fined, so a day counts as a day off only when the law or a notice we can cite says so (issue #2143):
// - a Saturday or a Sunday, unless the year's file lists it as a day worked in exchange for another (days-off/);
// - one of the fixed statutory holidays of Labor Code 45/2019/QH14, Article 112(1): 1 January, 30 April, 1 May, 2 September;
// - a day the year's days-off file lists, each with its source: Tết, the Hùng Kings day, the National Day neighbour, the make-up days of a
//   notice, a one-off day (the Government fixes Tết and National Day each year, Article 112(3); the Ministry of Home Affairs' notice comes
//   about four months before Tết).
// Nothing is guessed: a year with no file has only the fixed holidays and the weekend, so a Tết not yet announced and a make-up day not yet
// given (a holiday on a weekend, Article 111(3), is made up by a notice) are working days and the date shown is the earlier one.
// The table of the shared calendar (holidays.ts, read by booking, interview windows, attendance and the unusual-entries control) is not used here, and neither is it by the invoice cut-off (isStatutoryDayOff below, #6385).
// Dates are calendar dates (YYYY-MM-DD) in Vietnam time.
import { isListedDayOff, isListedDayOfPolicy, isWorkedWeekendDay } from './days-off/index.ts';
import { isFixedHoliday } from './holidays.ts';

const DAY_MS = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);

function parseDate(text: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`not a calendar date: ${text}`);
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || iso(date) !== text) throw new Error(`not a calendar date: ${text}`);
  return date;
}

/** True when the day is a day off for a tax deadline: a weekend not worked in exchange, a fixed statutory holiday, or a day the year's days-off file lists. */
export function isDayOff(date: string): boolean {
  const weekday = parseDate(date).getUTCDay();
  if (weekday === 0 || weekday === 6) return !isWorkedWeekendDay(date);
  return isFixedHoliday(date) || isListedDayOff(date);
}

/** The date itself when it is a working day, otherwise the next working day after it. */
export function onOrAfterWorkingDay(date: string): string {
  let day = parseDate(date);
  while (isDayOff(iso(day))) day = new Date(day.getTime() + DAY_MS);
  return iso(day);
}

/**
 * True when the day is a day off for a taxpayer's own working time, as an invoice cut-off counts it (#6385): a weekend not worked in exchange, a fixed statutory holiday, or a day the year's file lists as `statutory`
 * (the `statutoryOnly` policy of days-off/index.ts). It leaves out the days a notice adds for state offices (`compensatory`, `swapped`, `extra`), which a business may work: counting one as a day off would move a cut-off LATER
 * than the law allows and let a late invoice pass, while leaving it out only flags an in-time invoice, which the person answers with a reason. A Saturday worked in exchange counts as a working day for the same reason.
 * Nothing is guessed: a year with no file has only the fixed holidays and the weekend.
 */
export function isStatutoryDayOff(date: string): boolean {
  const weekday = parseDate(date).getUTCDay();
  if (weekday === 0 || weekday === 6) return !isWorkedWeekendDay(date);
  return isFixedHoliday(date) || isListedDayOfPolicy(date, 'statutoryOnly');
}

/** The first day after `date` (YYYY-MM-DD) that is not a day off in the sense of isStatutoryDayOff. */
export function nextStatutoryWorkingDay(date: string): string {
  let day = new Date(parseDate(date).getTime() + DAY_MS);
  while (isStatutoryDayOff(iso(day))) day = new Date(day.getTime() + DAY_MS);
  return iso(day);
}
