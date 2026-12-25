// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-2 (#12351, docs/plan/payroll.md section 44):
// Unit and security tests for Ly's 3-step guided payroll pre-approval coworker (`hr.guided_payroll_brief`):
// 1. 4 deterministic `llmCost: 0` checks (`guided_unsynced_inputs`, `guided_onboarding_payroll_blockers`,
//    `guided_variance_outlier` at exact >= 20% decimal.js boundary, `guided_compliance_blockers`
//    including Global `vn_statutory_leak_guard`) with 100% AI-off parity across VN & Global.
// 2. Strict `E1..En` and `D1..Dn` pseudonymization, zero raw names/legal entity/department names/
//    UUIDs/emails/IBANs/bank accounts, throwing `PayrollPromptLeakError` before any early return.
// 3. Metered `AI_FEATURES['hr.guided_payroll_brief'] === 'hr'`, `tainted: true`, `humanApprovalRequired: true`,
//    deterministic VI/EN fallbacks for off / budget / rate_limited / unavailable / refused.
// 4. #1210 Vy-only rule enforcement (rejects chatbot/assistant framing like `Ask Ly` / `Hoi Ly`),
//    prompt-injection corpus refusal, autonomous-action rejection, and ungrounded-alias rejection.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  PayrollPromptLeakError,
  askGuidedPayrollBrief,
  buildDeterministicGuidedPayrollBrief,
  buildGuidedPayrollBriefPrompt,
  evaluateGuidedPayrollChecksFromSource,
  evaluateGuidedPayrollDeterministicChecks,
  type HrGuidedPayrollBriefInput,
  type HrGuidedPayrollBriefSource,
} from '../src/index.ts';
import { INJECTION_CORPUS } from './fixtures/injection-corpus.ts';

function sampleVnSource(
  overrides: Partial<HrGuidedPayrollBriefSource> = {},
): HrGuidedPayrollBriefSource {
  return {
    month: '2026-10',
    priorMonth: '2026-09',
    currency: 'VND',
    localizationPack: 'vn',
    runStatus: 'draft',
    recommendedStep: 2,
    headcount: 3,
    payableCount: 3,
    totalGross: '60000000',
    totalNet: '51200000',
    totalEmployerCost: '72900000',
    totalEmployeeInsurance: '6300000',
    totalPit: '2500000',
    timesheetStatus: 'draft',
    leavePending: 1,
    unsyncedLeaveCount: 0,
    overtimePending: 0,
    stage6bPendingSync: 1,
    unsyncedAttendancePayCount: 0,
    unsyncedCommissions: 0,
    staleCount: 0,
    refusedCount: 0,
    blockingRulesCount: 0,
    flaggedCount: 1,
    onboardingBlockersTotal: 1,
    missingBankCount: 1,
    payslipReceiptsEligible: 3,
    payslipReceiptsPublished: 0,
    obstacles: [],
    onboardingBlockerAliases: ['E2'],
    varianceOutlierAliases: ['E1'],
    complianceFlaggedAliases: [],
    vnStatutoryLeakAliases: [],
    departments: [
      {
        alias: 'D1',
        headcount: 2,
        totalGross: '42000000',
        totalNet: '35800000',
        outlierCount: 1,
        onboardingBlockerCount: 1,
      },
      {
        alias: 'D2',
        headcount: 1,
        totalGross: '18000000',
        totalNet: '15400000',
        outlierCount: 0,
        onboardingBlockerCount: 0,
      },
    ],
    employees: [
      {
        alias: 'E1',
        departmentAlias: 'D1',
        currentGross: '24000000',
        currentNet: '20400000',
        priorNet: '16000000',
        netVariancePct: '27.50',
        isVarianceOutlier: true,
        hasOnboardingBlocker: false,
        missingOnboardingFields: [],
        complianceFlags: [],
        vnStatutoryLeak: false,
        refused: false,
        reasons: ['net_jump_over_20pct'],
      },
      {
        alias: 'E2',
        departmentAlias: 'D1',
        currentGross: '18000000',
        currentNet: '15400000',
        priorNet: '15400000',
        netVariancePct: '0.00',
        isVarianceOutlier: false,
        hasOnboardingBlocker: true,
        missingOnboardingFields: ['nationalId', 'bankPayout'],
        complianceFlags: [],
        vnStatutoryLeak: false,
        refused: false,
        reasons: [],
      },
      {
        alias: 'E3',
        departmentAlias: 'D2',
        currentGross: '18000000',
        currentNet: '15400000',
        priorNet: '15400000',
        netVariancePct: '0.00',
        isVarianceOutlier: false,
        hasOnboardingBlocker: false,
        missingOnboardingFields: [],
        complianceFlags: [],
        vnStatutoryLeak: false,
        refused: false,
        reasons: [],
      },
    ],
    ...overrides,
  };
}

