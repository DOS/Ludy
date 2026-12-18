// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel workload rebalance AI orchestrator (Wave 18B Slice 3, #8568):
// verifies viewer/empty gates, statutory holiday fallback, deterministic AI-off/paused/budget/failed/unsafe fallback,
// balanced-workload empty response, and fail-closed UNKNOWN_ID refusal.
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, type ProjectWorkloadRebalanceAssistFacts } from '@ludy/agent';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  computeWorkloadProposalImpact,
  prepareProjectWorkloadRebalanceAssist,
  projectWorkloadAi,
  type ProjectWorkloadRebalanceAssistSourceWithAvailability,
} from '../src/project-workload-ai.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_A = '10000000-0000-4000-8000-000000000001';
const USER_B = '10000000-0000-4000-8000-000000000002';
const PROJ_A = '20000000-0000-4000-8000-000000000001';
const SEAT_A = '30000000-0000-4000-8000-000000000001';
const SEAT_B = '30000000-0000-4000-8000-000000000002';
const TASK_HOLIDAY = '40000000-0000-4000-8000-000000000001';
const TASK_LEAVE = '40000000-0000-4000-8000-000000000002';
const TASK_OVERLOAD = '40000000-0000-4000-8000-000000000003';

function makeConflictSource(
  overrides: Partial<ProjectWorkloadRebalanceAssistSourceWithAvailability> = {},
): ProjectWorkloadRebalanceAssistSourceWithAvailability {
  return {
    aiAllowed: true,
    aiStopped: false,
    aiBudgetSpent: false,
    today: '2026-08-31',
    window: {
      startDate: '2026-08-31',
      endDate: '2026-09-13',
      weeks: [
        { weekStart: '2026-08-31', weekEnd: '2026-09-06', isoWeek: 36 },
        { weekStart: '2026-09-07', weekEnd: '2026-09-13', isoWeek: 37 },
      ],
    },
    // Intentionally omit holidayDates so kernel computes statutory Vietnam holidays (2026-09-02).
    members: [
      {
        userId: USER_A,
        label: 'Nguyễn Minh',
        weeklyMinutes: 2400,
        maxActiveTasks: 8,
        overdueCount: 0,
        weeks: [
          {
            weekStart: '2026-08-31',
            weekEnd: '2026-09-06',
            isoWeek: 36,
            openTasks: 3,
            estimatedMinutes: 2040,
            remainingMinutes: 0,
            effectiveWeeklyMinutes: 1440,
            leaveDates: ['2026-09-03'],
            overloaded: true,
          },
          {
            weekStart: '2026-09-07',
            weekEnd: '2026-09-13',
            isoWeek: 37,
            openTasks: 0,
            estimatedMinutes: 0,
            remainingMinutes: 2400,
            effectiveWeeklyMinutes: 2400,
            overloaded: false,
          },
        ],
      },
      {
        userId: USER_B,
        label: 'Trần Lan',
        weeklyMinutes: 2400,
        maxActiveTasks: 8,
        overdueCount: 0,
        weeks: [
          {
            weekStart: '2026-08-31',
            weekEnd: '2026-09-06',
            isoWeek: 36,
            openTasks: 0,
            estimatedMinutes: 0,
            remainingMinutes: 1920,
            effectiveWeeklyMinutes: 1920,
            overloaded: false,
          },
          {
            weekStart: '2026-09-07',
            weekEnd: '2026-09-13',
            isoWeek: 37,
            openTasks: 0,
            estimatedMinutes: 0,
            remainingMinutes: 2400,
            effectiveWeeklyMinutes: 2400,
            overloaded: false,
          },
        ],
      },
    ],
    seats: [
      { positionId: SEAT_A, userId: USER_A, label: 'Kế toán trưởng (Nguyễn Minh)', remainingMinutes: 0 },
      { positionId: SEAT_B, userId: USER_B, label: 'Chuyên viên thuế (Trần Lan)', remainingMinutes: 1920 },
    ],
    tasks: [
      {
        taskId: TASK_HOLIDAY,
        projectId: PROJ_A,
        projectName: 'Triển khai Pilot',
        title: 'Nộp báo cáo đối soát',
        tainted: false,
        status: 'in_progress',
        assigneePositionId: SEAT_A,
        assigneeUserId: USER_A,
        dueDate: '2026-09-02',
        estimatedMinutes: 360,
        openBlockerCount: 0,
        isOverdue: false,
        revision: 1,
      },
      {
        taskId: TASK_LEAVE,
        projectId: PROJ_A,
        projectName: 'Triển khai Pilot',
        title: 'Kiểm tra chứng từ quý 3',
        tainted: false,
        status: 'todo',
        assigneePositionId: SEAT_A,
        assigneeUserId: USER_A,
        dueDate: '2026-09-03',
        estimatedMinutes: 480,
        openBlockerCount: 0,
        isOverdue: false,
        revision: 2,
      },
      {
        taskId: TASK_OVERLOAD,
        projectId: PROJ_A,
        projectName: 'Triển khai Pilot',
        title: 'Lập tờ khai thuế GTGT',
        tainted: false,
        status: 'todo',
        assigneePositionId: SEAT_A,
        assigneeUserId: USER_A,
        dueDate: '2026-09-04',
        estimatedMinutes: 1200,
        openBlockerCount: 0,
        isOverdue: false,
        revision: 3,
      },
    ],
    ...overrides,
  };
}

