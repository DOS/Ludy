// SPDX-License-Identifier: AGPL-3.0-only
// Pure Vietnamese working-day calendar & relative deadline calculator (Wave 31B Slice 1, Refs #10092).
// Skips Saturday, Sunday, and statutory Vietnamese public holidays (Labor Code 45/2019/QH14, Article 112)
// plus optional caller-supplied extra holiday dates. Zero external runtime dependencies.

export interface VietnamPublicHoliday {
  date: string;
  name: string;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

export const WORKING_DAYS_OFFSET_MIN = -365;
export const WORKING_DAYS_OFFSET_MAX = 365;

const FIXED_HOLIDAYS: ReadonlyArray<{ monthDay: string; name: string }> = [
  { monthDay: '01-01', name: 'Tết Dương lịch' },
  { monthDay: '04-30', name: 'Ngày Giải phóng miền Nam' },
  { monthDay: '05-01', name: 'Ngày Quốc tế Lao động' },
  { monthDay: '09-02', name: 'Quốc khánh' },
];

// Matches packages/kernel-contract/src/holidays.ts LUNAR_HOLIDAYS verbatim for 2026-2028
// and extends through 2029 (Tet Ky Dau + Hung Kings).
const LUNAR_HOLIDAYS: Readonly<Record<number, readonly VietnamPublicHoliday[]>> = {
  2026: [
    ...['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20'].map((date) => ({
      date,
      name: 'Tết Nguyên đán',
    })),
    { date: '2026-04-26', name: 'Giỗ Tổ Hùng Vương' },
  ],
  2027: [
    ...['2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09'].map((date) => ({
      date,
      name: 'Tết Nguyên đán',
    })),
    { date: '2027-04-16', name: 'Giỗ Tổ Hùng Vương' },
  ],
  2028: [
    ...['2028-01-25', '2028-01-26', '2028-01-27', '2028-01-28', '2028-01-29'].map((date) => ({
      date,
      name: 'Tết Nguyên đán',
    })),
    { date: '2028-04-04', name: 'Giỗ Tổ Hùng Vương' },
  ],
  2029: [
    ...['2029-02-12', '2029-02-13', '2029-02-14', '2029-02-15', '2029-02-16'].map((date) => ({
      date,
      name: 'Tết Nguyên đán',
    })),
    { date: '2029-04-23', name: 'Giỗ Tổ Hùng Vương' },
  ],
};

const holidayDateCache = new Map<number, ReadonlySet<string>>();

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseIsoCalendarDate(raw: string): { year: number; month: number; day: number; utcMs: number } {
  const m = ISO_DATE_RE.exec(raw.trim());
  if (!m) {
    throw new Error(`Date must be YYYY-MM-DD: ${raw}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1000 || year > 9999) {
    throw new Error(`Date has invalid year: ${raw}`);
  }
  if (month < 1 || month > 12) {
    throw new Error(`Date has invalid month: ${raw}`);
  }
  const maxDay = daysInCalendarMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new Error(`Date has invalid day: ${raw}`);
  }
  return { year, month, day, utcMs: Date.UTC(year, month - 1, day) };
}

function formatUtcMs(utcMs: number): string {
  const d = new Date(utcMs);
  return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Returns statutory Vietnamese public holidays for a calendar year, sorted chronologically. */
export function vietnamPublicHolidays(year: number): VietnamPublicHoliday[] {
  const fixed = FIXED_HOLIDAYS.map((h) => ({ date: `${pad4(year)}-${h.monthDay}`, name: h.name }));
  return [...fixed, ...(LUNAR_HOLIDAYS[year] ?? [])].sort((a, b) => a.date.localeCompare(b.date));
}

/** True when `dateOn` (YYYY-MM-DD) is a statutory Vietnamese public holiday (or in `extraHolidayDates`). */
export function isVietnamPublicHoliday(dateOn: string, extraHolidayDates?: ReadonlySet<string>): boolean {
  const parsed = parseIsoCalendarDate(dateOn);
  const normalized = formatUtcMs(parsed.utcMs);
  if (extraHolidayDates?.has(normalized)) return true;
  let dates = holidayDateCache.get(parsed.year);
  if (!dates) {
    if (holidayDateCache.size >= 64) {
      holidayDateCache.clear();
    }
    dates = new Set(vietnamPublicHolidays(parsed.year).map((h) => h.date));
    holidayDateCache.set(parsed.year, dates);
  }
  return dates.has(normalized);
}

/** True when `dateOn` (YYYY-MM-DD) is a Vietnamese working day (Mon-Fri, excluding statutory VN public holidays and optional extra holidays). */
export function isVietnamWorkingDay(dateOn: string, extraHolidayDates?: ReadonlySet<string>): boolean {
  const parsed = parseIsoCalendarDate(dateOn);
  const dow = new Date(parsed.utcMs).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !isVietnamPublicHoliday(formatUtcMs(parsed.utcMs), extraHolidayDates);
}

/**
 * Adds (or subtracts when negative) Vietnamese working days to `baseDateOn` (YYYY-MM-DD),
 * skipping Saturdays, Sundays, statutory Vietnamese public holidays, and any `extraHolidayDates`.
 *
 * When `workingDaysOffset === 0`, snaps to `baseDateOn` if it is a working day, otherwise advances
 * to the next working day so generated task deadlines never fall on a weekend or public holiday.
 */
export function addVietnamWorkingDays(
  baseDateOn: string,
  workingDaysOffset: number,
  extraHolidayDates?: ReadonlySet<string>,
): string {
  if (!Number.isInteger(workingDaysOffset)) {
    throw new Error(`workingDaysOffset must be an integer: ${workingDaysOffset}`);
  }
  if (workingDaysOffset < WORKING_DAYS_OFFSET_MIN || workingDaysOffset > WORKING_DAYS_OFFSET_MAX) {
    throw new Error(
      `workingDaysOffset must be between ${WORKING_DAYS_OFFSET_MIN} and ${WORKING_DAYS_OFFSET_MAX}: ${workingDaysOffset}`,
    );
  }
  const parsed = parseIsoCalendarDate(baseDateOn);
  let cursorMs = parsed.utcMs;

  if (workingDaysOffset === 0) {
    let guard = 0;
    while (!isVietnamWorkingDay(formatUtcMs(cursorMs), extraHolidayDates)) {
      cursorMs += MS_PER_DAY;
      guard += 1;
      if (guard > 60) {
        throw new Error(`Could not resolve working day near ${baseDateOn}`);
      }
    }
    return formatUtcMs(cursorMs);
  }

  const direction = workingDaysOffset > 0 ? 1 : -1;
  let remaining = Math.abs(workingDaysOffset);
  let guard = 0;
  while (remaining > 0) {
    cursorMs += direction * MS_PER_DAY;
    guard += 1;
    if (guard > 2000) {
      throw new Error(`Could not resolve working day offset ${workingDaysOffset} from ${baseDateOn}`);
    }
    if (isVietnamWorkingDay(formatUtcMs(cursorMs), extraHolidayDates)) {
      remaining -= 1;
    }
  }
  return formatUtcMs(cursorMs);
}
