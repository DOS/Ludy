// SPDX-License-Identifier: AGPL-3.0-only
// The day-off rule of a tax deadline (Decree 252/2026/NĐ-CP, Article 3(7)): a last day that is a Saturday, a Sunday or a public holiday is the next working day.
import { describe, expect, it } from 'vitest';
import { isDayOff, isStatutoryDayOff, nextStatutoryWorkingDay, onOrAfterWorkingDay } from '../src/deadline-day.ts';

describe('isDayOff', () => {
  it('is true for a weekend and a public holiday of the shared calendar, false for a working day', () => {
    expect(isDayOff('2026-09-19')).toBe(true); // Saturday
    expect(isDayOff('2026-09-20')).toBe(true); // Sunday
    expect(isDayOff('2026-04-30')).toBe(true); // Thursday, Reunification Day
    expect(isDayOff('2026-02-20')).toBe(true); // Friday, in Tết
    expect(isDayOff('2026-10-20')).toBe(false); // Tuesday
  });
});

describe('onOrAfterWorkingDay', () => {
  it('keeps a working day', () => {
    expect(onOrAfterWorkingDay('2026-10-20')).toBe('2026-10-20');
    expect(onOrAfterWorkingDay('2027-03-31')).toBe('2027-03-31');
  });

  it('moves a weekend to the Monday', () => {
    expect(onOrAfterWorkingDay('2026-09-19')).toBe('2026-09-21');
    expect(onOrAfterWorkingDay('2026-09-20')).toBe('2026-09-21');
    // 31 January 2027 is a Sunday.
    expect(onOrAfterWorkingDay('2027-01-31')).toBe('2027-02-01');
  });

  it('moves a public holiday, and the holidays and weekend that follow it, to the next working day', () => {
    // Tết 2026 ends on Friday 20 February.
    expect(onOrAfterWorkingDay('2026-02-20')).toBe('2026-02-23');
    // 30 April and 1 May 2026 are a Thursday and a Friday, then the weekend.
    expect(onOrAfterWorkingDay('2026-04-30')).toBe('2026-05-04');
    // 30 April 2027 is a Friday, 1 May a Saturday: Monday 3 May. Its make-up day (Labor Code Art. 111(3)) is a day off only once a notice gives it.
    expect(onOrAfterWorkingDay('2027-04-30')).toBe('2027-05-03');
    expect(isDayOff('2027-05-03')).toBe(false);
  });

  it('counts the days of a year file with a notice: 2026 (the Hùng Kings make-up day, the swapped day, 1 September, Ngày Văn hóa)', () => {
    // The Hùng Kings day, 26 April 2026, is a Sunday and Monday 27 April is its make-up day (3383/BNV-CVL).
    expect(isDayOff('2026-04-27')).toBe(true);
    expect(onOrAfterWorkingDay('2026-04-26')).toBe('2026-04-28');
    // Monday 31 August is swapped for Saturday 22 August, then 1 and 2 September (2 September is fixed): Thursday 3 September.
    expect(onOrAfterWorkingDay('2026-08-31')).toBe('2026-09-03');
    // Ngày Văn hóa Việt Nam, Tuesday 24 November 2026 (10065/VPCP-KGVX).
    expect(onOrAfterWorkingDay('2026-11-24')).toBe('2026-11-25');
  });

  it('counts a Saturday worked in exchange for a day off as a working day, so a deadline on it is not moved (the safe side)', () => {
    expect(isDayOff('2026-08-22')).toBe(false);
    expect(onOrAfterWorkingDay('2026-08-22')).toBe('2026-08-22');
    // Another Saturday stays a day off.
    expect(isDayOff('2026-08-29')).toBe(true);
  });

  it('gives Tết 2027 as the notice does, 4 to 10 February, and Thursday 11 February as a working day (issue #2143)', () => {
    expect(isDayOff('2027-02-03')).toBe(false); // Wednesday before
    for (const day of ['2027-02-04', '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10']) expect(isDayOff(day), day).toBe(true);
    expect(isDayOff('2027-02-11')).toBe(false);
    expect(onOrAfterWorkingDay('2027-02-04')).toBe('2027-02-11');
    expect(onOrAfterWorkingDay('2027-02-10')).toBe('2027-02-11');
    // A due date on Thursday 11 February 2027 stays there: the earlier table treated it as a make-up day off and showed Friday 12 February.
    expect(onOrAfterWorkingDay('2027-02-11')).toBe('2027-02-11');
    // Quốc khánh 2027: 2 September (fixed) and 3 September, then the weekend.
    expect(onOrAfterWorkingDay('2027-09-02')).toBe('2027-09-06');
  });

  it('uses only the fixed holidays and the weekend for a year with no file: no guessed Tết, no guessed make-up day', () => {
    // 2028 has no file (the notice comes around October 2027). Tết 2028 begins on Wednesday 26 January; none of its days is a day off here.
    for (const day of ['2028-01-24', '2028-01-25', '2028-01-26', '2028-01-27', '2028-01-28', '2028-01-31']) expect(isDayOff(day), day).toBe(false);
    // 1 January 2028 is a Saturday: Monday 3 January is a working day (no make-up day without a notice).
    expect(onOrAfterWorkingDay('2028-01-01')).toBe('2028-01-03');
    // 30 April 2028 is a Sunday and 1 May a Monday holiday: Tuesday 2 May.
    expect(onOrAfterWorkingDay('2028-04-30')).toBe('2028-05-02');
    // A fixed holiday still counts in any year.
    expect(onOrAfterWorkingDay('2029-01-01')).toBe('2029-01-02');
  });

  it('refuses a date that is not a calendar date', () => {
    expect(() => onOrAfterWorkingDay('2026-02-30')).toThrow(/not a calendar date/);
    expect(() => onOrAfterWorkingDay('30/04/2026')).toThrow(/not a calendar date/);
  });
});

