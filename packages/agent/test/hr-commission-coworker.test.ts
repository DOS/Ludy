// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C Slice 2 (#10856): unit tests for Ly sales commission deterministic checks (`llmCost: 0`),
// PayrollPromptLeakError PII guard, grounding refusal, AI-off/budget VI+EN fallback, and metering.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askCommissionBrief,
  buildCommissionBriefPrompt,
  commissionBriefInstructions,
  evaluateCommissionDeterministicChecks,
  metered,
  withAiScope,
  type HrCommissionBriefInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrCommissionBriefInput = {
  language: 'vi',
  source: {
    periodMonth: '2026-10',
    scope: 'org',
    summary: {
      lineCount: 4,
      draftCount: 2,
      approvedCount: 2,
      syncedCount: 1,
      unsyncedApprovedCount: 1,
      grossCommissionVnd: '18000000',
      totalClawbackVnd: '4000000',
      payableCommissionVnd: '14000000',
      carryoverClawbackVnd: '0',
      art102FlooredCount: 0,
      unpaidRiskCount: 1,
      clawbackOrDuplicateCount: 1,
      poolSpikeFlagged: true,
    },
    unpaidRiskLines: [
      {
        employeeAlias: 'E1',
        orderAlias: 'O1',
        settlementState: 'unpaid',
        commissionAmountVnd: '5000000',
        status: 'draft',
      },
    ],
    clawbackOrDuplicateItems: [
      {
        kind: 'cancelled_order_without_clawback',
        employeeAlias: 'E2',
        orderAlias: 'O2',
        amountVnd: '4000000',
      },
    ],
    poolMarginSpike: {
      currentPoolVnd: '18000000',
      currentRevenueVnd: '200000000',
      currentPoolRatePct: '9.0',
      baselineMonthCount: 3,
      baselineAvgPoolVnd: '12000000',
      baselineAvgPoolRatePct: '5.5',
      poolDeltaPct: '50.0',
      rateDeltaPp: '3.5',
      flagged: true,
    },
  },
};

