// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-2 (#12890, docs/plan/payroll.md Section 47):
// Unit and security tests for Ly's 4 deterministic attendance/OT & pre-payroll freeze checks
// (`llmCost: 0`), zero-PII prompt validation (`PayrollPromptLeakError`), metered brief
// (`hr.attendance_workbench_brief`), VI/EN AI-off fallback, Global Mode Art. 107 suppression,
// and `#1210` Vy-only framing guard.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  PayrollPromptLeakError,
  askAttendanceWorkbenchBrief,
  buildAttendanceWorkbenchBriefPrompt,
  buildDeterministicAttendanceWorkbenchBrief,
  evaluateAttendanceWorkbenchChecks,
  type HrAttendanceWorkbenchBriefGenerator,
  type HrAttendanceWorkbenchBriefSource,
} from '../src/index.ts';

const VN_ART107_RE =
  /art\.?\s*107|điều\s*107|BLLĐ|200h\/300h|200\/300|BHXH|BHYT|BHTN|KPCĐ/iu;
const FRAMING_RE = /hỏi\s+ly|ask\s+ly|trợ\s+lý\s+ly|chatbot|assistant\s+drawer/iu;

function cleanVnSource(
  overrides: Partial<HrAttendanceWorkbenchBriefSource> = {},
): HrAttendanceWorkbenchBriefSource {
  return {
    localizationPack: 'vn',
    isGlobalPack: false,
    month: '2026-04',
    asOfDate: '2026-04-20',
    timesheetStatus: 'locked',
    payrollRunStatus: 'none',
    canLockTimesheet: false,
    cleanApprovableCount: 0,
    missingCheckouts: [],
    anomalies: [],
    pendingOvertimes: [],
    disputes: [],
    totalCounts: {
      missingCheckout: 0,
      geofenceKioskAnomaly: 0,
      attendanceCorrection: 0,
      pendingOvertime: 0,
      overtimeCapBreach: 0,
      overtimeCapNear: 0,
      timesheetDispute: 0,
      unconfirmedTimesheet: 0,
      blockerCount: 0,
    },
    ...overrides,
  };
}

function cleanGlobalSource(
  overrides: Partial<HrAttendanceWorkbenchBriefSource> = {},
): HrAttendanceWorkbenchBriefSource {
  return {
    localizationPack: 'global',
    isGlobalPack: true,
    month: '2026-04',
    asOfDate: '2026-04-20',
    timesheetStatus: 'locked',
    payrollRunStatus: 'none',
    canLockTimesheet: false,
    cleanApprovableCount: 0,
    missingCheckouts: [],
    anomalies: [],
    pendingOvertimes: [],
    disputes: [],
    totalCounts: {
      missingCheckout: 0,
      geofenceKioskAnomaly: 0,
      attendanceCorrection: 0,
      pendingOvertime: 0,
      overtimeCapBreach: 0,
      overtimeCapNear: 0,
      timesheetDispute: 0,
      unconfirmedTimesheet: 0,
      blockerCount: 0,
    },
    ...overrides,
  };
}

const says = (
  summary: string,
  highlights: string[] = [],
  nextActions: string[] = [],
  usage = { inputTokens: 120, outputTokens: 80 },
): HrAttendanceWorkbenchBriefGenerator => async () => ({
  output: { summary, highlights, nextActions },
  usage,
});