// The invoice cut-off (#6385) counts a day off only when it binds every business: the weekend, a fixed holiday, a day the file lists as `statutory`.
describe('isStatutoryDayOff', () => {
  it('counts the weekend, the fixed holidays and the listed statutory days', () => {
    expect(isStatutoryDayOff('2026-09-19')).toBe(true); // Saturday
    expect(isStatutoryDayOff('2026-04-30')).toBe(true); // fixed
    expect(isStatutoryDayOff('2026-02-18')).toBe(true); // Tết 2026, statutory
    expect(isStatutoryDayOff('2026-09-01')).toBe(true); // the adjacent National Day, statutory in the notice
    expect(isStatutoryDayOff('2027-02-05')).toBe(true); // Tết 2027: 5 to 8 February are statutory under every reading of the notice
    expect(isStatutoryDayOff('2026-10-20')).toBe(false);
  });

  it('leaves out the days a notice adds for state offices, which a tax deadline counts and a business may work', () => {
    for (const date of ['2026-04-27', '2026-08-31', '2026-11-24', '2027-02-04', '2027-02-09', '2027-02-10']) {
      expect(isDayOff(date), `${date} is a day off for a tax deadline`).toBe(true);
      expect(isStatutoryDayOff(date), `${date} is not binding on a business`).toBe(false);
    }
  });

  it('counts a Saturday worked in exchange as a working day, and a year with no file as having no listed day', () => {
    expect(isStatutoryDayOff('2026-08-22')).toBe(false); // Saturday worked in exchange for Monday 31 August
    expect(isStatutoryDayOff('2028-01-26')).toBe(false); // Tết 2028 is only a table guess, no file
    expect(isStatutoryDayOff('2029-01-01')).toBe(true); // a fixed holiday counts in any year (a Monday)
  });
});

describe('nextStatutoryWorkingDay', () => {
  it('is the first day after the date that is not a statutory day off', () => {
    expect(nextStatutoryWorkingDay('2026-11-23')).toBe('2026-11-24');
    expect(nextStatutoryWorkingDay('2026-08-21')).toBe('2026-08-22');
    expect(nextStatutoryWorkingDay('2027-02-03')).toBe('2027-02-04'); // 4 February 2027 is not counted: the split of the notice's Tết days is an inference
    expect(nextStatutoryWorkingDay('2027-02-04')).toBe('2027-02-09');
    expect(nextStatutoryWorkingDay('2026-12-31')).toBe('2027-01-04');
  });

  it('refuses a date that is not a calendar date', () => {
    expect(() => nextStatutoryWorkingDay('2026-02-30')).toThrow(/not a calendar date/);
  });
});
