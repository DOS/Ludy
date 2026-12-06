// SPDX-License-Identifier: AGPL-3.0-only
// The VAT rate card of marketplace sales (#4303 S3a): what the lib offers and what a saved row looks like on the screen. The server checks every rule again; these pin only what the screen chooses to show.
import { describe, expect, it } from 'vitest';
import { REDUCED_RATE_PERIODS, reducedRateRunEnd } from '@ludy/l10n-vn';
import { buildSuggestedSchedule, currentSchedule, draftProblem, draftToRow, periodEndHint, rowInForce, showPercent, suggestedRows, suggestionOffered, SUGGESTED_SCHEDULE } from '../src/lib/marketplace-vat-rate.ts';

const row = (effectiveFrom: string, vatPercent: string | null) => ({ effectiveFrom, method: vatPercent === null ? ('none' as const) : ('deduction' as const), vatPercent });

describe('marketplace VAT rate lib', () => {
  it('offers the suggestion only while the entity has no row, and writes nothing until the person has picked the method', () => {
    expect(suggestionOffered([])).toBe(true);
    expect(suggestionOffered([row('2026-01-01', '8')])).toBe(false);
    expect(suggestedRows([], '')).toEqual([]);
    expect(suggestedRows([], 'deduction')).toBe(SUGGESTED_SCHEDULE);
    expect(suggestedRows([], 'none')).toEqual([{ effectiveFrom: '2026-01-01', method: 'none', vatPercent: null }]);
    expect(suggestedRows([row('2026-01-01', '8')], 'deduction')).toEqual([]);
    expect(SUGGESTED_SCHEDULE.map((r) => `${r.effectiveFrom}:${r.vatPercent}`)).toEqual(['2026-01-01:8', '2027-01-01:10']);
  });

  it('reads the end of the reduced rate from the one table, so no date of the law is written in the app (#6640)', () => {
    const dayAfter = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    // The second row of the suggestion is the day after the end of the run of periods that covers its first day: the table's last period today.
    expect(SUGGESTED_SCHEDULE[1]?.effectiveFrom).toBe(dayAfter(reducedRateRunEnd(SUGGESTED_SCHEDULE[0]?.effectiveFrom ?? '') ?? ''));
    // Today the run is the table's last period (the table ends 2026-12-31); when a law change adds a row, this test and the pinned schedule above are updated with it.
    expect(REDUCED_RATE_PERIODS.at(-1)?.to).toBe('2026-12-31');
    // A period added to the table (an extension) moves the second row; nothing in the app changes.
    expect(buildSuggestedSchedule('2026-01-01', '2027-06-30').map((r) => `${r.effectiveFrom}:${r.vatPercent}`)).toEqual(['2026-01-01:8', '2027-07-01:10']);
    expect(buildSuggestedSchedule('2026-01-01', '2026-12-31').map((r) => `${r.effectiveFrom}:${r.vatPercent}`)).toEqual(['2026-01-01:8', '2027-01-01:10']);
    // The reduced rate does not apply on the first day: 10% from it, no 8% row.
    expect(buildSuggestedSchedule('2030-01-01', null).map((r) => `${r.effectiveFrom}:${r.vatPercent}`)).toEqual(['2030-01-01:10']);
  });

  it('finds the row in force on a date: the greatest date that has begun, the latest entry of that date', () => {
    const rows = [row('2026-01-01', '8'), row('2026-01-01', '80'), row('2027-01-01', '10')];
    expect(rowInForce(rows, '2025-12-31')).toBeNull();
    expect(rowInForce(rows, '2026-06-30')?.vatPercent).toBe('80');
    expect(rowInForce(rows, '2027-01-01')?.vatPercent).toBe('10');
  });

  it('shows the latest entry of each date, oldest date first, and keeps a corrected entry out of the schedule', () => {
    const entries = [row('2026-01-01', '8'), row('2026-01-01', '80'), row('2027-01-01', '10')];
    expect(currentSchedule(entries).map((r) => `${r.effectiveFrom}:${r.vatPercent}`)).toEqual(['2026-01-01:80', '2027-01-01:10']);
    expect(currentSchedule([])).toEqual([]);
  });

  it('says what is wrong with a row before it is sent, and takes a date that already has a row (a correction)', () => {
    expect(draftProblem({ effectiveFrom: '', method: 'deduction', vatPercent: '10' })).toBe('date');
    expect(draftProblem({ effectiveFrom: '2027-01-01', method: 'deduction', vatPercent: '' })).toBe('rate');
    expect(draftProblem({ effectiveFrom: '2027-01-01', method: 'deduction', vatPercent: '100.5' })).toBe('rate');
    expect(draftProblem({ effectiveFrom: '2027-01-01', method: 'deduction', vatPercent: '10' })).toBeNull();
    expect(draftProblem({ effectiveFrom: '2026-01-01', method: 'deduction', vatPercent: '10' })).toBeNull();
    expect(draftProblem({ effectiveFrom: '2027-01-01', method: 'none', vatPercent: 'ignored' })).toBeNull();
  });

  it('sends a none row without a rate and a deduction row with the trimmed rate', () => {
    expect(draftToRow({ effectiveFrom: '2027-01-01', method: 'none', vatPercent: '10' })).toEqual({ effectiveFrom: '2027-01-01', method: 'none', vatPercent: null });
    expect(draftToRow({ effectiveFrom: '2027-01-01', method: 'deduction', vatPercent: ' 8.5 ' })).toEqual({ effectiveFrom: '2027-01-01', method: 'deduction', vatPercent: '8.5' });
  });

  it('shows a stored rate without trailing zeros', () => {
    expect(showPercent('8.00')).toBe('8');
    expect(showPercent('8.50')).toBe('8.5');
    expect(showPercent('10')).toBe('10');
    expect(showPercent('100.00')).toBe('100');
  });
});

