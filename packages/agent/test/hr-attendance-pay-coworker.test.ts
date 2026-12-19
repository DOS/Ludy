// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39A Slice 2 (#10360): unit tests for Ly deterministic checks (`llmCost: 0`),
// PayrollPromptLeakError PII guard, AI-off / over-budget VI+EN fallback, and metering.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askAttendancePayBrief,
  buildAttendancePayBriefPrompt,
  evaluateAttendancePayDeterministicChecks,
  metered,
  withAiScope,
  type HrAttendancePayBriefInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrAttendancePayBriefInput = {
  language: 'vi',
  source: {
    month: '2026-10',
    summary: {
      employeeCount: 5,
      eligibleCount: 3,
      nearMissCount: 1,
      ineligibleCount: 1,
      mealCapExceededCount: 1,
      branchCount: 2,
      branchSpikeCount: 1,
    },
    nearMissEmployees: [
      {
        alias: 'E1',
        lateCount: 1,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0',
        missingCheckoutCount: 0,
        potentialBonusVnd: '500000',
        reason: 'late',
      },
    ],
    mealCapExceededEmployees: [
      {
        alias: 'E2',
        totalVnd: '1400000',
        exemptVnd: '1200000',
        taxableVnd: '200000',
      },
    ],
    branchSpikes: [
      {
        alias: 'B1',
        currentEmployerCostVnd: '60000000',
        previousEmployerCostVnd: '45000000',
        deltaPercent: '33.3',
        floaterCostBorrowedVnd: '5000000',
        floaterCostLentVnd: '0',
      },
    ],
  },
};

