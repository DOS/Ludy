// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS,
  PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
  PROJECT_WORKLOAD_REBALANCE_BATCH_MAX,
  zProjectCapacityUpsertInput,
  zProjectTaskSetEstimateInput,
  zProjectWorkloadExportCsvInput,
  zProjectWorkloadRebalanceAssistInput,
  zProjectWorkloadRebalanceBatchInput,
  zProjectWorkloadRebalanceInput,
  zProjectWorkloadSummaryInput,
  type ProjectWorkloadSummary,
} from '@ludy/kernel-contract';
import {
  buildWorkloadCsv,
  buildWorkloadWeekBuckets,
  classifyWorkloadTaskSchedule,
  computeOverloadState,
  isoWeekInfo,
  isoWeekStart,
} from '../src/workload.ts';

describe('projects workload pure helpers & contracts (#5461)', () => {
  it('computes Monday-Sunday ISO weeks across year boundaries', () => {
    expect(isoWeekStart('2026-12-02')).toBe('2026-11-30');
    expect(isoWeekStart('2026-12-06')).toBe('2026-11-30');
    expect(isoWeekStart('2026-11-30')).toBe('2026-11-30');

    expect(isoWeekInfo('2026-12-31')).toEqual({
      weekStart: '2026-12-28',
      weekEnd: '2027-01-03',
      isoWeek: 53,
      isoYear: 2026,
    });
    expect(isoWeekInfo('2027-01-04')).toEqual({
      weekStart: '2027-01-04',
      weekEnd: '2027-01-10',
      isoWeek: 1,
      isoYear: 2027,
    });
  });

  it('builds 1w, 2w, and 4w consecutive ISO week buckets', () => {
    const one = buildWorkloadWeekBuckets('2026-12-02', '1w');
    expect(one).toHaveLength(1);
    expect(one[0]?.weekStart).toBe('2026-11-30');
    expect(one[0]?.weekEnd).toBe('2026-12-06');

    const two = buildWorkloadWeekBuckets('2026-12-02', '2w');
    expect(two).toHaveLength(2);
    expect(two[1]?.weekStart).toBe('2026-12-07');
    expect(two[1]?.weekEnd).toBe('2026-12-13');

    const four = buildWorkloadWeekBuckets('2026-12-02', '4w');
    expect(four).toHaveLength(4);
    expect(four[3]?.weekStart).toBe('2026-12-21');
    expect(four[3]?.weekEnd).toBe('2026-12-27');

    const six = buildWorkloadWeekBuckets('2026-12-02', '6w');
    expect(six).toHaveLength(6);
    expect(six[0]?.weekStart).toBe('2026-11-30');
    expect(six[5]?.weekStart).toBe('2027-01-04');
    expect(six[5]?.weekEnd).toBe('2027-01-10');
  });

  it('evaluates deterministic overload flags with defaults and disabled task cap', () => {
    expect(
      computeOverloadState(PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES, PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS, {
        weeklyMinutes: PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
        maxActiveTasks: PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS,
      }),
    ).toEqual({ overloaded: false, overloadReasons: [] });

    expect(
      computeOverloadState(2401, 2, {
        weeklyMinutes: 2400,
        maxActiveTasks: 8,
      }),
    ).toEqual({ overloaded: true, overloadReasons: ['minutes'] });

    expect(
      computeOverloadState(300, 9, {
        weeklyMinutes: 2400,
        maxActiveTasks: 8,
      }),
    ).toEqual({ overloaded: true, overloadReasons: ['tasks'] });

    expect(
      computeOverloadState(2500, 9, {
        weeklyMinutes: 2400,
        maxActiveTasks: 8,
      }),
    ).toEqual({ overloaded: true, overloadReasons: ['minutes', 'tasks'] });

    expect(
      computeOverloadState(1200, 20, {
        weeklyMinutes: 2400,
        maxActiveTasks: null,
      }),
    ).toEqual({ overloaded: false, overloadReasons: [] });
  });

  it('validates capacity, estimate, summary, and rebalance contract bounds', () => {
    const uid = '10000000-0000-4000-8000-000000000001';
    const pid = '20000000-0000-4000-8000-000000000001';
    const tid = '30000000-0000-4000-8000-000000000001';

    expect(zProjectWorkloadSummaryInput.parse({})).toEqual({
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(() => zProjectWorkloadSummaryInput.parse({ weekStart: '2026-02-30' })).toThrow();

    expect(zProjectCapacityUpsertInput.parse({ userId: uid, weeklyMinutes: 60, maxActiveTasks: null })).toEqual({
      userId: uid,
      weeklyMinutes: 60,
      maxActiveTasks: null,
    });
    expect(() => zProjectCapacityUpsertInput.parse({ userId: uid, weeklyMinutes: 59, maxActiveTasks: 8 })).toThrow();
    expect(() => zProjectCapacityUpsertInput.parse({ userId: uid, weeklyMinutes: 5041, maxActiveTasks: 8 })).toThrow();
    expect(() => zProjectCapacityUpsertInput.parse({ userId: uid, weeklyMinutes: 2400, maxActiveTasks: 0 })).toThrow();
    expect(() => zProjectCapacityUpsertInput.parse({ userId: uid, weeklyMinutes: 2400, maxActiveTasks: 51 })).toThrow();

    expect(zProjectTaskSetEstimateInput.parse({ projectId: pid, taskId: tid, estimatedMinutes: 15 })).toEqual({
      projectId: pid,
      taskId: tid,
      estimatedMinutes: 15,
    });
    expect(
      zProjectTaskSetEstimateInput.parse({
        projectId: pid,
        taskId: tid,
        estimatedMinutes: 30,
        expectedEstimatedMinutes: null,
      }),
    ).toEqual({
      projectId: pid,
      taskId: tid,
      estimatedMinutes: 30,
      expectedEstimatedMinutes: null,
    });
    expect(() =>
      zProjectTaskSetEstimateInput.parse({
        projectId: pid,
        taskId: tid,
        estimatedMinutes: 30,
        expectedEstimatedMinutes: 14,
      }),
    ).toThrow();
    expect(() => zProjectTaskSetEstimateInput.parse({ projectId: pid, taskId: tid, estimatedMinutes: 14 })).toThrow();
    expect(() => zProjectTaskSetEstimateInput.parse({ projectId: pid, taskId: tid, estimatedMinutes: 60001 })).toThrow();

    expect(() => zProjectWorkloadRebalanceInput.parse({ projectId: pid, taskId: tid })).toThrow();
    expect(
      zProjectWorkloadRebalanceInput.parse({
        projectId: pid,
        taskId: tid,
        assigneePositionId: null,
        expectedEstimatedMinutes: 120,
      }),
    ).toEqual({
      projectId: pid,
      taskId: tid,
      assigneePositionId: null,
      expectedEstimatedMinutes: 120,
    });

    expect(zProjectWorkloadRebalanceAssistInput.parse({})).toEqual({
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(zProjectWorkloadExportCsvInput.parse({ horizon: '4w', projectId: pid })).toEqual({
      horizon: '4w',
      projectId: pid,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(zProjectWorkloadSummaryInput.parse({ horizon: '6w' })).toEqual({
      horizon: '6w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    // Batch rebalance contract bounds (1..10 distinct tasks, each with >= 1 field).
    expect(PROJECT_WORKLOAD_REBALANCE_BATCH_MAX).toBe(10);
    expect(() => zProjectWorkloadRebalanceBatchInput.parse({ moves: [] })).toThrow();
    expect(() =>
      zProjectWorkloadRebalanceBatchInput.parse({
        moves: [
          { projectId: pid, taskId: tid, estimatedMinutes: 60 },
          { projectId: pid, taskId: tid, estimatedMinutes: 120 },
        ],
      }),
    ).toThrow();
    expect(() =>
      zProjectWorkloadRebalanceBatchInput.parse({
        moves: [{ projectId: pid, taskId: tid }],
      }),
    ).toThrow();
    const elevenMoves = Array.from({ length: 11 }, (_, idx) => ({
      projectId: pid,
      taskId: `30000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      estimatedMinutes: 60,
    }));
    expect(() => zProjectWorkloadRebalanceBatchInput.parse({ moves: elevenMoves })).toThrow();
    expect(
      zProjectWorkloadRebalanceBatchInput.parse({
        moves: [{ projectId: pid, taskId: tid, estimatedMinutes: 120, expectedRevision: 2 }],
      }),
    ).toEqual({
      moves: [{ projectId: pid, taskId: tid, estimatedMinutes: 120, expectedRevision: 2 }],
    });
  });

  it('builds UTF-8 BOM + RFC 4180 CSV neutralizing formula-injection prefixes (#5462)', () => {
    const uid = '10000000-0000-4000-8000-000000000001';
    const pid = '20000000-0000-4000-8000-000000000001';
    const seatId = '30000000-0000-4000-8000-000000000001';
    const summary: ProjectWorkloadSummary = {
      timeZone: 'Asia/Ho_Chi_Minh',
      today: '2026-12-02',
      horizon: '1w',
      window: {
        startDate: '2026-11-30',
        endDate: '2026-12-06',
        weeks: [{ weekStart: '2026-11-30', weekEnd: '2026-12-06', isoWeek: 49, isoYear: 2026 }],
        holidays: [],
      },
      hrSyncStatus: 'hr_unavailable',
      defaults: { weeklyMinutes: 2400, maxActiveTasks: 8 },
      canEditAnyCapacity: true,
      canEditOwnCapacity: true,
      canWriteTasks: true,
      viewerUserId: uid,
      projects: [{ id: pid, name: 'Pilot', status: 'active', visibility: 'org' }],
      seats: [],
      members: [
        {
          userId: uid,
          role: 'member',
          displayName: '=CMD("calc")',
          email: 'a@example.com',
          positionIds: [seatId],
          positionTitles: ['+SUM(A1:A2)'],
          capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: true },
          weeks: [
            {
              weekStart: '2026-11-30',
              openTasks: 2,
              todoTasks: 1,
              inProgressTasks: 1,
              inReviewTasks: 0,
              waitingTasks: 0,
              blockedTasks: 0,
              estimatedMinutes: 150,
              unestimatedTasks: 0,
              loggedMinutes: 60,
              storyPoints: 5,
              effectiveWeeklyMinutes: 2400,
              utilizationPct: 6,
              heatBand: 'healthy',
              holidayDays: 0,
              leaveDays: 0,
              leaveDates: [],
              holidayDates: [],
              hasLeaveConflict: false,
              hasHolidayConflict: false,
              overloaded: false,
              overloadReasons: [],
              projectBreakdown: [{ projectId: pid, projectName: 'Pilot', openTasks: 2, estimatedMinutes: 150 }],
              tasks: [
                {
                  id: '40000000-0000-4000-8000-000000000001',
                  projectId: pid,
                  projectName: 'Pilot',
                  title: '@IMPORTXML("https://evil.test")',
                  tainted: false,
                  status: 'todo',
                  assigneePositionId: seatId,
                  assigneeUserId: uid,
                  startOn: null,
                  due: '2026-12-04T16:59:00.000Z',
                  dueDate: '2026-12-04',
                  estimatedMinutes: 90,
                  storyPoints: 3,
                  openBlockerCount: 0,
                  isBlocked: false,
                  isOverdue: false,
                  checkedOut: false,
                  revision: 1,
                  onLeaveConflict: false,
                  onHolidayConflict: false,
                },
                {
                  id: '40000000-0000-4000-8000-000000000002',
                  projectId: pid,
                  projectName: 'Pilot',
                  title: '-1+1, "quote"',
                  tainted: false,
                  status: 'in_progress',
                  assigneePositionId: seatId,
                  assigneeUserId: uid,
                  startOn: null,
                  due: '2026-12-05T16:59:00.000Z',
                  dueDate: '2026-12-05',
                  estimatedMinutes: 60,
                  storyPoints: 2,
                  openBlockerCount: 0,
                  isBlocked: false,
                  isOverdue: false,
                  checkedOut: false,
                  revision: 1,
                  onLeaveConflict: false,
                  onHolidayConflict: false,
                },
              ],
            },
          ],
          overdue: { openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, unestimatedTasks: 0, storyPoints: 0, tasks: [] },
          unscheduledCount: 0,
          unscheduledTasks: [],
        },
      ],
      unassigned: {
        totalOpenTasks: 1,
        overdueCount: 0,
        unscheduledCount: 1,
        blockedCount: 0,
        estimatedMinutes: 60,
        storyPoints: 0,
        weeks: [{ weekStart: '2026-11-30', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] }],
        tasks: [
          {
            id: '40000000-0000-4000-8000-000000000003',
            projectId: pid,
            projectName: 'Pilot',
            title: '\t=2+2',
            tainted: false,
            status: 'todo',
            assigneePositionId: null,
            assigneeUserId: null,
            startOn: null,
            due: null,
            dueDate: null,
            estimatedMinutes: 60,
            storyPoints: null,
            openBlockerCount: 0,
            isBlocked: false,
            isOverdue: false,
            checkedOut: false,
            revision: 1,
            onLeaveConflict: false,
            onHolidayConflict: false,
          },
        ],
      },
      unscheduled: { totalCount: 1, unassignedCount: 1, estimatedMinutes: 60, tasks: [] },
      aiAgents: [],
      totals: {
        membersCount: 1,
        overloadedMembersCount: 0,
        overloadedCellsCount: 0,
        openTasksInWindow: 2,
        overdueTasks: 0,
        blockedTasks: 0,
        unassignedTasks: 1,
        unscheduledTasks: 1,
        estimatedMinutesInWindow: 150,
        loggedMinutesInWindow: 60,
        hiddenByEntityCount: 0,
        leaveConflictTasks: 0,
        holidayConflictTasks: 0,
      },
      truncated: false,
    };

    const exported = buildWorkloadCsv(summary);
    expect(exported.filename).toBe('ludy-khoi-luong-2026-11-30-2026-12-06.csv');
    expect(exported.rowCount).toBe(2);
    expect(exported.csv.startsWith('\uFEFF')).toBe(true);
    expect(exported.csv).toContain('\r\n');
    expect(exported.csv).toContain('"\'=CMD(""calc"")"');
    expect(exported.csv).toContain("'+SUM(A1:A2)");
    expect(exported.csv).toContain('"\'@IMPORTXML(""https://evil.test""); -1+1, ""quote"""');
    expect(exported.csv).toContain("'\t=2+2");
  });

  it('keeps mid-week overdue tasks in both overdue and current-week capacity buckets (#5771)', () => {
    const today = '2026-12-03';
    const startDate = '2026-11-30';
    const endDate = '2026-12-13';

    // Due earlier in the current ISO week: overdue AND counted in current week load.
    expect(classifyWorkloadTaskSchedule('2026-12-01', today, startDate, endDate)).toEqual({
      isOverdue: true,
      inWindow: true,
      weekKey: '2026-11-30',
    });
    // Due in a prior week before window start: overdue only, not counted in future week buckets.
    expect(classifyWorkloadTaskSchedule('2026-11-28', today, startDate, endDate)).toEqual({
      isOverdue: true,
      inWindow: false,
      weekKey: null,
    });
    // Due today or later in window: not overdue, counted in its ISO week bucket.
    expect(classifyWorkloadTaskSchedule('2026-12-03', today, startDate, endDate)).toEqual({
      isOverdue: false,
      inWindow: true,
      weekKey: '2026-11-30',
    });
    // Unscheduled or after window end.
    expect(classifyWorkloadTaskSchedule(null, today, startDate, endDate)).toEqual({
      isOverdue: false,
      inWindow: false,
      weekKey: null,
    });
    expect(classifyWorkloadTaskSchedule('2026-12-20', today, startDate, endDate)).toEqual({
      isOverdue: false,
      inWindow: false,
      weekKey: null,
    });
  });
});
