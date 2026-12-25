// SPDX-License-Identifier: AGPL-3.0-only
// The pure parts of the quarter card on the Kế toán Tổng quan (#5183, #12787): the quarters the picker offers,
// Global-safe local calendar date resolution, and how a label reads.
import {
  QUARTER_SUMMARY_PICKER_QUARTERS,
  vietnamToday,
  type QuarterSummaryFigure,
  type QuarterTrend,
} from '@ludy/kernel-contract';

/** Local calendar date ('YYYY-MM-DD') in the user's own time zone, falling back to Vietnam today on an invalid Date. */
export function localCalendarToday(now: Date = new Date()): string {
  if (Number.isNaN(now.getTime())) return vietnamToday();
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Resolves the reference 'YYYY-MM-DD' date for quarter defaults:
 * - Vietnam orgs: Vietnam calendar date (`vietnamToday`).
 * - Global orgs: the earlier of the user's local calendar date and `vietnamToday`, so users west of UTC+7
 *   never jump ahead of their own quarter end and users east of UTC+7 (e.g. SG/JP/AU) never request a quarter
 *   the server still treats as in-progress (avoiding 422 QUARTER_NOT_ENDED).
 */
export function quarterTodayForOrg(isGlobalOrg: boolean, now: Date = new Date()): string {
  const vn = vietnamToday(now);
  if (!isGlobalOrg) return vn;
  const local = localCalendarToday(now);
  return local < vn ? local : vn;
}

/** The quarters the picker offers: the last ones that have ended, the newest first (`today` is 'YYYY-MM-DD'). The running quarter is not offered: only an ended quarter is summed. */
export function pickerQuarters(today: string): string[] {
  const year = Number(today.slice(0, 4));
  const here = year * 4 + Math.floor((Number(today.slice(5, 7)) - 1) / 3);
  return Array.from({ length: QUARTER_SUMMARY_PICKER_QUARTERS }, (_, i) => {
    const index = here - 1 - i;
    return `${Math.floor(index / 4)}-Q${(index % 4) + 1}`;
  });
}

/** The quarter the card opens on: the last one that has ended. */
export const defaultQuarter = (today: string): string => pickerQuarters(today)[0] as string;

/** A quarter as parts for the screen's own words ("Quarter 3 of 2026"). */
export function quarterParts(quarter: string): { year: string; n: string } {
  return { year: quarter.slice(0, 4), n: quarter.slice(6) };
}

export const TREND_ARROW: Record<QuarterTrend, string> = { rose: '▲', fell: '▼', steady: '■', first_time: '●', none: '' };

/** Whether a row has any comparison to show: both labels none means there is nothing to say about it. */
export const hasComparison = (figure: Pick<QuarterSummaryFigure, 'vsPrevious' | 'vsLastYear'>): boolean => figure.vsPrevious !== 'none' || figure.vsLastYear !== 'none';
