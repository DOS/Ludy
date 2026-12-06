// SPDX-License-Identifier: AGPL-3.0-only
// The household tax calendar rules (#6784 slice 1): the notices up to the threshold, the quarterly return from the quarter the revenue passes it, the monthly return above the monthly threshold, the annual PIT
// finalization of the income method, and a due date on a day off moving to the next working day.
import { describe, expect, it } from 'vitest';
import { HOUSEHOLD_ALERT_BASIS, HOUSEHOLD_DUE_BASIS, HOUSEHOLD_MONTHLY_ABOVE, householdCalendar, incomeMethodLockedUntil, incomeRunStart, type CalendarInput } from '../src/domain/household-calendar.ts';

const months = (over: Record<number, string> = {}) => Array.from({ length: 12 }, (_, i) => over[i + 1] ?? '0');
const base = (over: Partial<CalendarInput> = {}): CalendarInput => ({
  year: 2026,
  today: '2026-12-06',
  method: 'percentage',
  openedOn: '2025-03-01',
  monthRevenue: months({ 1: '100000000' }),
  noTax: '1000000000',
  incomeMethod: '3000000000',
  incomeSince: null,
  ...over,
});
const brief = (c: ReturnType<typeof householdCalendar>) => c.dues.map((d) => `${d.kind}|${d.period}|${d.dueDate}|${d.note ?? ''}`);

