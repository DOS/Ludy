// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 18B Slice 2 (#8567): Vietnamese public holidays, HR approved leave sync,
// effective weekly capacity math, fractional half-day leaves, compensatory workdays, and CSV columns.
import { describe, expect, it } from 'vitest';
import {
  HR_WORKLOAD_AVAILABILITY_MAX_DAYS,
  PROJECT_WORKLOAD_HEAT_BANDS,
  PROJECT_WORKLOAD_HORIZONS,
  zHrWorkloadAvailabilityAsk,
  zProjectWorkloadRebalanceBatchResult,
  type ProjectWorkloadHoliday,
  type ProjectWorkloadSummary,
} from '@ludy/kernel-contract';
import {
  PROJECT_WORKLOAD_CSV_HEADERS,
  PROJECT_WORKLOAD_NEAR_LIMIT_PCT,
  buildWorkloadCsv,
  buildWorkloadWeekBuckets,
  classifyWorkloadHeatBand,
  computeCellProjectBreakdown,
  computeMemberWeekAvailability,
  computeOverloadState,
  computeWeekWorkingCalendar,
  computeWorkloadUtilizationPct,
  listVietnamHolidaysInWindow,
} from '../src/workload.ts';

describe('projects workload availability: VN public holidays & HR leave sync (#8567)', () => {
  it('validates zHrWorkloadAvailabilityAsk date bounds and 90-day window cap', () => {
    expect(
      zHrWorkloadAvailabilityAsk.parse({
        startOn: '2026-04-27',
        endOn: '2026-05-10',
      }),
    ).toEqual({
      startOn: '2026-04-27',
      endOn: '2026-05-10',
    });

    expect(() =>
      zHrWorkloadAvailabilityAsk.parse({
        startOn: '2026-05-10',
        endOn: '2026-04-27',
      }),
    ).toThrow();

    expect(() =>
      zHrWorkloadAvailabilityAsk.parse({
        startOn: '2026-01-01',
        endOn: '2026-04-02', // 91 days > 90
      }),
    ).toThrow();

    expect(
      zHrWorkloadAvailabilityAsk.parse({
        startOn: '2026-01-01',
        endOn: '2026-04-01', // exactly 90 days
      }),
    ).toEqual({
      startOn: '2026-01-01',
      endOn: '2026-04-01',
    });
    expect(HR_WORKLOAD_AVAILABILITY_MAX_DAYS).toBe(90);

    expect(() =>
      zHrWorkloadAvailabilityAsk.parse({
        startOn: '2026-02-30',
        endOn: '2026-03-05',
      }),
    ).toThrow();
  });

  it('lists Vietnamese statutory public holidays across single-year and cross-year windows', () => {
    const aprilMay = listVietnamHolidaysInWindow('2026-04-27', '2026-05-03');
    expect(aprilMay).toEqual([
      {
        date: '2026-04-30',
        name: 'Ngày Giải phóng miền Nam',
        kind: 'holiday',
        source: 'vietnam_statutory',
      },
      {
        date: '2026-05-01',
        name: 'Ngày Quốc tế Lao động',
        kind: 'holiday',
        source: 'vietnam_statutory',
      },
    ]);

    const tetWeek = listVietnamHolidaysInWindow('2026-02-16', '2026-02-22');
    expect(tetWeek.map((h) => h.date)).toEqual([
      '2026-02-16',
      '2026-02-17',
      '2026-02-18',
      '2026-02-19',
      '2026-02-20',
    ]);

    const crossYear = listVietnamHolidaysInWindow('2026-12-28', '2027-01-03');
    expect(crossYear).toEqual([
      {
        date: '2027-01-01',
        name: 'Tết Dương lịch',
        kind: 'holiday',
        source: 'vietnam_statutory',
      },
    ]);
  });

  it('computes week working calendar with holidays and weekend/weekday compensatory workdays', () => {
    // Week 2026-04-27..2026-05-03: Thu 30/4 and Fri 1/5 are public holidays.
    const statutory = listVietnamHolidaysInWindow('2026-04-27', '2026-05-03');
    const cal = computeWeekWorkingCalendar('2026-04-27', statutory);
    expect(cal.baseWorkingDays).toBe(5);
    expect(cal.holidayDays).toBe(2);
    expect(cal.holidayDates).toEqual(['2026-04-30', '2026-05-01']);
    expect(cal.workingNonHolidayDates).toEqual(['2026-04-27', '2026-04-28', '2026-04-29']);

    // Add a Saturday compensatory workday (2026-05-02) -> baseWorkingDays becomes 6, workingNonHolidayDates has 4 days.
    const withWeekendComp: ProjectWorkloadHoliday[] = [
      ...statutory,
      {
        date: '2026-05-02',
        name: 'Làm bù lễ 30/4',
        kind: 'compensatory_workday',
        source: 'hr_override',
      },
    ];
    const compCal = computeWeekWorkingCalendar('2026-04-27', withWeekendComp);
    expect(compCal.baseWorkingDays).toBe(6);
    expect(compCal.holidayDays).toBe(2);
    expect(compCal.workingNonHolidayDates).toEqual(['2026-04-27', '2026-04-28', '2026-04-29', '2026-05-02']);

    // Overriding a Mon-Fri statutory holiday as compensatory_workday removes it from holidayDates.
    const overriddenWeekday: ProjectWorkloadHoliday[] = [
      {
        date: '2026-04-30',
        name: 'Làm bù theo lịch riêng',
        kind: 'compensatory_workday',
        source: 'hr_override',
      },
      {
        date: '2026-05-01',
        name: 'Ngày Quốc tế Lao động',
        kind: 'holiday',
        source: 'vietnam_statutory',
      },
    ];
    const ovCal = computeWeekWorkingCalendar('2026-04-27', overriddenWeekday);
    expect(ovCal.baseWorkingDays).toBe(5);
    expect(ovCal.holidayDays).toBe(1);
    expect(ovCal.holidayDates).toEqual(['2026-05-01']);
  });

  it('reduces effective weekly capacity for VN holidays, full/half-day approved leaves, and flags overload accurately', () => {
    const aprilMay = listVietnamHolidaysInWindow('2026-04-27', '2026-05-03');

    // Standalone VN holidays (HR off): 5 - 2 = 3 available days => 2400 * 3/5 = 1440 min (24h).
    const holidayOnly = computeMemberWeekAvailability({
      weekStart: '2026-04-27',
      baseWeeklyMinutes: 2400,
      holidays: aprilMay,
      leaves: [],
    });
    expect(holidayOnly).toMatchObject({
      baseWorkingDays: 5,
      holidayDays: 2,
      holidayDates: ['2026-04-30', '2026-05-01'],
      leaveDays: 0,
      leaveDates: [],
      availableDays: 3,
      effectiveWeeklyMinutes: 1440,
    });
    // 1800 min (30h) is below base 40h, but OVER effective 24h!
    expect(
      computeOverloadState(1800, 3, {
        weeklyMinutes: holidayOnly.effectiveWeeklyMinutes,
        maxActiveTasks: 8,
      }),
    ).toEqual({ overloaded: true, overloadReasons: ['minutes'] });

    // Approved 1-day leave on Mon 27/4 + VN holidays 30/4 & 1/5 => 2 available days => 960 min (16h).
    const combined = computeMemberWeekAvailability({
      weekStart: '2026-04-27',
      baseWeeklyMinutes: 2400,
      holidays: aprilMay,
      leaves: [{ startOn: '2026-04-27', endOn: '2026-04-27', days: '1.00' }],
    });
    expect(combined).toMatchObject({
      holidayDays: 2,
      leaveDays: 1,
      leaveDates: ['2026-04-27'],
      availableDays: 2,
      effectiveWeeklyMinutes: 960,
    });

    // Leave overlapping a public holiday (29/4..01/5) must NOT double-count 30/4 & 01/5 as leave.
    const overlapHoliday = computeMemberWeekAvailability({
      weekStart: '2026-04-27',
      baseWeeklyMinutes: 2400,
      holidays: aprilMay,
      leaves: [{ startOn: '2026-04-29', endOn: '2026-05-01', days: '1.00' }],
    });
    expect(overlapHoliday.leaveDates).toEqual(['2026-04-29']);
    expect(overlapHoliday.leaveDays).toBe(1);
    expect(overlapHoliday.effectiveWeeklyMinutes).toBe(960);

    // Half-day leave (0.50 day) in a normal week => 4.5 / 5 * 2400 = 2160 min (36h).
    const halfDay = computeMemberWeekAvailability({
      weekStart: '2026-07-06',
      baseWeeklyMinutes: 2400,
      holidays: [],
      leaves: [{ startOn: '2026-07-07', endOn: '2026-07-07', days: '0.50' }],
    });
    expect(halfDay.leaveDates).toEqual(['2026-07-07']);
    expect(halfDay.leaveDays).toBe(0.5);
    expect(halfDay.availableDays).toBe(4.5);
    expect(halfDay.effectiveWeeklyMinutes).toBe(2160);

    // Leave spanning across two weeks splits cleanly per week bucket.
    const crossWeekLeave = [{ startOn: '2026-07-09', endOn: '2026-07-14', days: '4.00' }]; // Thu-Fri W1 + Mon-Tue W2
    const week1 = computeMemberWeekAvailability({
      weekStart: '2026-07-06',
      baseWeeklyMinutes: 2400,
      holidays: [],
      leaves: crossWeekLeave,
    });
    const week2 = computeMemberWeekAvailability({
      weekStart: '2026-07-13',
      baseWeeklyMinutes: 2400,
      holidays: [],
      leaves: crossWeekLeave,
    });
    expect(week1.leaveDates).toEqual(['2026-07-09', '2026-07-10']);
    expect(week1.leaveDays).toBe(2);
    expect(week1.effectiveWeeklyMinutes).toBe(1440);
    expect(week2.leaveDates).toEqual(['2026-07-13', '2026-07-14']);
    expect(week2.leaveDays).toBe(2);
    expect(week2.effectiveWeeklyMinutes).toBe(1440);

    // Full Tet week (5 weekdays all holiday) => effectiveWeeklyMinutes = 0.
    const tetHolidays = listVietnamHolidaysInWindow('2026-02-16', '2026-02-22');
    const tetAvail = computeMemberWeekAvailability({
      weekStart: '2026-02-16',
      baseWeeklyMinutes: 2400,
      holidays: tetHolidays,
      leaves: [],
    });
    expect(tetAvail.availableDays).toBe(0);
    expect(tetAvail.effectiveWeeklyMinutes).toBe(0);
    expect(computeOverloadState(0, 0, { weeklyMinutes: 0, maxActiveTasks: 8 })).toEqual({
      overloaded: false,
      overloadReasons: [],
    });
    expect(computeOverloadState(60, 1, { weeklyMinutes: 0, maxActiveTasks: 8 })).toEqual({
      overloaded: true,
      overloadReasons: ['minutes'],
    });
  });

  it('includes effective capacity, holiday days, and leave days columns in buildWorkloadCsv', () => {
    expect(PROJECT_WORKLOAD_CSV_HEADERS).toContain('Định mức khả dụng (giờ)');
    expect(PROJECT_WORKLOAD_CSV_HEADERS).toContain('Ngày lễ');
    expect(PROJECT_WORKLOAD_CSV_HEADERS).toContain('Ngày nghỉ phép');

    const uid = '10000000-0000-4000-8000-000000000001';
    const summary: ProjectWorkloadSummary = {
      timeZone: 'Asia/Ho_Chi_Minh',
      today: '2026-04-27',
      horizon: '1w',
      window: {
        startDate: '2026-04-27',
        endDate: '2026-05-03',
        weeks: [{ weekStart: '2026-04-27', weekEnd: '2026-05-03', isoWeek: 18, isoYear: 2026 }],
        holidays: listVietnamHolidaysInWindow('2026-04-27', '2026-05-03'),
      },
      hrSyncStatus: 'synced',
      defaults: { weeklyMinutes: 2400, maxActiveTasks: 8 },
      canEditAnyCapacity: true,
      canEditOwnCapacity: true,
      canWriteTasks: true,
      viewerUserId: uid,
      projects: [],
      seats: [],
      members: [
        {
          userId: uid,
          role: 'member',
          displayName: 'Nguyễn An',
          email: 'an@example.com',
          positionIds: [],
          positionTitles: [],
          capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: true },
          weeks: [
            {
              weekStart: '2026-04-27',
              openTasks: 1,
              todoTasks: 1,
              inProgressTasks: 0,
              inReviewTasks: 0,
              waitingTasks: 0,
              blockedTasks: 0,
              estimatedMinutes: 1200,
              unestimatedTasks: 0,
              loggedMinutes: 0,
              storyPoints: 0,
              effectiveWeeklyMinutes: 960,
              utilizationPct: 125,
              heatBand: 'overloaded',
              holidayDays: 2,
              leaveDays: 1,
              leaveDates: ['2026-04-27'],
              holidayDates: ['2026-04-30', '2026-05-01'],
              hasLeaveConflict: true,
              hasHolidayConflict: false,
              overloaded: true,
              overloadReasons: ['minutes'],
              projectBreakdown: [],
              tasks: [],
            },
          ],
          overdue: { openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, unestimatedTasks: 0, storyPoints: 0, tasks: [] },
          unscheduledCount: 0,
          unscheduledTasks: [],
        },
      ],
      unassigned: {
        totalOpenTasks: 0,
        overdueCount: 0,
        unscheduledCount: 0,
        blockedCount: 0,
        estimatedMinutes: 0,
        storyPoints: 0,
        weeks: [{ weekStart: '2026-04-27', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] }],
        tasks: [],
      },
      unscheduled: { totalCount: 0, unassignedCount: 0, estimatedMinutes: 0, tasks: [] },
      aiAgents: [],
      totals: {
        membersCount: 1,
        overloadedMembersCount: 1,
        overloadedCellsCount: 1,
        openTasksInWindow: 1,
        overdueTasks: 0,
        blockedTasks: 0,
        unassignedTasks: 0,
        unscheduledTasks: 0,
        estimatedMinutesInWindow: 1200,
        loggedMinutesInWindow: 0,
        hiddenByEntityCount: 0,
        leaveConflictTasks: 1,
        holidayConflictTasks: 0,
      },
      truncated: false,
    };

    const exported = buildWorkloadCsv(summary);
    const lines = exported.csv.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toContain('Định mức (giờ),Định mức khả dụng (giờ),Ngày lễ,Ngày nghỉ phép');
    expect(lines[1]).toContain('40.00,16.00,2,1');
  });

  it('uses exact Decimal ROUND_HALF_UP for compensatory/half-day capacity, utilizationPct, heatBand, projectBreakdown, and 6w buckets (#9777)', () => {
    expect(PROJECT_WORKLOAD_HORIZONS).toEqual(['1w', '2w', '4w', '6w']);
    expect(PROJECT_WORKLOAD_HEAT_BANDS).toEqual(['idle', 'healthy', 'near_limit', 'overloaded', 'unavailable']);
    expect(PROJECT_WORKLOAD_NEAR_LIMIT_PCT).toBe(80);

    // 6w horizon spans 42 days (well inside 90-day HR availability cap).
    const sixWeeks = buildWorkloadWeekBuckets('2026-04-27', '6w');
    expect(sixWeeks).toHaveLength(6);
    expect(sixWeeks[0]).toEqual({ weekStart: '2026-04-27', weekEnd: '2026-05-03', isoWeek: 18, isoYear: 2026 });
    expect(sixWeeks[5]).toEqual({ weekStart: '2026-06-01', weekEnd: '2026-06-07', isoWeek: 23, isoYear: 2026 });
    expect(() =>
      zHrWorkloadAvailabilityAsk.parse({
        startOn: sixWeeks[0]!.weekStart,
        endOn: sixWeeks[5]!.weekEnd,
      }),
    ).not.toThrow();

    // Compensatory Saturday (baseWorkingDays = 6) + 2 VN holidays + 0.5 day leave -> 3.5 / 6 * 2400 = 1400 exactly.
    const compWithHolidays: ProjectWorkloadHoliday[] = [
      ...listVietnamHolidaysInWindow('2026-04-27', '2026-05-03'),
      { date: '2026-05-02', name: 'Làm bù lễ 30/4', kind: 'compensatory_workday', source: 'hr_override' },
    ];
    const compHalfLeave = computeMemberWeekAvailability({
      weekStart: '2026-04-27',
      baseWeeklyMinutes: 2400,
      holidays: compWithHolidays,
      leaves: [{ startOn: '2026-04-27', endOn: '2026-04-27', days: '0.50' }],
    });
    expect(compHalfLeave).toMatchObject({
      baseWorkingDays: 6,
      holidayDays: 2,
      leaveDays: 0.5,
      availableDays: 3.5,
      effectiveWeeklyMinutes: 1400,
    });

    // Exact ROUND_HALF_UP boundary where IEEE-754 float fails:
    // baseWorkingDays = 6, holidayDays = 1, leaveDays = 1.43 -> availableDays = 3.57 -> 100 * 3.57 / 6 = 59.5 -> 60 (float gives 59.49999999999999 -> 59).
    const floatTrapHolidays: ProjectWorkloadHoliday[] = [
      { date: '2026-07-06', name: 'Nghỉ lễ riêng', kind: 'holiday', source: 'hr_override' },
      { date: '2026-07-11', name: 'Làm bù thứ 7', kind: 'compensatory_workday', source: 'hr_override' },
    ];
    const halfUpTrap = computeMemberWeekAvailability({
      weekStart: '2026-07-06',
      baseWeeklyMinutes: 100,
      holidays: floatTrapHolidays,
      leaves: [{ startOn: '2026-07-07', endOn: '2026-07-08', days: '1.43' }],
    });
    expect(halfUpTrap.baseWorkingDays).toBe(6);
    expect(halfUpTrap.availableDays).toBe(3.57);
    expect(halfUpTrap.effectiveWeeklyMinutes).toBe(60);

    // Exact Decimal utilizationPct (ROUND_HALF_UP, zero-capacity safety).
    expect(computeWorkloadUtilizationPct(0, 2400)).toBe(0);
    expect(computeWorkloadUtilizationPct(0, 0)).toBe(0);
    expect(computeWorkloadUtilizationPct(60, 0)).toBe(100);
    expect(computeWorkloadUtilizationPct(1200, 2400)).toBe(50);
    expect(computeWorkloadUtilizationPct(1908, 2400)).toBe(80); // 79.5% -> 80%
    expect(computeWorkloadUtilizationPct(2700, 2400)).toBe(113); // 112.5% -> 113%
    expect(computeWorkloadUtilizationPct(1200, 960)).toBe(125);

    // All 5 deterministic heat bands + task-cap near_limit + overload parity.
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 0,
        effectiveWeeklyMinutes: 2400,
        openTasks: 0,
        maxActiveTasks: 8,
        overloaded: false,
      }),
    ).toBe('idle');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 0,
        effectiveWeeklyMinutes: 0,
        openTasks: 0,
        maxActiveTasks: 8,
        overloaded: false,
      }),
    ).toBe('unavailable');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 60,
        effectiveWeeklyMinutes: 0,
        openTasks: 1,
        maxActiveTasks: 8,
        overloaded: true,
      }),
    ).toBe('overloaded');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 1200,
        effectiveWeeklyMinutes: 2400,
        openTasks: 2,
        maxActiveTasks: 8,
        overloaded: false,
      }),
    ).toBe('healthy');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 0,
        effectiveWeeklyMinutes: 2400,
        openTasks: 2,
        maxActiveTasks: 8,
        overloaded: false,
      }),
    ).toBe('healthy');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 1920,
        effectiveWeeklyMinutes: 2400,
        openTasks: 3,
        maxActiveTasks: 8,
        overloaded: false,
      }),
    ).toBe('near_limit');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 300,
        effectiveWeeklyMinutes: 2400,
        openTasks: 7,
        maxActiveTasks: 8,
        overloaded: false,
      }),
    ).toBe('near_limit');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 2400,
        effectiveWeeklyMinutes: 2400,
        openTasks: 8,
        maxActiveTasks: 8,
        overloaded: false,
      }),
    ).toBe('near_limit');
    expect(
      classifyWorkloadHeatBand({
        estimatedMinutes: 300,
        effectiveWeeklyMinutes: 2400,
        openTasks: 9,
        maxActiveTasks: 8,
        overloaded: true,
      }),
    ).toBe('overloaded');

    // Per-project breakdown: sorted by estimatedMinutes DESC, openTasks DESC, projectName ASC.
    const proj1 = '20000000-0000-4000-8000-000000000001';
    const proj2 = '20000000-0000-4000-8000-000000000002';
    const proj3 = '20000000-0000-4000-8000-000000000003';
    const proj4 = '20000000-0000-4000-8000-000000000004';
    expect(computeCellProjectBreakdown([])).toEqual([]);
    expect(
      computeCellProjectBreakdown([
        { projectId: proj3, projectName: 'Zeta', estimatedMinutes: 120 },
        { projectId: proj4, projectName: 'Alpha', estimatedMinutes: 120 },
        { projectId: proj2, projectName: 'Beta', estimatedMinutes: 60 },
        { projectId: proj2, projectName: 'Beta', estimatedMinutes: 60 },
        { projectId: proj1, projectName: 'Gamma', estimatedMinutes: 300 },
        { projectId: proj1, projectName: 'Gamma', estimatedMinutes: null },
      ]),
    ).toEqual([
      { projectId: proj1, projectName: 'Gamma', openTasks: 2, estimatedMinutes: 300 },
      { projectId: proj2, projectName: 'Beta', openTasks: 2, estimatedMinutes: 120 },
      { projectId: proj4, projectName: 'Alpha', openTasks: 1, estimatedMinutes: 120 },
      { projectId: proj3, projectName: 'Zeta', openTasks: 1, estimatedMinutes: 120 },
    ]);

    // Validate batch rebalance result schema.
    expect(
      zProjectWorkloadRebalanceBatchResult.parse({
        appliedCount: 1,
        results: [
          {
            projectId: proj1,
            taskId: '30000000-0000-4000-8000-000000000001',
            revision: 2,
            assigneePositionId: null,
            due: null,
            estimatedMinutes: 180,
          },
        ],
      }).appliedCount,
    ).toBe(1);
  });
});
