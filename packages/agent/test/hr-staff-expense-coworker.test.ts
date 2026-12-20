// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B Slice 2 (#10651): unit tests for Ly staff expense deterministic checks (`llmCost: 0`),
// PayrollPromptLeakError PII guard, grounding refusal, AI-off/budget VI+EN fallback, and metering.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askStaffExpenseBrief,
  buildStaffExpenseBriefPrompt,
  evaluateMonthlySoftCap,
  evaluateStaffExpenseDeterministicChecks,
  isMissingVatInvoice,
  metered,
  withAiScope,
  type HrStaffExpenseBriefInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrStaffExpenseBriefInput = {
  language: 'vi',
  source: {
    month: '2026-10',
    scope: 'org',
    summary: {
      claimCount: 4,
      submittedCount: 2,
      approvedCount: 2,
      approvedUnsettledCount: 1,
      settledPayrollCount: 1,
      settledVoucherCount: 0,
      totalSubmittedVnd: '1800000',
      totalApprovedVnd: '1200000',
      duplicateReceiptCount: 1,
      softCapAlertCount: 1,
      softCapExceededCount: 1,
      missingVatCount: 1,
    },
    duplicateClaims: [
      {
        employeeAlias: 'E1',
        branchAlias: 'B1',
        category: 'delivery_courier',
        amountVnd: '350000',
        reasons: ['receipt_sha256'],
      },
    ],
    softCapAlerts: [
      {
        branchAlias: 'B1',
        category: 'branch_petty_cash',
        spentVnd: '5500000',
        monthlySoftCapVnd: '5000000',
        utilizationPct: '110.0',
        exceeded: true,
      },
    ],
    missingVatClaims: [
      {
        employeeAlias: 'E2',
        branchAlias: 'B1',
        category: 'stationery_supplies',
        amountVnd: '450000',
        vatThresholdVnd: '200000',
      },
    ],
  },
};

