// SPDX-License-Identifier: AGPL-3.0-only
// The registry of the yearly days-off files (issue #2143) and the two questions the tax deadline rule (deadline-day.ts) asks of it. A year with no
// file here has no listed day: only the fixed statutory holidays and the weekend count, so a year not yet announced never moves a deadline later than
// the law allows. Each October, add the next year's file from the Ministry's notice (see docs/integrations/tax-calendar.md) and list it below.
import { DAYS_OFF_2026 } from './2026.ts';
import { DAYS_OFF_2027 } from './2027.ts';
import { DAY_OFF_KINDS, type DayOffKind, type DaysOffYear } from './schema.ts';

export * from './schema.ts';

export const DAYS_OFF_YEARS: readonly DaysOffYear[] = [DAYS_OFF_2026, DAYS_OFF_2027];

/** The days-off file of a calendar year, or undefined when none has been added (the year is not announced). */
export function daysOffOfYear(year: number): DaysOffYear | undefined {
  return DAYS_OFF_YEARS.find((file) => file.year === year);
}

const listed = new Map<number, { off: Set<string>; worked: Set<string> }>();
function setsOf(year: number): { off: Set<string>; worked: Set<string> } {
  let sets = listed.get(year);
  if (!sets) {
    const file = daysOffOfYear(year);
    sets = { off: new Set(file?.days.map((d) => d.date)), worked: new Set(file?.workDays.map((d) => d.date)) };
    listed.set(year, sets);
  }
  return sets;
}

/** True when the year's file lists the day (YYYY-MM-DD) as a day off. */
export function isListedDayOff(date: string): boolean {
  return setsOf(Number(date.slice(0, 4))).off.has(date);
}

/** True when the year's file lists the day (a Saturday or a Sunday) as a working day worked in exchange for another. */
export function isWorkedWeekendDay(date: string): boolean {
  return setsOf(Number(date.slice(0, 4))).worked.has(date);
}

/**
 * The kinds of listed day each reader counts as a day off (#6385), one named policy per reader so that a second reader reuses the rule instead of writing its own condition.
 * - everyListedDay: the tax deadline rule (deadline-day.ts), because the tax authority is closed on every listed day.
 * - statutoryOnly: the invoice cut-off (isStatutoryDayOff in deadline-day.ts), which counts a day off only when it binds every business: a holiday of Labor Code Article 112(1) on the date a notice gives. A `compensatory`,
 *   `swapped` or `extra` day is left out: a notice adds those for state offices, a business may work them, and a day counted off wrongly moves a cut-off LATER than the law allows. A rest-day make-up that Article 111(3) may
 *   make owed to employees is left out too, on the same safe side; the accountant (#61) is asked.
 */
export const DAY_OFF_POLICIES = { everyListedDay: DAY_OFF_KINDS, statutoryOnly: ['statutory'] } as const satisfies Record<string, readonly DayOffKind[]>;
export type DayOffPolicy = keyof typeof DAY_OFF_POLICIES;

const ofPolicy = new Map<string, Set<string>>();
/** True when the year's file lists the day (YYYY-MM-DD) with a kind the policy counts. */
export function isListedDayOfPolicy(date: string, policy: DayOffPolicy): boolean {
  const year = Number(date.slice(0, 4));
  const key = `${policy}:${year}`;
  let days = ofPolicy.get(key);
  if (!days) {
    const kinds: readonly DayOffKind[] = DAY_OFF_POLICIES[policy];
    const file = daysOffOfYear(year);
    days = new Set(file ? file.days.filter((d) => kinds.includes(d.kind)).map((d) => d.date) : []);
    ofPolicy.set(key, days);
  }
  return days.has(date);
}