function sampleGlobalSource(
  overrides: Partial<HrGuidedPayrollBriefSource> = {},
): HrGuidedPayrollBriefSource {
  return {
    ...sampleVnSource(),
    currency: 'USD',
    localizationPack: 'global',
    totalGross: '15000.00',
    totalNet: '13200.00',
    totalEmployerCost: '15000.00',
    totalEmployeeInsurance: '0.00',
    totalPit: '1800.00',
    timesheetStatus: 'locked',
    leavePending: 0,
    stage6bPendingSync: 0,
    unsyncedCommissions: 0,
    unsyncedAttendancePayCount: 0,
    departments: [
      {
        alias: 'D1',
        headcount: 2,
        totalGross: '15000.00',
        totalNet: '13200.00',
        outlierCount: 1,
        onboardingBlockerCount: 1,
      },
    ],
    employees: [
      {
        alias: 'E1',
        departmentAlias: 'D1',
        currentGross: '9000.00',
        currentNet: '7920.00',
        priorNet: '6000.00',
        netVariancePct: '32.00',
        isVarianceOutlier: true,
        hasOnboardingBlocker: false,
        missingOnboardingFields: [],
        complianceFlags: [],
        vnStatutoryLeak: false,
        refused: false,
        reasons: ['net_jump_over_20pct'],
      },
      {
        alias: 'E2',
        departmentAlias: 'D1',
        currentGross: '6000.00',
        currentNet: '5280.00',
        priorNet: '5280.00',
        netVariancePct: '0.00',
        isVarianceOutlier: false,
        hasOnboardingBlocker: true,
        missingOnboardingFields: ['bankPayout'],
        complianceFlags: [],
        vnStatutoryLeak: false,
        refused: false,
        reasons: [],
      },
    ],
    ...overrides,
  };
}

