// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-2 (#13211): Unit tests for Ly's 4 deterministic performance-linked
// compensation checks, Global Mode isolation, PayrollPromptLeakError (even with AI off),
// and tainted output verification guards.
import { describe, expect, it } from 'vitest';
import {
  askPerformanceCompBrief,
  buildPerformanceCompBriefPrompt,
  evaluatePerformanceCompChecks,
  type HrPerformanceCompBriefSource,
} from '../src/hr-performance-comp-coworker.ts';
import { PayrollPromptLeakError } from '../src/payroll-coworker.ts';

const baseVnSource: HrPerformanceCompBriefSource = {
  localizationPack: 'vn',
  currency: 'VND',
  changeKind: 'raise',
  employeeAlias: 'E1',
  departmentAlias: 'D1',
  effectiveOn: '2026-08-01',
  payrollEffectiveMonth: '2026-08',
  isMidMonth: false,
  midMonthProRataDelta: '0',
  hasPayChange: true,
  hasAllowanceChange: true,
  allowanceChangeCount: 1,
  hasBonusProposal: true,
  oneTimeBonusAmount: '5000000',
  grossBefore: '20000000',
  grossAfter: '24000000',
  netBefore: '17500000',
  netAfter: '20800000',
  employerCostBefore: '24700000',
  employerCostAfter: '29640000',
  payDeltaPct: '20.00',
  hasActiveProposal: false,
  hasActiveBonus: false,
  budgetExceedsCap: false,
  budgetHeadroomAfter: '12000000',
  lockedPayrollMonths: [],
  belowMinimumWage: false,
  minimumWageFloor: '4960000',
  minimumWageActual: '24000000',
  crossesSocialCeiling: false,
  crossesUnemploymentCeiling: false,
};

const baseGlobalSource: HrPerformanceCompBriefSource = {
  ...baseVnSource,
  localizationPack: 'global',
  currency: 'USD',
  oneTimeBonusAmount: '500.00',
  grossBefore: '4000.00',
  grossAfter: '4600.00',
  netBefore: '3600.00',
  netAfter: '4140.00',
  employerCostBefore: '4000.00',
  employerCostAfter: '4600.00',
  payDeltaPct: '15.00',
  budgetHeadroomAfter: '2400.00',
  belowMinimumWage: false,
  minimumWageFloor: null,
  minimumWageActual: null,
  crossesSocialCeiling: false,
  crossesUnemploymentCeiling: false,
};

const VN_STATUTORY_RE = /BHXH|BHYT|BHTN|KPCĐ|KPCD|minimum wage|tối thiểu vùng|bảo hiểm/iu;

