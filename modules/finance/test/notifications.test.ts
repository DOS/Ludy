// When a period is called closing (#671): its VAT return is due within PERIOD_CLOSING_DAYS days and the lock does not
// cover it. The notification itself is written in apps/kernel/test/notifications.db.test.ts.
import { describe, expect, it } from 'vitest';
import { TAX_OBLIGATIONS, taxDues } from '@ludy/kernel-contract';
import { PERIOD_CLOSING_DAYS, TAX_DEADLINE_REMIND_DAYS, closingPeriod, periodEnd, portalAttentionDetail, taxDeadlineReminders } from '../src/notifications.ts';

describe('periodEnd', () => {
  it('is the last day of the month or quarter', () => {
    expect(periodEnd('2026-09')).toBe('2026-09-30');
    expect(periodEnd('2028-02')).toBe('2028-02-29');
    expect(periodEnd('2026-12')).toBe('2026-12-31');
    expect(periodEnd('2026-Q3')).toBe('2026-09-30');
    expect(periodEnd('2026-Q4')).toBe('2026-12-31');
  });
});

describe('closingPeriod', () => {
  it('names a monthly period whose return is due within the days and is not locked', () => {
    expect(PERIOD_CLOSING_DAYS).toBe(5);
    // September 2026 is due on Tuesday 20 October.
    expect(closingPeriod('month', null, '2026-10-14')).toBeNull();
    expect(closingPeriod('month', null, '2026-10-15')).toEqual({ period: '2026-09', dueDate: '2026-10-20' });
    expect(closingPeriod('month', '2026-08-31', '2026-10-20')).toEqual({ period: '2026-09', dueDate: '2026-10-20' });
    expect(closingPeriod('month', '2026-09-30', '2026-10-16')).toBeNull();
    // After the due date the next return is a month away.
    expect(closingPeriod('month', null, '2026-10-21')).toBeNull();
  });

  it('files monthly when the org has not said, and handles quarters', () => {
    expect(closingPeriod(null, null, '2026-10-16')).toEqual({ period: '2026-09', dueDate: '2026-10-20' });
    // The third quarter of 2026 is due on Saturday 31 October, so Monday 2 November.
    expect(closingPeriod('quarter', null, '2026-10-27')).toBeNull();
    expect(closingPeriod('quarter', null, '2026-10-28')).toEqual({ period: '2026-Q3', dueDate: '2026-11-02' });
    expect(closingPeriod('quarter', '2026-09-30', '2026-10-30')).toBeNull();
    expect(closingPeriod('quarter', null, '2026-10-16')).toBeNull();
  });
});

describe('portalAttentionDetail', () => {
  it('fires when only voidInLudy > 0 for both purchase and sale lists, and skips clean 0/0/0 lists', () => {
    expect(portalAttentionDetail({ period: '2026-09', status: 'done', direction: 'sale' }, { missing: 0, amountMismatch: 0, voidInLudy: 2 })).toEqual({
      period: '2026-09',
      missing: '0',
      amountMismatch: '0',
      voidInLudy: '2',
      direction: 'sale',
    });
    expect(portalAttentionDetail({ period: '2026-09', status: 'done', direction: 'purchase' }, { missing: 0, amountMismatch: 0, voidInLudy: 1 })).toEqual({
      period: '2026-09',
      missing: '0',
      amountMismatch: '0',
      voidInLudy: '1',
    });
    expect(portalAttentionDetail({ period: '2026-09', status: 'done', direction: 'purchase' }, { missing: 0, amountMismatch: 0, voidInLudy: 0 })).toBeNull();
    expect(portalAttentionDetail({ period: '2026-09', status: 'done', direction: 'sale' }, { missing: 0, amountMismatch: 0, voidInLudy: 0 })).toBeNull();
    expect(portalAttentionDetail({ period: '2026-09', status: 'failed', direction: 'sale' })).toEqual({
      period: '2026-09',
      failed: 'true',
      direction: 'sale',
    });
  });
});

// The reminder of a tax obligation coming due (#6768): a week ahead and on the day, every obligation of the calendar but the VAT return, which keeps its own notice.
describe('taxDeadlineReminders', () => {
  const due = (obligation: 'vat_return' | 'cit_finalization' | 'financial_statements', daysLeft: number) => ({ obligation, period: '2026', dueDate: '2027-03-31', daysLeft, confirmed: false });

  it('reminds a week ahead and on the day, and on no other day', () => {
    expect(TAX_DEADLINE_REMIND_DAYS).toEqual([7, 0]);
    for (const daysLeft of [7, 0]) expect(taxDeadlineReminders([due('cit_finalization', daysLeft)])).toEqual([{ obligation: 'cit_finalization', period: '2026', dueDate: '2027-03-31', daysLeft, confirmed: false }]);
    // Further off, in between, and overdue: nothing (overdue ones show on the overview until they are marked done).
    for (const daysLeft of [30, 8, 6, 3, 1, -1, -20]) expect(taxDeadlineReminders([due('cit_finalization', daysLeft)]), String(daysLeft)).toEqual([]);
  });

  it('leaves the VAT return to its own notice, and keeps every other obligation of the list', () => {
    const list = taxDeadlineReminders([due('vat_return', 7), due('cit_finalization', 7), due('financial_statements', 7)]);
    expect(list.map((r) => r.obligation)).toEqual(['cit_finalization', 'financial_statements']);
    expect(taxDeadlineReminders([])).toEqual([]);
  });

  it('needs only a calendar row for a new obligation: each obligation the calendar lists reminds at 7 days and on the day, from the calendar alone', () => {
    const settings = { obligations: TAX_OBLIGATIONS.filter((o) => o !== 'vat_return'), pitFilingPeriod: 'month' as const, fiscalYearEndMonth: 12, vatFilingPeriod: 'month' as const };
    const dues = taxDues(settings, '2026-12-01', '2027-12-31');
    const reminded = new Set<string>();
    for (const d of dues) {
      for (const daysLeft of TAX_DEADLINE_REMIND_DAYS) {
        const reminders = taxDeadlineReminders([{ obligation: d.obligation, period: d.period, dueDate: d.dueDate, daysLeft, confirmed: d.confirmed }]);
        if (d.obligation === 'vat_return') expect(reminders).toEqual([]);
        else if (reminders.length === 1) reminded.add(d.obligation);
      }
    }
    // The yearly ones a one-person company forgets, and the quarterly payment, are among them.
    for (const obligation of ['cit_provisional', 'cit_finalization', 'pit_finalization', 'financial_statements', 'pit_withholding']) expect(reminded.has(obligation), obligation).toBe(true);
  });
});

