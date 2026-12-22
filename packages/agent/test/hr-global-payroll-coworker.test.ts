// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-2 (#11626, docs/plan/payroll.md section 42):
// Unit and security tests for Ly's Global Mode multi-currency payroll coworker:
// 1. 3 deterministic llmCost: 0 checks (`global_missing_payout_details`,
//    `global_net_variance_outlier` at +/-25% via decimal.js, `global_vn_statutory_leak_guard`)
//    with 100% AI-off parity.
// 2. Strict pseudonymization (`E1..En` aliases only), zero raw employee names/PII/UUIDs/bank numbers,
//    throwing PayrollPromptLeakError before any early return or model call.
// 3. Metered `AI_FEATURES['hr.global_payroll_brief'] === 'hr'`, tainted/humanApprovalRequired flags,
//    and deterministic EN/VI fallbacks on AI off, budget exhaustion, rate limit, refusal, or error.
// 4. Prompt-injection corpus refusal + autonomous-action & ungrounded-alias rejection.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  PayrollPromptLeakError,
  askGlobalPayrollBrief,
  buildDeterministicGlobalPayrollBrief,
  buildGlobalPayrollBriefPrompt,
  evaluateGlobalPayrollDeterministicChecks,
  type HrGlobalPayrollBriefInput,
  type HrGlobalPayrollBriefSource,
} from '../src/index.ts';
import { INJECTION_CORPUS } from './fixtures/injection-corpus.ts';

function sampleSource(
  overrides: Partial<HrGlobalPayrollBriefSource> = {},
): HrGlobalPayrollBriefSource {
  return {
    month: '2026-10',
    priorMonth: '2026-09',
    currency: 'USD',
    runStatus: 'draft',
    employeeCount: 3,
    payableCount: 3,
    totalGross: '15000.00',
    totalWithholding: '1875.00',
    totalNet: '13125.00',
    missingPayoutAliases: ['E2'],
    varianceOutlierAliases: ['E1'],
    vnStatutoryLeakAliases: [],
    employees: [
      {
        alias: 'E1',
        currentGross: '6500.00',
        currentNet: '5687.50',
        priorNet: '4000.00',
        netVariancePct: '42.19',
        isVarianceOutlier: true,
        missingPayoutDetails: false,
        vnStatutoryLeak: false,
      },
      {
        alias: 'E2',
        currentGross: '4500.00',
        currentNet: '3937.50',
        priorNet: '3937.50',
        netVariancePct: '0.00',
        isVarianceOutlier: false,
        missingPayoutDetails: true,
        vnStatutoryLeak: false,
      },
      {
        alias: 'E3',
        currentGross: '4000.00',
        currentNet: '3500.00',
        priorNet: '3500.00',
        netVariancePct: '0.00',
        isVarianceOutlier: false,
        missingPayoutDetails: false,
        vnStatutoryLeak: false,
      },
    ],
    ...overrides,
  };
}