describe('householdCalendar', () => {
  it('gives a household at or below the threshold the yearly notice, due 31 January moved off a Sunday', () => {
    const c = householdCalendar(base());
    expect(c.mode).toBe('notice_only');
    expect(c.revenueToDate).toBe('100000000');
    expect(brief(c)).toEqual(['notice_year|2026|2027-02-01|year_revenue']);
    expect(c.dues[0]!.form).toBe('01/TKN-CNKD');
  });

  it('drops the caution once the year is over', () => {
    const c = householdCalendar(base({ today: '2027-02-10' }));
    expect(c.yearEnded).toBe(true);
    expect(brief(c)).toEqual(['notice_year|2026|2027-02-01|']);
  });

  it('treats exactly the threshold as not over it', () => {
    expect(householdCalendar(base({ monthRevenue: months({ 3: '1000000000' }) })).mode).toBe('notice_only');
    expect(householdCalendar(base({ monthRevenue: months({ 3: '1000000002' }) })).mode).toBe('quarterly');
  });

  it('adds the 31 July notice for a household whose first profile starts in the first half of the year', () => {
    const c = householdCalendar(base({ openedOn: '2026-02-10' }));
    expect(brief(c)).toEqual(['notice_half_year|2026-H1|2026-07-31|new_business_assumed', 'notice_year|2026|2027-02-01|year_revenue']);
    expect(c.dues[0]!.form).toBeNull();
    expect(brief(householdCalendar(base({ openedOn: '2026-07-01' })))).toEqual(['notice_year|2026|2027-02-01|year_revenue']);
    // Books opened on 1 January are an existing business's, not a new one's.
    expect(brief(householdCalendar(base({ openedOn: '2026-01-01' })))).toEqual(['notice_year|2026|2027-02-01|year_revenue']);
  });

  it('files each quarter from the quarter the revenue passes the threshold, by the last day of the next month', () => {
    const c = householdCalendar(base({ monthRevenue: months({ 1: '300000000', 4: '800000000' }) }));
    expect(c.mode).toBe('quarterly');
    // Q1 ended at 300 million, Q2 at 1.1 billion: Q2, Q3 and Q4. 31 October 2026 is a Saturday and 31 January 2027 a Sunday.
    expect(brief(c)).toEqual(['periodic_quarter|2026-Q2|2026-07-31|', 'periodic_quarter|2026-Q3|2026-11-02|', 'periodic_quarter|2026-Q4|2027-02-01|']);
    expect(c.dues[0]!.form).toBe('01/CNKD');
    expect(c.dues[0]!.periodStart).toBe('2026-04-01');
    expect(c.dues[0]!.periodEnd).toBe('2026-06-30');
  });

  it('files each month from the quarter the running revenue passes the monthly threshold, keeping the earlier quarters', () => {
    // 10 billion a month: 50 billion at the end of May (not over), 60 billion at the end of June (over), so months from April; Q1 stays quarterly.
    const c = householdCalendar(base({ monthRevenue: months(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, '10000000000']))) }));
    expect(c.mode).toBe('monthly');
    expect(c.dues.filter((d) => d.kind === 'periodic_quarter').map((d) => d.period)).toEqual(['2026-Q1']);
    expect(c.dues.filter((d) => d.kind === 'periodic_month').map((d) => d.period)).toEqual(['04', '05', '06', '07', '08', '09', '10', '11', '12'].map((m) => `2026-${m}`));
    expect(c.dues.find((d) => d.period === '2026-06')!.dueDate).toBe('2026-07-20');
    expect(c.dues.find((d) => d.period === '2026-06')!.periodEnd).toBe('2026-06-30');
    expect(c.dues.filter((d) => d.kind === 'periodic_month').every((d) => d.note === 'year_revenue')).toBe(true);
    expect(HOUSEHOLD_MONTHLY_ABOVE).toBe('50000000000');
  });

  it('keeps filing every quarter after the one that passed the threshold, even if a return lowers the running total again', () => {
    // 1.1 billion at the end of Q2, 900 million at the end of Q3 after a 200 million return, back over in Q4.
    const c = householdCalendar(base({ monthRevenue: months({ 1: '300000000', 4: '800000000', 8: '-200000000', 11: '400000000' }) }));
    expect(c.dues.filter((d) => d.kind === 'periodic_quarter').map((d) => d.period)).toEqual(['2026-Q2', '2026-Q3', '2026-Q4']);
  });

  it('adds the annual PIT finalization, due 31 March, for the income method', () => {
    const c = householdCalendar(base({ method: 'income', monthRevenue: months() }));
    expect(brief(c)).toEqual(['notice_year|2026|2027-02-01|year_revenue', 'finalization|2026|2027-03-31|']);
    expect(c.dues.find((d) => d.kind === 'finalization')!.form).toBe('02/CNKD-TNCN-QTT');
  });

  it('flags a percentage-method household above the income-method threshold', () => {
    const c = householdCalendar(base({ monthRevenue: months({ 1: '4000000000' }) }));
    const fin = c.dues.find((d) => d.kind === 'finalization');
    expect(fin?.note).toBe('income_method_compulsory');
    expect(fin?.dueDate).toBe('2027-03-31');
    expect(householdCalendar(base({ monthRevenue: months({ 1: '3000000000' }) })).dues.some((d) => d.kind === 'finalization')).toBe(false);
  });

  it('picks no rhythm without a threshold row, but still gives the income method its finalization', () => {
    const c = householdCalendar(base({ noTax: null, method: 'income', monthRevenue: months({ 1: '9000000000' }) }));
    expect(c.mode).toBe('notice_only');
    expect(brief(c)).toEqual(['finalization|2026|2027-03-31|']);
  });

  it('cites a legal basis for every kind and needs twelve months', () => {
    for (const basis of Object.values(HOUSEHOLD_DUE_BASIS)) expect(basis).toContain('Nghị định');
    expect(() => householdCalendar(base({ monthRevenue: ['0'] }))).toThrow('twelve months');
  });

  it('alerts when the revenue passes the no-tax threshold, naming the quarter the household declares from', () => {
    expect(householdCalendar(base()).alerts).toEqual([]);
    const c = householdCalendar(base({ monthRevenue: months({ 1: '300000000', 5: '800000000' }) }));
    expect(c.alerts).toEqual([{ kind: 'passed_no_tax', quarter: 2, month: 5, until: null }]);
  });

  it('alerts a percentage-method household above the income-method threshold, and not one already on the income method', () => {
    const rich = months({ 2: '3500000000' });
    expect(householdCalendar(base({ monthRevenue: rich })).alerts.map((a) => a.kind)).toEqual(['passed_no_tax', 'passed_income_method']);
    // The month each threshold was first passed: 3.5 billion in February is over both at once.
    expect(householdCalendar(base({ monthRevenue: rich })).alerts.map((a) => a.month)).toEqual([2, 2]);
    expect(householdCalendar(base({ monthRevenue: months({ 2: '1500000000', 9: '2000000000' }) })).alerts.map((a) => a.month)).toEqual([2, 9]);
    expect(householdCalendar(base({ monthRevenue: rich, method: 'income', incomeSince: '2020-01-01' })).alerts.map((a) => a.kind)).toEqual(['passed_no_tax']);
    // Exactly the threshold is not past it.
    expect(householdCalendar(base({ monthRevenue: months({ 2: '3000000000' }) })).alerts.map((a) => a.kind)).toEqual(['passed_no_tax']);
  });

  it('shows the lock-in of the income method until the end of the next year, then stops', () => {
    const on = base({ method: 'income', incomeSince: '2026-03-01', monthRevenue: months() });
    expect(householdCalendar(on).alerts).toEqual([{ kind: 'income_method_locked', quarter: null, month: null, until: '2027-12-31' }]);
    expect(householdCalendar({ ...on, today: '2027-12-31' }).alerts).toHaveLength(1);
    expect(householdCalendar({ ...on, today: '2028-01-01' }).alerts).toEqual([]);
    expect(householdCalendar({ ...on, method: 'percentage', incomeSince: null }).alerts).toEqual([]);
    // A group 1 profile after the income method (no method) does not lift the lock-in: the alert stays.
    expect(householdCalendar({ ...on, method: null }).alerts).toEqual([{ kind: 'income_method_locked', quarter: null, month: null, until: '2027-12-31' }]);
    for (const basis of Object.values(HOUSEHOLD_ALERT_BASIS)) expect(basis).toContain('Nghị định 68/2026/NĐ-CP');
  });
});