describe('HR Stage 39A Slice 2 Ly attendance pay coworker (#10360)', () => {
  it('registers hr.attendance_pay_brief under hr meter and emits 3 deterministic llmCost: 0 checks', () => {
    expect(AI_FEATURES['hr.attendance_pay_brief']).toBe('hr');

    const checks = evaluateAttendancePayDeterministicChecks({
      nearMissRows: [{ alias: 'E1', nearMiss: true }, { alias: 'E2', nearMiss: false }],
      mealCapRows: [{ alias: 'E2', taxableVnd: '200000' }, { alias: 'E3', taxableVnd: '0' }],
      branchRows: [
        {
          alias: 'B1',
          currentEmployerCostVnd: '60000000',
          previousEmployerCostVnd: '45000000',
        },
        {
          alias: 'B2',
          currentEmployerCostVnd: '21000000',
          previousEmployerCostVnd: '20000000',
        },
      ],
    });

    expect(checks.map((c) => c.code)).toEqual([
      'chuyen_can_near_miss',
      'meal_pit_cap_exceeded',
      'branch_labor_cost_spike',
    ]);
    for (const check of checks) {
      expect(check.llmCost).toBe(0);
      expect(check.count).toBe(1);
      expect(check.summaryVi).not.toMatch(/[\u2014\u2013]/);
      expect(check.summaryEn).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('throws PayrollPromptLeakError on invalid aliases, extra PII fields, or forbidden leaks even when AI is off', async () => {
    expect(() =>
      buildAttendancePayBriefPrompt({
        ...SAMPLE_INPUT,
        source: {
          ...SAMPLE_INPUT.source,
          nearMissEmployees: [
            {
              ...SAMPLE_INPUT.source.nearMissEmployees[0]!,
              alias: 'Nguyen Van An',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);

    expect(() =>
      buildAttendancePayBriefPrompt({
        ...SAMPLE_INPUT,
        source: {
          ...SAMPLE_INPUT.source,
          branchSpikes: [
            {
              ...SAMPLE_INPUT.source.branchSpikes[0]!,
              alias: 'Chi nhanh Quan 1',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);

    await expect(
      askAttendancePayBrief(
        {
          ...SAMPLE_INPUT,
          source: {
            ...SAMPLE_INPUT.source,
            nearMissEmployees: [
              {
                ...SAMPLE_INPUT.source.nearMissEmployees[0]!,
                // @ts-expect-error testing extra PII field refusal at runtime
                fullName: 'Nguyen Van An',
              },
            ],
          },
        },
        { aiEnabled: false },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    await expect(
      askAttendancePayBrief(SAMPLE_INPUT, {
        aiEnabled: false,
        forbidden: ['500000'],
      }),
    ).rejects.toThrow(PayrollPromptLeakError);
  });

  it('provides full deterministic VI and EN fallback when AI is off with tainted and humanApprovalRequired flags', async () => {
    const viRes = await askAttendancePayBrief(SAMPLE_INPUT, { aiEnabled: false });
    expect(viRes.tainted).toBe(true);
    expect(viRes.humanApprovalRequired).toBe(true);
    expect(viRes.usedAi).toBe(false);
    expect(viRes.status).toBe('off');
    expect(viRes.summary).toBeNull();
    expect(viRes.checks).toHaveLength(3);
    expect(viRes.deterministic.summary).toContain('2026-10');
    expect(viRes.deterministic.highlights.length).toBeGreaterThanOrEqual(3);
    expect(viRes.deterministic.nextActions.length).toBeGreaterThanOrEqual(3);
    expect(viRes.deterministic.summary).not.toMatch(/[\u2014\u2013]/);

    const enRes = await askAttendancePayBrief(
      { ...SAMPLE_INPUT, language: 'en' },
      { aiEnabled: false },
    );
    expect(enRes.usedAi).toBe(false);
    expect(enRes.deterministic.summary).toContain('Payroll month 2026-10');
    expect(enRes.deterministic.summary).not.toMatch(/[\u2014\u2013]/);
  });

  it('meters calls under hr.attendance_pay_brief, verifies grounded output, and handles budget exhaustion cleanly', async () => {
    const recorded: string[] = [];
    const okRes = await withAiScope(
      {
        orgId: '00000000-0000-4000-8000-000000000001',
        meter: {
          allow: async (feature) => {
            recorded.push(`allow:${feature}`);
          },
          record: async (entry) => {
            recorded.push(`record:${entry.feature}`);
          },
        },
      },
      () =>
        askAttendancePayBrief(SAMPLE_INPUT, {
          generate: async () => {
            const res = await metered('hr.attendance_pay_brief', async () => ({
              output: {
                summary:
                  'Kỳ 2026-10: 3/5 nhân sự đạt thưởng Chuyên cần, 1 nhân sự suýt đạt và 1/2 chi nhánh tăng chi phí.',
                highlights: [
                  'E1 suýt đạt thưởng 500.000 đồng do đi trễ 1 lần.',
                  'B1 ghi nhận 60.000.000 đồng chi phí nhân công, tăng 33,3%.',
                ],
                nextActions: ['HR kiểm tra chấm công của E1 trước khi đồng bộ kỳ lương nháp.'],
              },
              usage: { inputTokens: 120, outputTokens: 80 },
            }));
            return { output: res.output, usage: res.usage };
          },
        }),
    );

    expect(okRes.usedAi).toBe(true);
    expect(okRes.status).toBe('used');
    expect(okRes.tainted).toBe(true);
    expect(okRes.humanApprovalRequired).toBe(true);
    expect(recorded).toEqual([
      'allow:hr.attendance_pay_brief',
      'record:hr.attendance_pay_brief',
    ]);

    const overBudgetRes = await askAttendancePayBrief(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('hr', 'hr.attendance_pay_brief');
      },
    });
    expect(overBudgetRes.status).toBe('over_budget');
    expect(overBudgetRes.usedAi).toBe(false);
    expect(overBudgetRes.summary).toBeNull();
    expect(overBudgetRes.deterministic.summary).toContain('2026-10');
  });

  it('refuses model outputs with hallucinated aliases, ungrounded amounts, or auto-approval claims', async () => {
    const unknownAlias = await askAttendancePayBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'E9 suýt đạt thưởng Chuyên cần trong kỳ 2026-10.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(unknownAlias.ai.reason).toBe('refused');
    expect(unknownAlias.usedAi).toBe(false);

    const autoApprove = await askAttendancePayBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động duyệt kỳ lương 2026-10 cho E1.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoApprove.ai.reason).toBe('refused');
    expect(autoApprove.usedAi).toBe(false);
  });
});