describe('HR Stage 39B Slice 2 Ly staff expense coworker (#10651)', () => {
  it('registers hr.staff_expense_brief under hr meter and emits 3 deterministic llmCost: 0 checks', () => {
    expect(AI_FEATURES['hr.staff_expense_brief']).toBe('hr');

    // Soft-cap boundaries: below 80% -> ok, exactly 80% -> alert (warn), > 100% -> alert + exceeded (critical)
    expect(evaluateMonthlySoftCap({ spentVnd: '799999', monthlySoftCapVnd: '1000000' })).toEqual({
      utilizationPct: '80.0',
      alert: false,
      exceeded: false,
    });
    expect(evaluateMonthlySoftCap({ spentVnd: '800000', monthlySoftCapVnd: '1000000' })).toEqual({
      utilizationPct: '80.0',
      alert: true,
      exceeded: false,
    });
    expect(evaluateMonthlySoftCap({ spentVnd: '1050000', monthlySoftCapVnd: '1000000' })).toEqual({
      utilizationPct: '105.0',
      alert: true,
      exceeded: true,
    });

    // VAT threshold boundaries: default 200,000 VND
    expect(isMissingVatInvoice({ amountVnd: '199999', hasVatInvoice: false })).toBe(false);
    expect(isMissingVatInvoice({ amountVnd: '200000', hasVatInvoice: false })).toBe(true);
    expect(isMissingVatInvoice({ amountVnd: '500000', hasVatInvoice: true })).toBe(false);
    expect(
      isMissingVatInvoice({ amountVnd: '500000', hasVatInvoice: true, hasInvoiceNumber: false }),
    ).toBe(true);
    expect(
      isMissingVatInvoice({ amountVnd: '300000', hasVatInvoice: false, vatInvoiceThresholdVnd: '500000' }),
    ).toBe(false);

    const checks = evaluateStaffExpenseDeterministicChecks({
      duplicateRows: [{ duplicateWarning: true }, { duplicateWarning: false }],
      softCapRows: [
        { category: 'branch_petty_cash', spentVnd: '5500000', monthlySoftCapVnd: '5000000' },
        { category: 'stationery_supplies', spentVnd: '850000', monthlySoftCapVnd: '1000000' },
        { category: 'delivery_courier', spentVnd: '200000', monthlySoftCapVnd: '1000000' },
      ],
      vatRows: [
        { amountVnd: '450000', hasVatInvoice: false, vatInvoiceThresholdVnd: '200000' },
        { amountVnd: '150000', hasVatInvoice: false, vatInvoiceThresholdVnd: '200000' },
        { amountVnd: '600000', hasVatInvoice: true, vatInvoiceThresholdVnd: '200000' },
      ],
    });

    expect(checks.map((c) => c.code)).toEqual([
      'duplicate_receipt',
      'monthly_soft_cap_alert',
      'missing_vat_invoice',
    ]);
    expect(checks[0]).toMatchObject({ code: 'duplicate_receipt', llmCost: 0, count: 1, severity: 'warn' });
    expect(checks[1]).toMatchObject({ code: 'monthly_soft_cap_alert', llmCost: 0, count: 2, severity: 'warn' });
    expect(checks[2]).toMatchObject({ code: 'missing_vat_invoice', llmCost: 0, count: 1, severity: 'warn' });
    for (const check of checks) {
      expect(check.summaryVi).not.toMatch(/[\u2014\u2013]/);
      expect(check.summaryEn).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('throws PayrollPromptLeakError on invalid aliases, extra PII fields, or forbidden leaks even when AI is off', async () => {
    expect(() =>
      buildStaffExpenseBriefPrompt({
        ...SAMPLE_INPUT,
        source: {
          ...SAMPLE_INPUT.source,
          duplicateClaims: [
            {
              ...SAMPLE_INPUT.source.duplicateClaims[0]!,
              employeeAlias: 'Nguyen Van An',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);

    expect(() =>
      buildStaffExpenseBriefPrompt({
        ...SAMPLE_INPUT,
        source: {
          ...SAMPLE_INPUT.source,
          softCapAlerts: [
            {
              ...SAMPLE_INPUT.source.softCapAlerts[0]!,
              branchAlias: 'Chi nhanh Quan 1',
            },
          ],
        },
      }),
    ).toThrow(PayrollPromptLeakError);

    await expect(
      askStaffExpenseBrief(
        {
          ...SAMPLE_INPUT,
          source: {
            ...SAMPLE_INPUT.source,
            missingVatClaims: [
              {
                ...SAMPLE_INPUT.source.missingVatClaims[0]!,
                // @ts-expect-error runtime PII key rejection test
                merchantName: 'Grab Vietnam',
              },
            ],
          },
        },
        { aiEnabled: false },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    await expect(
      askStaffExpenseBrief(SAMPLE_INPUT, {
        aiEnabled: false,
        forbidden: ['350000'],
      }),
    ).rejects.toThrow(PayrollPromptLeakError);
  });

  it('provides full deterministic VI and EN fallback when AI is off with tainted and humanApprovalRequired flags', async () => {
    const viRes = await askStaffExpenseBrief(SAMPLE_INPUT, { aiEnabled: false });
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

    const enRes = await askStaffExpenseBrief(
      { ...SAMPLE_INPUT, language: 'en' },
      { aiEnabled: false },
    );
    expect(enRes.usedAi).toBe(false);
    expect(enRes.deterministic.summary).toContain('Month 2026-10:');
    expect(enRes.deterministic.summary).not.toMatch(/[\u2014\u2013]/);
  });

  it('meters calls under hr.staff_expense_brief, verifies grounded output, and handles budget exhaustion cleanly', async () => {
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
        askStaffExpenseBrief(SAMPLE_INPUT, {
          generate: async () => {
            const res = await metered('hr.staff_expense_brief', async () => ({
              output: {
                summary:
                  'Tháng 2026-10: 4 khoản chi (2 chờ duyệt, 2 đã duyệt, 1 chưa thanh toán), 1 trùng biên lai, 1 nhóm hạn mức và 1 khoản thiếu VAT.',
                highlights: [
                  'E1 tại B1 có khoản chi 350.000 đồng cảnh báo trùng biên lai.',
                  'B1 chi 5.500.000 đồng trên hạn mức 5.000.000 đồng (110,0%).',
                  'E2 tại B1 có khoản 450.000 đồng thiếu hóa đơn GTGT từ ngưỡng 200.000 đồng.',
                ],
                nextActions: ['Quản lý rà soát chứng từ gốc trước khi phê duyệt và chi trả.'],
              },
              usage: { inputTokens: 140, outputTokens: 90 },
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
      'admit:hr.staff_expense_brief',
      'record:hr.staff_expense_brief',
    ]);

    const overBudgetRes = await askStaffExpenseBrief(SAMPLE_INPUT, {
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

  it('refuses model outputs with hallucinated aliases, ungrounded amounts, or autonomous payout claims', async () => {
    const unknownAlias = await askStaffExpenseBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'E9 tại B1 có khoản chi 350.000 đồng cần rà soát trong tháng 2026-10.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(unknownAlias.ai.reason).toBe('refused');
    expect(unknownAlias.usedAi).toBe(false);

    const lowercaseUnknownAlias = await askStaffExpenseBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'e99 tại b99 có khoản chi 350.000 đồng cần rà soát trong tháng 2026-10.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(lowercaseUnknownAlias.ai.reason).toBe('refused');
    expect(lowercaseUnknownAlias.usedAi).toBe(false);

    const hallucinatedVnd = await askStaffExpenseBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Tháng 2026-10 phát sinh tổng 9.999.000 đồng chi phí nhân sự.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(hallucinatedVnd.ai.reason).toBe('refused');
    expect(hallucinatedVnd.usedAi).toBe(false);

    const autoSettleVi = await askStaffExpenseBrief(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động duyệt và tạo phiếu chi cho E1 trong tháng 2026-10.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoSettleVi.ai.reason).toBe('refused');
    expect(autoSettleVi.usedAi).toBe(false);

    const autoSettleEn = await askStaffExpenseBrief(
      { ...SAMPLE_INPUT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'Ly automatically settled and posted the payment voucher for E1 in 2026-10.',
            highlights: [],
            nextActions: [],
          },
        }),
      },
    );
    expect(autoSettleEn.ai.reason).toBe('refused');
    expect(autoSettleEn.usedAi).toBe(false);
  });
});
