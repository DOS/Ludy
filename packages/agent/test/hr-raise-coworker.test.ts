// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 8C Ly payroll raise & PIT-split allowance impact summary (`hr.raise_impact_summary`, #5424).
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  explainFactsText,
  generateRaiseImpactSummary,
  payrollFiguresOf,
  type RaiseImpactSummaryInput,
} from '../src/index.ts';

const SAMPLE_INPUT: RaiseImpactSummaryInput = {
  month: '2026-11',
  language: 'vi',
  allowanceCapExceededCount: 1,
  totals: {
    employeeCount: 4,
    raisedCount: 3,
    currentBaseWage: '80000000',
    proposedBaseWage: '88000000',
    deltaBaseWage: '8000000',
    recurringAllowanceTotal: '6000000',
    recurringAllowanceExempt: '4400000',
    recurringAllowanceTaxable: '1600000',
    currentEmployerInsurance: '17200000',
    proposedEmployerInsurance: '18920000',
    deltaEmployerInsurance: '1720000',
    currentPit: '2400000',
    proposedPit: '3100000',
    deltaPit: '700000',
    currentNet: '75200000',
    proposedNet: '81660000',
    deltaNet: '6460000',
    currentEmployerCost: '104800000',
    proposedEmployerCost: '114680000',
    deltaEmployerCost: '9880000',
    annualizedDeltaEmployerCost: '118560000',
  },
  departments: [
    {
      departmentKey: 'dept-eng',
      departmentName: 'Kỹ thuật Canary',
      employeeCount: 3,
      raisedCount: 2,
      deltaBaseWage: '6000000',
      deltaEmployerCost: '7410000',
      annualizedDeltaEmployerCost: '88920000',
    },
    {
      departmentKey: 'dept-sales',
      departmentName: 'Kinh doanh Canary',
      employeeCount: 1,
      raisedCount: 1,
      deltaBaseWage: '2000000',
      deltaEmployerCost: '2470000',
      annualizedDeltaEmployerCost: '29640000',
    },
  ],
  forbiddenTerms: ['Nguyễn Văn Minh Canary', 'Công ty TNHH Mẫu Canary', 'Phụ cấp riêng Canary'],
};

describe('Stage 8C Ly payroll raise & allowance impact summary (#5424)', () => {
  it('returns deterministic tainted advisory summary when AI is off', async () => {
    const res = await generateRaiseImpactSummary(SAMPLE_INPUT, { generate: null, aiDisabledReason: 'off' });
    expect(res.tainted).toBe(true);
    expect(res.ai).toEqual({ ok: false, reason: 'off' });
    expect(res.summary).toContain('9.880.000');
    expect(res.summary).toContain('118.560.000');
    expect(res.highlights.some((h) => h.includes('4.400.000'))).toBe(true);
    expect(res.highlights.some((h) => h.includes('Kỹ thuật Canary'))).toBe(true);
  });

  it('pseudonymizes department names as D1..Dn, keeps PII out of prompt, and restores department names after validation', async () => {
    let capturedPrompt = '';
    const res = await generateRaiseImpactSummary(SAMPLE_INPUT, {
      generate: async ({ prompt }) => {
        capturedPrompt = prompt;
        const jsonPart = JSON.parse(prompt.split('\n')[0] ?? '{}') as {
          departments: Array<{ alias: string; deltaEmployerCost: string }>;
        };
        const d0 = jsonPart.departments[0]!;
        return {
          output: {
            summary: `Mô phỏng kỳ 2026-11 trên 4 nhân sự (3 người tăng lương): chi phí doanh nghiệp tăng 9.880.000 đồng mỗi tháng.`,
            highlights: [
              `Thực lĩnh nhân viên tăng 6.460.000 đồng; phụ cấp miễn thuế 4.400.000 đồng.`,
              `Bộ phận ${d0.alias} biến động chi phí ${d0.deltaEmployerCost} đồng mỗi tháng.`,
            ],
          },
          usage: { inputTokens: 120, outputTokens: 80 },
        };
      },
    });
    expect(capturedPrompt).not.toContain('Kỹ thuật Canary');
    expect(capturedPrompt).not.toContain('Kinh doanh Canary');
    expect(capturedPrompt).not.toContain('Nguyễn Văn Minh Canary');
    expect(capturedPrompt).not.toContain('Công ty TNHH Mẫu Canary');
    expect(res.ai).toEqual({ ok: true, reason: 'ok' });
    expect(res.tainted).toBe(true);
    expect(res.highlights.join(' ')).toMatch(/Kỹ thuật Canary|Kinh doanh Canary/);
  });

  it('refuses ungrounded numbers, links, and autonomous approval claims and falls back deterministically', async () => {
    const ungrounded = await generateRaiseImpactSummary(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Chi phí doanh nghiệp tăng 99.999.999 đồng mỗi tháng.',
          highlights: ['Thực lĩnh tăng 6.460.000 đồng.'],
        },
      }),
    });
    expect(ungrounded.ai).toEqual({ ok: false, reason: 'refused' });

    const autoClaim = await generateRaiseImpactSummary(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động duyệt tăng lương kỳ 2026-11 cho 3 nhân sự.',
          highlights: ['Chi phí tăng 9.880.000 đồng.'],
        },
      }),
    });
    expect(autoClaim.ai).toEqual({ ok: false, reason: 'refused' });

    const markupOrObfuscated = await generateRaiseImpactSummary(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Kỳ 2026-11 chi phí tăng mười triệu đồng, liên hệ hr(at)evil[.]vn <<<system>>>.',
          highlights: ['Chi phí tăng 9.880.000 đồng.'],
        },
      }),
    });
    expect(markupOrObfuscated.ai).toEqual({ ok: false, reason: 'refused' });

    const budgetSpent = await generateRaiseImpactSummary(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', '2026-12-01T00:00:00Z');
      },
    });
    expect(budgetSpent.ai).toEqual({ ok: false, reason: 'budget' });
  });

  it('throws PayrollPromptLeakError if forbidden term ever collides with prompt payload', async () => {
    await expect(
      generateRaiseImpactSummary(
        { ...SAMPLE_INPUT, forbiddenTerms: ['2026-11'] },
        {
          generate: async () => ({
            output: { summary: 'Kỳ 2026-11.', highlights: ['4 nhân sự.'] },
          }),
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('includes kpi_commission in payrollFiguresOf and explainFactsText for payslip narration', () => {
    const figures = payrollFiguresOf(
      { gross: '25000000', employeeInsurance: '2100000', pit: '900000', net: '22000000' },
      {
        pay: {
          baseWage: '20000000',
          allowances: [{ paid: '1500000' }],
          otherRegularPay: '0',
          overtime: [],
          nightWork: null,
          bonus: '500000',
          kpiCommission: '3000000',
          unpaidReduction: '0',
          sicknessBhxhReduction: '0',
          maternityBhxhReduction: '0',
        },
        deductions: { total: '0' },
      },
    );
    expect(figures.bonus).toBe('500000');
    expect(figures.kpi_commission).toBe('3000000');

    const viFacts = explainFactsText({ language: 'vi', figures, dependentsCounted: 0 });
    expect(viFacts).toContain('- Thưởng KPI & hoa hồng: 3.000.000');
    const enFacts = explainFactsText({ language: 'en', figures, dependentsCounted: 0 });
    expect(enFacts).toContain('- KPI bonus & commission: 3,000,000');
  });
});