// #6639: a lone 8% row stays in force for ever, so the card says where the reduced-rate period ends; the end comes from the one table in @ludy/l10n-vn.
describe('the end of the reduced-rate period (#6639)', () => {
  it('tells where the period ends and the day a later row would start, when the newest row is 8% and no row follows', () => {
    expect(periodEndHint([row('2026-03-01', '8')], '2026-12-05')).toEqual({ endsOn: '2026-12-31', nextFrom: '2027-01-01', ended: false });
    // The last day still counts as inside the period; the day after has ended.
    expect(periodEndHint([row('2026-03-01', '8')], '2026-12-31')?.ended).toBe(false);
    expect(periodEndHint([row('2026-03-01', '8.00')], '2027-01-01')).toEqual({ endsOn: '2026-12-31', nextFrom: '2027-01-01', ended: true });
  });

  it('says nothing once a later row exists, or for another rate or the method none', () => {
    expect(periodEndHint([row('2026-03-01', '8'), row('2027-01-01', '10')], '2026-12-05')).toBeNull();
    expect(periodEndHint([row('2026-03-01', '10')], '2026-12-05')).toBeNull();
    expect(periodEndHint([row('2026-03-01', null)], '2026-12-05')).toBeNull();
    expect(periodEndHint([], '2026-12-05')).toBeNull();
  });

  it('tells that the 8% already applies outside the period when the newest 8% row starts after every reduced-rate period', () => {
    expect(periodEndHint([row('2027-02-01', '8')], '2027-03-01')).toEqual({ endsOn: null, nextFrom: '2027-02-01', ended: true });
  });

  it('reads the newest row after a correction of the same date (the latest entry of a date is the one in force)', () => {
    expect(periodEndHint([row('2026-03-01', '8'), row('2026-03-01', '10')], '2026-12-05')).toBeNull();
    expect(periodEndHint([row('2026-03-01', '10'), row('2026-03-01', '8')], '2026-12-05')?.endsOn).toBe('2026-12-31');
  });
});
