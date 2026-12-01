// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS,
  PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
  zProjectCapacityUpsertInput,
  zProjectTaskSetEstimateInput,
  zProjectWorkloadRebalanceInput,
  zProjectWorkloadSummaryInput,
} from '@ludy/kernel-contract';
import {
  buildWorkloadWeekBuckets,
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
    expect(() => zProjectTaskSetEstimateInput.parse({ projectId: pid, taskId: tid, estimatedMinutes: 14 })).toThrow();
    expect(() => zProjectTaskSetEstimateInput.parse({ projectId: pid, taskId: tid, estimatedMinutes: 60001 })).toThrow();

    expect(() => zProjectWorkloadRebalanceInput.parse({ projectId: pid, taskId: tid })).toThrow();
    expect(
      zProjectWorkloadRebalanceInput.parse({ projectId: pid, taskId: tid, assigneePositionId: null }),
    ).toEqual({ projectId: pid, taskId: tid, assigneePositionId: null });
  });
});
