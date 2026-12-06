// SPDX-License-Identifier: AGPL-3.0-only
// The notices of the household tax calendar (#6784 slice 2b): a reminder a week ahead and on the day of a declaration, once a year for an alert that marks an event, none for the standing lock-in alert, none for the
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

  it('tells an alert that marks an event once for the year, and never the standing lock-in alert', () => {
    const alerts = [
      { kind: 'passed_no_tax' as const, quarter: 1, until: null, legalBasis: 'x' },
      { kind: 'passed_income_method' as const, quarter: null, until: null, legalBasis: 'x' },
      { kind: 'income_method_locked' as const, quarter: null, until: '2027-12-31', legalBasis: 'x' },
    ];
    const notices = householdTaxNotices(ENTITY, calendar({ alerts }), [7, 0], true);
    expect(notices.map((n) => n.key)).toEqual([`household_tax:alert:${ENTITY}:2026:passed_no_tax`, `household_tax:alert:${ENTITY}:2026:passed_income_method`]);
    expect(notices[0]!.detail).toEqual({ topic: 'alert', alert: 'passed_no_tax', year: '2026', quarter: '1' });
    expect(notices[1]!.detail).toEqual({ topic: 'alert', alert: 'passed_income_method', year: '2026' });
    // The calendar of the year before tells reminders only.
    expect(householdTaxNotices(ENTITY, calendar({ alerts }), [7, 0], false)).toEqual([]);
  });

  it('tells nothing for a household with no profile, and puts no name or amount in a notice', () => {
    expect(householdTaxNotices(ENTITY, calendar({ hasProfile: false, dues: [due({})], alerts: [{ kind: 'passed_no_tax', quarter: 1, until: null, legalBasis: 'x' }] }), [7, 0], true)).toEqual([]);
    const all = householdTaxNotices(ENTITY, calendar({ dues: [due({})], alerts: [{ kind: 'passed_no_tax', quarter: 1, until: null, legalBasis: 'x' }] }), [7, 0], true);
    expect(JSON.stringify(all.map((n) => n.detail))).not.toMatch(/1500000000|Nghị định/);
  });
});
