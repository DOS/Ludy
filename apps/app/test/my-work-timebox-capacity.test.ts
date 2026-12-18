// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 29A Slice 2 (#9783, Epic #9780): pure working-hours shading,
// daily/weekly capacity overload thresholds, Vietnamese public holiday 0-capacity,
// and smart next-free-slot scheduling in apps/app/src/lib/my-work-timebox.ts.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  DEFAULT_WORKING_HOURS,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import type { MyWorkCalendarItem } from '../src/lib/my-work.ts';
import {
  computeDayCapacityMetrics,
  computeWeeklyCapacitySummary,
  findNextFreeTimeboxSlot,
  formatCapacityHoursNumber,
  getVietnamHolidayForDay,
  isSlotWithinWorkingHours,
  vietnamHolidaysForDays,
} from '../src/lib/my-work-timebox.ts';

const SPLIT_VN_HOURS: WorkingHours = {
  timeZone: DEFAULT_TIME_ZONE,
  windows: [1, 2, 3, 4, 5].flatMap((weekday) => [
    { weekday, start: 8 * 60, end: 12 * 60 }, // 08:00-12:00 (4h)
    { weekday, start: 13 * 60 + 30, end: 17 * 60 + 30 }, // 13:30-17:30 (4h) => 8h/day (480m)
  ]),
};

function makeItem(overrides: Partial<MyWorkCalendarItem> = {}): MyWorkCalendarItem {
  return {
    id: 'todo:t-1',
    source: 'todo',
    kind: 'todo',
    day: '2026-04-28', // Tuesday
    startTime: '09:00',
    endTime: '10:00',
    startMin: 9 * 60,
    endMin: 10 * 60,
    durationMinutes: 60,
    title: 'Kiểm tra bảng kê hóa đơn',
    ...overrides,
  };
}