describe('Ly attendance workbench checks and brief (hr.attendance_workbench_brief, #12890)', () => {
  it('registers hr.attendance_workbench_brief under the hr AI meter module', () => {
    expect(AI_FEATURES['hr.attendance_workbench_brief']).toBe('hr');
  });

  it('evaluates all 4 deterministic checks at llmCost: 0 on a VN org including Art. 107 cap risk', () => {
    const source = cleanVnSource({
      timesheetStatus: 'published',
      payrollRunStatus: 'draft',
      canLockTimesheet: false,
      cleanApprovableCount: 2,
      missingCheckouts: [
        { employeeAlias: 'E1', departmentAlias: 'D1', workDate: '2026-04-08', missingCount: 1 },
      ],
      anomalies: [
        {
          employeeAlias: 'E2',
          departmentAlias: 'D1',
          workDate: '2026-04-09',
          anomalyKind: 'geofence_outside',
        },
        {
          employeeAlias: 'E3',
          departmentAlias: 'D2',
          workDate: '2026-04-10',
          anomalyKind: 'kiosk_offline_pending',
        },
      ],
      pendingOvertimes: [
        {
          employeeAlias: 'E2',
          departmentAlias: 'D1',
          workDate: '2026-04-11',
          status: 'pending_l1',
          hours: '4.5',
          capRisk: false,
          capNearRisk: false,
          exceedsDailyCombined12h: false,
          exceedsMonthly40h: false,
          exceedsAnnualCap: false,
          annualCapHours: 200,
        },
        {
          employeeAlias: 'E3',
          departmentAlias: 'D2',
          workDate: '2026-04-12',
          status: 'pending_final',
          hours: '6',
          capRisk: true,
          capNearRisk: false,
          exceedsDailyCombined12h: false,
          exceedsMonthly40h: true,
          exceedsAnnualCap: false,
          annualCapHours: 200,
        },
      ],
      disputes: [{ employeeAlias: 'E1', departmentAlias: 'D1', missingCheckoutCount: 1 }],
      totalCounts: {
        missingCheckout: 1,
        geofenceKioskAnomaly: 2,
        attendanceCorrection: 1,
        pendingOvertime: 2,
        overtimeCapBreach: 1,
        overtimeCapNear: 0,
        timesheetDispute: 1,
        unconfirmedTimesheet: 2,
        blockerCount: 9,
      },
    });

    const checks = evaluateAttendanceWorkbenchChecks(source);
    expect(checks).toHaveLength(4);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);

    const byCode = Object.fromEntries(checks.map((c) => [c.code, c]));
    expect(byCode.attendance_missing_checkout_unclosed).toMatchObject({
      severity: 'block',
      count: 1,
      llmCost: 0,
      aliases: ['E1'],
    });
    expect(byCode.attendance_kiosk_geofence_anomaly_pending).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
      aliases: ['E2', 'E3'],
    });
    expect(byCode.attendance_ot_pending_or_cap_risk).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
      aliases: ['E2', 'E3'],
    });
    expect(byCode.attendance_ot_pending_or_cap_risk?.summaryVi).toContain('Điều 107');
    expect(byCode.attendance_ot_pending_or_cap_risk?.summaryEn).toContain('Art. 107');
    expect(byCode.attendance_timesheet_dispute_blocking_payroll).toMatchObject({
      severity: 'block',
      count: 4,
      llmCost: 0,
      aliases: ['E1'],
    });
  });

  it('suppresses VN Art. 107 cap risk cleanly on Global orgs in both checks and deterministic VI/EN briefs', () => {
    const source = cleanGlobalSource({
      timesheetStatus: 'draft',
      payrollRunStatus: 'none',
      pendingOvertimes: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          workDate: '2026-04-12',
          status: 'pending_final',
          hours: '12',
          capRisk: false,
          capNearRisk: false,
          exceedsDailyCombined12h: false,
          exceedsMonthly40h: false,
          exceedsAnnualCap: false,
          annualCapHours: null,
        },
      ],
      totalCounts: {
        missingCheckout: 0,
        geofenceKioskAnomaly: 0,
        attendanceCorrection: 0,
        pendingOvertime: 1,
        overtimeCapBreach: 0,
        overtimeCapNear: 0,
        timesheetDispute: 0,
        unconfirmedTimesheet: 0,
        blockerCount: 1,
      },
    });

    const checks = evaluateAttendanceWorkbenchChecks(source);
    const otCheck = checks.find((c) => c.code === 'attendance_ot_pending_or_cap_risk');
    expect(otCheck).toMatchObject({
      severity: 'warn',
      count: 1,
      llmCost: 0,
      aliases: ['E1'],
    });

    for (const lang of ['vi', 'en'] as const) {
      const brief = buildDeterministicAttendanceWorkbenchBrief({ language: lang, source }, checks);
      const serialized = JSON.stringify({ checks, brief });
      expect(serialized).not.toMatch(VN_ART107_RE);
      expect(serialized).not.toMatch(FRAMING_RE);
    }

    // Clean Global org checks also stay completely free of VN Art. 107 wording.
    const cleanChecks = evaluateAttendanceWorkbenchChecks(cleanGlobalSource());
    expect(cleanChecks.every((c) => c.severity === 'info' && c.count === 0 && c.llmCost === 0)).toBe(
      true,
    );
    expect(JSON.stringify(cleanChecks)).not.toMatch(VN_ART107_RE);
  });

  it('throws PayrollPromptLeakError on unknown keys, PII, UUIDs, non-alias names, or VN Art. 107 artifacts on Global orgs', async () => {
    // 1. Extra unknown key on source
    expect(() =>
      buildAttendanceWorkbenchBriefPrompt({
        language: 'vi',
        source: {
          ...cleanVnSource(),
          employeeName: 'Nguyen Van An',
        } as unknown as HrAttendanceWorkbenchBriefSource,
      }),
    ).toThrow(PayrollPromptLeakError);

    // 2. Real name instead of E1 alias
    expect(() =>
      buildAttendanceWorkbenchBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          missingCheckouts: [
            {
              employeeAlias: 'Nguyen Van An',
              departmentAlias: 'D1',
              workDate: '2026-04-08',
              missingCount: 1,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 3. UUID in departmentAlias
    expect(() =>
      buildAttendanceWorkbenchBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          anomalies: [
            {
              employeeAlias: 'E1',
              departmentAlias: '11111111-1111-4111-8111-111111111111',
              workDate: '2026-04-09',
              anomalyKind: 'geofence_outside',
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 4. VN Art. 107 capRisk flag leaked on Global org
    expect(() =>
      buildAttendanceWorkbenchBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          pendingOvertimes: [
            {
              employeeAlias: 'E1',
              departmentAlias: 'D1',
              workDate: '2026-04-12',
              status: 'pending_final',
              hours: '6',
              capRisk: true,
              capNearRisk: false,
              exceedsDailyCombined12h: false,
              exceedsMonthly40h: true,
              exceedsAnnualCap: false,
              annualCapHours: 200,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 5. Even when AI is off/skipped, askAttendanceWorkbenchBrief validates the prompt first
    await expect(
      askAttendanceWorkbenchBrief(
        {
          language: 'vi',
          source: {
            ...cleanVnSource(),
            disputeReason: 'Private HR complaint',
          } as unknown as HrAttendanceWorkbenchBriefSource,
        },
        { skip: 'off' },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);
  });

  it('returns deterministic VI and EN fallback with llmCost: 0 when AI is off, skipped, over budget, or rate limited', async () => {
    const source = cleanVnSource({
      timesheetStatus: 'published',
      missingCheckouts: [
        { employeeAlias: 'E1', departmentAlias: 'D1', workDate: '2026-04-08', missingCount: 1 },
      ],
      totalCounts: {
        missingCheckout: 1,
        geofenceKioskAnomaly: 0,
        attendanceCorrection: 0,
        pendingOvertime: 0,
        overtimeCapBreach: 0,
        overtimeCapNear: 0,
        timesheetDispute: 0,
        unconfirmedTimesheet: 0,
        blockerCount: 1,
      },
    });

    const viOff = await askAttendanceWorkbenchBrief({ language: 'vi', source });
    expect(viOff.usedAi).toBe(false);
    expect(viOff.llmCost).toBe(0);
    expect(viOff.ai).toEqual({ ok: false, reason: 'off' });
    expect(viOff.summary).toBeNull();
    expect(viOff.checks).toHaveLength(4);
    expect(viOff.deterministic.summary).toContain('2026-04');
    expect(viOff.deterministic.summary).not.toMatch(FRAMING_RE);

    const enBudget = await askAttendanceWorkbenchBrief(
      { language: 'en', source },
      { skip: 'budget' },
    );
    expect(enBudget.usedAi).toBe(false);
    expect(enBudget.llmCost).toBe(0);
    expect(enBudget.ai).toEqual({ ok: false, reason: 'budget' });
    expect(enBudget.checks).toEqual(viOff.checks);
    expect(enBudget.deterministic.summary).toContain('2026-04');

    const budgetErr = await askAttendanceWorkbenchBrief(
      { language: 'en', source },
      {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
    );
    expect(budgetErr.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetErr.llmCost).toBe(0);

    const rateErr = await askAttendanceWorkbenchBrief(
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
      askAttendanceWorkbenchBrief(
        { language: 'en', source },
        {
          generate: async () => {
            throw new AiMeterMissingError('hr.attendance_workbench_brief');
          },
        },
      ),
    ).rejects.toThrow(AiMeterMissingError);
  });

  it('accepts a clean grounded AI brief and refuses #1210 chatbot framing, Global Art. 107 leaks, all-clear lies, and autonomous mutation claims', async () => {
    const source = cleanGlobalSource({
      timesheetStatus: 'published',
      payrollRunStatus: 'draft',
      cleanApprovableCount: 1,
      missingCheckouts: [
        { employeeAlias: 'E1', departmentAlias: 'D1', workDate: '2026-04-08', missingCount: 1 },
      ],
      pendingOvertimes: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          workDate: '2026-04-11',
          status: 'pending_l1',
          hours: '4',
          capRisk: false,
          capNearRisk: false,
          exceedsDailyCombined12h: false,
          exceedsMonthly40h: false,
          exceedsAnnualCap: false,
          annualCapHours: null,
        },
      ],
      totalCounts: {
        missingCheckout: 1,
        geofenceKioskAnomaly: 0,
        attendanceCorrection: 0,
        pendingOvertime: 1,
        overtimeCapBreach: 0,
        overtimeCapNear: 0,
        timesheetDispute: 0,
        unconfirmedTimesheet: 0,
        blockerCount: 2,
      },
    });

    const ok = await askAttendanceWorkbenchBrief(
      { language: 'en', source },
      {
        forbidden: ['Nguyen Van An', 'Phong Van Hanh', 'Secret location'],
        generate: says(
          'For 2026-04, 2 blockers remain open before timesheet lock, including 1 missing check-out for E1 on 2026-04-08.',
          ['E1 in D1 has 1 pending overtime request of 4h on 2026-04-11.'],
          ['Close the missing check-out for E1 and review the overtime request in D1.'],
        ),
      },
    );
    expect(ok.usedAi).toBe(true);
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.llmCost).toBe(200);
    expect(ok.tainted).toBe(true);
    expect(ok.humanApprovalRequired).toBe(true);
    expect(ok.summary).toContain('E1');

    const badOutputs = [
      // #1210 chatbot / assistant framing violations
      'Hỏi Ly để biết thêm chi tiết về bảng công kỳ 2026-04 của E1.',
      'Ask Ly in the assistant drawer about E1 missing check-out on 2026-04-08.',
      'Tôi là trợ lý Ly chatbot hỗ trợ khóa bảng công 2026-04.',
      'Your HR assistant recommends reviewing E1 in D1 for 2026-04.',
      'Trợ lý nhân sự đề xuất xem lại chấm công của E1 tại D1.',
      // Global pack VN Art. 107 / BHXH leak
      'Check VN Labor Code Art. 107 cap rules for E1 in 2026-04.',
      'Kiểm tra trần Điều 107 BLLĐ 200h/300h cho E1 kỳ 2026-04.',
      // All-clear lie when checks are flagged
      'Everything looks clear and ready to lock for 2026-04.',
      // Autonomous mutation claim
      'I have locked the timesheet and approved the overtime for E1.',
      // Forbidden employee name leak
      'Nguyen Van An in D1 has 1 missing check-out on 2026-04-08.',
      // Unknown alias E99
      'E99 in D1 has 1 missing check-out on 2026-04-08.',
      // Ungrounded figure 999
      'D1 has 999 blockers in 2026-04.',
    ];

    for (const badSummary of badOutputs) {
      const res = await askAttendanceWorkbenchBrief(
        { language: 'en', source },
        {
          forbidden: ['Nguyen Van An', 'Phong Van Hanh'],
          generate: says(badSummary, ['E1 in D1 has 4h pending OT.'], ['Review E1 request.']),
        },
      );
      expect(res.usedAi, `expected refusal for: ${badSummary}`).toBe(false);
      expect(res.ai, `expected refused reason for: ${badSummary}`).toEqual({
        ok: false,
        reason: 'refused',
      });
      expect(res.summary).toBeNull();
      expect(res.llmCost).toBe(0);
      expect(res.deterministic.summary).toContain('2026-04');
    }

    // InboxReader wrapper delegates cleanly with fake generator.
    const reader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test', model: 'stub' },
      {
        hrAttendanceWorkbenchBrief: says(
          'For 2026-04, 2 blockers remain open before timesheet lock for E1 in D1.',
          ['E1 has 1 missing check-out on 2026-04-08 and 4h OT on 2026-04-11.'],
          ['Close E1 missing check-out before locking 2026-04.'],
        ),
      },
    );
    const viaReader = await reader.hrAttendanceWorkbenchBrief({ language: 'en', source });
    expect(viaReader.usedAi).toBe(true);
    expect(viaReader.ai).toEqual({ ok: true, reason: 'ok' });

    // Natural L1 approval phrasing is accepted (not falsely flagged as an unauthorized alias),
    // while non-L1 aliases like L2 remain refused.
    const l1Accepted = await askAttendanceWorkbenchBrief(
      { language: 'en', source },
      {
        generate: says(
          'For 2026-04, 2 blockers remain open and E1 is waiting for L1 approval on 4h overtime.',
          ['E1 has 1 missing check-out on 2026-04-08 and pending_l1 overtime on 2026-04-11.'],
          ['Complete L1 approval for E1 in D1 before timesheet lock.'],
        ),
      },
    );
    expect(l1Accepted.usedAi).toBe(true);
    expect(l1Accepted.ai).toEqual({ ok: true, reason: 'ok' });
    expect(l1Accepted.summary).toContain('L1');

    const l2Refused = await askAttendanceWorkbenchBrief(
      { language: 'en', source },
      {
        generate: says(
          'For 2026-04, E1 is waiting for L2 escalation in D1.',
          ['E1 has 1 missing check-out on 2026-04-08.'],
          ['Review E1 request.'],
        ),
      },
    );
    expect(l2Refused.usedAi).toBe(false);
    expect(l2Refused.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('reports daily 12h combined cap breaches accurately without falsely citing 40h/month or 200h/year', async () => {
    const source = cleanVnSource({
      timesheetStatus: 'published',
      pendingOvertimes: [
        {
          employeeAlias: 'E1',
          departmentAlias: 'D1',
          workDate: '2026-04-12',
          status: 'pending_final',
          hours: '5',
          capRisk: true,
          capNearRisk: false,
          exceedsDailyCombined12h: true,
          exceedsMonthly40h: false,
          exceedsAnnualCap: false,
          annualCapHours: 200,
        },
      ],
      totalCounts: {
        missingCheckout: 0,
        geofenceKioskAnomaly: 0,
        attendanceCorrection: 0,
        pendingOvertime: 1,
        overtimeCapBreach: 1,
        overtimeCapNear: 0,
        timesheetDispute: 0,
        unconfirmedTimesheet: 0,
        blockerCount: 1,
      },
    });

    const checks = evaluateAttendanceWorkbenchChecks(source);
    const otCheck = checks.find((c) => c.code === 'attendance_ot_pending_or_cap_risk')!;
    expect(otCheck.severity).toBe('block');
    expect(otCheck.summaryVi).toContain('12h/ngày');
    expect(otCheck.summaryVi).not.toContain('40h/tháng');
    expect(otCheck.summaryVi).not.toContain('200h/năm');
    expect(otCheck.summaryEn).toContain('12h/day');
    expect(otCheck.summaryEn).not.toContain('40h/month');
    expect(otCheck.summaryEn).not.toContain('200h/year');

    // Grounded AI output referencing the 12h daily cap is accepted on VN orgs.
    const aiDaily = await askAttendanceWorkbenchBrief(
      { language: 'en', source },
      {
        generate: says(
          'For 2026-04, 1 overtime request for E1 of 5h on 2026-04-12 breaches the 12h daily Art. 107 cap.',
          ['E1 in D1 has 1 cap-breaching overtime request exceeding 12h combined daily hours.'],
          ['Review the 5h overtime request for E1 individually before locking 2026-04.'],
        ),
      },
    );
    expect(aiDaily.usedAi).toBe(true);
    expect(aiDaily.ai).toEqual({ ok: true, reason: 'ok' });

    // Global org prompt guard rejects exceedsDailyCombined12h: true as a VN Art. 107 leak.
    expect(() =>
      buildAttendanceWorkbenchBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          pendingOvertimes: [
            {
              employeeAlias: 'E1',
              departmentAlias: 'D1',
              workDate: '2026-04-12',
              status: 'pending_final',
              hours: '5',
              capRisk: false,
              capNearRisk: false,
              exceedsDailyCombined12h: true,
              exceedsMonthly40h: false,
              exceedsAnnualCap: false,
              annualCapHours: null,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);
  });

  it('distinguishes unpublished/draft timesheets for current month vs past month in Check 4', () => {
    const currentUnpublished = cleanVnSource({
      month: '2026-04',
      asOfDate: '2026-04-20',
      timesheetStatus: 'not_published',
      payrollRunStatus: 'none',
      canLockTimesheet: false,
    });
    const curChecks = evaluateAttendanceWorkbenchChecks(currentUnpublished);
    const curCheck4 = curChecks.find(
      (c) => c.code === 'attendance_timesheet_dispute_blocking_payroll',
    )!;
    expect(curCheck4.severity).toBe('info');
    expect(curCheck4.summaryEn).toContain('not published yet');
    expect(curCheck4.summaryEn).not.toContain('clear for payroll');
    expect(curCheck4.summaryVi).toContain('chưa phát hành');
    const curFallback = buildDeterministicAttendanceWorkbenchBrief(
      { language: 'en', source: currentUnpublished },
      curChecks,
    );
    expect(curFallback.highlights[0]).toContain('not published yet');

    const pastDraft = cleanVnSource({
      month: '2026-04',
      asOfDate: '2026-05-02',
      timesheetStatus: 'draft',
      payrollRunStatus: 'none',
      canLockTimesheet: false,
    });
    const pastChecks = evaluateAttendanceWorkbenchChecks(pastDraft);
    const pastCheck4 = pastChecks.find(
      (c) => c.code === 'attendance_timesheet_dispute_blocking_payroll',
    )!;
    expect(pastCheck4.severity).toBe('warn');
    expect(pastCheck4.count).toBe(1);
    expect(pastCheck4.summaryEn).toContain('publish the timesheet');
    const pastFallback = buildDeterministicAttendanceWorkbenchBrief(
      { language: 'en', source: pastDraft },
      pastChecks,
    );
    expect(pastFallback.nextActions.some((a) => a.includes('Publish the timesheet'))).toBe(true);
  });
});