describe('HR Stage 39C Slice 2 Ly sales commission coworker (#10856)', () => {
  it('registers hr.commission_brief under hr meter and emits 3 deterministic llmCost: 0 checks', () => {
    expect(AI_FEATURES['hr.commission_brief']).toBe('hr');

    const checks = evaluateCommissionDeterministicChecks({
      unpaidRiskCount: 2,
      clawbackOrDuplicateCount: 1,
      poolMarginSpike: SAMPLE_INPUT.source.poolMarginSpike,
    });

    expect(checks.map((c) => c.code)).toEqual([
      'unpaid_order_commission_risk',
      'duplicate_or_cancelled_order_clawback',
      'commission_pool_margin_spike',
    ]);
    expect(checks[0]).toMatchObject({
      code: 'unpaid_order_commission_risk',
      llmCost: 0,
      count: 2,
      severity: 'warn',
    });
    expect(checks[1]).toMatchObject({
      code: 'duplicate_or_cancelled_order_clawback',
      llmCost: 0,
      count: 1,
      severity: 'warn',
    });
    expect(checks[2]).toMatchObject({
      code: 'commission_pool_margin_spike',
      llmCost: 0,
      count: 1,
      severity: 'warn',
    });
    for (const check of checks) {
      expect(check.summaryVi).not.toMatch(/[\u2014\u2013]/);
      expect(check.summaryEn).not.toMatch(/[\u2014\u2013]/);
    }

    // Zero-finding info state
    const cleanChecks = evaluateCommissionDeterministicChecks({
      unpaidRiskCount: 0,
      clawbackOrDuplicateCount: 0,
      poolMarginSpike: {
        currentPoolVnd: '10000000',
        currentPoolRatePct: '5.0',
        baselineMonthCount: 3,
        baselineAvgPoolVnd: '9500000',
        baselineAvgPoolRatePct: '4.8',
        poolDeltaPct: '5.3',
        rateDeltaPp: '0.2',
        flagged: false,
      },
    });
    expect(cleanChecks.every((c) => c.severity === 'info' && c.count === 0 && c.llmCost === 0)).toBe(
      true,
    );

    // #1210 rule: Ly is an operational coworker, never called an assistant or chatbot.
    expect(commissionBriefInstructions('vi').toLowerCase()).not.toContain('assistant');
    expect(commissionBriefInstructions('en').toLowerCase()).not.toContain('chatbot');
  });

  it('throws PayrollPromptLeakError on invalid aliases, extra PII fields, or forbidden leaks even when AI is off', async () => {
    expect(() =>
      buildCommissionBriefPrompt({
        ...SAMPLE_INPUT,
        source: {
          ...SAMPLE_INPUT.source,
          unpaidRiskLines: [
            {
              ...SAMPLE_INPUT.source.unpaidRiskLines[0]!,
              employeeAlias: 'Nguyen Van An',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);

    expect(() =>
      buildCommissionBriefPrompt({
        ...SAMPLE_INPUT,
        source: {
          ...SAMPLE_INPUT.source,
          unpaidRiskLines: [
            {
              ...SAMPLE_INPUT.source.unpaidRiskLines[0]!,
              orderAlias: 'SO-2026-0001',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);

    await expect(
      askCommissionBrief(
        {
          ...SAMPLE_INPUT,
          source: {
            ...SAMPLE_INPUT.source,
            clawbackOrDuplicateItems: [
              {
                ...SAMPLE_INPUT.source.clawbackOrDuplicateItems[0]!,
                // @ts-expect-error runtime PII key rejection test
                buyerName: 'Cong ty TNHH Khach Hang A',
              },
            ],
          },
        },
        { aiEnabled: false },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    await expect(
      askCommissionBrief(SAMPLE_INPUT, {
        aiEnabled: false,
        forbidden: ['5000000'],
      }),
    ).rejects.toThrow(PayrollPromptLeakError);
  });

  it('provides full deterministic VI and EN fallback when AI is off with tainted and humanApprovalRequired flags', async () => {
    const viRes = await askCommissionBrief(SAMPLE_INPUT, { aiEnabled: false });
    expect(viRes.tainted).toBe(true);
    expect(viRes.humanApprovalRequired).toBe(true);
    expect(viRes.usedAi).toBe(false);
    expect(viRes.status).toBe('off');
    expect(viRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(viRes.summary).toBeNull();
    expect(viRes.checks).toHaveLength(3);
    expect(viRes.deterministic.summary).toContain('2026-10');
    expect(viRes.deterministic.highlights.length).toBeGreaterThanOrEqual(3);
    expect(viRes.deterministic.nextActions.length).toBeGreaterThanOrEqual(3);
    expect(viRes.deterministic.summary).not.toMatch(/[\u2014\u2013]/);

    const enRes = await askCommissionBrief(
      { ...SAMPLE_INPUT, language: 'en' },
      { aiEnabled: false },
    );
    expect(enRes.usedAi).toBe(false);
    expect(enRes.deterministic.summary).toContain('Period 2026-10:');
    expect(enRes.deterministic.summary).not.toMatch(/[\u2014\u2013]/);
  });

  it('meters calls under hr.commission_brief, verifies grounded output, and handles budget exhaustion cleanly', async () => {
    const recorded: string[] = [];
    const okRes = await withAiScope(
      {
        orgId: '00000000-0000-4000-8000-000000000001',
        meter: {
          admit: async (call) => {
            recorded.push(`admit:${call.feature}`);
          },
          record: async (call) => {
            recorded.push(`record:${call.feature}`);
          },
        },
      },
      () =>
        askCommissionBrief(SAMPLE_INPUT, {
          generate: async () => {
            const res = await metered('hr.commission_brief', async () => ({
              output: {
                summary:
                  'Kỳ 2026-10: có 4 dòng hoa hồng (2 nháp, 2 đã duyệt, 1 đã đồng bộ), phải trả ròng 14.000.000 đồng, 1 rủi ro đơn chưa thu tiền 131 và 1 cảnh báo thu hồi.',
                highlights: [
                  'E1 với O1 có khoản hoa hồng 5.000.000 đồng chưa thu tiền 131.',
                  'E2 với O2 có đơn đã hủy trị giá hoa hồng 4.000.000 đồng cần lập thu hồi.',
                  'Quỹ hoa hồng đạt 18.000.000 đồng (9,0% doanh thu), tăng 50,0% so với trung bình 3 tháng.',
                ],
                nextActions: [
                  'Quản lý đối chiếu công nợ 131 và duyệt thu hồi trước khi đồng bộ bảng lương nháp.',
                ],
              },
              usage: { inputTokens: 150, outputTokens: 95 },
            }));
            return { output: res.output, usage: res.usage };
          },
        }),
    );

    expect(okRes.usedAi).toBe(true);
    expect(okRes.status).toBe('used');
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(okRes.tainted).toBe(true);
    expect(okRes.humanApprovalRequired).toBe(true);
    expect(recorded).toEqual([
      'admit:hr.commission_brief',
      'record:hr.commission_brief',
    ]);

    const overBudgetRes = await askCommissionBrief(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
    });
    expect(overBudgetRes.status).toBe('budget');
    expect(overBudgetRes.ai).toEqual({ ok: false, reason: 'budget' });
    expect(overBudgetRes.usedAi).toBe(false);
    expect(overBudgetRes.summary).toBeNull();
    expect(overBudgetRes.deterministic.summary).toContain('2026-10');
  });

  it('refuses ungrounded aliases, hallucinated VND amounts, and autonomous approval/clawback/sync claims', async () => {
    const unknownAlias = await askCommissionBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'E9 với O9 có khoản 5.000.000 đồng cần rà soát.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(unknownAlias.usedAi).toBe(false);
    expect(unknownAlias.ai).toEqual({ ok: false, reason: 'refused' });

    const hallucinatedVnd = await askCommissionBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Kỳ 2026-10 cần rà soát khoản hoa hồng 99.999.000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(hallucinatedVnd.usedAi).toBe(false);
    expect(hallucinatedVnd.ai).toEqual({ ok: false, reason: 'refused' });

    const autoSyncVi = await askCommissionBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Kỳ 2026-10: Ly đã tự động đồng bộ 14.000.000 đồng vào bảng lương.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoSyncVi.usedAi).toBe(false);
    expect(autoSyncVi.ai).toEqual({ ok: false, reason: 'refused' });

    const autoClawbackEn = await askCommissionBrief(
      { ...SAMPLE_INPUT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'Period 2026-10: Ly automatically clawed back 4,000,000 VND for E2.',
            highlights: [],
            nextActions: [],
          },
        }),
      },
    );
    expect(autoClawbackEn.usedAi).toBe(false);
    expect(autoClawbackEn.ai).toEqual({ ok: false, reason: 'refused' });
  });
});