describe('isSlotWithinWorkingHours (#9783)', () => {
  it('identifies working slots vs before-hours, lunch break, after-hours, weekends, and VN holidays', () => {
    const holidays = vietnamHolidaysForDays([
      '2026-04-28', // Tue (normal)
      '2026-04-30', // Thu (VN holiday: 30/04)
      '2026-05-01', // Fri (VN holiday: 01/05)
      '2026-05-02', // Sat (weekend)
      '2026-05-03', // Sun (weekend)
    ]);

    // Before working hours (07:00-07:30, 07:30-08:00)
    expect(isSlotWithinWorkingHours('2026-04-28', 7 * 60, 7 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(false);
    expect(isSlotWithinWorkingHours('2026-04-28', 7 * 60 + 30, 8 * 60, SPLIT_VN_HOURS, holidays)).toBe(false);

    // Morning working window (08:00-12:00)
    expect(isSlotWithinWorkingHours('2026-04-28', 8 * 60, 8 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(true);
    expect(isSlotWithinWorkingHours('2026-04-28', 11 * 60 + 30, 12 * 60, SPLIT_VN_HOURS, holidays)).toBe(true);

    // Lunch break (12:00-13:30)
    expect(isSlotWithinWorkingHours('2026-04-28', 12 * 60, 12 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(false);
    expect(isSlotWithinWorkingHours('2026-04-28', 12 * 60 + 30, 13 * 60, SPLIT_VN_HOURS, holidays)).toBe(false);
    expect(isSlotWithinWorkingHours('2026-04-28', 13 * 60, 13 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(false);

    // Afternoon working window (13:30-17:30)
    expect(isSlotWithinWorkingHours('2026-04-28', 13 * 60 + 30, 14 * 60, SPLIT_VN_HOURS, holidays)).toBe(true);
    expect(isSlotWithinWorkingHours('2026-04-28', 17 * 60, 17 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(true);

    // After working hours (17:30-18:00)
    expect(isSlotWithinWorkingHours('2026-04-28', 17 * 60 + 30, 18 * 60, SPLIT_VN_HOURS, holidays)).toBe(false);

    // Vietnamese public holidays (0-capacity off days even on Thursday/Friday)
    expect(isSlotWithinWorkingHours('2026-04-30', 9 * 60, 9 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(false);
    expect(isSlotWithinWorkingHours('2026-05-01', 14 * 60, 14 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(false);

    // Weekend (Saturday & Sunday)
    expect(isSlotWithinWorkingHours('2026-05-02', 9 * 60, 9 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(false);
    expect(isSlotWithinWorkingHours('2026-05-03', 10 * 60, 10 * 60 + 30, SPLIT_VN_HOURS, holidays)).toBe(false);

    // Fallback to DEFAULT_WORKING_HOURS when null/undefined
    expect(isSlotWithinWorkingHours('2026-04-28', 8 * 60, 8 * 60 + 30, undefined, holidays)).toBe(true);
    expect(isSlotWithinWorkingHours('2026-04-28', 17 * 60, 17 * 60 + 30, null, holidays)).toBe(false);
    expect(isSlotWithinWorkingHours('2026-04-28', 9 * 60, 9 * 60, DEFAULT_WORKING_HOURS, holidays)).toBe(false);
  });
});

describe('computeDayCapacityMetrics & computeWeeklyCapacitySummary (#9783)', () => {
  it('classifies free, balanced, tight (>=85%), overloaded (>100%), and off_day accurately', () => {
    const day = '2026-04-28'; // Tue, 480m working capacity under SPLIT_VN_HOURS

    // Empty day -> free (0%)
    const freeMetrics = computeDayCapacityMetrics(day, [], SPLIT_VN_HOURS, null);
    expect(freeMetrics).toMatchObject({
      workingMinutes: 480,
      busyMinutes: 0,
      plannedTodoMinutes: 0,
      totalLoadMinutes: 0,
      freeFocusMinutes: 480,
      utilizationPct: 0,
      status: 'free',
      isOffDay: false,
    });

    // Balanced (50% = 240m): overlapping meetings merged + after-hours external busy ignored + team_task ignored
    const balancedItems: MyWorkCalendarItem[] = [
      makeItem({ id: 'meeting:m1', source: 'meeting', kind: 'meeting', startMin: 9 * 60, endMin: 10 * 60, durationMinutes: 60 }),
      makeItem({ id: 'cal:g1', source: 'calendar', kind: 'google', startMin: 9 * 60 + 30, endMin: 10 * 60 + 30, durationMinutes: 60, title: null }),
      makeItem({ id: 'cal:evening', source: 'calendar', kind: 'manual', startMin: 19 * 60, endMin: 20 * 60, durationMinutes: 60 }),
      makeItem({ id: 'todo:t1', source: 'todo', kind: 'todo', startMin: 14 * 60, endMin: 16 * 60 + 30, durationMinutes: 150 }),
      makeItem({ id: 'task:team1', source: 'team_task', kind: 'team_task', startMin: 11 * 60, endMin: 11 * 60 + 30, durationMinutes: 30 }),
    ];
    // Merged busy inside working hours = 09:00-10:30 = 90m; plannedTodo = 150m; total = 240m / 480m = 50%
    const balancedMetrics = computeDayCapacityMetrics(day, balancedItems, SPLIT_VN_HOURS, null);
    expect(balancedMetrics).toMatchObject({
      workingMinutes: 480,
      busyMinutes: 90,
      plannedTodoMinutes: 150,
      totalLoadMinutes: 240,
      freeFocusMinutes: 240,
      utilizationPct: 50,
      status: 'balanced',
    });

    // Just below tight threshold: 403m / 480m = 83.96% -> rounds to 84% -> balanced
    const belowTight = computeDayCapacityMetrics(
      day,
      [makeItem({ id: 'todo:below', durationMinutes: 403, startMin: 8 * 60, endMin: 8 * 60 + 403 })],
      SPLIT_VN_HOURS,
      null,
    );
    expect(belowTight.utilizationPct).toBe(84);
    expect(belowTight.status).toBe('balanced');

    // Exact tight threshold: 408m / 480m = 85% -> tight
    const exactTight = computeDayCapacityMetrics(
      day,
      [
        makeItem({ id: 'meeting:m2', source: 'meeting', kind: 'meeting', startMin: 8 * 60, endMin: 10 * 60, durationMinutes: 120 }),
        makeItem({ id: 'todo:t2', durationMinutes: 288, startMin: 10 * 60, endMin: 14 * 60 + 48 }),
      ],
      SPLIT_VN_HOURS,
      null,
    );
    expect(exactTight).toMatchObject({
      busyMinutes: 120,
      plannedTodoMinutes: 288,
      totalLoadMinutes: 408,
      freeFocusMinutes: 72,
      utilizationPct: 85,
      status: 'tight',
    });

    // Exact 100% (480m / 480m) -> tight (NOT overloaded)
    const exactFull = computeDayCapacityMetrics(
      day,
      [makeItem({ id: 'todo:full', durationMinutes: 480, startMin: 8 * 60, endMin: 16 * 60 })],
      SPLIT_VN_HOURS,
      null,
    );
    expect(exactFull.utilizationPct).toBe(100);
    expect(exactFull.freeFocusMinutes).toBe(0);
    expect(exactFull.status).toBe('tight');

    // Overloaded (> 100%): 481m / 480m -> overloaded with utilizationPct >= 101
    const barelyOver = computeDayCapacityMetrics(
      day,
      [makeItem({ id: 'todo:over1', durationMinutes: 481, startMin: 8 * 60, endMin: 16 * 60 + 1 })],
      SPLIT_VN_HOURS,
      null,
    );
    expect(barelyOver.utilizationPct).toBe(101);
    expect(barelyOver.freeFocusMinutes).toBe(0);
    expect(barelyOver.status).toBe('overloaded');

    // Double-booked todos count gross minutes toward overload
    const doubleBooked = computeDayCapacityMetrics(
      day,
      [
        makeItem({ id: 'todo:db1', durationMinutes: 300, startMin: 8 * 60, endMin: 13 * 60 }),
        makeItem({ id: 'todo:db2', durationMinutes: 240, startMin: 8 * 60, endMin: 12 * 60 }),
      ],
      SPLIT_VN_HOURS,
      null,
    );
    expect(doubleBooked.totalLoadMinutes).toBe(540);
    expect(doubleBooked.utilizationPct).toBe(113);
    expect(doubleBooked.status).toBe('overloaded');
  });

  it('gives 0 working capacity and off_day status on Vietnamese public holidays and weekends', () => {
    const holiday = getVietnamHolidayForDay('2026-04-30');
    expect(holiday?.name).toBe('Ngày Giải phóng miền Nam');

    const holidayMetrics = computeDayCapacityMetrics(
      '2026-04-30',
      [
        makeItem({ id: 'todo:h1', day: '2026-04-30', durationMinutes: 60 }),
        makeItem({ id: 'meeting:h2', day: '2026-04-30', source: 'meeting', kind: 'meeting', durationMinutes: 60 }),
      ],
      SPLIT_VN_HOURS,
      holiday,
    );
    expect(holidayMetrics).toEqual({
      day: '2026-04-30',
      workingMinutes: 0,
      busyMinutes: 0,
      plannedTodoMinutes: 60,
      totalLoadMinutes: 60,
      freeFocusMinutes: 0,
      utilizationPct: 0,
      status: 'off_day',
      holidayName: 'Ngày Giải phóng miền Nam',
      isOffDay: true,
    });

    const weekendMetrics = computeDayCapacityMetrics('2026-05-02', [], SPLIT_VN_HOURS, null);
    expect(weekendMetrics.status).toBe('off_day');
    expect(weekendMetrics.workingMinutes).toBe(0);
    expect(weekendMetrics.isOffDay).toBe(true);
  });

  it('aggregates weekly totals and lists overloaded and tight days chronologically', () => {
    const weekDays = ['2026-04-27', '2026-04-28', '2026-04-29', '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03'];
    const holidays = vietnamHolidaysForDays(weekDays);
    const metricsByDay = {
      '2026-04-27': computeDayCapacityMetrics(
        '2026-04-27',
        [
          makeItem({ id: 'm1', day: '2026-04-27', source: 'meeting', kind: 'meeting', startMin: 8 * 60, endMin: 12 * 60, durationMinutes: 240 }),
          makeItem({ id: 't1', day: '2026-04-27', durationMinutes: 300 }),
        ],
        SPLIT_VN_HOURS,
        holidays['2026-04-27'],
      ), // overloaded (540/480)
      '2026-04-28': computeDayCapacityMetrics(
        '2026-04-28',
        [makeItem({ id: 't2', day: '2026-04-28', durationMinutes: 420 })],
        SPLIT_VN_HOURS,
        holidays['2026-04-28'],
      ), // tight (420/480 = 88%)
      '2026-04-29': computeDayCapacityMetrics(
        '2026-04-29',
        [makeItem({ id: 't3', day: '2026-04-29', durationMinutes: 120 })],
        SPLIT_VN_HOURS,
        holidays['2026-04-29'],
      ), // free (120/480 = 25%)
      '2026-04-30': computeDayCapacityMetrics('2026-04-30', [], SPLIT_VN_HOURS, holidays['2026-04-30']),
      '2026-05-01': computeDayCapacityMetrics('2026-05-01', [], SPLIT_VN_HOURS, holidays['2026-05-01']),
      '2026-05-02': computeDayCapacityMetrics('2026-05-02', [], SPLIT_VN_HOURS, holidays['2026-05-02']),
      '2026-05-03': computeDayCapacityMetrics('2026-05-03', [], SPLIT_VN_HOURS, holidays['2026-05-03']),
    };

    const summary = computeWeeklyCapacitySummary(weekDays, metricsByDay);
    expect(summary.totalWorkingMinutes).toBe(480 * 3); // Mon, Tue, Wed only (Thu/Fri VN holidays, Sat/Sun weekend)
    expect(summary.totalBusyMinutes).toBe(240);
    expect(summary.totalPlannedTodoMinutes).toBe(840);
    expect(summary.totalFreeFocusMinutes).toBe(0 + 60 + 360);
    expect(summary.overloadedDays).toEqual(['2026-04-27']);
    expect(summary.tightDays).toEqual(['2026-04-28']);
  });

  it('formats decimal hours compactly for tabular capacity ratios', () => {
    expect(formatCapacityHoursNumber(0)).toBe('0');
    expect(formatCapacityHoursNumber(30)).toBe('0.5');
    expect(formatCapacityHoursNumber(390)).toBe('6.5');
    expect(formatCapacityHoursNumber(480)).toBe('8');
    expect(formatCapacityHoursNumber(540)).toBe('9');
  });
});

describe('findNextFreeTimeboxSlot (#9783)', () => {
  it('picks earliest conflict-free working-hour slot (replacing hardcoded 09:00), respecting lunch gaps, busy events, existing todos, and nowMs', () => {
    const days = ['2026-04-27', '2026-04-28', '2026-04-29'];
    const holidays = vietnamHolidaysForDays(days);

    // 1. Empty weekday starts at working window start (08:00), not hardcoded 09:00
    const emptySlot = findNextFreeTimeboxSlot(days, {}, SPLIT_VN_HOURS, holidays, 30, '2026-04-28', null, DEFAULT_TIME_ZONE);
    expect(emptySlot).toEqual({
      day: '2026-04-28',
      startTime: '08:00',
      endTime: '08:30',
      startMin: 480,
      endMin: 510,
      durationMinutes: 30,
    });

    // 2. Skips morning meeting (08:00-10:00), existing todo (10:00-11:30), and lunch break (12:00-13:30)
    //    For a 60m block, 11:30-12:00 is only 30m so it lands cleanly at 13:30-14:30!
    const busyItems: Record<string, MyWorkCalendarItem[]> = {
      '2026-04-28': [
        makeItem({ id: 'meeting:m1', day: '2026-04-28', source: 'meeting', kind: 'meeting', startMin: 8 * 60, endMin: 10 * 60, durationMinutes: 120 }),
        makeItem({ id: 'todo:t1', day: '2026-04-28', source: 'todo', kind: 'todo', startMin: 10 * 60, endMin: 11 * 60 + 30, durationMinutes: 90 }),
        // Team task marker at 13:30 does not block personal focus slot
        makeItem({ id: 'task:k1', day: '2026-04-28', source: 'team_task', kind: 'team_task', startMin: 13 * 60 + 30, endMin: 14 * 60, durationMinutes: 30 }),
      ],
    };
    const afterLunch = findNextFreeTimeboxSlot(days, busyItems, SPLIT_VN_HOURS, holidays, 60, '2026-04-28', null, DEFAULT_TIME_ZONE);
    expect(afterLunch).toEqual({
      day: '2026-04-28',
      startTime: '13:30',
      endTime: '14:30',
      startMin: 810,
      endMin: 870,
      durationMinutes: 60,
    });

    // 3. Respects nowMs: at 14:10 VN (07:10 UTC), rounds up to 14:15 on today and skips past days
    const nowMs = Date.parse('2026-04-28T07:10:00.000Z'); // 14:10 Asia/Ho_Chi_Minh
    const fromNow = findNextFreeTimeboxSlot(days, busyItems, SPLIT_VN_HOURS, holidays, 45, '2026-04-27', nowMs, DEFAULT_TIME_ZONE);
    expect(fromNow).toEqual({
      day: '2026-04-28',
      startTime: '14:15',
      endTime: '15:00',
      startMin: 855,
      endMin: 900,
      durationMinutes: 45,
    });
  });

  it('skips VN public holidays and weekends and returns null when no slot fits', () => {
    const holidayWeek = ['2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04'];
    const holidays = vietnamHolidaysForDays(holidayWeek);

    const nextWorkday = findNextFreeTimeboxSlot(holidayWeek, {}, SPLIT_VN_HOURS, holidays, 60, '2026-04-30', null, DEFAULT_TIME_ZONE);
    expect(nextWorkday?.day).toBe('2026-05-04');
    expect(nextWorkday?.startTime).toBe('08:00');
    expect(nextWorkday?.endTime).toBe('09:00');

    // Only holidays/weekends in range -> returns null
    const none = findNextFreeTimeboxSlot(
      ['2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03'],
      {},
      SPLIT_VN_HOURS,
      holidays,
      30,
      '2026-04-30',
      null,
      DEFAULT_TIME_ZONE,
    );
    expect(none).toBeNull();
  });

  it('converts working hours cleanly when workingHours.timeZone differs from viewer timeZone', () => {
    // 09:00-17:00 Asia/Tokyo (UTC+9) equals 07:00-15:00 Asia/Ho_Chi_Minh (UTC+7)
    const tokyoHours: WorkingHours = {
      timeZone: 'Asia/Tokyo',
      windows: [{ weekday: 2, start: 9 * 60, end: 17 * 60 }], // Tuesday
    };
    const day = '2026-04-28'; // Tuesday
    expect(isSlotWithinWorkingHours(day, 7 * 60, 7 * 60 + 30, tokyoHours, {}, DEFAULT_TIME_ZONE)).toBe(true);
    expect(isSlotWithinWorkingHours(day, 14 * 60 + 30, 15 * 60, tokyoHours, {}, DEFAULT_TIME_ZONE)).toBe(true);
    expect(isSlotWithinWorkingHours(day, 15 * 60, 15 * 60 + 30, tokyoHours, {}, DEFAULT_TIME_ZONE)).toBe(false);

    const slot = findNextFreeTimeboxSlot([day], {}, tokyoHours, {}, 30, day, null, DEFAULT_TIME_ZONE);
    expect(slot?.startTime).toBe('07:00');
    expect(slot?.endTime).toBe('07:30');
  });

  it('maintains strict vi/en i18n key parity with zero em dashes in myWork.calendar', () => {
    const viCal = viMessages.myWork.calendar;
    const enCal = en.myWork.calendar;
    expect(Object.keys(viCal).sort()).toEqual(Object.keys(enCal).sort());
    for (const val of [...Object.values(viCal), ...Object.values(enCal)]) {
      expect(val).not.toContain('\u2014');
    }
  });
});
