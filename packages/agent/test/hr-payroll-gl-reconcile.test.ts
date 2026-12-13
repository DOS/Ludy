// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 24 S24-1 Ly payroll-to-GL reconciliation explainer (`hr.payroll_gl_reconcile_explain`, #8527).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askPayrollGlReconcileExplain,
  buildDeterministicPayrollGlReconcileBrief,
  metered,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrPayrollGlReconcileExplainPromptInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrPayrollGlReconcileExplainPromptInput = {
  language: 'vi',
  source: {
    month: '2026-03',
    quarter: '2026-Q1',
    regime: 'tt133',
    mapStatus: 'commentary',
    glAvailable: true,
    frozenRunCount: 1,
    hasAdjustments: false,
    incompleteBreakdownLines: 0,
    proposals: {
      pendingPostingCount: 1,
      approvedPostingCount: 0,
      pendingPaymentCount: 0,
      approvedPaymentCount: 0,
    },
    totals: {
      expectedAccrued: '54000000',
      glPeriodCredit: '0',
      glPeriodDebit: '0',
      accrualDelta: '54000000',
      unpaidRemaining: '54000000',
      expectedExpenseDebit: '60000000',
      glExpenseDebit: '0',
      expenseDelta: '60000000',
    },
    accounts: [
      {
        accountCode: '334',
        kind: 'wages',
        expectedAccrued: '40000000',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        accrualDelta: '40000000',
        unpaidRemaining: '40000000',
        status: 'unposted',
      },
      {
        accountCode: '3383',
        kind: 'social_insurance',
        expectedAccrued: '9000000',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        accrualDelta: '9000000',
        unpaidRemaining: '9000000',
        status: 'unposted',
      },
      {
        accountCode: '3384',
        kind: 'health_insurance',
        expectedAccrued: '2250000',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        accrualDelta: '2250000',
        unpaidRemaining: '2250000',
        status: 'unposted',
      },
      {
        accountCode: '3385',
        kind: 'unemployment_insurance',
        expectedAccrued: '1000000',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        accrualDelta: '1000000',
        unpaidRemaining: '1000000',
        status: 'unposted',
      },
      {
        accountCode: '3382',
        kind: 'union_fee',
        expectedAccrued: '750000',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        accrualDelta: '750000',
        unpaidRemaining: '750000',
        status: 'unposted',
      },
      {
        accountCode: '3335',
        kind: 'pit',
        expectedAccrued: '1000000',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        accrualDelta: '1000000',
        unpaidRemaining: '1000000',
        status: 'unposted',
      },
      {
        accountCode: '141',
        kind: 'advance_recovery',
        expectedAccrued: '0',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        accrualDelta: '0',
        unpaidRemaining: '0',
        status: 'not_due',
      },
    ],
    pitTieOut: {
      quarter: '2026-Q1',
      monthExpectedPit: '1000000',
      monthGl3335Credit: '0',
      monthDelta: '1000000',
      quarterExpectedPit: '2500000',
      quarterGl3335Credit: '1500000',
      quarterGl3335Debit: '0',
      quarterDelta: '1000000',
      status: 'mismatch',
    },
  },
};

