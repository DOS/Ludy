// SPDX-License-Identifier: AGPL-3.0-only
// What an entity's books switch between Circular 133 and Circular 99 looks like today (issue #1403 slice B1, #5309 non-December FY, #5310 switchback):
// the books in force, a choice for a year to come, why a switch is not offered earlier, and the first fiscal-year start it can start from.
// Pure, so it is tested without a database; books-regime.ts reads the facts and ludy_finance.set_books_regime() / revert_books_regime() enforce the same rules.
import { addCalendarDays, type BooksBlocker, type BooksRegimeCode, type BooksRegimeEntity } from '@ludy/kernel-contract';

// Circular 99 applies to fiscal years starting on or after 2026-01-01 (Art. 31(1)).
const TT99_FIRST_YEAR = 2026;

export interface BooksRow {
  regime: string;
  chartVersion: string;
  effectiveFrom: string;
}

export interface OpeningEntry {
  id: string;
  entryDate: string;
  // Whether a reversal of it exists. Reversing it does not free the next fiscal year start: the reversal is dated on the opening's own date and counts under the same books row.
  reversed: boolean;
}

export interface SwitchFacts {
  today: string;
  fiscalYearEndMonth: number;
  rows: readonly BooksRow[];
  // The latest date of an entry that is not an opening entry (an opening entry's reversal included), or null.
  lastOrdinaryDate: string | null;
  openingEntries: readonly OpeningEntry[];
}

export type SwitchState = Pick<BooksRegimeEntity, 'regime' | 'chartVersion' | 'since' | 'scheduled' | 'nextSwitchDate' | 'nextSwitchRegime' | 'blockers'>;

const pad = (n: number) => String(n).padStart(2, '0');

function assertFiscalYearEndMonth(fiscalYearEndMonth: number): void {
  if (!Number.isInteger(fiscalYearEndMonth) || fiscalYearEndMonth < 1 || fiscalYearEndMonth > 12) {
    throw new Error(`not a fiscal year end month: ${fiscalYearEndMonth}`);
  }
}

function fiscalYearStartMonth(fiscalYearEndMonth: number): number {
  assertFiscalYearEndMonth(fiscalYearEndMonth);
  return (fiscalYearEndMonth % 12) + 1;
}

const isFiscalYearStart = (date: string, fiscalYearEndMonth: number) => date.slice(5) === `${pad(fiscalYearStartMonth(fiscalYearEndMonth))}-01`;

function addFiscalYears(date: string, years: number): string {
  const year = Number(date.slice(0, 4)) + years;
  return `${year}${date.slice(4)}`;
}

// The date that picks the chart of an entry: an opening entry is under the chart of the day after it.
export const openingChartDate = (entry: OpeningEntry) => addCalendarDays(entry.entryDate, 1);

// Earliest fiscal-year start on or after 2026-01-01 for `fiscalYearEndMonth`.
function earliestTt99Start(fiscalYearEndMonth: number): string {
  return `${TT99_FIRST_YEAR}-${pad(fiscalYearStartMonth(fiscalYearEndMonth))}-01`;
}

// The first fiscal-year start, not before 2026-01-01, strictly after a date (the guard refuses an entry on or after the start of a row).
export function firstFiscalYearStartAfter(date: string | null, fiscalYearEndMonth: number): string {
  const startMonth = fiscalYearStartMonth(fiscalYearEndMonth);
  const startMonthText = pad(startMonth);
  if (date === null) return `${TT99_FIRST_YEAR}-${startMonthText}-01`;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const candidateYear = month < startMonth ? year : year + 1;
  return `${Math.max(TT99_FIRST_YEAR, candidateYear)}-${startMonthText}-01`;
}

