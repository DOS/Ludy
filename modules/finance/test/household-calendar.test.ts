// SPDX-License-Identifier: AGPL-3.0-only
// The household tax calendar rules (#6784 slice 1): the notices up to the threshold, the quarterly return from the quarter the revenue passes it, the monthly return above the monthly threshold, the annual PIT
// finalization of the income method, and a due date on a day off moving to the next working day.
import { describe, expect, it } from 'vitest';
import { HOUSEHOLD_DUE_BASIS, HOUSEHOLD_MONTHLY_ABOVE, householdCalendar, type CalendarInput } from '../src/domain/household-calendar.ts';

const months = (over: Record<number, string> = {}) => Array.from({ length: 12 }, (_, i) => over[i + 1] ?? '0');
const base = (over: Partial<CalendarInput> = {}): CalendarInput => ({
  year: 2026,
  today: '2026-12-06',
  method: 'percentage',
  openedOn: '2025-03-01',
  monthRevenue: months({ 1: '100000000' }),
  noTax: '1000000000',
  incomeMethod: '3000000000',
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
    expect(householdCalendar(base({ monthRevenue: months({ 3: '1000000001' }) })).mode).toBe('quarterly');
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
});
