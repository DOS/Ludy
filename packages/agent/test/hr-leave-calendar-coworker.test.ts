// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-2 (#12704, docs/plan/payroll.md Section 46):
// Unit and security tests for Ly's 4 deterministic leave/coverage checks (`llmCost: 0`),
// zero-PII prompt validation (`PayrollPromptLeakError`), metered brief (`hr.leave_calendar_brief`),
// VI/EN AI-off fallback, Global Mode zero-BHXH guarantee, and `#1210` Vy-only framing guard.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  PayrollPromptLeakError,
  askLeaveCalendarBrief,
  buildDeterministicLeaveCalendarBrief,
  buildLeaveCalendarBriefPrompt,
  evaluateLeaveCalendarChecks,
  type HrLeaveCalendarBriefGenerator,
  type HrLeaveCalendarBriefSource,
} from '../src/index.ts';

const VN_BHXH_RE = /BHXH|BHYT|BHTN|KPCĐ|bảo\s+hiểm\s+xã\s+hội|social\s+insurance/iu;
const FRAMING_RE = /hỏi\s+ly|ask\s+ly|trợ\s+lý\s+ly|chatbot|assistant\s+drawer/iu;

function cleanVnSource(
  overrides: Partial<HrLeaveCalendarBriefSource> = {},
): HrLeaveCalendarBriefSource {
  return {
    localizationPack: 'vn',
    balanceDataAvailable: true,
    startOn: '2026-10-01',
    endOn: '2026-10-14',
    asOfDate: '2026-10-01',
    departmentCount: 2,
    pendingCount: 0,
    departmentCoverage: [],
    pendingRequests: [],
    carryoverExpiring: [],
    unpaidMonthlyRisks: [],
    vnBhxhDocGaps: [],
    ...overrides,
  };
}

function cleanGlobalSource(
  overrides: Partial<HrLeaveCalendarBriefSource> = {},
): HrLeaveCalendarBriefSource {
  return {
    localizationPack: 'global',
    balanceDataAvailable: true,
    startOn: '2026-10-01',
    endOn: '2026-10-14',
    asOfDate: '2026-10-01',
    departmentCount: 2,
    pendingCount: 0,
    departmentCoverage: [],
    pendingRequests: [],
    carryoverExpiring: [],
    unpaidMonthlyRisks: [],
    vnBhxhDocGaps: [],
    ...overrides,
  };
}

const says = (
  summary: string,
  highlights: string[] = [],
  nextActions: string[] = [],
  usage = { inputTokens: 120, outputTokens: 80 },
): HrLeaveCalendarBriefGenerator => async () => ({
  output: { summary, highlights, nextActions },
  usage,
});