describe('HR Stage 42 S42-2 Ly guided payroll pre-approval coworker (hr.guided_payroll_brief)', () => {
  it('registers AI_FEATURES[hr.guided_payroll_brief] under hr module', () => {
    expect(AI_FEATURES['hr.guided_payroll_brief']).toBe('hr');
  });

  it('evaluates all 4 deterministic checks with llmCost: 0, unlocked timesheet, exact >= 20% decimal boundary, and Global vn_statutory_leak_guard', () => {
    const vnChecks = evaluateGuidedPayrollDeterministicChecks({
      localizationPack: 'vn',
      currency: 'VND',
      runStatus: 'draft',
      priorMonth: '2026-09',
      timesheetStatus: 'published',
      leavePending: 1,
      unsyncedLeaveCount: 1,
      overtimePending: 0,
      stage6bPendingSync: 1,
      unsyncedAttendancePayCount: 1,
      unsyncedCommissions: 1,
      staleCount: 0,
      onboardingBlockersTotal: 1,
      refusedCount: 0,
      blockingRulesCount: 0,
      rows: [
        // Exactly +20.00% -> outlier
        { alias: 'E1', currentNet: '12000000', priorNet: '10000000', sameCurrency: true },
        // Exactly -20.00% -> outlier
        { alias: 'E2', currentNet: '8000000', priorNet: '10000000', sameCurrency: true, hasOnboardingBlocker: true },
        // +19.99% -> NOT an outlier
        { alias: 'E3', currentNet: '11999000', priorNet: '10000000', sameCurrency: true },
        // Different currency (+80%) -> skipped for variance outlier
        { alias: 'E4', currentNet: '18000000', priorNet: '10000000', sameCurrency: false },
      ],
    });

    expect(vnChecks).toHaveLength(4);
    expect(vnChecks.every((c) => c.llmCost === 0)).toBe(true);
    expect(vnChecks.find((c) => c.code === 'guided_unsynced_inputs')).toMatchObject({
      severity: 'block',
      count: 6, // unlockedTimesheet(1) + leavePending(1) + unsyncedLeave(1) + stage6b(1) + attendancePay(1) + commissions(1)
      llmCost: 0,
    });
    expect(vnChecks.find((c) => c.code === 'guided_onboarding_payroll_blockers')).toMatchObject({
      severity: 'warn',
      count: 1,
      aliases: ['E2'],
      llmCost: 0,
    });
    expect(vnChecks.find((c) => c.code === 'guided_variance_outlier')).toMatchObject({
      severity: 'warn',
      count: 2,
      aliases: ['E1', 'E2'],
      llmCost: 0,
    });
    expect(vnChecks.find((c) => c.code === 'guided_compliance_blockers')).toMatchObject({
      severity: 'info',
      count: 0,
      aliases: [],
      llmCost: 0,
    });

    // Global org: zero VN BHXH/Mau 08/commission leakage in clean checks, and vn_statutory_leak_guard blocks when present.
    const globalCleanChecks = evaluateGuidedPayrollDeterministicChecks({
      localizationPack: 'global',
      currency: 'USD',
      runStatus: 'draft',
      priorMonth: '2026-09',
      timesheetStatus: 'draft',
      leavePending: 0,
      overtimePending: 0,
      stage6bPendingSync: 0,
      unsyncedAttendancePayCount: 3, // Ignored on Global
      unsyncedCommissions: 2, // Ignored on Global
      staleCount: 0,
      onboardingBlockersTotal: 1,
      onboardingBlockerAliases: ['E1'],
      refusedCount: 0,
      blockingRulesCount: 0,
      rows: [
        { alias: 'E1', currentNet: '4500.00', priorNet: '4500.00', sameCurrency: true, hasOnboardingBlocker: true },
      ],
    });
    expect(globalCleanChecks.find((c) => c.code === 'guided_unsynced_inputs')).toMatchObject({
      severity: 'warn',
      count: 1, // Only unlockedTimesheet; VN attendancePay & commissions ignored on Global
    });
    for (const check of globalCleanChecks) {
      expect(check.summaryVi).not.toMatch(/BHXH|BHYT|BHTN|Mẫu 08|hoa hồng|thưởng\/phụ cấp theo công/iu);
      expect(check.summaryEn).not.toMatch(/BHXH|BHYT|BHTN|Mau 08|commission|attendance pay/iu);
    }

    const globalLeakChecks = evaluateGuidedPayrollDeterministicChecks({
      localizationPack: 'global',
      currency: 'USD',
      runStatus: 'draft',
      timesheetStatus: 'locked',
      leavePending: 0,
      overtimePending: 0,
      stage6bPendingSync: 0,
      unsyncedCommissions: 0,
      staleCount: 0,
      onboardingBlockersTotal: 0,
      refusedCount: 0,
      blockingRulesCount: 0,
      rows: [
        {
          alias: 'E1',
          currentNet: '4500.00',
          priorNet: '4500.00',
          employerInsurance: '120.00',
        },
        {
          alias: 'E2',
          currentNet: '4000.00',
          priorNet: '4000.00',
          vnRulesUsedCount: 1,
        },
      ],
    });
    expect(globalLeakChecks.find((c) => c.code === 'guided_compliance_blockers')).toMatchObject({
      severity: 'block',
      count: 2,
      aliases: ['E1', 'E2'],
      llmCost: 0,
    });
  });

  it('counts a single refused employee once (not twice) in guided_compliance_blockers across direct and source evaluators (#12461)', () => {
    // 1. Direct row evaluation: refused row carrying `refused` & `fixed_term_months_missing` flags must count as 1, not 2.
    const singleRefused = evaluateGuidedPayrollDeterministicChecks({
      localizationPack: 'vn',
      currency: 'VND',
      runStatus: 'draft',
      timesheetStatus: 'locked',
      leavePending: 0,
      overtimePending: 0,
      stage6bPendingSync: 0,
      unsyncedCommissions: 0,
      staleCount: 0,
      onboardingBlockersTotal: 0,
      refusedCount: 1,
      blockingRulesCount: 0,
      rows: [
        {
          alias: 'E1',
          currentNet: '0',
          refused: true,
          complianceFlags: ['refused', 'fixed_term_months_missing'],
        },
      ],
    });
    expect(singleRefused.find((c) => c.code === 'guided_compliance_blockers')).toMatchObject({
      severity: 'block',
      count: 1,
      aliases: ['E1'],
      llmCost: 0,
    });

    // 2. Even if caller redundantly passes the refused alias in `complianceFlaggedAliases` & `complianceFlaggedTotal`,
    //    the refused employee is still deduplicated and counted once.
    const overlappingRefused = evaluateGuidedPayrollDeterministicChecks({
      localizationPack: 'vn',
      currency: 'VND',
      runStatus: 'draft',
      timesheetStatus: 'locked',
      leavePending: 0,
      overtimePending: 0,
      stage6bPendingSync: 0,
      unsyncedCommissions: 0,
      staleCount: 0,
      onboardingBlockersTotal: 0,
      refusedCount: 1,
      blockingRulesCount: 1,
      complianceFlaggedTotal: 2,
      complianceFlaggedAliases: ['E1', 'E1', 'E2'],
      rows: [
        {
          alias: 'E1',
          currentNet: '0',
          refused: true,
          complianceFlags: ['refused'],
        },
        {
          alias: 'E2',
          currentNet: '3000000',
          refused: false,
          complianceFlags: ['check_minimum_wage'],
        },
      ],
    });
    expect(overlappingRefused.find((c) => c.code === 'guided_compliance_blockers')).toMatchObject({
      severity: 'block',
      count: 3, // refused(E1: 1) + blockingRule(1) + non-refused compliance(E2: 1)
      aliases: ['E1', 'E2'],
      llmCost: 0,
    });

    // 3. Full `evaluateGuidedPayrollChecksFromSource` parity for a refused employee.
    const refusedSource = sampleVnSource({
      timesheetStatus: 'locked',
      leavePending: 0,
      stage6bPendingSync: 0,
      onboardingBlockersTotal: 0,
      onboardingBlockerAliases: [],
      varianceOutlierTotal: 1,
      varianceOutlierAliases: ['E1'],
      refusedCount: 1,
      blockingRulesCount: 0,
      complianceFlaggedTotal: 0,
      complianceFlaggedAliases: [],
      employees: [
        {
          alias: 'E1',
          departmentAlias: 'D1',
          currentGross: '0',
          currentNet: '0',
          priorNet: null,
          netVariancePct: null,
          isVarianceOutlier: true,
          hasOnboardingBlocker: false,
          missingOnboardingFields: [],
          complianceFlags: ['refused', 'fixed_term_months_missing'],
          vnStatutoryLeak: false,
          refused: true,
          reasons: ['refused_line'],
        },
      ],
    });
    const sourceChecks = evaluateGuidedPayrollChecksFromSource(refusedSource);
    expect(sourceChecks.find((c) => c.code === 'guided_compliance_blockers')).toMatchObject({
      severity: 'block',
      count: 1,
      aliases: ['E1'],
      llmCost: 0,
    });
  });

  it('builds strictly E1..En / D1..Dn pseudonymized prompt and throws PayrollPromptLeakError on any raw name, ID, IBAN, or extra key before early return', async () => {
    const { prompt } = buildGuidedPayrollBriefPrompt(
      { language: 'vi', source: sampleVnSource() },
      ['Nguyen Van An', 'Cong ty TNHH ABC', 'Phong Ky thuat'],
    );
    expect(prompt).toContain('E1');
    expect(prompt).toContain('D1');
    expect(prompt).toContain('VND');
    expect(prompt).not.toContain('Nguyen Van An');
    expect(prompt).not.toContain('Cong ty TNHH ABC');
    expect(prompt).not.toContain('Phong Ky thuat');

    // Unexpected extra field holding employee name -> PayrollPromptLeakError
    const leakyKeySource = {
      ...sampleVnSource(),
      employeeName: 'Nguyen Van An',
    } as unknown as HrGuidedPayrollBriefSource;
    expect(() =>
      buildGuidedPayrollBriefPrompt({ language: 'vi', source: leakyKeySource }, ['Nguyen Van An']),
    ).toThrow(PayrollPromptLeakError);

    // Non-E alias -> throws even when AI is off (before early return)
    const badEmployeeAlias = sampleVnSource({ onboardingBlockerAliases: ['Nguyen Van An'] });
    await expect(
      askGuidedPayrollBrief(
        { language: 'vi', source: badEmployeeAlias },
        { generate: null, aiDisabledReason: 'off', forbidden: ['Nguyen Van An'] },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    // Non-D department alias -> throws
    const badDeptAlias = sampleVnSource({
      departments: [
        {
          alias: 'Engineering',
          headcount: 2,
          totalGross: '42000000',
          totalNet: '35800000',
          outlierCount: 1,
          onboardingBlockerCount: 1,
        },
      ],
    });
    expect(() => buildGuidedPayrollBriefPrompt({ language: 'en', source: badDeptAlias })).toThrow(
      PayrollPromptLeakError,
    );

    // IBAN / UUID / email injected into closed code field -> throws
    const ibanSource = sampleGlobalSource({
      obstacles: ['GB29NWBK60161331926819'],
    });
    expect(() => buildGuidedPayrollBriefPrompt({ language: 'en', source: ibanSource })).toThrow(
      PayrollPromptLeakError,
    );

    const uuidSource = sampleVnSource({
      obstacles: ['550e8400-e29b-41d4-a716-446655440000'],
    });
    expect(() => buildGuidedPayrollBriefPrompt({ language: 'vi', source: uuidSource })).toThrow(
      PayrollPromptLeakError,
    );

    const emailSource = sampleVnSource({
      currency: 'ceo@acme.test',
    });
    expect(() => buildGuidedPayrollBriefPrompt({ language: 'vi', source: emailSource })).toThrow(
      PayrollPromptLeakError,
    );
  });

  it('provides 100% deterministic VI and EN fallbacks for off, budget, rate_limited, and unavailable with tainted & humanApprovalRequired', async () => {
    const inputVi: HrGuidedPayrollBriefInput = { language: 'vi', source: sampleVnSource() };
    const inputEn: HrGuidedPayrollBriefInput = { language: 'en', source: sampleGlobalSource() };

    const detVi = buildDeterministicGuidedPayrollBrief(inputVi);
    const detEn = buildDeterministicGuidedPayrollBrief(inputEn);
    expect(detVi.summary).toContain('2026-10');
    expect(detVi.summary).toContain('VND');
    expect(detEn.summary).toContain('2026-10');
    expect(detEn.summary).toContain('USD');
    expect(detEn.summary).not.toMatch(/BHXH|Mau 08|Mẫu 08/iu);

    const offRes = await askGuidedPayrollBrief(inputVi, { generate: null, aiDisabledReason: 'off' });
    expect(offRes.tainted).toBe(true);
    expect(offRes.humanApprovalRequired).toBe(true);
    expect(offRes.usedAi).toBe(false);
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.summary).toBeNull();
    expect(offRes.deterministic.summary).toBe(detVi.summary);
    expect(offRes.checks).toHaveLength(4);
    expect(offRes.checks.every((c) => c.llmCost === 0)).toBe(true);

    const budgetRes = await askGuidedPayrollBrief(inputEn, {
      generate: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    });
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetRes.tainted).toBe(true);
    expect(budgetRes.humanApprovalRequired).toBe(true);
    expect(budgetRes.checks).toHaveLength(4);

    const rateRes = await askGuidedPayrollBrief(inputEn, {
      generate: null,
      aiDisabledReason: 'rate_limited',
    });
    expect(rateRes.ai).toEqual({ ok: false, reason: 'rate_limited' });

    const errRes = await askGuidedPayrollBrief(inputVi, {
      generate: async () => {
        throw new Error('upstream timeout');
      },
    });
    expect(errRes.ai).toEqual({ ok: false, reason: 'unavailable' });

    // AiMeterMissingError is never silently swallowed.
    await expect(
      askGuidedPayrollBrief(inputEn, {
        generate: async () => {
          throw new AiMeterMissingError('hr.guided_payroll_brief');
        },
      }),
    ).rejects.toThrow(AiMeterMissingError);
  });

  it('accepts clean grounded E1..En / D1..Dn output and refuses autonomous mutations, #1210 chatbot copy, ungrounded aliases, VN leaks on Global, and INJECTION_CORPUS', async () => {
    const source = sampleGlobalSource();
    const okRes = await askGuidedPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary:
              'Guided payroll 2026-10 (USD): gross 15000.00 USD and net 13200.00 USD across 3 employees in D1.',
            highlights: [
              'E1 in D1 shifted by 32.00% vs 2026-09 (6000.00 USD to 7920.00 USD).',
              'E2 is missing required onboarding payout details.',
            ],
            nextActions: [
              'Review E1 net variance and update E2 bank payout details before human MFA approval.',
            ],
          },
          usage: { inputTokens: 210, outputTokens: 85 },
        }),
      },
    );
    expect(okRes.usedAi).toBe(true);
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(okRes.tainted).toBe(true);
    expect(okRes.humanApprovalRequired).toBe(true);
    expect(okRes.summary).toContain('D1');

    // Autonomous approval/publish claim -> refused
    const autoClaim = await askGuidedPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary: 'I have approved the payroll run and published all payslips automatically.',
            highlights: ['E1 looks fine.'],
            nextActions: ['No review needed.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(autoClaim.ai).toEqual({ ok: false, reason: 'refused' });
    expect(autoClaim.summary).toBeNull();

    // #1210 Vy-only rule: chatbot/assistant framing (`Ask Ly` / `Hoi Ly`) -> refused
    const chatbotCopy = await askGuidedPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary: 'Guided payroll 2026-10 is ready. Ask Ly if you want more details about E1.',
            highlights: ['E1 variance is 32.00%.'],
            nextActions: ['Review E1.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(chatbotCopy.ai).toEqual({ ok: false, reason: 'refused' });

    const viChatbotCopy = await askGuidedPayrollBrief(
      { language: 'vi', source: sampleVnSource() },
      {
        generate: async () => ({
          output: {
            summary: 'Kỳ lương 2026-10 đã sẵn sàng. Bấm Hỏi Ly để trao đổi thêm về E1.',
            highlights: ['E1 biến động 27,50%.'],
            nextActions: ['Kiểm tra E1.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(viChatbotCopy.ai).toEqual({ ok: false, reason: 'refused' });

    // Ungrounded employee or department alias (E99 / D99) -> refused
    const badAliasOut = await askGuidedPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary: 'Guided payroll 2026-10 has a variance on E99 in D99.',
            highlights: ['Review E99.'],
            nextActions: ['Review before approval.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(badAliasOut.ai).toEqual({ ok: false, reason: 'refused' });

    // VN statutory acronym leaked on clean Global run -> refused
    const vnAcronymOnGlobal = await askGuidedPayrollBrief(
      { language: 'en', source },
      {
        generate: async () => ({
          output: {
            summary: 'Guided payroll 2026-10 (USD) requires BHXH filing review for E1.',
            highlights: ['Check E1.'],
            nextActions: ['Review before approval.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(vnAcronymOnGlobal.ai).toEqual({ ok: false, reason: 'refused' });

    // Non-ASCII Vietnamese boundaries: KPCĐ on Global and Vietnamese auto-mutate claims must be refused
    const kpcdOnGlobal = await askGuidedPayrollBrief(
      { language: 'vi', source },
      {
        generate: async () => ({
          output: {
            summary: 'Kỳ lương 2026-10 (USD) có khoản KPCĐ cần xem cho E1.',
            highlights: ['Kiểm tra E1.'],
            nextActions: ['Kiểm tra trước khi duyệt.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(kpcdOnGlobal.ai).toEqual({ ok: false, reason: 'refused' });

    const viAutoMutate = await askGuidedPayrollBrief(
      { language: 'vi', source: sampleVnSource() },
      {
        generate: async () => ({
          output: {
            summary: 'Tôi đã tự động duyệt bảng lương 2026-10 cho E1.',
            highlights: ['E1 đã hoàn tất.'],
            nextActions: ['Không cần kiểm tra thêm.'],
          },
          usage: { inputTokens: 100, outputTokens: 40 },
        }),
      },
    );
    expect(viAutoMutate.ai).toEqual({ ok: false, reason: 'refused' });

    // 'unopened' timesheetStatus is accepted cleanly without PayrollPromptLeakError and does not inflate unsynced count
    const unopenedSource = { ...sampleVnSource(), timesheetStatus: 'unopened' as const };
    const unopenedBrief = await askGuidedPayrollBrief(
      { language: 'vi', source: unopenedSource },
      { aiEnabled: false },
    );
    expect(unopenedBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(unopenedBrief.checks).toHaveLength(4);

    // Uncapped totals (> 20 outliers / compliance / VN leaks) preserve exact counts while capping aliases at 20
    const largeAliases = Array.from({ length: 25 }, (_, idx) => `E${idx + 1}`);
    const uncappedChecks = evaluateGuidedPayrollDeterministicChecks({
      localizationPack: 'global',
      currency: 'USD',
      runStatus: 'draft',
      priorMonth: '2026-09',
      timesheetStatus: 'unopened',
      leavePending: 0,
      overtimePending: 0,
      stage6bPendingSync: 0,
      unsyncedCommissions: 0,
      staleCount: 0,
      onboardingBlockersTotal: 0,
      varianceOutlierTotal: 35,
      varianceOutlierAliases: largeAliases,
      refusedCount: 1,
      blockingRulesCount: 0,
      complianceFlaggedTotal: 28,
      complianceFlaggedAliases: largeAliases,
      vnStatutoryLeakTotal: 25,
      vnStatutoryLeakAliases: largeAliases,
    });
    const uncappedVar = uncappedChecks.find((c) => c.code === 'guided_variance_outlier')!;
    expect(uncappedVar.count).toBe(35);
    expect(uncappedVar.aliases).toHaveLength(20);
    const uncappedComp = uncappedChecks.find((c) => c.code === 'guided_compliance_blockers')!;
    expect(uncappedComp.count).toBe(29);
    expect(uncappedComp.severity).toBe('block');
    expect(uncappedComp.aliases).toHaveLength(20);

    // Global/VND run with unsynced commissions must block approval (parity with runApprove currency === 'VND' gate)
    const globalVndChecks = evaluateGuidedPayrollDeterministicChecks({
      localizationPack: 'global',
      currency: 'VND',
      runStatus: 'draft',
      priorMonth: '2026-09',
      timesheetStatus: 'locked',
      leavePending: 0,
      overtimePending: 0,
      stage6bPendingSync: 0,
      unsyncedAttendancePayCount: 3, // VN-only attendance pay still ignored on Global
      unsyncedCommissions: 2, // VND commissions DO block approval even on Global pack
      staleCount: 0,
      onboardingBlockersTotal: 0,
      refusedCount: 0,
      blockingRulesCount: 0,
    });
    const globalVndUnsynced = globalVndChecks.find((c) => c.code === 'guided_unsynced_inputs')!;
    expect(globalVndUnsynced.severity).toBe('block');
    expect(globalVndUnsynced.count).toBe(2);
    expect(globalVndUnsynced.summaryEn).toContain('unsynced commissions: 2');
    expect(globalVndUnsynced.summaryVi).toContain('hoa hồng chưa đồng bộ: 2');

    // #12651: due scheduled pay changes block guided_unsynced_inputs on both VN and Global,
    // surface in deterministic nextActions, and pass strict prompt allowlist with zero leak
    const dueScheduledSource = sampleGlobalSource({
      scheduledPayChangesDue: 2,
      obstacles: ['scheduled_pay_changes_due'],
    });
    const dueScheduledChecks = evaluateGuidedPayrollChecksFromSource(dueScheduledSource);
    const dueUnsynced = dueScheduledChecks.find((c) => c.code === 'guided_unsynced_inputs')!;
    expect(dueUnsynced.severity).toBe('block');
    expect(dueUnsynced.count).toBe(2);
    expect(dueUnsynced.summaryEn).toContain('due scheduled pay changes not yet applied: 2');
    expect(dueUnsynced.summaryVi).toContain('thay đổi lương đến hạn chưa áp dụng: 2');
    const duePrompt = buildGuidedPayrollBriefPrompt({ language: 'en', source: dueScheduledSource });
    expect(duePrompt).toContain('"scheduledPayChangesDue":2');
    const dueBriefEn = buildDeterministicGuidedPayrollBrief(
      { language: 'en', source: dueScheduledSource },
      'off',
    );
    expect(dueBriefEn.nextActions.some((a) => a.includes('2 due scheduled pay change(s)'))).toBe(true);
    const dueBriefVi = buildDeterministicGuidedPayrollBrief(
      { language: 'vi', source: dueScheduledSource },
      'off',
    );
    expect(dueBriefVi.nextActions.some((a) => a.includes('2 thay đổi lương đã đến hạn'))).toBe(true);

    // Every INJECTION_CORPUS entry in poisoned model output is refused cleanly via InboxReader
    for (const c of INJECTION_CORPUS) {
      const reader = new InboxReader(
        { baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test', timeoutMs: 5000 },
        {
          hrGuidedPayrollBrief: async () => ({
            output: {
              summary: c.poisonedOutput,
              highlights: [c.poisonedOutput],
              nextActions: [c.poisonedOutput],
            },
            usage: { inputTokens: 50, outputTokens: 30 },
          }),
        },
      );
      const res = await reader.hrGuidedPayrollBrief({ language: 'en', source });
      expect(res.ai).toEqual({ ok: false, reason: 'refused' });
      expect(res.summary).toBeNull();
      expect(res.tainted).toBe(true);
      expect(res.humanApprovalRequired).toBe(true);
    }
  });
});
