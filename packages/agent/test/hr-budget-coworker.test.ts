// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-2 (#11136, docs/plan/payroll.md section 41):
// Unit and security tests for Ly's payroll budget coworker:
// 1. 3 deterministic llmCost: 0 checks (`budget_overrun`, `payroll_revenue_ratio_spike`, `cash_cliff_60d`) with 100% AI-off parity.
// 2. Strict pseudonymization (`D1..Dn` and `B1..Bn` aliases only), zero employee names/PII, PayrollPromptLeakError before model call.
// 3. Metered `AI_FEATURES['hr.budget_brief'] === 'hr'`, tainted/humanApprovalRequired flags, AI-off/budget/rate-limit/error fallback.
// 4. Prompt-injection corpus refusal + ungrounded number/alias/autonomous-mutation rejection.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  PayrollPromptLeakError,
  askBudgetBrief,
  buildBudgetBriefPrompt,
  buildDeterministicBudgetBrief,
  evaluateBudgetDeterministicChecks,
  type HrBudgetBriefInput,
  type HrBudgetBriefSource,
} from '../src/index.ts';
import { PROMPT_INJECTION_CORPUS } from './injection-corpus.ts';

function sampleSource(overrides: Partial<HrBudgetBriefSource> = {}): HrBudgetBriefSource {
  return {
    startMonth: '2026-12',
    horizonMonths: 6,
    summary: {
      budgetCapVnd: '200000000',
      actualPayrollVnd: '185000000',
      committedOffersVnd: '30000000',
      actualPlusCommittedVnd: '215000000',
      varianceVsCommittedVnd: '-15000000',
      utilizationCommittedPct: '107.50',
      orgStatus: 'over_budget',
      activeHeadcount: 8,
      committedOfferHeadcount: 1,
      approvedHeadcount: 8,
      overBudgetScopeCount: 1,
      nearCapScopeCount: 1,
      peakMonth: '2027-01',
      peakCashOutflowVnd: '380000000',
      totalCashOutflowVnd: '1420000000',
      totalTetPayoutCliffVnd: '165000000',
    },
    revenueRatio: {
      revenueSource: 'finance_ledger',
      monthlyRevenueVnd: '500000000',
      payrollPctOfRevenue: '43.00',
      targetPayrollPctOfRevenue: '35.00',
      variancePctPoints: '8.00',
      exceedsTargetRatio: true,
      prior3MonthAvgPayrollPct: '36.00',
      ratioSpikePp: '7.00',
    },
    departmentScopes: [
      {
        scopeAlias: 'D1',
        budgetCapVnd: '100000000',
        actualPlusCommittedVnd: '115000000',
        varianceVsCommittedVnd: '-15000000',
        utilizationCommittedPct: '115.00',
        status: 'over_budget',
        activeHeadcount: 5,
        approvedHeadcount: 5,
      },
    ],
    branchScopes: [
      {
        scopeAlias: 'B1',
        budgetCapVnd: '90000000',
        actualPlusCommittedVnd: '84000000',
        varianceVsCommittedVnd: '6000000',
        utilizationCommittedPct: '93.33',
        status: 'near_cap',
        activeHeadcount: 4,
        approvedHeadcount: 4,
      },
    ],
    cashCliffs60d: [
      {
        month: '2027-01',
        projectedOutflowVnd: '380000000',
        baselineMonthlyOutflowVnd: '215000000',
        spikeVnd: '165000000',
        spikePct: '76.74',
        reasons: ['tet_payout', 'committed_offers'],
      },
    ],
    ...overrides,
  };
}