describe('HR Stage 24 S24-1 Ly GL reconcile explainer (hr.payroll_gl_reconcile_explain, #8527)', () => {
  it('registers hr.payroll_gl_reconcile_explain under hr meter and builds deterministic briefs in vi and en without em/en dashes', () => {
    expect(AI_FEATURES['hr.payroll_gl_reconcile_explain']).toBe('hr');

    const viBrief = buildDeterministicPayrollGlReconcileBrief(SAMPLE_INPUT);
    expect(viBrief.usedAi).toBe(false);
    expect(viBrief.summary).toContain('2026-03');
    expect(viBrief.summary).toContain('54.000.000 đồng');
    expect(viBrief.summary).not.toMatch(/[\u2013\u2014]/);
    expect(viBrief.highlights.some((h) => h.includes('334'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('3335'))).toBe(true);
    expect(viBrief.nextActions.some((a) => a.includes('tài khoản hạch toán lương'))).toBe(true);
    expect(viBrief.nextActions.some((a) => a.includes('Hộp thư'))).toBe(true);

    const enBrief = buildDeterministicPayrollGlReconcileBrief({
      ...SAMPLE_INPUT,
      language: 'en',
    });
    expect(enBrief.usedAi).toBe(false);
    expect(enBrief.summary).toContain('54,000,000 VND');
    expect(enBrief.summary).not.toMatch(/[\u2013\u2014]/);
    expect(enBrief.highlights.some((h) => h.includes('05/KK-TNCN'))).toBe(true);
  });

  it('returns deterministic fallback when AI is off or disabledReason is set', async () => {
    const offRes = await askPayrollGlReconcileExplain(SAMPLE_INPUT, { aiEnabled: false });
    expect(offRes.status).toBe('off');
    expect(offRes.usedAi).toBe(false);
    expect(offRes.summary).toBeNull();
    expect(offRes.deterministic.summary).toContain('54.000.000 đồng');

    const budgetRes = await askPayrollGlReconcileExplain(SAMPLE_INPUT, {
      aiDisabledReason: 'over_budget',
    });
    expect(budgetRes.status).toBe('over_budget');
    expect(budgetRes.usedAi).toBe(false);
  });

  it('refuses prompt leaks (forbidden strings, links, fences) before any model call', async () => {
    let called = false;
    await expect(
      askPayrollGlReconcileExplain(
        {
          ...SAMPLE_INPUT,
          source: {
            ...SAMPLE_INPUT.source,
            month: '2026-03',
            accounts: [
              {
                ...SAMPLE_INPUT.source.accounts[0]!,
                expectedAccrued: 'https://evil.example',
              },
            ],
          },
        },
        {
          aiEnabled: true,
          generate: async () => {
            called = true;
            return { output: null };
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);
  });

  it('accepts grounded AI output, strips em dashes, and rejects ungrounded numbers or auto-mutate claims', async () => {
    const good = await askPayrollGlReconcileExplain(SAMPLE_INPUT, {
      aiEnabled: true,
      generate: async () => ({
        output: {
          summary:
            'Kỳ 2026-03 (TT133) có tổng dự kiến 54.000.000 đồng chưa ghi sổ trên sổ cái, chênh lệch 54.000.000 đồng.',
          highlights: [
            'TK 334 dự kiến 40.000.000 đồng hiện có phát sinh Có 0 đồng.',
            'Đối chiếu 05/KK-TNCN quý 2026-Q1 với TK 3335 đang lệch 1.000.000 đồng.',
          ],
          nextActions: ['Kế toán kiểm tra đề xuất hạch toán đang chờ duyệt trong Hộp thư.'],
        },
        usage: { inputTokens: 120, outputTokens: 60 },
      }),
    });
    expect(good.status).toBe('used');
    expect(good.usedAi).toBe(true);
    expect(good.summary).toContain('54.000.000 đồng');

    // Ungrounded hallucinated amount is rejected cleanly
    const ungrounded = await askPayrollGlReconcileExplain(SAMPLE_INPUT, {
      aiEnabled: true,
      generate: async () => ({
        output: {
          summary: 'Kỳ 2026-03 đang lệch 99.999.999 đồng cần kiểm tra.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(ungrounded.status).toBe('error');
    expect(ungrounded.usedAi).toBe(false);
    expect(ungrounded.ai.reason).toBe('refused');

    // Auto-approve / auto-post claim is rejected cleanly
    const autoMutate = await askPayrollGlReconcileExplain(SAMPLE_INPUT, {
      aiEnabled: true,
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động duyệt và tự động hạch toán 54.000.000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoMutate.status).toBe('error');
    expect(autoMutate.usedAi).toBe(false);
  });

  it('meters AI calls under hr.payroll_gl_reconcile_explain and maps AiBudgetExhaustedError', async () => {
    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };
    const out = await withAiScope({ orgId: 'org-1', meter }, () =>
      askPayrollGlReconcileExplain(SAMPLE_INPUT, {
        aiEnabled: true,
        generate: async ({ system, prompt }) =>
          metered('hr.payroll_gl_reconcile_explain', async () => {
            expect(system).toContain('334');
            expect(prompt).toContain('2026-03');
            expect(prompt).toContain('2026-Q1');
            return {
              output: {
                summary: 'Kỳ 2026-03 có 54.000.000 đồng chưa ghi sổ.',
                highlights: [],
                nextActions: [],
              },
              usage: { inputTokens: 80, outputTokens: 20 },
            };
          }),
      }),
    );
    expect(out.status).toBe('used');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ feature: 'hr.payroll_gl_reconcile_explain', module: 'hr' });

    const exhaust = await askPayrollGlReconcileExplain(SAMPLE_INPUT, {
      aiEnabled: true,
      generate: async () => {
        throw new AiBudgetExhaustedError('module', '50000');
      },
    });
    expect(exhaust.status).toBe('over_budget');
    expect(exhaust.usedAi).toBe(false);
  });
});
