// SPDX-License-Identifier: AGPL-3.0-only
// The notices of the household tax calendar (#6784 slice 2b): a reminder a week ahead and on the day of a declaration, in the month an alert began, none for the standing lock-in alert, none for the
// half-year notice that rests on a guess, none for a household with no profile; and no name and no amount in a notice.
import { describe, expect, it } from 'vitest';
import type { HouseholdTaxCalendar } from '@ludy/kernel-contract';
import { householdTaxNotices } from '../src/household-notifications.ts';

const ENTITY = '11111111-1111-4111-8111-111111111111';
const due = (over: Partial<HouseholdTaxCalendar['dues'][number]>): HouseholdTaxCalendar['dues'][number] => ({
  kind: 'periodic_quarter',
  form: '01/CNKD',
  period: '2026-Q2',
  periodStart: '2026-04-01',
  periodEnd: '2026-06-30',
  dueDate: '2026-07-31',
  daysLeft: 7,
  legalBasis: 'Nghị định 68/2026/NĐ-CP',
  confirmed: false,
  note: null,
  ...over,
});
const calendar = (over: Partial<HouseholdTaxCalendar> = {}): HouseholdTaxCalendar => ({
  year: 2026,
  today: '2026-07-24',
  method: 'percentage',
  hasProfile: true,
  revenueToDate: '1500000000',
  yearEnded: false,
  mode: 'quarterly',
  thresholds: { noTax: '1000000000', incomeMethod: '3000000000', monthlyAbove: '50000000000' },
  dues: [],
  alerts: [],
  commentary: true,
  ...over,
});

describe('householdTaxNotices', () => {
  it('reminds a week ahead and on the day, with the form, the period, the date and the days left', () => {
    const c = calendar({ dues: [due({ daysLeft: 7 }), due({ daysLeft: 0 }), due({ daysLeft: 3 }), due({ daysLeft: -2 }), due({ daysLeft: 30, period: '2026-Q3' })] });
    const notices = householdTaxNotices(ENTITY, c, [7, 0], true);
    expect(notices.map((n) => n.key)).toEqual([`household_tax:due:${ENTITY}:periodic_quarter:2026-Q2:7`, `household_tax:due:${ENTITY}:periodic_quarter:2026-Q2:0`]);
    expect(notices[0]!.detail).toEqual({ topic: 'due', dueKind: 'periodic_quarter', form: '01/CNKD', period: '2026-Q2', dueDate: '2026-07-31', daysLeft: '7', confirmed: 'false' });
  });

  it('leaves out the form of a notice that has none, and the half-year notice that rests on a guess', () => {
    const c = calendar({ dues: [due({ kind: 'notice_half_year', form: null, period: '2026-H1', daysLeft: 7 }), due({ kind: 'notice_year', form: null, period: '2025', daysLeft: 0 })] });
    const notices = householdTaxNotices(ENTITY, c, [7, 0], false);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.detail).toEqual({ topic: 'due', dueKind: 'notice_year', period: '2025', dueDate: '2026-07-31', daysLeft: '0', confirmed: 'false' });
  });

  it('tells an alert that marks an event only in the month the revenue passed the threshold, and never the standing lock-in alert', () => {
    const alerts = [
      { kind: 'passed_no_tax' as const, quarter: 1, month: 2, until: null, legalBasis: 'x' },
      { kind: 'passed_income_method' as const, quarter: null, month: 9, until: null, legalBasis: 'x' },
      { kind: 'income_method_locked' as const, quarter: null, month: null, until: '2027-12-31', legalBasis: 'x' },
    ];
    // In February only the first (the key is per entity, year and alert); in September only the second; in any other month none, so a notice read and deleted after 30 days is never written again.
    const february = householdTaxNotices(ENTITY, calendar({ alerts, today: '2026-02-20' }), [7, 0], true);
    expect(february.map((n) => n.key)).toEqual([`household_tax:alert:${ENTITY}:2026:passed_no_tax`]);
    expect(february[0]!.detail).toEqual({ topic: 'alert', alert: 'passed_no_tax', year: '2026', quarter: '1' });
    const september = householdTaxNotices(ENTITY, calendar({ alerts, today: '2026-09-30' }), [7, 0], true);
    expect(september.map((n) => n.detail)).toEqual([{ topic: 'alert', alert: 'passed_income_method', year: '2026' }]);
    for (const today of ['2026-01-31', '2026-03-01', '2026-10-01', '2026-12-31']) expect(householdTaxNotices(ENTITY, calendar({ alerts, today }), [7, 0], true), today).toEqual([]);
    // The calendar of the year before tells reminders only.
    expect(householdTaxNotices(ENTITY, calendar({ alerts, today: '2026-02-20' }), [7, 0], false)).toEqual([]);
  });

  it('tells nothing for a household with no profile, and puts no name or amount in a notice', () => {
    expect(householdTaxNotices(ENTITY, calendar({ hasProfile: false, dues: [due({})], alerts: [{ kind: 'passed_no_tax', quarter: 1, month: 7, until: null, legalBasis: 'x' }] }), [7, 0], true)).toEqual([]);
    const all = householdTaxNotices(ENTITY, calendar({ dues: [due({})], alerts: [{ kind: 'passed_no_tax', quarter: 1, month: 7, until: null, legalBasis: 'x' }] }), [7, 0], true);
    expect(JSON.stringify(all.map((n) => n.detail))).not.toMatch(/1500000000|Nghị định/);
  });
});