function makeBalancedSource(): ProjectWorkloadRebalanceAssistSourceWithAvailability {
  return {
    aiAllowed: true,
    aiStopped: false,
    aiBudgetSpent: false,
    today: '2026-12-01',
    window: {
      startDate: '2026-11-30',
      endDate: '2026-12-13',
      weeks: [
        { weekStart: '2026-11-30', weekEnd: '2026-12-06', isoWeek: 49 },
        { weekStart: '2026-12-07', weekEnd: '2026-12-13', isoWeek: 50 },
      ],
    },
    members: [
      {
        userId: USER_A,
        label: 'Nguyễn Minh',
        weeklyMinutes: 2400,
        maxActiveTasks: 8,
        overdueCount: 0,
        weeks: [
          { weekStart: '2026-11-30', weekEnd: '2026-12-06', isoWeek: 49, openTasks: 1, estimatedMinutes: 480, remainingMinutes: 1920, overloaded: false },
          { weekStart: '2026-12-07', weekEnd: '2026-12-13', isoWeek: 50, openTasks: 0, estimatedMinutes: 0, remainingMinutes: 2400, overloaded: false },
        ],
      },
    ],
    seats: [{ positionId: SEAT_A, userId: USER_A, label: 'Kế toán trưởng (Nguyễn Minh)', remainingMinutes: 1920 }],
    tasks: [
      {
        taskId: TASK_OVERLOAD,
        projectId: PROJ_A,
        projectName: 'Triển khai Pilot',
        title: 'Kiểm tra công nợ định kỳ',
        tainted: false,
        status: 'todo',
        assigneePositionId: SEAT_A,
        assigneeUserId: USER_A,
        dueDate: '2026-12-03',
        estimatedMinutes: 480,
        openBlockerCount: 0,
        isOverdue: false,
        revision: 1,
      },
    ],
  };
}