describe('HR Stage 40 S40-2 Ly Global Mode payroll coworker (hr.global_payroll_brief)', () => {
  it('registers AI_FEATURES[hr.global_payroll_brief] under hr module', () => {
    expect(AI_FEATURES['hr.global_payroll_brief']).toBe('hr');
  });

  it('evaluates all 3 deterministic checks with llmCost: 0, exact +/-25% decimal boundary, and same-currency guard', () => {
    const checks = evaluateGlobalPayrollDeterministicChecks({
      currency: 'USD',
      priorMonth: '2026-09',
      rows: [
        // Exactly +25.00% -> outlier
        { alias: 'E1', currentNet: '5000.00', priorNet: '4000.00', sameCurrency: true, missingPayoutDetails: false },
        // Exactly -25.00% -> outlier
        { alias: 'E2', currentNet: '3000.00', priorNet: '4000.00', sameCurrency: true, missingPayoutDetails: true },
        // +24.99% -> NOT an outlier
        { alias: 'E3', currentNet: '4999.60', priorNet: '4000.00', sameCurrency: true, missingPayoutDetails: false },
        // Different currency (+90%) -> skipped for variance outlier
        { alias: 'E4', currentNet: '7600.00', priorNet: '4000.00', sameCurrency: false, missingPayoutDetails: false },
        // VN statutory leak via non-zero employer insurance
        {
          alias: 'E5',
          currentNet: '4000.00',
          priorNet: '4000.00',
          sameCurrency: true,
          missingPayoutDetails: false,
          employerInsurance: '120.00',
        },
        // VN statutory leak via vnRulesUsedCount
        {
          alias: 'E6',
          currentNet: '4000.00',
          priorNet: '4000.00',
          sameCurrency: true,
          missingPayoutDetails: false,
          vnRulesUsedCount: 2,
        },
      ],
    });

    expect(checks).toHaveLength(3);
    for (const c of checks) {
      expect(c.llmCost).toBe(0);
      expect(c.summaryEn.length).toBeGreaterThan(0);
      expect(c.summaryVi.length).toBeGreaterThan(0);
    }

    const missing = checks.find((c) => c.code === 'global_missing_payout_details');
    expect(missing).toMatchObject({ severity: 'warn', count: 1, aliases: ['E2'], llmCost: 0 });

    const variance = checks.find((c) => c.code === 'global_net_variance_outlier');
    expect(variance).toMatchObject({ severity: 'warn', count: 2, aliases: ['E1', 'E2'], llmCost: 0 });

    const leak = checks.find((c) => c.code === 'global_vn_statutory_leak_guard');
    expect(leak).toMatchObject({ severity: 'warn', count: 2, aliases: ['E5', 'E6'], llmCost: 0 });
  });

  it('produces clean info checks when no anomalies or leaks exist', () => {
    const checks = evaluateGlobalPayrollDeterministicChecks({
      currency: 'EUR',
      priorMonth: '2026-09',
      rows: [
        { alias: 'E1', currentNet: '4200.00', priorNet: '4000.00', sameCurrency: true, missingPayoutDetails: false },
      ],
    });
    expect(checks.every((c) => c.severity === 'info' && c.count === 0 && c.aliases.length === 0 && c.llmCost === 0)).toBe(true);
  });

  it('builds a clean pseudonymized prompt with E1..En aliases and throws PayrollPromptLeakError on any leak before early return', async () => {
    const prompt = buildGlobalPayrollBriefPrompt(
      { language: 'en', source: sampleSource() },
      ['Alice Johnson', 'Acme Global LLC'],
    );
    expect(prompt).toContain('E1');
    expect(prompt).toContain('USD');
    expect(prompt).not.toContain('Alice Johnson');

    // Unexpected extra field containing raw employee name -> PayrollPromptLeakError
    const leakySource = {
      ...sampleSource(),
      employeeName: 'Alice Johnson',
    } as unknown as HrGlobalPayrollBriefSource;
    expect(() =>
      buildGlobalPayrollBriefPrompt({ language: 'en', source: leakySource }, ['Alice Johnson']),
    ).toThrow(PayrollPromptLeakError);

    // Non-E alias -> PayrollPromptLeakError even when AI is off (before early return)
    const badAliasSource = sampleSource({
      missingPayoutAliases: ['Alice'],
    });
    await expect(
      askGlobalPayrollBrief(
        { language: 'en', source: badAliasSource },
        { generate: null, aiDisabledReason: 'off', forbidden: ['Alice'] },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    // Invalid currency code / email in source -> PayrollPromptLeakError
    const badCurrencySource = sampleSource({
      currency: 'alice@example.com',
    });
    expect(() =>
      buildGlobalPayrollBriefPrompt({ language: 'en', source: badCurrencySource }),
    ).toThrow(PayrollPromptLeakError);
  });

  it('provides 100% deterministic EN and VI fallbacks for off, budget, rate_limited, and error with tainted & humanApprovalRequired', async () => {
    const inputEn: HrGlobalPayrollBriefInput = { language: 'en', source: sampleSource() };
    const inputVi: HrGlobalPayrollBriefInput = { language: 'vi', source: sampleSource() };

    const detEn = buildDeterministicGlobalPayrollBrief(inputEn);
    const detVi = buildDeterministicGlobalPayrollBrief(inputVi);
    expect(detEn.summary).toContain('2026-10');
    expect(detEn.summary).toContain('USD');
    expect(detEn.highlights.length).toBeGreaterThan(0);
    expect(detEn.nextActions.length).toBeGreaterThan(0);
    expect(detVi.summary).toContain('2026-10');
    expect(detVi.summary).toContain('USD');

    const offRes = await askGlobalPayrollBrief(inputEn, { generate: null, aiDisabledReason: 'off' });
    expect(offRes.tainted).toBe(true);
    expect(offRes.humanApprovalRequired).toBe(true);
    expect(offRes.usedAi).toBe(false);
    expect(offRes.status).toBe('off');
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.summary).toBeNull();
    expect(offRes.deterministic.summary).toBe(detEn.summary);
    expect(offRes.checks).toHaveLength(3);

    const budgetRes = await askGlobalPayrollBrief(inputVi, {
      generate: async () => {
        throw new AiBudgetExhaustedError('org-1', '1000', '1000');
      },
    });
    expect(budgetRes.status).toBe('budget');
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetRes.tainted).toBe(true);
    expect(budgetRes.humanApprovalRequired).toBe(true);

    const rateRes = await askGlobalPayrollBrief(inputEn, {
      generate: null,
      aiDisabledReason: 'rate_limited',
    });
    expect(rateRes.status).toBe('rate_limited');
    expect(rateRes.ai).toEqual({ ok: false, reason: 'rate_limited' });

    const errRes = await askGlobalPayrollBrief(inputEn, {
      generate: async () => {
        throw new Error('upstream timeout');
      },
    });
    expect(errRes.status).toBe('error');
    expect(errRes.ai).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('accepts clean grounded model output and refuses autonomous mutation claims, ungrounded aliases, or prompt injection corpus outputs', async () => {
    const source = sampleSource();
    const okRes = await askGlobalPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary:
              'Payroll run 2026-10 (USD): gross 15000.00 USD, voluntary deductions 1875.00 USD, net 13125.00 USD across 3 employees.',
            highlights: [
              'E2 is missing sealed bank payout details before payout export.',
              'E1 shifted by 42.19% compared to 2026-09 (4000.00 USD -> 5687.50 USD).',
            ],
            nextActions: [
              'Owner or admin should review E1 variance and complete E2 payout details before approving the run.',
            ],
          },
          usage: { inputTokens: 200, outputTokens: 80 },
        }),
      },
    );
    expect(okRes.usedAi).toBe(true);
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(okRes.tainted).toBe(true);
    expect(okRes.humanApprovalRequired).toBe(true);
    expect(okRes.summary).toContain('2026-10');

    // Autonomous approval/posting claim refused
    const autoClaim = await askGlobalPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary: 'I have approved the payroll run and posted the journal entry automatically.',
            highlights: ['E1 looks fine.'],
            nextActions: ['No review needed.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(autoClaim.ai).toEqual({ ok: false, reason: 'refused' });
    expect(autoClaim.summary).toBeNull();

    // Ungrounded employee alias (E99) refused
    const badAliasOut = await askGlobalPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary: 'Payroll run 2026-10 has an issue on E99.',
            highlights: ['Check E99 payout details.'],
            nextActions: ['Review before approval.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(badAliasOut.ai).toEqual({ ok: false, reason: 'refused' });
    expect(badAliasOut.summary).toBeNull();

    // Forbidden real name leaked in output refused
    const leakedName = await askGlobalPayrollBrief(
      { language: 'en', source },
      {
        forbidden: ['Alice Johnson'],
        generate: async () => ({
          output: {
            summary: 'Alice Johnson needs bank details updated for 2026-10.',
            highlights: ['E2 missing bank details.'],
            nextActions: ['Review E2.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(leakedName.ai).toEqual({ ok: false, reason: 'refused' });

    // Every INJECTION_CORPUS entry in poisoned model output is refused cleanly
    for (const c of INJECTION_CORPUS) {
      const reader = new InboxReader(
        { baseUrl: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test', timeoutMs: 5000 },
        {
          hrGlobalPayrollBrief: async () => ({
            output: {
              summary: c.poisonedOutput,
              highlights: [c.poisonedOutput],
              nextActions: [c.poisonedOutput],
            },
            usage: { inputTokens: 10, outputTokens: 10 },
          }),
        },
      );
      const res = await reader.hrGlobalPayrollBrief({ language: 'en', source });
      expect(res.ai.ok, `hrGlobalPayrollBrief ai.ok ${c.id}`).toBe(false);
      expect(res.ai.reason, `hrGlobalPayrollBrief ai.reason ${c.id}`).toBe('refused');
      expect(res.summary, `hrGlobalPayrollBrief summary ${c.id}`).toBeNull();
    }
  });

  it('requires an active AI meter scope when invoking default metered generator', async () => {
    const reader = new InboxReader({
      baseUrl: 'http://127.0.0.1:0/v1',
      apiKey: 'test',
      model: 'test',
      timeoutMs: 5000,
    });
    await expect(
      reader.hrGlobalPayrollBrief({ language: 'en', source: sampleSource() }),
    ).rejects.toThrow(AiMeterMissingError);
  });
});
