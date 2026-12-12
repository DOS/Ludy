// Calendar dates and months in Vietnam (UTC+7 all year: no daylight saving), the one helper for "today" and "this
// month" that the kernel, the modules and the SPA share (#560). The books count days and months there: a period lock,
// a posting date, a VAT period, a return's date.
//
// Which clock: these read the caller's clock (a Date, the process clock by default). A rule the database enforces
// reads the database clock instead, so every check of one rule agrees whichever process runs it: lock_period() refuses
// a month that has not ended by pg_catalog.now(), and the "not after today" bound of a late posting date reads the
// same clock in the posting's transaction (@ludy/mod-finance period-lock.ts, databaseToday). The SPA uses these for
// its hints only; the kernel checks again.
export const VIETNAM_TIME_ZONE = 'Asia/Ho_Chi_Minh';

const VIETNAM_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// 'YYYY-MM-DD' of `now` in Vietnam.
export function vietnamToday(now: Date = new Date()): string {
  return new Date(now.getTime() + VIETNAM_OFFSET_MS).toISOString().slice(0, 10);
}

// 'YYYY-MM-DD' of an instant (`Date` or ISO timestamp) in Vietnam (UTC+7).
export function vietnamDate(value: Date | string): string {
  const instant = value instanceof Date ? value : new Date(value);
  return vietnamToday(instant);
}

// 'YYYY-MM-DD' of the previous calendar day in Vietnam (UTC+7 has no daylight saving).
export function vietnamYesterday(now: Date = new Date()): string {
  return vietnamToday(new Date(now.getTime() - DAY_MS));
}

// Exact UTC [start, end) instants covering a Vietnam calendar day ('YYYY-MM-DD').
export function vietnamDayBounds(day: string): { start: Date; end: Date } {
  if (!ISO_DAY_PATTERN.test(day)) {
    throw new RangeError(`Invalid Vietnam calendar day: ${day}`);
  }
  const startMs = Date.parse(`${day}T00:00:00+07:00`);
  if (Number.isNaN(startMs) || vietnamToday(new Date(startMs)) !== day) {
    throw new RangeError(`Invalid Vietnam calendar day: ${day}`);
  }
  return { start: new Date(startMs), end: new Date(startMs + DAY_MS) };
}

// Whole seconds remaining until the next 00:00 in Vietnam (Asia/Ho_Chi_Minh), at least 1.
export function secondsUntilVietnamMidnight(now: Date = new Date()): number {
  const { end } = vietnamDayBounds(vietnamToday(now));
  return Math.max(1, Math.ceil((end.getTime() - now.getTime()) / 1000));
}

// 'YYYY-MM' of `now` in Vietnam.
export function vietnamMonth(now: Date = new Date()): string {
  return vietnamToday(now).slice(0, 7);
}