describe('prepareProjectWorkloadRebalanceAssist (Wave 18B Slice 3, #8568)', () => {
  it('enforces forbidden (viewer) and empty (zero tasks) gates even when conflicts exist', async () => {
    const viewerRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      ORG_ID,
      USER_A,
      makeConflictSource({ aiAllowed: false }),
      'vi',
    );
    expect(viewerRes).toEqual({ ai: 'forbidden', proposals: [] });

    const emptyRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      ORG_ID,
      USER_A,
      makeConflictSource({ tasks: [] }),
      'vi',
    );
    expect(emptyRes).toEqual({ ai: 'empty', proposals: [] });
  });

  it('returns safe deterministic proposals with conflict flags on off, paused, budget, and failed paths', async () => {
    const source = makeConflictSource();

    const offRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      ORG_ID,
      USER_A,
      source,
      'vi',
    );
    expect(offRes.ai).toBe('off');
    expect(offRes.proposals).toHaveLength(3);
    expect(offRes.proposals[0]).toMatchObject({
      taskId: TASK_HOLIDAY,
      moveKind: 'shift_due',
      proposedDue: '2026-09-04',
      source: 'deterministic',
      resolvesHolidayConflict: true,
      tainted: true,
    });
    expect(offRes.proposals[1]).toMatchObject({
      taskId: TASK_LEAVE,
      moveKind: 'move_assignee',
      targetAssigneePositionId: SEAT_B,
      source: 'deterministic',
      resolvesLeaveConflict: true,
      tainted: true,
    });
    expect(offRes.proposals[2]).toMatchObject({
      taskId: TASK_OVERLOAD,
      moveKind: 'move_assignee',
      targetAssigneePositionId: SEAT_B,
      source: 'deterministic',
      tainted: true,
    });

    const dummyReader = {
      projectWorkloadRebalanceAssist: async () => ({ kind: 'none' as const, code: 'EMPTY' as const }),
    };

    const pausedRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(dummyReader, new DraftBudget()),
      ORG_ID,
      USER_A,
      makeConflictSource({ aiStopped: true }),
      'en',
    );
    expect(pausedRes.ai).toBe('paused');
    expect(pausedRes.proposals).toHaveLength(3);
    expect(pausedRes.proposals[0]?.source).toBe('deterministic');

    const budgetRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(dummyReader, new DraftBudget()),
      ORG_ID,
      USER_A,
      makeConflictSource({ aiBudgetSpent: true }),
      'vi',
    );
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.proposals).toHaveLength(3);

    const budgetThrowReader = {
      projectWorkloadRebalanceAssist: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
    };
    const budgetThrowRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(budgetThrowReader, new DraftBudget()),
      ORG_ID,
      USER_A,
      source,
      'vi',
    );
    expect(budgetThrowRes.ai).toBe('budget');
    expect(budgetThrowRes.proposals).toHaveLength(3);

    const failedReader = {
      projectWorkloadRebalanceAssist: async () => {
        throw new Error('provider timeout');
      },
    };
    const failedRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(failedReader, new DraftBudget()),
      ORG_ID,
      USER_A,
      source,
      'vi',
    );
    expect(failedRes.ai).toBe('failed');
    expect(failedRes.proposals).toHaveLength(3);
  });

  it('returns empty proposals when workload is balanced and AI is off', async () => {
    const res = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      ORG_ID,
      USER_A,
      makeBalancedSource(),
      'vi',
    );
    expect(res).toEqual({ ai: 'off', proposals: [] });
  });

  it('falls back to safe deterministic moves when AI output is rejected for holiday/leave safety, while keeping UNKNOWN_ID fail-closed', async () => {
    const source = makeConflictSource();
    const capturedFacts: ProjectWorkloadRebalanceAssistFacts[] = [];

    const holidayViolatingReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', model: 'mock', apiKey: null },
      {
        projectWorkloadRebalanceAssist: async () => ({
          output: {
            moves: [
              {
                taskId: TASK_OVERLOAD,
                moveKind: 'shift_due',
                targetAssigneePositionId: null,
                targetUserId: null,
                proposedDue: '2026-09-02', // Statutory National Day holiday -> rejected by safety filter!
                reason: 'Dời sang 2026-09-02 để giảm tải.',
              },
            ],
          },
          usage: { inputTokens: 80, outputTokens: 25 },
        }),
      },
    );
    const wrappedReader = {
      projectWorkloadRebalanceAssist: async (facts: ProjectWorkloadRebalanceAssistFacts) => {
        capturedFacts.push(facts);
        return holidayViolatingReader.projectWorkloadRebalanceAssist(facts);
      },
    };

    const refusedUnsafeRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(wrappedReader, new DraftBudget()),
      ORG_ID,
      USER_A,
      source,
      'vi',
    );
    expect(capturedFacts).toHaveLength(1);
    const forwarded = capturedFacts[0]!;
    expect(forwarded.holidayDates).toContain('2026-09-02');
    expect(forwarded.members[0]?.weeks[0]?.effectiveWeeklyMinutes).toBe(1440);
    expect(forwarded.members[0]?.weeks[0]?.leaveDates).toEqual(['2026-09-03']);
    expect(refusedUnsafeRes.ai).toBe('refused');
    expect(refusedUnsafeRes.proposals.length).toBeGreaterThan(0);
    expect(refusedUnsafeRes.proposals.every((p) => p.source === 'deterministic')).toBe(true);
    expect(refusedUnsafeRes.proposals.every((p) => p.proposedDue !== '2026-09-02')).toBe(true);

    // UNKNOWN_ID hallucination stays strictly fail-closed with empty proposals.
    const unknownIdReader = {
      projectWorkloadRebalanceAssist: async () => ({ kind: 'none' as const, code: 'UNKNOWN_ID' as const }),
    };
    const unknownIdRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(unknownIdReader, new DraftBudget()),
      ORG_ID,
      USER_A,
      source,
      'vi',
    );
    expect(unknownIdRes).toEqual({ ai: 'refused', proposals: [] });
  });

  it('computes exact server-side Decimal Before/After utilization impact for both AI-on and deterministic proposals (#9779)', async () => {
    const source = makeConflictSource();

    // 1. Deterministic AI-off fallback: exact Decimal ROUND_HALF_UP percentages from source snapshot:
    //    USER_A W36: 2040 / 1440 = 141.666... -> 142%
    //    - TASK_HOLIDAY (360m, same week shift 09-02 -> 09-04): 142% -> 142% (toPct null)
    //    - TASK_LEAVE (480m, USER_A -> USER_B W36): USER_A 142% -> 1560/1440 (108%), USER_B 0% -> 480/1920 (25%)
    //    - TASK_OVERLOAD (1200m, USER_A -> USER_B W36): USER_A 142% -> 840/1440 (58%), USER_B 0% -> 1200/1920 (63%)
    const offRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      ORG_ID,
      USER_A,
      source,
      'vi',
    );
    expect(offRes.ai).toBe('off');
    expect(offRes.proposals[0]?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh',
      toMemberLabel: null,
      fromWeekStart: '2026-08-31',
      toWeekStart: null,
      fromPctBefore: 142,
      fromPctAfter: 142,
      toPctBefore: null,
      toPctAfter: null,
    });
    expect(offRes.proposals[1]?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh',
      toMemberLabel: 'Trần Lan',
      fromWeekStart: '2026-08-31',
      toWeekStart: '2026-08-31',
      fromPctBefore: 142,
      fromPctAfter: 108,
      toPctBefore: 0,
      toPctAfter: 25,
    });
    expect(offRes.proposals[2]?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh',
      toMemberLabel: 'Trần Lan',
      fromWeekStart: '2026-08-31',
      toWeekStart: '2026-08-31',
      fromPctBefore: 142,
      fromPctAfter: 58,
      toPctBefore: 0,
      toPctAfter: 63,
    });

    // 2. AI-on path (ai: 'used'): server computes exact Decimal impact regardless of LLM prose.
    const validAiReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', model: 'mock', apiKey: null },
      {
        projectWorkloadRebalanceAssist: async () => ({
          output: {
            moves: [
              {
                taskId: TASK_LEAVE,
                moveKind: 'move_assignee',
                targetAssigneePositionId: SEAT_B,
                targetUserId: USER_B,
                proposedDue: null,
                reason: 'Chuyển cho Chuyên viên thuế (Trần Lan) để tránh ngày nghỉ 2026-09-03.',
              },
              {
                taskId: TASK_OVERLOAD,
                moveKind: 'shift_due',
                targetAssigneePositionId: null,
                targetUserId: null,
                proposedDue: '2026-09-08',
                reason: 'Dời sang 2026-09-08 để giảm tải tuần 36.',
              },
            ],
          },
          usage: { inputTokens: 120, outputTokens: 45 },
        }),
      },
    );
    const aiRes = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(validAiReader, new DraftBudget()),
      ORG_ID,
      USER_A,
      source,
      'vi',
    );
    expect(aiRes.ai).toBe('used');
    expect(aiRes.proposals).toHaveLength(2);
    expect(aiRes.proposals[0]?.source).toBe('ai');
    expect(aiRes.proposals[0]?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh',
      toMemberLabel: 'Trần Lan',
      fromWeekStart: '2026-08-31',
      toWeekStart: '2026-08-31',
      fromPctBefore: 142,
      fromPctAfter: 108,
      toPctBefore: 0,
      toPctAfter: 25,
    });
    // Cross-week shift for same member: W36 drops 142% -> 58%, W37 rises 0% -> 1200/2400 = 50%.
    expect(aiRes.proposals[1]?.source).toBe('ai');
    expect(aiRes.proposals[1]?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh',
      toMemberLabel: 'Nguyễn Minh',
      fromWeekStart: '2026-08-31',
      toWeekStart: '2026-09-07',
      fromPctBefore: 142,
      fromPctAfter: 58,
      toPctBefore: 0,
      toPctAfter: 50,
    });

    // 3. Zero effectiveWeeklyMinutes edge case (100% -> 0% when removing the only task on a 0-capacity week).
    const zeroCapMap = new Map([
      [
        USER_A,
        {
          ...source.members[0]!,
          weeks: [
            { ...source.members[0]!.weeks[0]!, estimatedMinutes: 480, effectiveWeeklyMinutes: 0 },
          ],
        },
      ],
      [USER_B, source.members[1]!],
    ]);
    const zeroImpact = computeWorkloadProposalImpact(
      zeroCapMap,
      { ...source.tasks[1]!, estimatedMinutes: 480 },
      USER_B,
      null,
    );
    expect(zeroImpact.fromPctBefore).toBe(100);
    expect(zeroImpact.fromPctAfter).toBe(0);
    expect(zeroImpact.toPctBefore).toBe(0);
    expect(zeroImpact.toPctAfter).toBe(25);
  });
});
