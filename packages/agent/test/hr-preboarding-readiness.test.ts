// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 17C Ly pre-boarding readiness assistant (`hr.preboarding_readiness`, #7796).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicPreboardingReadiness,
  evaluateOnboardingLyChecks,
  findForbiddenLeaks,
  metered,
  runPreboardingReadiness,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrOnboardingEmployeeReadinessFact,
  type HrPreboardingReadinessInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrPreboardingReadinessInput = {
  language: 'vi',
  todayVn: '2026-12-09',
  counts: {
    totalInvites: 3,
    totalMatchingInvites: 3,
    truncated: false,
    pendingCount: 1,
    readyToApproveCount: 1,
    submittedIncompleteCount: 1,
    approvedCount: 0,
    expiredCount: 0,
    rejectedOrRevokedCount: 0,
    missingCccdCount: 1,
    missingTaxIdCount: 2,
    missingBankCount: 1,
    missingInsuranceCount: 2,
    missingConsentCount: 1,
    expiresSoonCount: 1,
  },
  invites: [
    {
      alias: 'C1',
      status: 'submitted',
      expectedStartDate: '2026-12-12',
      daysUntilStart: 3,
      missingCccd: false,
      missingTaxId: false,
      missingBank: false,
      missingInsurance: false,
      missingConsent: false,
      ocrPending: false,
      expiresSoon: false,
      readyToApprove: true,
      dependentsCount: 1,
    },
    {
      alias: 'C2',
      status: 'submitted',
      expectedStartDate: '2026-12-15',
      daysUntilStart: 6,
      missingCccd: true,
      missingTaxId: true,
      missingBank: false,
      missingInsurance: true,
      missingConsent: false,
      ocrPending: true,
      expiresSoon: false,
      readyToApprove: false,
      dependentsCount: 0,
    },
    {
      alias: 'C3',
      status: 'pending',
      expectedStartDate: '2026-12-11',
      daysUntilStart: 2,
      missingCccd: false,
      missingTaxId: true,
      missingBank: true,
      missingInsurance: true,
      missingConsent: true,
      ocrPending: true,
      expiresSoon: true,
      readyToApprove: false,
      dependentsCount: 0,
    },
  ],
};

