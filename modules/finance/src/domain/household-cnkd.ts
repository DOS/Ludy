// SPDX-License-Identifier: AGPL-3.0-only
// Pure period and filing-deadline helpers for the 01/CNKD household return worksheet (#2518, #6875):
// - Quarterly (Decree 68/2026 Art. 8.3.a & Art. 10.1): last day of the first month after the quarter, moved to the next working day on weekends/holidays (Decree 252/2026 Art. 3(7)).
// - Monthly (Decree 68/2026 Art. 8.3.b & Art. 10.1, households with yearly revenue above 50 billion VND): 20th of the next month, moved to the next working day on weekends/holidays.
import { onOrAfterWorkingDay } from '@ludy/kernel-contract';
import { ledgerPeriod } from './ledger-reports.ts';

export interface CnkdPeriodSpec {
  kind: 'quarter' | 'month';
  periodKey: string;
  year: number;
  quarter?: 1 | 2 | 3 | 4;
  month?: number;
  from: string;
  to: string;
  dueDate: string;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const lastDayOfMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const clampedDate = (year: number, month: number, day: number) => `${year}-${pad2(month)}-${pad2(Math.min(day, lastDayOfMonth(year, month)))}`;

function nextMonth(year: number, month: number): [number, number] {
  return month === 12 ? [year + 1, 1] : [year, month + 1];
}

/** Resolve period bounds and filing due date for a quarterly or monthly 01/CNKD worksheet. */
export function cnkdPeriodSpec(input: { year: number; quarter?: 1 | 2 | 3 | 4; month?: number }): CnkdPeriodSpec {
  if (input.month !== undefined && input.quarter !== undefined) {
    throw new Error('cnkdPeriodSpec expects either quarter or month, not both');
  }
  if (input.month !== undefined) {
    const periodKey = `${input.year}-${pad2(input.month)}`;
    const bounds = ledgerPeriod(periodKey);
    const [dueYear, dueMonth] = nextMonth(input.year, input.month);
    const dueDate = onOrAfterWorkingDay(clampedDate(dueYear, dueMonth, 20));
    return { kind: 'month', periodKey, year: input.year, month: input.month, from: bounds.from, to: bounds.to, dueDate };
  }
  if (input.quarter !== undefined) {
    const periodKey = `${input.year}-Q${input.quarter}`;
    const bounds = ledgerPeriod(periodKey);
    const [dueYear, dueMonth] = nextMonth(input.year, input.quarter * 3);
    const dueDate = onOrAfterWorkingDay(clampedDate(dueYear, dueMonth, 31));
    return { kind: 'quarter', periodKey, year: input.year, quarter: input.quarter, from: bounds.from, to: bounds.to, dueDate };
  }
  throw new Error('cnkdPeriodSpec expects either quarter or month');
}

/** Whether a 01/CNKD period (quarter or month) ending on `to` has ended on `today` (both YYYY-MM-DD in Vietnam time). */
export const cnkdPeriodEnded = (to: string, today: string): boolean => to < today;
