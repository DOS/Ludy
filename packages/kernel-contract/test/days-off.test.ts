// SPDX-License-Identifier: AGPL-3.0-only
// The yearly days-off files (issue #2143): every file holds to the schema, cites its sources, and the registry gives nothing for a year with no file.
import { describe, expect, it } from 'vitest';
import { DAYS_OFF_YEARS, daysOffOfYear, isListedDayOff, isListedDayOfPolicy, isWorkedWeekendDay, zDaysOffYear, type DaysOffYear } from '../src/days-off/index.ts';

const base = (): DaysOffYear => ({
  year: 2030,
  status: 'announced',
  sources: [{ id: 'A/1', issuer: 'Bộ Nội vụ', date: '2029-10-10', evidence: 'reported' }],
  days: [{ date: '2030-02-04', kind: 'statutory', name: 'Tết Nguyên đán', source: 'A/1' }],
  workDays: [],
});
const issues = (value: unknown): string[] => {
  const result = zDaysOffYear.safeParse(value);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};

describe('the days-off files', () => {
  it('hold to the schema, one file per year, in year order', () => {
    for (const file of DAYS_OFF_YEARS) expect(issues(file), String(file.year)).toEqual([]);
    const years = DAYS_OFF_YEARS.map((f) => f.year);
    expect(years).toEqual([...new Set(years)].sort((a, b) => a - b));
  });

  it('cite every source they list, and every day names a source of its own year', () => {
    for (const file of DAYS_OFF_YEARS) {
      const cited = new Set([...file.days.map((d) => d.source), ...file.workDays.map((w) => w.source)]);
      for (const source of file.sources) expect(cited.has(source.id), `${file.year} ${source.id}`).toBe(true);
    }
  });

  it('pair every swapped day off with a worked weekend day', () => {
    for (const file of DAYS_OFF_YEARS) {
      const paired = new Set(file.workDays.map((w) => w.swappedFor));
      for (const day of file.days.filter((d) => d.kind === 'swapped')) expect(paired.has(day.date), `${file.year} ${day.date}`).toBe(true);
    }
  });

  // #6385: the named policies. The tax deadline counts every listed day; the invoice cut-off only the ones that bind every business.
  it('counts every listed day under everyListedDay and only the `statutory` ones under statutoryOnly', () => {
    for (const date of ['2026-02-18', '2026-04-26', '2026-09-01', '2027-02-05', '2027-02-08', '2027-09-03']) {
      expect(isListedDayOfPolicy(date, 'statutoryOnly'), `${date} statutoryOnly`).toBe(true);
      expect(isListedDayOfPolicy(date, 'everyListedDay'), `${date} everyListedDay`).toBe(true);
    }
    // compensatory (26 April 2026's make-up day; the Tết 2027 days whose split is an inference), swapped and extra: listed, never statutory.
    for (const date of ['2026-04-27', '2026-08-31', '2026-11-24', '2027-02-04', '2027-02-09', '2027-02-10']) {
      expect(isListedDayOfPolicy(date, 'statutoryOnly'), `${date} statutoryOnly`).toBe(false);
      expect(isListedDayOfPolicy(date, 'everyListedDay'), `${date} everyListedDay`).toBe(true);
      expect(isListedDayOff(date), `${date} isListedDayOff`).toBe(true);
    }
    // A year with no file lists nothing under either policy.
    expect(isListedDayOfPolicy('2028-01-26', 'statutoryOnly')).toBe(false);
    expect(isListedDayOfPolicy('2028-01-26', 'everyListedDay')).toBe(false);
  });

  it('give the two years announced so far: Tết 2027 as the span of the Government dispatch (7 days from Thursday 4 February), and none for 2028', () => {
    const tet = daysOffOfYear(2027)!.days.filter((d) => d.date >= '2027-02-04' && d.date <= '2027-02-10').map((d) => d.date);
    expect(tet).toEqual(['2027-02-04', '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10']);
    expect(isListedDayOff('2027-02-11')).toBe(false);
    expect(daysOffOfYear(2026)?.year).toBe(2026);
    expect(daysOffOfYear(2028)).toBeUndefined();
    expect(isListedDayOff('2028-01-31')).toBe(false);
    expect(isWorkedWeekendDay('2026-08-22')).toBe(true);
    expect(isWorkedWeekendDay('2026-08-29')).toBe(false);
  });
});

describe('the schema', () => {
  it('accepts a minimal file', () => {
    expect(issues(base())).toEqual([]);
  });

  it('refuses a year with no source, a day outside the year, a duplicate day and a day naming an unknown source', () => {
    expect(issues({ ...base(), sources: [] })).not.toEqual([]);
    expect(issues({ ...base(), days: [{ date: '2031-02-04', kind: 'statutory', name: 'x', source: 'A/1' }] })).toContain('days.0.date: the day is outside the year');
    const day = { date: '2030-02-04', kind: 'statutory' as const, name: 'x', source: 'A/1' };
    expect(issues({ ...base(), days: [day, day] })).toContain('days.1.date: duplicate day');
    expect(issues({ ...base(), days: [{ ...day, source: 'B/2' }] })).toContain('days.0.source: unknown source');
    expect(issues({ ...base(), sources: [...base().sources, ...base().sources] })).toContain('sources.1.id: duplicate source id');
  });

  it('refuses a date that is not a calendar date and an unknown kind', () => {
    expect(issues({ ...base(), days: [{ date: '2030-02-30', kind: 'statutory', name: 'x', source: 'A/1' }] })).not.toEqual([]);
    expect(issues({ ...base(), days: [{ date: '2030-02-04', kind: 'guess', name: 'x', source: 'A/1' }] })).not.toEqual([]);
  });

  it('holds a worked day to a weekend, to a swapped day off, to a known source, and apart from the days off', () => {
    const swapped = { date: '2030-08-30', kind: 'swapped' as const, name: 'x', source: 'A/1' };
    const ok = { ...base(), days: [swapped], workDays: [{ date: '2030-08-24', swappedFor: '2030-08-30', source: 'A/1' }] };
    expect(issues(ok)).toEqual([]); // 24 August 2030 is a Saturday
    expect(issues({ ...ok, workDays: [{ date: '2030-08-23', swappedFor: '2030-08-30', source: 'A/1' }] })).toContain('workDays.0.date: a worked day must be a Saturday or a Sunday');
    expect(issues({ ...ok, workDays: [{ date: '2030-08-24', swappedFor: '2030-08-29', source: 'A/1' }] })).toContain('workDays.0.swappedFor: the swapped day is not listed as a swapped day off');
    expect(issues({ ...ok, workDays: [{ date: '2030-08-24', swappedFor: '2030-08-30', source: 'B/2' }] })).toContain('workDays.0.source: unknown source');
    expect(issues({ ...ok, days: [swapped, { date: '2030-08-24', kind: 'extra', name: 'x', source: 'A/1' }] })).toContain('workDays.0.date: a day cannot be both off and worked');
  });
});