export function switchState(facts: SwitchFacts): SwitchState {
  assertFiscalYearEndMonth(facts.fiscalYearEndMonth);
  const rows = [...facts.rows].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  const inForce = [...rows].reverse().find((r) => r.effectiveFrom <= facts.today);
  const regime = inForce?.regime ?? 'tt133';
  const chartVersion = inForce?.chartVersion ?? '2026.1';
  const since = inForce?.effectiveFrom ?? null;
  // Every entry counts under a date: its own, except an opening entry, which counts a day later.
  const openingDates = facts.openingEntries.map(openingChartDate);
  const lastCounted = [facts.lastOrdinaryDate, ...openingDates].filter((d): d is string => d !== null).sort().at(-1) ?? null;
  const futureRows = rows.filter((r) => r.effectiveFrom > facts.today);
  const scheduledRow = futureRows[0];
  if (scheduledRow) {
    const scheduledRegime: BooksRegimeCode = scheduledRow.regime === 'tt99' ? 'tt99' : 'tt133';
    const prevRow = [...rows].reverse().find((r) => r.effectiveFrom < scheduledRow.effectiveFrom);
    const hasValidPredecessor = scheduledRegime === 'tt99' || prevRow?.regime === 'tt99';
    // cancel_books_regime refuses BOOKS_LATER_ROW if a later row exists, so only the sole/last future row is cancellable.
    const cancellable = futureRows.length === 1 && (lastCounted === null || lastCounted < scheduledRow.effectiveFrom) && hasValidPredecessor;
    const blockers: BooksBlocker[] = scheduledRegime === 'tt99' ? [{ code: 'ALREADY_TT99', effectiveFrom: scheduledRow.effectiveFrom }] : [];
    return {
      regime,
      chartVersion,
      since,
      scheduled: { regime: scheduledRegime, effectiveFrom: scheduledRow.effectiveFrom, cancellable },
      nextSwitchDate: null,
      nextSwitchRegime: null,
      blockers,
    };
  }
  const nextSwitchRegime: BooksRegimeCode = regime === 'tt99' ? 'tt133' : 'tt99';
  const earliestStart = earliestTt99Start(facts.fiscalYearEndMonth);
  const inForceHasMinPeriod =
    inForce !== undefined &&
    (inForce.regime === 'tt99' || rows.some((r) => r.effectiveFrom < inForce.effectiveFrom && r.regime === 'tt99'));
  const minPeriodStart = inForceHasMinPeriod && inForce ? addFiscalYears(inForce.effectiveFrom, 1) : null;
  const floorDate = minPeriodStart !== null && minPeriodStart > earliestStart ? minPeriodStart : earliestStart;
  const afterEntries = firstFiscalYearStartAfter(lastCounted, facts.fiscalYearEndMonth);
  const nextSwitchDate = afterEntries > floorDate ? afterEntries : floorDate;
  const blockers: BooksBlocker[] = [];
  if (minPeriodStart !== null && inForce && afterEntries < minPeriodStart) {
    const inForceRegime: BooksRegimeCode = inForce.regime === 'tt99' ? 'tt99' : 'tt133';
    blockers.push({
      code: 'MIN_PERIOD_REQUIRED',
      regime: inForceRegime,
      effectiveFrom: inForce.effectiveFrom,
      earliestSwitchDate: minPeriodStart,
      nextSwitchDate,
    });
  }
  if (lastCounted !== null && lastCounted >= floorDate) {
    blockers.push({ code: 'ENTRIES_ON_OR_AFTER', lastEntryDate: lastCounted, nextSwitchDate });
  }
  // An opening entry dated the day before a fiscal-year start that no other entry reaches: the one thing that keeps that year from being chosen.
  const blocking = facts.openingEntries
    .filter((o) => isFiscalYearStart(openingChartDate(o), facts.fiscalYearEndMonth) && openingChartDate(o) >= floorDate && (facts.lastOrdinaryDate === null || facts.lastOrdinaryDate < openingChartDate(o)))
    .sort((a, b) => a.entryDate.localeCompare(b.entryDate))[0];
  if (blocking) {
    blockers.push({ code: 'OPENING_ENTRY_BLOCKS', entryId: blocking.id, entryDate: blocking.entryDate, reversed: blocking.reversed, nextSwitchDate });
  }
  return { regime, chartVersion, since, scheduled: null, nextSwitchDate, nextSwitchRegime, blockers };
}
