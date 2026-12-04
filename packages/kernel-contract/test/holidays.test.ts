// SPDX-License-Identifier: AGPL-3.0-only
// The fixed holidays the tax deadline rule reads (issue #2143), and that the holiday list the calendar, booking, attendance and the e-invoice draft read is unchanged.
import { describe, expect, it } from 'vitest';
import { isFixedHoliday, isVietnamHoliday, vietnamHolidays } from '../src/holidays.ts';

describe('isFixedHoliday', () => {
  it('is true for 1 January, 30 April, 1 May and 2 September of any year, and for nothing else', () => {
    for (const year of [2026, 2028, 2035]) {
      for (const monthDay of ['01-01', '04-30', '05-01', '09-02']) expect(isFixedHoliday(`${year}-${monthDay}`), `${year}-${monthDay}`).toBe(true);
    }
    // Tết, the Hùng Kings day and a make-up day are not fixed.
    for (const day of ['2027-02-06', '2026-04-26', '2027-05-03', '2026-09-01', '2026-11-24']) expect(isFixedHoliday(day), day).toBe(false);
  });
});

describe('the shared holiday list', () => {
  it('is unchanged by the deadline rule: it still carries the table default for Tết and the Hùng Kings day, and no make-up day', () => {
    expect(isVietnamHoliday('2027-05-01')).toBe(true);
    expect(isVietnamHoliday('2027-05-03')).toBe(false);
    expect(isVietnamHoliday('2027-02-06')).toBe(true);
    expect(vietnamHolidays(2035).map((h) => h.date)).toEqual(['2035-01-01', '2035-04-30', '2035-05-01', '2035-09-02']);
  });
});