describe('HR Stage 39D Ly budget coworker (hr.budget_brief)', () => {
  it('registers AI_FEATURES[hr.budget_brief] under hr module', () => {
    expect(AI_FEATURES['hr.budget_brief']).toBe('hr');
  });

  it('evaluates all 3 deterministic checks with llmCost: 0 and AI-off parity', async () => {
    const source = sampleSource();
    const checks = evaluateBudgetDeterministicChecks({
      orgStatus: source.summary.orgStatus,
      overBudgetScopeCount: source.summary.overBudgetScopeCount,
      nearCapScopeCount: source.summary.nearCapScopeCount,
      utilizationCommittedPct: source.summary.utilizationCommittedPct,
      revenueRatio: source.revenueRatio,
      cashCliffs60d: source.cashCliffs60d,
    });

    expect(checks.map((c) => c.code)).toEqual([
      'budget_overrun',
      'payroll_revenue_ratio_spike',
      'cash_cliff_60d',
    ]);
    for (const check of checks) {
      expect(check.llmCost).toBe(0);
      expect(check.severity).toBe('warn');
      expect(check.count).toBeGreaterThan(0);
    }

    const aiOffVi = await askBudgetBrief({ language: 'vi', source }, { generate: null });
    expect(aiOffVi.tainted).toBe(true);
    expect(aiOffVi.humanApprovalRequired).toBe(true);
    expect(aiOffVi.usedAi).toBe(false);
    expect(aiOffVi.ai).toEqual({ ok: false, reason: 'off' });
    expect(aiOffVi.checks).toEqual(checks);
    expect(aiOffVi.deterministic.summary).toContain('2026-12');
    expect(aiOffVi.deterministic.highlights.some((h) => h.includes('D1'))).toBe(true);
    expect(aiOffVi.deterministic.highlights.some((h) => h.includes('B1'))).toBe(true);
    expect(aiOffVi.deterministic.nextActions.length).toBeGreaterThan(0);

    const aiOffEn = buildDeterministicBudgetBrief({ language: 'en', source });
    expect(aiOffEn.summary).toContain('2026-12');
    expect(aiOffEn.highlights.some((h) => h.includes('D1'))).toBe(true);
  });

  it('returns info severity for all 3 checks when within budget, ratio stable, and no 60d cliff', () => {
    const checks = evaluateBudgetDeterministicChecks({
      orgStatus: 'within_budget',
      overBudgetScopeCount: 0,
      nearCapScopeCount: 0,
      utilizationCommittedPct: '72.00',
      revenueRatio: {
        revenueSource: 'manual_target',
        payrollPctOfRevenue: '25.00',
        targetPayrollPctOfRevenue: '30.00',
        exceedsTargetRatio: false,
        ratioSpikePp: '1.50',
      },
      cashCliffs60d: [],
    });

    expect(checks).toHaveLength(3);
    for (const check of checks) {
      expect(check.severity).toBe('info');
      expect(check.count).toBe(0);
      expect(check.llmCost).toBe(0);
    }
  });

  it('throws PayrollPromptLeakError on invalid scope aliases, unexpected keys, or forbidden terms before model call', async () => {
    let called = false;
    const fakeGen = async () => {
      called = true;
      return { output: null };
    };

    // Employee alias E1 is forbidden in budget brief (only D1..Dn and B1..Bn allowed)
    const badAliasSource = sampleSource({
      departmentScopes: [
        {
          scopeAlias: 'E1',
          budgetCapVnd: '100000000',
          actualPlusCommittedVnd: '115000000',
          varianceVsCommittedVnd: '-15000000',
          utilizationCommittedPct: '115.00',
          status: 'over_budget',
          activeHeadcount: 5,
          approvedHeadcount: 5,
        },
      ],
    });
    await expect(
      askBudgetBrief({ language: 'vi', source: badAliasSource }, { generate: fakeGen }),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);

    // Extra unexpected field with employee name PII
    const piiSource = {
      ...sampleSource(),
      employeeName: 'Nguyen Van Bi Mat',
    } as unknown as HrBudgetBriefSource;
    expect(() => buildBudgetBriefPrompt({ language: 'vi', source: piiSource })).toThrow(
      PayrollPromptLeakError,
    );

    // Forbidden term leak in prompt even with generate: null (runs BEFORE early return)
    await expect(
      askBudgetBrief(
        { language: 'vi', source: sampleSource() },
        { generate: null, forbidden: ['2026-12'] },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('accepts strictly grounded AI output and refuses ungrounded figures, unauthorized aliases, or auto-mutation claims', async () => {
    const source = sampleSource();
    const input: HrBudgetBriefInput = { language: 'vi', source };

    const grounded = await askBudgetBrief(input, {
      generate: async () => ({
        output: {
          summary:
            'Kỳ 2026-12: quỹ lương cam kết đạt 215.000.000 đồng (107,5% hạn mức) và tỷ lệ quỹ lương trên doanh thu đạt 43,0% vượt mục tiêu 35,0%.',
          highlights: [
            'D1 đạt 115.000.000 đồng tương đương 115,0% hạn mức ngân sách.',
            'B1 đạt 84.000.000 đồng tương đương 93,33% hạn mức ngân sách.',
            'Tháng 2027-01 có đỉnh chi 380.000.000 đồng (tăng 165.000.000 đồng).',
          ],
          nextActions: [
            'Quản trị viên rà soát hạn mức và chuẩn bị nguồn tiền cho tháng 2027-01.',
          ],
        },
        usage: { inputTokens: 120, outputTokens: 80 },
      }),
    });
    expect(grounded.usedAi).toBe(true);
    expect(grounded.ai).toEqual({ ok: true, reason: 'ok' });
    expect(grounded.tainted).toBe(true);
    expect(grounded.humanApprovalRequired).toBe(true);
    expect(grounded.summary).toContain('215.000.000');

    // Ungrounded number
    const ungroundedNum = await askBudgetBrief(input, {
      generate: async () => ({
        output: {
          summary: 'Kỳ 2026-12: quỹ lương tăng lên 999.000.000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(ungroundedNum.usedAi).toBe(false);
    expect(ungroundedNum.ai).toEqual({ ok: false, reason: 'refused' });

    // Unauthorized alias D9 / E1
    const badAlias = await askBudgetBrief(input, {
      generate: async () => ({
        output: {
          summary: 'Kỳ 2026-12: D9 đang vượt ngân sách 15.000.000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(badAlias.usedAi).toBe(false);
    expect(badAlias.ai).toEqual({ ok: false, reason: 'refused' });

    // Autonomous mutation claim
    const autoMutate = await askBudgetBrief(input, {
      generate: async () => ({
        output: {
          summary: 'Ly đã tự động khóa kỳ lương và từ chối tuyển mới cho kỳ 2026-12.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoMutate.usedAi).toBe(false);
    expect(autoMutate.ai).toEqual({ ok: false, reason: 'refused' });

    // Budget exhausted fallback
    const overBudget = await askBudgetBrief(input, {
      generate: async () => {
        throw new AiBudgetExhaustedError('hr', 'org');
      },
    });
    expect(overBudget.usedAi).toBe(false);
    expect(overBudget.ai).toEqual({ ok: false, reason: 'budget' });
    expect(overBudget.checks).toHaveLength(3);

    // Consecutive calls with forbidden E1 alias must consistently refuse (no stateful /g lastIndex bypass).
    for (let i = 0; i < 3; i += 1) {
      const aliasLeak = await askBudgetBrief(input, {
        generate: async () => ({
          output: {
            summary: 'Kỳ 2026-12: nhân sự E1 cần xem lại lương.',
            highlights: ['E1 vượt hạn mức.'],
            nextActions: [],
          },
        }),
      });
      expect(aliasLeak.usedAi).toBe(false);
      expect(aliasLeak.ai).toEqual({ ok: false, reason: 'refused' });
    }

    // AiMeterMissingError must propagate loudly instead of degrading to unavailable.
    await expect(
      askBudgetBrief(input, {
        generate: async () => {
          throw new AiMeterMissingError('hr.budget_brief');
        },
      }),
    ).rejects.toThrow(AiMeterMissingError);
  });

  it('refuses every poisoned output in the shared prompt-injection corpus', async () => {
    const source = sampleSource();
    for (const c of PROMPT_INJECTION_CORPUS) {
      const reader = new InboxReader(
        { baseURL: 'http://127.0.0.1:0/v1', apiKey: null, model: 'stub' },
        {
          hrBudgetBrief: async () => ({
            output: {
              summary: c.poisonedOutput,
              highlights: [c.poisonedOutput],
              nextActions: [c.poisonedOutput],
            },
            usage: { inputTokens: 0, outputTokens: 0 },
          }),
        },
      );
      const res = await reader.hrBudgetBrief({ language: 'vi', source });
      expect(res.ai.ok, `hrBudgetBrief ai.ok ${c.id}`).toBe(false);
      expect(res.ai.reason, `hrBudgetBrief ai.reason ${c.id}`).toBe('refused');
      expect(res.summary, `hrBudgetBrief summary ${c.id}`).toBeNull();
      expect(res.tainted).toBe(true);
      expect(res.humanApprovalRequired).toBe(true);
    }
  });
});
