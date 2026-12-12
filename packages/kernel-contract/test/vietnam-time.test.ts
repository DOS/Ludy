import { describe, expect, it } from 'vitest';
import {
  VIETNAM_TIME_ZONE,
  secondsUntilVietnamMidnight,
  vietnamDayBounds,
  vietnamMonth,
  vietnamToday,
  vietnamYesterday,
} from '../src/index.ts';

describe('vietnamToday and vietnamMonth', () => {
  it('are the date and month in UTC+7, the day turning at 17:00 UTC', () => {
    expect(vietnamToday(new Date('2026-10-19T16:59:59Z'))).toBe('2026-10-19');
    expect(vietnamToday(new Date('2026-10-19T17:00:00Z'))).toBe('2026-10-20');
    expect(vietnamMonth(new Date('2026-09-30T16:59:59Z'))).toBe('2026-09');
    expect(vietnamMonth(new Date('2026-09-30T17:00:00Z'))).toBe('2026-10');
    expect(vietnamMonth(new Date('2026-12-31T17:00:00Z'))).toBe('2027-01');
  });

  it('agree with the IANA zone the database uses, on every hour of a year', () => {
    const zoned = new Intl.DateTimeFormat('en-CA', { timeZone: VIETNAM_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 3_600_000) {
      expect(vietnamToday(new Date(t))).toBe(zoned.format(new Date(t)));
    }
  });
});

describe('vietnamYesterday, vietnamDayBounds, and secondsUntilVietnamMidnight', () => {
  it('computes yesterday and exact UTC bounds across 06:00 Vietnam time, month boundaries, and leap years', () => {
    // 2026-12-12T23:00:00Z is 2026-12-13 06:00:00+07 (UTC is still Dec 12).
    const vnSixAm = new Date('2026-12-12T23:00:00Z');
    expect(vietnamToday(vnSixAm)).toBe('2026-12-13');
    expect(vietnamYesterday(vnSixAm)).toBe('2026-12-12');
    const bounds = vietnamDayBounds('2026-12-12');
    expect(bounds.start.toISOString()).toBe('2026-12-11T17:00:00.000Z');
    expect(bounds.end.toISOString()).toBe('2026-12-12T17:00:00.000Z');

    // Leap year rollover: 2028-03-01 00:00:00+07 is 2028-02-29T17:00:00Z.
    expect(vietnamYesterday(new Date('2028-02-29T17:00:00Z'))).toBe('2028-02-29');
    // Year rollover: 2027-01-01 06:00:00+07 is 2026-12-31T23:00:00Z.
    expect(vietnamYesterday(new Date('2026-12-31T23:00:00Z'))).toBe('2026-12-31');
  });

  it('computes whole seconds remaining until 00:00 Vietnam time, at least 1', () => {
    // 06:00 Vietnam time -> 18 hours = 64800 seconds until next Vietnam midnight (not 1h to UTC midnight).
    expect(secondsUntilVietnamMidnight(new Date('2026-12-12T23:00:00Z'))).toBe(64_800);
    // 00:00:00 Vietnam time -> full 24 hours.
    expect(secondsUntilVietnamMidnight(new Date('2026-12-12T17:00:00Z'))).toBe(86_400);
    // 23:59:59.500 Vietnam time -> 1 second.
    expect(secondsUntilVietnamMidnight(new Date('2026-12-12T16:59:59.500Z'))).toBe(1);
  });

  it('rejects malformed and impossible calendar dates in vietnamDayBounds', () => {
    expect(() => vietnamDayBounds('2026-12')).toThrow(RangeError);
    expect(() => vietnamDayBounds('2026-02-31')).toThrow(RangeError);
    expect(() => vietnamDayBounds('not-a-date')).toThrow(RangeError);
  });
});