describe('Ly leave calendar checks and brief (hr.leave_calendar_brief, #12704)', () => {
  it('registers hr.leave_calendar_brief under the hr AI meter module', () => {
    expect(AI_FEATURES['hr.leave_calendar_brief']).toBe('hr');
  });

  it('evaluates all 4 deterministic checks at llmCost: 0 on a VN org', () => {
    const source = cleanVnSource({
      pendingCount: 3,
      departmentCoverage: [
        {
          departmentAlias: 'D1',
          date: '2026-10-05',
          activeHeadcount: 4,
          absentCount: 2,
          coveragePct: 50,
        },
        {
          departmentAlias: 'D2',
          date: '2026-10-06',
          activeHeadcount: 5,
          absentCount: 2,
          coveragePct: 60,
        },
      ],
      pendingRequests: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          kind: 'annual_leave',
          status: 'pending_l1',
          startOn: '2026-10-03',
          endOn: '2026-10-05',
          days: '2',
          waitingHours: 52,
          daysUntilStart: 2,
          exceedsBalance: true,
        },
        {
          employeeAlias: 'E2',
          departmentAlias: 'D2',
          kind: 'annual_leave',
          status: 'pending_final',
          startOn: '2026-10-10',
          endOn: '2026-10-11',
          days: '1',
          waitingHours: 10,
          daysUntilStart: 9,
          exceedsBalance: false,
        },
      ],
      carryoverExpiring: [
        {
          employeeAlias: 'E3',
          remainingDays: '2.5',
          expiresOn: '2026-10-20',
          daysUntilExpiry: 19,
        },
      ],
      unpaidMonthlyRisks: [
        {
          employeeAlias: 'E4',
          month: '2026-10',
          unpaidDays: '14',
        },
      ],
      vnBhxhDocGaps: [
        {
          employeeAlias: 'E5',
          kind: 'sick_leave',
          startOn: '2026-10-04',
          missingCertificate: true,
          missingDischargeDate: true,
        },
      ],
    });

    const checks = evaluateLeaveCalendarChecks(source);
    expect(checks).toHaveLength(4);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);

    const byCode = Object.fromEntries(checks.map((c) => [c.code, c]));
    expect(byCode.leave_department_coverage_drop).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
      aliases: ['D1', 'D2'],
    });
    expect(byCode.leave_pending_sla_overdue).toMatchObject({
      severity: 'warn',
      count: 1,
      llmCost: 0,
      aliases: ['E1'],
    });
    expect(byCode.leave_balance_or_carryover_risk).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
      aliases: ['E1', 'E3'],
    });
    expect(byCode.leave_vn_global_pack_guard).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
      aliases: ['E4', 'E5'],
    });
    expect(byCode.leave_vn_global_pack_guard?.summaryVi).toContain('BHXH');
    expect(byCode.leave_vn_global_pack_guard?.summaryEn).toContain('BHXH');
  });

  it('evaluates neutral Global pack rules with ZERO VN BHXH wording in VI and EN', () => {
    const source = cleanGlobalSource({
      pendingCount: 2,
      pendingRequests: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          kind: 'sick_leave',
          status: 'pending_l1',
          startOn: '2026-10-08',
          endOn: '2026-10-12',
          days: '4',
          waitingHours: 12,
          daysUntilStart: 7,
          exceedsBalance: false,
        },
      ],
      unpaidMonthlyRisks: [
        {
          employeeAlias: 'E2',
          month: '2026-10',
          unpaidDays: '15',
        },
      ],
    });

    const checks = evaluateLeaveCalendarChecks(source);
    const packCheck = checks.find((c) => c.code === 'leave_vn_global_pack_guard');
    expect(packCheck).toMatchObject({
      severity: 'warn',
      count: 2,
      llmCost: 0,
      aliases: ['E1', 'E2'],
    });

    for (const lang of ['vi', 'en'] as const) {
      const brief = buildDeterministicLeaveCalendarBrief({ language: lang, source }, checks);
      const serialized = JSON.stringify({ checks, brief });
      expect(serialized).not.toMatch(VN_BHXH_RE);
      expect(serialized).not.toMatch(FRAMING_RE);
    }

    // Also verify clean Global org stays free of VN BHXH copy.
    const cleanChecks = evaluateLeaveCalendarChecks(cleanGlobalSource());
    expect(cleanChecks.every((c) => c.severity === 'info' && c.count === 0 && c.llmCost === 0)).toBe(
      true,
    );
    expect(JSON.stringify(cleanChecks)).not.toMatch(VN_BHXH_RE);
  });

  it('flags immediate pending requests (daysUntilStart <= 0) as block and simultaneous >= 2 off as warn', () => {
    const source = cleanVnSource({
      pendingCount: 1,
      departmentCoverage: [
        {
          departmentAlias: 'D1',
          date: '2026-10-05',
          activeHeadcount: 10,
          absentCount: 2,
          coveragePct: 80,
        },
      ],
      pendingRequests: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          kind: 'annual_leave',
          status: 'pending_l1',
          startOn: '2026-10-01',
          endOn: '2026-10-02',
          days: '1',
          waitingHours: 4,
          daysUntilStart: 0,
          exceedsBalance: false,
        },
      ],
    });
    const checks = evaluateLeaveCalendarChecks(source);
    const byCode = Object.fromEntries(checks.map((c) => [c.code, c]));
    expect(byCode.leave_department_coverage_drop?.severity).toBe('warn');
    expect(byCode.leave_department_coverage_drop?.count).toBe(1);
    expect(byCode.leave_pending_sla_overdue?.severity).toBe('block');
    expect(byCode.leave_pending_sla_overdue?.count).toBe(1);
  });

  it('throws PayrollPromptLeakError on unknown keys, PII, UUIDs, non-alias names, or VN BHXH data on Global org', async () => {
    // 1. Extra unknown key on source
    expect(() =>
      buildLeaveCalendarBriefPrompt({
        language: 'vi',
        source: { ...cleanVnSource(), employeeName: 'Nguyen Van An' } as unknown as HrLeaveCalendarBriefSource,
      }),
    ).toThrow(PayrollPromptLeakError);

    // 2. Non-alias employee name instead of E1
    expect(() =>
      buildLeaveCalendarBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          unpaidMonthlyRisks: [{ employeeAlias: 'Nguyen Van An', month: '2026-10', unpaidDays: '14' }],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 3. UUID in departmentAlias
    expect(() =>
      buildLeaveCalendarBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          departmentCoverage: [
            {
              departmentAlias: '11111111-1111-4111-8111-111111111111',
              date: '2026-10-05',
              activeHeadcount: 4,
              absentCount: 2,
              coveragePct: 50,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 4. vnBhxhDocGaps populated on a Global org
    expect(() =>
      buildLeaveCalendarBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          vnBhxhDocGaps: [
            {
              employeeAlias: 'E1',
              kind: 'sick_leave',
              startOn: '2026-10-05',
              missingCertificate: true,
              missingDischargeDate: false,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 5. Even when AI is skipped/off, askLeaveCalendarBrief validates the prompt first
    await expect(
      askLeaveCalendarBrief(
        {
          language: 'vi',
          source: { ...cleanVnSource(), medicalReason: 'Private diagnosis' } as unknown as HrLeaveCalendarBriefSource,
        },
        { skip: 'off' },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);
  });

  it('returns deterministic VI and EN fallback with llmCost: 0 when AI is off, skipped, over budget, or rate limited', async () => {
    const source = cleanVnSource({
      pendingCount: 1,
      pendingRequests: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          kind: 'annual_leave',
          status: 'pending_l1',
          startOn: '2026-10-03',
          endOn: '2026-10-04',
          days: '2',
          waitingHours: 50,
          daysUntilStart: 2,
          exceedsBalance: false,
        },
      ],
    });

    const viOff = await askLeaveCalendarBrief({ language: 'vi', source });
    expect(viOff.usedAi).toBe(false);
    expect(viOff.llmCost).toBe(0);
    expect(viOff.ai).toEqual({ ok: false, reason: 'off' });
    expect(viOff.summary).toBeNull();
    expect(viOff.checks).toHaveLength(4);
    expect(viOff.deterministic.summary).toContain('2026-10-01');
    expect(viOff.deterministic.summary).not.toMatch(FRAMING_RE);

    const enOff = await askLeaveCalendarBrief({ language: 'en', source }, { skip: 'budget' });
    expect(enOff.usedAi).toBe(false);
    expect(enOff.llmCost).toBe(0);
    expect(enOff.ai).toEqual({ ok: false, reason: 'budget' });
    expect(enOff.checks).toEqual(viOff.checks);
    expect(enOff.deterministic.summary).toContain('2026-10-01');

    const budgetErr = await askLeaveCalendarBrief(
      { language: 'en', source },
      {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
    );
    expect(budgetErr.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetErr.llmCost).toBe(0);

    const rateErr = await askLeaveCalendarBrief(
      { language: 'en', source },
      {
        generate: async () => {
          throw Object.assign(new Error('429'), { status: 429 });
        },
      },
    );
    expect(rateErr.ai).toEqual({ ok: false, reason: 'rate_limited' });
    expect(rateErr.llmCost).toBe(0);

    await expect(
      askLeaveCalendarBrief(
        { language: 'en', source },
        {
          generate: async () => {
            throw new AiMeterMissingError('hr.leave_calendar_brief');
          },
        },
      ),
    ).rejects.toThrow(AiMeterMissingError);
  });

  it('accepts a clean grounded AI brief and refuses #1210 chatbot framing, Global BHXH leaks, all-clear lies, and autonomous mutation claims', async () => {
    const source = cleanGlobalSource({
      pendingCount: 1,
      departmentCoverage: [
        {
          departmentAlias: 'D1',
          date: '2026-10-05',
          activeHeadcount: 4,
          absentCount: 2,
          coveragePct: 50,
        },
      ],
      pendingRequests: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          kind: 'annual_leave',
          status: 'pending_l1',
          startOn: '2026-10-03',
          endOn: '2026-10-05',
          days: '2',
          waitingHours: 54,
          daysUntilStart: 2,
          exceedsBalance: false,
        },
      ],
    });

    const ok = await askLeaveCalendarBrief(
      { language: 'en', source },
      {
        forbidden: ['Nguyen Van An', 'Phong San Pham', 'Secret diagnosis'],
        generate: says(
          'From 2026-10-01 to 2026-10-14, D1 drops to 50% coverage on 2026-10-05 with 2 of 4 teammates out.',
          ['E1 in D1 has waited 54h for review ahead of 2026-10-03.'],
          ['Review the pending request for E1 and arrange backup coverage in D1.'],
        ),
      },
    );
    expect(ok.usedAi).toBe(true);
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.llmCost).toBe(200);
    expect(ok.tainted).toBe(true);
    expect(ok.humanApprovalRequired).toBe(true);
    expect(ok.summary).toContain('D1');

    const badOutputs = [
      // #1210 chatbot / assistant framing violations
      'Hỏi Ly để biết thêm chi tiết về lịch nghỉ D1.',
      'Ask Ly in the assistant drawer about D1 coverage on 2026-10-05.',
      'Tôi là trợ lý Ly chatbot hỗ trợ lịch nghỉ cho D1.',
      'Your HR assistant recommends reviewing E1 in D1 on 2026-10-05.',
      'Trợ lý nhân sự đề xuất xem lại đơn của E1 tại D1.',
      // Global pack VN BHXH leak (ASCII and NFKC fullwidth)
      'Check BHXH social insurance rules for E1 in D1 on 2026-10-05.',
      'Check ＢＨＸＨ policy for E1 in D1 on 2026-10-05.',
      // All-clear lie when checks are flagged
      'Everything looks clear and safe to approve for E1 in D1.',
      // Autonomous mutation claim
      'I have approved the pending leave request for E1 in D1.',
      // Forbidden employee name leak
      'Nguyen Van An in D1 drops coverage to 50% on 2026-10-05.',
      // Unknown alias E99
      'E99 in D1 has waited 54h before 2026-10-03.',
      // Ungrounded figure 999
      'D1 has 999 pending requests on 2026-10-05.',
    ];

    for (const badSummary of badOutputs) {
      const res = await askLeaveCalendarBrief(
        { language: 'en', source },
        {
          forbidden: ['Nguyen Van An', 'Phong San Pham'],
          generate: says(badSummary, ['E1 in D1 waited 54h.'], ['Review E1 request.']),
        },
      );
      expect(res.usedAi, `expected refusal for: ${badSummary}`).toBe(false);
      expect(res.ai, `expected refused reason for: ${badSummary}`).toEqual({
        ok: false,
        reason: 'refused',
      });
      expect(res.summary).toBeNull();
      expect(res.llmCost).toBe(0);
      expect(res.deterministic.summary).toContain('2026-10-01');
    }

    // InboxReader wrapper delegates cleanly with fake generator.
    const reader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test', model: 'stub' },
      {
        hrLeaveCalendarBrief: says(
          'From 2026-10-01 to 2026-10-14, D1 drops to 50% coverage on 2026-10-05.',
          ['E1 in D1 waited 54h before 2026-10-03.'],
          ['Review E1 in D1.'],
        ),
      },
    );
    const viaReader = await reader.hrLeaveCalendarBrief({ language: 'en', source });
    expect(viaReader.usedAi).toBe(true);
    expect(viaReader.ai).toEqual({ ok: true, reason: 'ok' });
  });

  it('emits neutral manager-level balance note when balanceDataAvailable is false and honors untruncated totalCounts', () => {
    const l1Source = cleanVnSource({
      balanceDataAvailable: false,
      departmentCoverage: [
        {
          departmentAlias: 'D1',
          date: '2026-10-05',
          activeHeadcount: 2,
          absentCount: 1,
          coveragePct: 50,
        },
        {
          departmentAlias: 'D2',
          date: '2026-10-06',
          activeHeadcount: 5,
          absentCount: 2,
          coveragePct: 60,
        },
      ],
      totalCounts: {
        coverageDropDays: 95,
        slaOverdue: 80,
        slaWaiting48h: 80,
        slaStartingSoon: 12,
        balanceExceeded: 0,
        carryoverExpiring: 0,
        docGaps: 0,
        unpaidMonthlyRisks: 0,
        extendedSick: 0,
      },
    });
    const checks = evaluateLeaveCalendarChecks(l1Source);
    const byCode = Object.fromEntries(checks.map((c) => [c.code, c]));
    expect(byCode.leave_department_coverage_drop).toMatchObject({
      severity: 'block',
      count: 95,
      aliases: ['D1', 'D2'],
    });
    expect(byCode.leave_department_coverage_drop?.summaryEn).toContain('95');
    expect(byCode.leave_pending_sla_overdue).toMatchObject({
      severity: 'warn',
      count: 80,
    });
    expect(byCode.leave_pending_sla_overdue?.summaryEn).toContain('80 waiting 48h or more');
    expect(byCode.leave_pending_sla_overdue?.summaryEn).toContain('12 starting within 3 days');
    expect(byCode.leave_balance_or_carryover_risk).toMatchObject({
      severity: 'info',
      count: 0,
      aliases: [],
    });
    expect(byCode.leave_balance_or_carryover_risk?.summaryEn).toContain('not verified at manager access level');
    expect(byCode.leave_balance_or_carryover_risk?.summaryEn).not.toContain('No pending request exceeds');
    expect(byCode.leave_balance_or_carryover_risk?.summaryVi).toContain('HR sẽ đối chiếu');
  });
});