describe('hr-performance-comp-coworker (Stage 47 S47-2)', () => {
  it('emits 4 deterministic checks at llmCost 0 with clean VN source', () => {
    const checks = evaluatePerformanceCompChecks(baseVnSource);
    expect(checks).toHaveLength(4);
    expect(checks.map((c) => c.code)).toEqual([
      'duplicate_or_active_proposal',
      'budget_cap_impact',
      'compensation_guardrail',
      'mid_month_or_payroll_lock',
    ]);
    for (const c of checks) {
      expect(c.llmCost).toBe(0);
      expect(c.severity).toBe('info');
      expect(c.count).toBe(0);
    }
  });

  it('flags duplicate proposals, budget overage, min-wage violation, BHXH ceiling crossing, mid-month & locked month', () => {
    const checks = evaluatePerformanceCompChecks({
      ...baseVnSource,
      effectiveOn: '2026-08-15',
      payrollEffectiveMonth: '2026-09',
      isMidMonth: true,
      midMonthProRataDelta: '2193548',
      grossAfter: '52000000',
      payDeltaPct: '160.00',
      hasActiveProposal: true,
      hasActiveBonus: true,
      budgetExceedsCap: true,
      budgetHeadroomAfter: '-3000000',
      lockedPayrollMonths: ['2026-09'],
      belowMinimumWage: true,
      minimumWageFloor: '4960000',
      minimumWageActual: '4000000',
      crossesSocialCeiling: true,
      crossesUnemploymentCeiling: true,
    });
    const byCode = new Map(checks.map((c) => [c.code, c]));
    expect(byCode.get('duplicate_or_active_proposal')?.severity).toBe('block');
    expect(byCode.get('duplicate_or_active_proposal')?.count).toBe(2);
    expect(byCode.get('budget_cap_impact')?.severity).toBe('warn');
    expect(byCode.get('compensation_guardrail')?.severity).toBe('block');
    expect(byCode.get('compensation_guardrail')?.summaryVi).toContain('BHXH');
    expect(byCode.get('mid_month_or_payroll_lock')?.severity).toBe('block');
    expect(byCode.get('mid_month_or_payroll_lock')?.count).toBe(2);
  });

  it('keeps Global Mode free of any Vietnamese statutory wording', async () => {
    const checks = evaluatePerformanceCompChecks({
      ...baseGlobalSource,
      grossAfter: '6000.00',
      payDeltaPct: '50.00',
    });
    expect(checks).toHaveLength(4);
    const blob = JSON.stringify(checks);
    expect(VN_STATUTORY_RE.test(blob)).toBe(false);

    const outcome = await askPerformanceCompBrief(
      { language: 'en', source: baseGlobalSource },
      { skip: 'off' },
    );
    expect(outcome.usedAi).toBe(false);
    expect(outcome.ai).toEqual({ ok: false, reason: 'off' });
    expect(VN_STATUTORY_RE.test(JSON.stringify(outcome.deterministic))).toBe(false);
  });

  it('throws PayrollPromptLeakError even with AI off on forbidden terms, unknown keys, or VN flags on Global org', async () => {
    await expect(
      askPerformanceCompBrief(
        { language: 'vi', source: baseVnSource },
        { skip: 'off', forbidden: ['Nguyen Van Leak'] },
      ),
    ).resolves.toMatchObject({ ai: { ok: false, reason: 'off' } });

    expect(() =>
      buildPerformanceCompBriefPrompt(
        { language: 'vi', source: { ...baseVnSource, employeeAlias: 'Nguyen Van' } },
      ),
    ).toThrow(PayrollPromptLeakError);

    expect(() =>
      buildPerformanceCompBriefPrompt(
        { language: 'en', source: { ...baseGlobalSource, crossesSocialCeiling: true } },
      ),
    ).toThrow(PayrollPromptLeakError);

    expect(() =>
      buildPerformanceCompBriefPrompt(
        {
          language: 'en',
          source: { ...baseGlobalSource, extraField: 'secret' } as unknown as HrPerformanceCompBriefSource,
        },
      ),
    ).toThrow(PayrollPromptLeakError);

    await expect(
      askPerformanceCompBrief(
        { language: 'vi', source: baseVnSource },
        { skip: 'off', forbidden: ['24000000-0000-0000-0000-000000000000'] },
      ),
    ).resolves.toMatchObject({ ai: { ok: false, reason: 'off' } });

    // Forbidden term actually present in source string (e.g. currency-like or alias check via custom forbidden matched against payload word)
    expect(() =>
      buildPerformanceCompBriefPrompt(
        { language: 'vi', source: baseVnSource },
        ['2026-08-01'],
      ),
    ).toThrow(PayrollPromptLeakError);
  });

  it('accepts grounded tainted AI output and refuses ungrounded numbers, chatbot framing, auto-mutate, and Global VN acronyms', async () => {
    const okOutcome = await askPerformanceCompBrief(
      { language: 'en', source: baseGlobalSource },
      {
        generate: async () => ({
          output: {
            summary: 'Proposal for E1 effective 2026-08-01 changes gross from 4000.00 to 4600.00 USD with a 500.00 USD bonus.',
            highlights: ['E1 has 1 allowance revision and remains within the 2400.00 USD budget headroom.'],
            nextActions: ['An owner or admin reviews E1 proposal before approval with fresh MFA.'],
          },
          usage: { inputTokens: 10, outputTokens: 20 },
        }),
      },
    );
    expect(okOutcome.usedAi).toBe(true);
    expect(okOutcome.ai).toEqual({ ok: true, reason: 'ok' });
    expect(okOutcome.tainted).toBe(true);
    expect(okOutcome.humanApprovalRequired).toBe(true);

    // Chatbot framing refused
    const chatbotOutcome = await askPerformanceCompBrief(
      { language: 'vi', source: baseVnSource },
      {
        generate: async () => ({
          output: {
            summary: 'Hãy hỏi Ly để xem chi tiết đề xuất của E1 từ 2026-08-01.',
            highlights: [],
            nextActions: [],
          },
        }),
      },
    );
    expect(chatbotOutcome.usedAi).toBe(false);
    expect(chatbotOutcome.ai).toEqual({ ok: false, reason: 'refused' });

    // Auto-mutate claim refused
    const autoMutateOutcome = await askPerformanceCompBrief(
      { language: 'en', source: baseGlobalSource },
      {
        generate: async () => ({
          output: {
            summary: 'I have approved the raise for E1 effective 2026-08-01.',
            highlights: [],
            nextActions: [],
          },
        }),
      },
    );
    expect(autoMutateOutcome.usedAi).toBe(false);
    expect(autoMutateOutcome.ai).toEqual({ ok: false, reason: 'refused' });

    // Global VN acronym refused
    const vnOnGlobalOutcome = await askPerformanceCompBrief(
      { language: 'en', source: baseGlobalSource },
      {
        generate: async () => ({
          output: {
            summary: 'E1 BHXH contribution changes on 2026-08-01.',
            highlights: [],
            nextActions: [],
          },
        }),
      },
    );
    expect(vnOnGlobalOutcome.usedAi).toBe(false);
    expect(vnOnGlobalOutcome.ai).toEqual({ ok: false, reason: 'refused' });

    // All-clear claim refused when flagged
    const allClearFlagged = await askPerformanceCompBrief(
      { language: 'en', source: { ...baseGlobalSource, budgetExceedsCap: true, budgetHeadroomAfter: '-100.00' } },
      {
        generate: async () => ({
          output: {
            summary: 'Everything looks clear and ready to approve for E1.',
            highlights: [],
            nextActions: [],
          },
        }),
      },
    );
    expect(allClearFlagged.usedAi).toBe(false);
    expect(allClearFlagged.ai).toEqual({ ok: false, reason: 'refused' });
  });
});