describe('incomeRunStart and incomeMethodLockedUntil', () => {
  const row = (effective_from: string, pit_method: string | null) => ({ effective_from, pit_method });
  it('starts the run at the first income row of the unbroken run that ends at the latest row', () => {
    expect(incomeRunStart([])).toBeNull();
    expect(incomeRunStart([row('2026-01-01', 'percentage')])).toBeNull();
    expect(incomeRunStart([row('2026-01-01', 'income')])).toBe('2026-01-01');
    expect(incomeRunStart([row('2027-01-01', 'income'), row('2026-01-01', 'income'), row('2025-01-01', 'percentage')])).toBe('2026-01-01');
    // Out of the income method and back: the run restarts.
    expect(incomeRunStart([row('2024-01-01', 'income'), row('2026-01-01', 'percentage'), row('2028-01-01', 'income')])).toBe('2028-01-01');
    // A row with no method (group 1) neither counts nor breaks the run, so it cannot be used to get round the lock-in; a percentage row ends it.
    expect(incomeRunStart([row('2024-01-01', 'income'), row('2026-01-01', null)])).toBe('2024-01-01');
    expect(incomeRunStart([row('2024-01-01', 'income'), row('2025-01-01', null), row('2026-01-01', 'percentage')])).toBeNull();
    expect(incomeRunStart([row('2024-01-01', 'percentage'), row('2025-01-01', null)])).toBeNull();
  });

  it('keeps the method for the year it starts in and the next one', () => {
    expect(incomeMethodLockedUntil('2026-01-01')).toBe('2027-12-31');
    expect(incomeMethodLockedUntil('2026-12-31')).toBe('2027-12-31');
  });
});
