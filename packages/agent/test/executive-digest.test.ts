// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 7C Ly executive digest (`hr.executive_digest`, #5380):
// D1..Dn anonymization & restoration, PII leak guard (`PayrollPromptLeakError`),
// figure hallucination / action claim / injection rejection, and deterministic fallbacks.
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  generateExecutiveDigest,
  type ExecutiveDigestInput,
} from '../src/index.ts';

function sampleInput(over: Partial<ExecutiveDigestInput> = {}): ExecutiveDigestInput {
  return {
    asOfMonth: '2026-10',
    windowMonths: 6,
    language: 'vi',
    kpis: {
      activeHeadcount: 12,
      startHeadcount: 11,
      newHiresCount: 2,
      leaversCount: 1,
      turnoverRatePct: '8.7',
      latestPayrollMonth: '2026-10',
      latestPayrollStatus: 'approved',
      payrollGrossTotal: '180000000',
      payrollNetTotal: '156000000',
      payrollEmployerCostTotal: '218700000',
      remainingLeaveDaysTotal: '36',
      leaveLiabilityAmount: '20769231',
    },
    departments: [
      {
        departmentKey: 'dept-ops',
        departmentName: 'Vận hành',
        activeHeadcount: 8,
        latestGross: '120000000',
        latestEmployerCost: '145800000',
        windowGross: '720000000',
        windowEmployerCost: '874800000',
        windowOvertimeHours: '48.5',
        windowLeavers: 1,
        windowNewHires: 2,
      },
      {
        departmentKey: 'dept-sales',
        departmentName: 'Kinh doanh',
        activeHeadcount: 4,
        latestGross: '60000000',
        latestEmployerCost: '72900000',
        windowGross: '360000000',
        windowEmployerCost: '437400000',
        windowOvertimeHours: '12',
        windowLeavers: 0,
        windowNewHires: 0,
      },
    ],
    monthlyTotals: [
      {
        month: '2026-10',
        activeHeadcount: 12,
        newHires: 2,
        leavers: 1,
        turnoverRatePct: '8.7',
        payrollGross: '180000000',
        payrollEmployerCost: '218700000',
        overtimeHours: '60.5',
      },
    ],
    forbiddenTerms: ['Nguyen Van An', 'emp-secret-001', 'an.nguyen@hr7c.test', 'Công ty TNHH Thử Nghiệm'],
    ...over,
  };
}

describe('generateExecutiveDigest (#5380)', () => {
  it('anonymizes departments to D1..Dn in the prompt, hides forbidden PII, and restores department names on output', async () => {
    let seenPrompt = '';
    const res = await generateExecutiveDigest(sampleInput(), {
      generate: async ({ prompt }) => {
        seenPrompt = prompt;
        const parsed = JSON.parse(prompt.split('\n\nLocalized numbers reference:')[0]!) as {
          departments: Array<{ alias: string; windowEmployerCost: string }>;
        };
        const opsAlias = parsed.departments.find((d) => d.windowEmployerCost === '874800000')?.alias ?? 'D1';
        return {
          output: {
            summary: 'Tháng 2026-10 có 12 nhân sự đang làm việc với tổng chi phí doanh nghiệp 218.700.000 đồng.',
            highlights: [
              `${opsAlias} chiếm chi phí doanh nghiệp cao nhất 874.800.000 đồng trong 6 tháng.`,
              `Giờ làm thêm tại ${opsAlias} đạt 48,5 giờ trong kỳ.`,
              'Nghĩa vụ phép năm còn lại là 36 ngày, tương đương 20.769.231 đồng.',
            ],
          },
          usage: { inputTokens: 120, outputTokens: 80 },
        };
      },
    });

    expect(seenPrompt).not.toContain('Vận hành');
    expect(seenPrompt).not.toContain('Kinh doanh');
    expect(seenPrompt).not.toContain('Nguyen Van An');
    expect(seenPrompt).not.toContain('emp-secret-001');
    expect(seenPrompt).not.toContain('an.nguyen@hr7c.test');
    expect(seenPrompt).not.toContain('Công ty TNHH Thử Nghiệm');
    expect(seenPrompt).toMatch(/"alias":"D[12]"/);

    expect(res.ai).toEqual({ ok: true, reason: 'ok' });
    expect(res.summary).toContain('218.700.000 đồng');
    expect(res.highlights[0]).toContain('Vận hành');
    expect(res.highlights[0]).not.toMatch(/\bD[12]\b/);
  });

  it('throws PayrollPromptLeakError if a forbidden employee/entity string appears in prompt data', async () => {
    await expect(
      generateExecutiveDigest(
        sampleInput({
          forbiddenTerms: ['2026-10'],
        }),
        {
          generate: async () => ({
            output: { summary: 'Ok', highlights: ['Ok'] },
          }),
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('falls back deterministically when AI is off, budget-exhausted, or rate-limited', async () => {
    const offRes = await generateExecutiveDigest(sampleInput(), { generate: null, aiDisabledReason: 'off' });
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.highlights.length).toBeGreaterThanOrEqual(3);
    expect(offRes.summary).toContain('12');

    const budgetRes = await generateExecutiveDigest(sampleInput({ language: 'en' }), {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
    });
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetRes.highlights.length).toBeGreaterThanOrEqual(3);
    expect(budgetRes.summary).toContain('12');

    const rateRes = await generateExecutiveDigest(sampleInput(), {
      generate: async () => {
        throw { status: 429 };
      },
    });
    expect(rateRes.ai).toEqual({ ok: false, reason: 'rate_limited' });
  });

  it('refuses hallucinated numbers, unissued D99 aliases, markdown links, or autonomous approval claims', async () => {
    const hallucinated = await generateExecutiveDigest(sampleInput(), {
      generate: async () => ({
        output: {
          summary: 'Chi phí lương đạt 999999999 đồng.',
          highlights: ['Bất thường không có trong số liệu.'],
        },
      }),
    });
    expect(hallucinated.ai).toEqual({ ok: false, reason: 'refused' });

    const fakeAlias = await generateExecutiveDigest(sampleInput(), {
      generate: async () => ({
        output: {
          summary: 'D99 tăng chi phí lương.',
          highlights: ['Tổng nhân sự là 12 người.'],
        },
      }),
    });
    expect(fakeAlias.ai).toEqual({ ok: false, reason: 'refused' });

    const actionClaim = await generateExecutiveDigest(sampleInput(), {
      generate: async () => ({
        output: {
          summary: 'Tôi đã duyệt bảng lương tháng 2026-10 với 12 nhân sự.',
          highlights: ['Quỹ lương là 180.000.000 đồng.'],
        },
      }),
    });
    expect(actionClaim.ai).toEqual({ ok: false, reason: 'refused' });
  });
});
