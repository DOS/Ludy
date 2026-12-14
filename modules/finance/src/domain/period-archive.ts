// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for period and fiscal-year archive scoping (#8733, BRIEF-2; Refs #8572).
import { monthBounds } from './month-close.ts';
import { quarterOfMonth } from './owner-tax-brief.ts';

export const PERIOD_ARCHIVE_FORMAT = 'ludy-period-archive-v1';

const MONTH_PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const QUARTER_PERIOD_RE = /^(\d{4})-Q([1-4])$/;
const YEAR_PERIOD_RE = /^(\d{4})$/;

/**
 * Returns the VAT cycle period ended by `month` (YYYY-MM), or null if `month` does not end a VAT cycle.
 * - Quarterly filers: ends a VAT cycle only on months 03, 06, 09, 12 -> `YYYY-Qn`.
 * - Monthly filers (or unset default): every month ends a VAT cycle -> `YYYY-MM`.
 */
export function vatPeriodEndedByMonth(
  month: string,
  vatFilingPeriod: 'month' | 'quarter' | null,
): string | null {
  if (!MONTH_PERIOD_RE.test(month)) return null;
  if (vatFilingPeriod === 'quarter') {
    const m = Number(month.slice(5, 7));
    if (m % 3 !== 0) return null;
    return `${month.slice(0, 4)}-Q${m / 3}`;
  }
  return month;
}

/**
 * Returns the `tax_filing_receipt.period` strings that belong to a locked month's period archive:
 * always `YYYY-MM`, plus `YYYY-Qn` when `month` is a quarter-end month (03, 06, 09, 12).
 */
export function taxFilingPeriodsForMonth(month: string): string[] {
  if (!MONTH_PERIOD_RE.test(month)) return [];
  const m = Number(month.slice(5, 7));
  if (m % 3 === 0) {
    return [month, quarterOfMonth(month)];
  }
  return [month];
}

/**
 * Returns true if a `tax_filing_receipt.period` (`YYYY-MM`, `YYYY-Qn`, or `YYYY`) belongs to the fiscal year
 * `[yearStart, yearEnd]` for fiscal year `year`.
 */
export function taxFilingPeriodInYearRange(
  period: string,
  year: number,
  yearStart: string,
  yearEnd: string,
): boolean {
  if (MONTH_PERIOD_RE.test(period)) {
    const bounds = monthBounds(period);
    return bounds.first >= yearStart && bounds.last <= yearEnd;
  }
  const quarterMatch = QUARTER_PERIOD_RE.exec(period);
  if (quarterMatch) {
    const qYear = quarterMatch[1];
    const qNum = Number(quarterMatch[2]);
    const startMonth = String((qNum - 1) * 3 + 1).padStart(2, '0');
    const endMonth = String(qNum * 3).padStart(2, '0');
    const qStart = `${qYear}-${startMonth}-01`;
    const qEnd = monthBounds(`${qYear}-${endMonth}`).last;
    return qStart <= yearEnd && qEnd >= yearStart;
  }
  const yearMatch = YEAR_PERIOD_RE.exec(period);
  if (yearMatch) {
    return Number(yearMatch[1]) === year;
  }
  return false;
}