describe('HR Stage 17C Ly pre-boarding readiness (hr.preboarding_readiness, #7796)', () => {
  it('registers hr.preboarding_readiness under hr meter and builds deterministic briefs in vi and en', () => {
    expect(AI_FEATURES['hr.preboarding_readiness']).toBe('hr');

    const viBrief = buildDeterministicPreboardingReadiness(SAMPLE_INPUT);
    expect(viBrief.usedAi).toBe(false);
    expect(viBrief.readyToApproveCount).toBe(1);
    expect(viBrief.summary).toContain('3 lời mời tiếp nhận');
    expect(viBrief.summary).toContain('1 sẵn sàng HR duyệt');
    expect(viBrief.highlights.some((h) => h.includes('C1'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('C2'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('C3'))).toBe(true);
    expect(viBrief.nextActions.length).toBeGreaterThan(0);

    const enBrief = buildDeterministicPreboardingReadiness({ ...SAMPLE_INPUT, language: 'en' });
    expect(enBrief.usedAi).toBe(false);
    expect(enBrief.readyToApproveCount).toBe(1);
    expect(enBrief.summary).toContain('3 pre-boarding invite(s)');
    expect(enBrief.summary).toContain('1 ready for HR approval');
    expect(enBrief.highlights.some((h) => h.includes('C1'))).toBe(true);
    expect(enBrief.nextActions.length).toBeGreaterThan(0);
  });

  it('rejects real names, emails, phones, CCCD/MST/bank numbers, VND amounts, E/P aliases, and auto-approve claims in LLM output', async () => {
    const ok = await runPreboardingReadiness(SAMPLE_INPUT, {
      forbidden: [
        'Nguyễn Thị Tiếp Nhận',
        'tiepnhan@example.invalid',
        '0901234567',
        '079092000001',
        '8234567890',
        '0071001234567',
      ],
      generate: async () => ({
        output: {
          summary:
            'Tính đến 2026-12-09 có 3 lời mời tiếp nhận: 1 hồ sơ sẵn sàng duyệt, 1 hồ sơ thiếu CCCD/MST và 1 liên kết sắp hết hạn.',
          highlights: [
            'C1 đã đủ thông tin chính và dự kiến nhận việc ngày 2026-12-12.',
            'C2 đã gửi nhưng còn thiếu CCCD/hộ chiếu và MST.',
            'C3 đang chờ ứng viên gửi và sắp hết hạn trong 48 giờ.',
          ],
          nextActions: ['HR kiểm tra thông tin nhạy cảm và bấm duyệt C1 trong giao diện.'],
        },
        usage: { inputTokens: 90, outputTokens: 45 },
      }),
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.usedAi).toBe(true);
    expect(ok.highlights).toHaveLength(3);
    expect(ok.nextActions).toHaveLength(1);

    const nameLeak = await runPreboardingReadiness(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Thị Tiếp Nhận'],
      generate: async () => ({
        output: {
          summary: 'Ứng viên Nguyễn Thị Tiếp Nhận đã sẵn sàng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(nameLeak.ai).toEqual({ ok: false, reason: 'refused' });
    expect(nameLeak.usedAi).toBe(false);

    const emailLeak = await runPreboardingReadiness(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Liên hệ C2 qua mail leak@evil.example để bổ sung.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(emailLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const moneyLeak = await runPreboardingReadiness(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'C1 có mức lương 15000000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(moneyLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const wrongAliasLeak = await runPreboardingReadiness(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Nhân sự E1 đã sẵn sàng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(wrongAliasLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const autoApproveLeak = await runPreboardingReadiness(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động duyệt và tạo nhân viên cho C1.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoApproveLeak.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('throws PayrollPromptLeakError before model call if raw name, email, phone, CCCD, MST, bank account, or birthdate enters the prompt', async () => {
    let called = false;
    const guardProbe = async () => {
      called = true;
      return { output: { summary: 'C1 ok', highlights: [], nextActions: [] } };
    };

    expect(findForbiddenLeaks('Hồ sơ Nguyễn Thị Tiếp Nhận 079092000001', ['Nguyễn Thị Tiếp Nhận'])).toEqual([
      'Nguyễn Thị Tiếp Nhận',
    ]);

    for (const badAlias of [
      'Nguyễn Thị Tiếp Nhận',
      'tiepnhan@example.invalid',
      '0901234567',
      '079092000001',
      '8234567890',
      '0071001234567',
    ]) {
      await expect(
        runPreboardingReadiness(
          {
            ...SAMPLE_INPUT,
            invites: [{ ...SAMPLE_INPUT.invites[0]!, alias: badAlias }],
          },
          {
            forbidden: [badAlias],
            generate: guardProbe,
          },
        ),
      ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    }

    // Unexpected raw PII string property spread onto an invite item must fail closed too.
    await expect(
      runPreboardingReadiness(
        {
          ...SAMPLE_INPUT,
          invites: [
            {
              ...SAMPLE_INPUT.invites[0]!,
              displayName: 'Nguyễn Thị Tiếp Nhận',
            } as unknown as HrPreboardingReadinessInput['invites'][number],
          ],
        },
        { generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    expect(called).toBe(false);
  });

  it('meters AI calls under hr.preboarding_readiness and degrades cleanly on aiEnabled: false or budget exhaustion', async () => {
    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };

    const meteredOut = await withAiScope({ orgId: 'org-1', meter }, () =>
      runPreboardingReadiness(SAMPLE_INPUT, {
        forbidden: ['Nguyễn Thị Tiếp Nhận', '079092000001', '8234567890', '0071001234567'],
        generate: async ({ system, prompt }) =>
          metered('hr.preboarding_readiness', async () => {
            expect(system).toContain('C1..Cn');
            expect(prompt).toContain('C1 | status=submitted');
            expect(prompt).not.toContain('Nguyễn Thị Tiếp Nhận');
            expect(prompt).not.toContain('079092000001');
            expect(prompt).not.toContain('8234567890');
            expect(prompt).not.toContain('0071001234567');
            return {
              output: {
                summary: 'Tính đến 2026-12-09 có 3 lời mời tiếp nhận: C1 sẵn sàng duyệt, C2 thiếu CCCD và C3 sắp hết hạn.',
                highlights: ['C1 sẵn sàng cho HR duyệt.'],
                nextActions: ['HR mở xem thông tin C1 và duyệt.'],
              },
              usage: { inputTokens: 70, outputTokens: 30 },
            };
          }),
      }),
    );
    expect(meteredOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(meteredOut.usedAi).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ feature: 'hr.preboarding_readiness', module: 'hr' });

    const aiOffOut = await runPreboardingReadiness(SAMPLE_INPUT, {
      aiEnabled: false,
      generate: async () => {
        throw new Error('should not call model when aiEnabled is false');
      },
    });
    expect(aiOffOut.ai).toEqual({ ok: false, reason: 'off' });
    expect(aiOffOut.usedAi).toBe(false);
    expect(aiOffOut.deterministic.readyToApproveCount).toBe(1);
    expect(aiOffOut.deterministic.summary).toContain('1 sẵn sàng HR duyệt');

    const budgetOut = await runPreboardingReadiness(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(budgetOut.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetOut.usedAi).toBe(false);
  });

  it('caps prompts at 25 invites and rejects hallucinated C26+ aliases', async () => {
    const invites = Array.from({ length: 30 }, (_, i) => ({
      alias: `C${i + 1}`,
      status: 'pending' as const,
      expectedStartDate: '2026-12-20',
      daysUntilStart: 11,
      missingCccd: true,
      missingTaxId: true,
      missingBank: true,
      missingInsurance: true,
      missingConsent: true,
      ocrPending: true,
      expiresSoon: i === 0,
      readyToApprove: false,
      dependentsCount: 0,
    }));

    const largeInput: HrPreboardingReadinessInput = {
      language: 'en',
      todayVn: '2026-12-09',
      counts: {
        ...SAMPLE_INPUT.counts,
        totalInvites: 30,
        totalMatchingInvites: 40,
        truncated: true,
        pendingCount: 30,
        readyToApproveCount: 0,
        submittedIncompleteCount: 0,
      },
      invites,
    };

    const hallucinatedAlias = await runPreboardingReadiness(largeInput, {
      generate: async ({ prompt }) => {
        expect(prompt).toContain('Prompt items shown: 25 of 30');
        expect(prompt).toContain('C25 | status=pending');
        expect(prompt).not.toContain('C26 | status=');
        return {
          output: {
            summary: 'C26 needs follow-up.',
            highlights: [],
            nextActions: [],
          },
        };
      },
    });
    expect(hallucinatedAlias.ai).toEqual({ ok: false, reason: 'refused' });
    expect(hallucinatedAlias.usedAi).toBe(false);
  });

  it('computes 3 Global-aware deterministic Ly checks (llmCost: 0) with zero VN BHXH/Mau 08 leakage on Global orgs', async () => {
    const globalEmployees: HrOnboardingEmployeeReadinessFact[] = [
      {
        alias: 'E1',
        completenessDone: 5,
        completenessTotal: 8,
        payrollBlockingMissing: ['bankPayout', 'taxCode', 'nationalId'],
        hasPendingInvite: false,
        hasSubmittedInvite: true,
      },
    ];
    const globalInput: HrPreboardingReadinessInput = {
      language: 'en',
      todayVn: '2026-12-09',
      localizationPack: 'global',
      counts: {
        ...SAMPLE_INPUT.counts,
        totalInvites: 2,
        totalMatchingInvites: 2,
        pendingCount: 1,
        readyToApproveCount: 1,
        submittedIncompleteCount: 0,
        missingCccdCount: 1,
        missingTaxIdCount: 1,
        missingBankCount: 1,
        missingInsuranceCount: 0,
        missingConsentCount: 0,
        expiresSoonCount: 0,
        activeEmployeesEvaluated: 1,
        activeEmployeesTotal: 1,
        onboardingPayrollBlockersCount: 1,
        selfOnboardingReadyForApprovalCount: 1,
        selfOnboardingLinkExpiringCount: 1,
      },
      invites: [
        {
          alias: 'C1',
          inviteKind: 'employee_self_onboarding',
          status: 'submitted',
          expectedStartDate: null,
          daysUntilStart: null,
          missingCccd: false,
          missingTaxId: false,
          missingBank: false,
          missingInsurance: false,
          missingConsent: false,
          ocrPending: false,
          expiresSoon: false,
          readyToApprove: true,
          dependentsCount: 0,
          unsubmittedOver3Days: false,
        },
        {
          alias: 'C2',
          inviteKind: 'employee_self_onboarding',
          status: 'pending',
          expectedStartDate: null,
          daysUntilStart: null,
          missingCccd: true,
          missingTaxId: true,
          missingBank: true,
          missingInsurance: false,
          missingConsent: false,
          ocrPending: true,
          expiresSoon: false,
          readyToApprove: false,
          dependentsCount: 0,
          unsubmittedOver3Days: true,
        },
      ],
      employees: globalEmployees,
    };

    const checks = evaluateOnboardingLyChecks(globalInput);
    expect(checks.map((c) => c.code)).toEqual([
      'onboarding_payroll_blockers',
      'self_onboarding_ready_for_approval',
      'self_onboarding_link_expiring',
    ]);
    for (const check of checks) {
      expect(check.llmCost).toBe(0);
      expect(check.severity).toBe('warn');
      expect(check.count).toBe(1);
      expect(check.summaryEn).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08|Mau 08/i);
      expect(check.summaryVi).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08|Mau 08/i);
    }
    expect(checks[0]!.aliases).toEqual(['E1']);
    expect(checks[1]!.aliases).toEqual(['C1']);
    expect(checks[2]!.aliases).toEqual(['C2']);

    const detGlobal = buildDeterministicPreboardingReadiness(globalInput);
    expect(detGlobal.humanApprovalRequired).toBe(true);
    expect(detGlobal.checks).toEqual(checks);
    expect(detGlobal.summary).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08|Mau 08/i);
    expect(detGlobal.highlights.join(' ')).toContain('E1');
    expect(detGlobal.highlights.join(' ')).not.toMatch(/BHXH|CCCD|MST|PDPL|Mẫu 08|Mau 08/i);

    // AI-off parity: checks match identically without calling the model
    const aiOffGlobal = await runPreboardingReadiness(globalInput, { aiEnabled: false });
    expect(aiOffGlobal.usedAi).toBe(false);
    expect(aiOffGlobal.humanApprovalRequired).toBe(true);
    expect(aiOffGlobal.checks).toEqual(checks);

    // AI-on accepts E1 and C1/C2 in Global Mode while keeping zero VN terms in prompt
    const okGlobal = await runPreboardingReadiness(globalInput, {
      forbidden: ['Alice Global', 'alice@global.test'],
      generate: async ({ system, prompt }) => {
        expect(system).not.toContain('Vietnam');
        expect(prompt).not.toMatch(/missingCccd|missingInsurance|BHXH|CCCD|MST|PDPL/i);
        expect(prompt).toContain('E1 | completeness=5/8');
        return {
          output: {
            summary: 'As of 2026-12-09: 1 active employee (E1) needs payout details, 1 self-onboarding submission (C1) awaits HR approval, and 1 link (C2) is unsubmitted over 3 days.',
            highlights: ['E1 is missing government ID, tax ID, and payout details.', 'C1 is ready for HR review.'],
            nextActions: ['HR reviews C1 and nudges C2.'],
          },
        };
      },
    });
    expect(okGlobal.ai).toEqual({ ok: true, reason: 'ok' });
    expect(okGlobal.usedAi).toBe(true);
    expect(okGlobal.checks).toEqual(checks);

    // Refuses VN regulatory leakage (BHXH / Mau 08) in LLM output for a Global org
    const vnLeakOnGlobal = await runPreboardingReadiness(globalInput, {
      generate: async () => ({
        output: {
          summary: 'E1 is missing BHXH and Mau 08 before payroll.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(vnLeakOnGlobal.ai).toEqual({ ok: false, reason: 'refused' });
    expect(vnLeakOnGlobal.usedAi).toBe(false);

    // Refuses hallucinated E2 when only E1 is in prompt
    const hallucinatedEmp = await runPreboardingReadiness(globalInput, {
      generate: async () => ({
        output: {
          summary: 'E2 needs government ID before payroll.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(hallucinatedEmp.ai).toEqual({ ok: false, reason: 'refused' });

    // Throws PayrollPromptLeakError if raw PII is spread onto an employee item
    await expect(
      runPreboardingReadiness(
        {
          ...globalInput,
          employees: [
            {
              ...globalEmployees[0]!,
              displayName: 'Alice Global',
            } as unknown as HrOnboardingEmployeeReadinessFact,
          ],
        },
        {
          generate: async () => {
            throw new Error('must not call model on PII leak');
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });
});
