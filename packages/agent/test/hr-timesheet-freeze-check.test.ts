// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 19 S19-3 Ly monthly timesheet pre-freeze check (`hr.timesheet_freeze_check`, #8007).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicTimesheetFreezeCheck,
  findForbiddenLeaks,
  metered,
  runTimesheetFreezeCheck,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrTimesheetFreezeCheckInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrTimesheetFreezeCheckInput = {
  language: 'vi',
  todayVn: '2026-12-10',
  counts: {
    month: '2026-12',
    periodStatus: 'published',
    deadlinePassed: false,
    totalEmployees: 3,
    totalMatchingEmployees: 3,
    truncated: false,
    pendingCount: 1,
    confirmedCount: 1,
    disputedCount: 1,
    resolvedCount: 0,
    missingCheckoutEmployees: 1,
    pendingCorrectionsCount: 1,
    highLateOrEarlyCount: 1,
    highOtCount: 1,
    zeroWorkedDaysCount: 0,
    lockReady: false,
  },
  employees: [
    {
      alias: 'E1',
      confirmationStatus: 'disputed',
      standardDays: '22.00',
      workedDays: '20.00',
      workedHours: '160.00',
      paidLeaveDays: '1.00',
      unpaidDays: '1.00',
      otWeekdayHours: '20.00',
      otWeekendHours: '12.00',
      otHolidayHours: '0.00',
      nightHours: '4.00',
      lateCount: 2,
      earlyLeaveCount: 1,
      missingCheckoutCount: 2,
      hasLinkedCorrection: true,
      hasDisputeReason: true,
      hasResolutionNote: false,
    },
    {
      alias: 'E2',
      confirmationStatus: 'pending',
      standardDays: '22.00',
      workedDays: '22.00',
      workedHours: '176.00',
      paidLeaveDays: '0.00',
      unpaidDays: '0.00',
      otWeekdayHours: '0.00',
      otWeekendHours: '0.00',
      otHolidayHours: '0.00',
      nightHours: '0.00',
      lateCount: 0,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
      hasLinkedCorrection: false,
      hasDisputeReason: false,
      hasResolutionNote: false,
    },
    {
      alias: 'E3',
      confirmationStatus: 'confirmed',
      standardDays: '22.00',
      workedDays: '22.00',
      workedHours: '176.00',
      paidLeaveDays: '0.00',
      unpaidDays: '0.00',
      otWeekdayHours: '0.00',
      otWeekendHours: '0.00',
      otHolidayHours: '0.00',
      nightHours: '0.00',
      lateCount: 0,
      earlyLeaveCount: 0,
      missingCheckoutCount: 0,
      hasLinkedCorrection: false,
      hasDisputeReason: false,
      hasResolutionNote: false,
    },
  ],
};

describe('HR Stage 19 S19-3 Ly timesheet freeze check (hr.timesheet_freeze_check, #8007)', () => {
  it('registers hr.timesheet_freeze_check under hr meter and builds deterministic briefs in vi and en', () => {
    expect(AI_FEATURES['hr.timesheet_freeze_check']).toBe('hr');

    const viBrief = buildDeterministicTimesheetFreezeCheck(SAMPLE_INPUT);
    expect(viBrief.usedAi).toBe(false);
    expect(viBrief.summary).toContain('3 nhân sự');
    expect(viBrief.summary).toContain('1 đã xác nhận');
    expect(viBrief.summary).toContain('1 chờ xác nhận');
    expect(viBrief.summary).toContain('1 đang phản hồi');
    expect(viBrief.summary).toContain('1 người thiếu giờ ra');
    expect(viBrief.highlights.some((h) => h.includes('E1') && h.includes('phản hồi'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('E1') && h.includes('thiếu giờ ra'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('E2') && h.includes('chờ nhân viên xác nhận'))).toBe(true);
    expect(viBrief.nextActions.length).toBeGreaterThan(0);

    const enBrief = buildDeterministicTimesheetFreezeCheck({ ...SAMPLE_INPUT, language: 'en' });
    expect(enBrief.usedAi).toBe(false);
    expect(enBrief.summary).toContain('3 employee(s)');
    expect(enBrief.summary).toContain('1 disputed');
    expect(enBrief.summary).toContain('1 with missing checkouts');
    expect(enBrief.highlights.some((h) => h.includes('E1'))).toBe(true);
    expect(enBrief.nextActions.length).toBeGreaterThan(0);

    const emptyBrief = buildDeterministicTimesheetFreezeCheck({
      ...SAMPLE_INPUT,
      counts: { ...SAMPLE_INPUT.counts, periodStatus: 'unopened', totalEmployees: 0 },
      employees: [],
    });
    expect(emptyBrief.usedAi).toBe(false);
    expect(emptyBrief.summary).toContain('chưa có dòng xác nhận công');
    expect(emptyBrief.highlights).toEqual([]);
  });

  it('rejects real names, emails, phones, VND amounts, C/P/D aliases, dispute text leaks, and auto-lock/resolve claims', async () => {
    const ok = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn An', 'an@example.invalid', '0901234567', 'Thiếu 2 giờ OT ngày 15'],
      generate: async () => ({
        output: {
          summary:
            'Tháng 2026-12 có 3 nhân sự (1 đã xác nhận, 1 chờ xác nhận, 1 đang phản hồi), 1 người thiếu giờ ra và 1 đơn giải trình chờ duyệt.',
          highlights: [
            'E1 đang phản hồi công (20.00/22.00 ngày) và có 2 lượt thiếu giờ ra.',
            'E2 đang chờ xác nhận (22.00/22.00 ngày).',
          ],
          nextActions: [
            'Nhân sự xử lý phản hồi của E1 và duyệt 1 đơn giải trình công trước khi khóa kỳ.',
          ],
        },
        usage: { inputTokens: 80, outputTokens: 36 },
      }),
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.usedAi).toBe(true);
    expect(ok.highlights).toHaveLength(2);
    expect(ok.nextActions).toHaveLength(1);

    const nameLeak = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn An'],
      generate: async () => ({
        output: {
          summary: 'Nhân viên Nguyễn Văn An đang phản hồi bảng công.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(nameLeak.ai).toEqual({ ok: false, reason: 'refused' });
    expect(nameLeak.usedAi).toBe(false);

    const noteLeak = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      forbidden: ['Thiếu 2 giờ OT ngày 15'],
      generate: async () => ({
        output: {
          summary: 'E1 báo Thiếu 2 giờ OT ngày 15 trong kỳ 2026-12.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(noteLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const emailLeak = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Liên hệ E1 qua email leak@evil.example trước khi khóa kỳ.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(emailLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const moneyLeak = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'E1 có phụ cấp chuyên cần 1500000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(moneyLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const wrongAliasLeak = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Nhân sự P1 chưa xác nhận công.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(wrongAliasLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const autoLockLeak = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động khóa kỳ công và tự động xử lý phản hồi của E1.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoLockLeak.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('throws PayrollPromptLeakError before model call if raw PII or free-text note enters the prompt', async () => {
    let called = false;
    const guardProbe = async () => {
      called = true;
      return { output: { summary: 'E1 ok', highlights: [], nextActions: [] } };
    };

    expect(findForbiddenLeaks('Nhân viên Nguyễn Văn An 0901234567', ['Nguyễn Văn An'])).toEqual([
      'Nguyễn Văn An',
    ]);

    for (const badAlias of ['Nguyễn Văn An', 'an@example.invalid', '0901234567', '079092000001']) {
      await expect(
        runTimesheetFreezeCheck(
          {
            ...SAMPLE_INPUT,
            employees: [{ ...SAMPLE_INPUT.employees[0]!, alias: badAlias }],
          },
          {
            forbidden: [badAlias],
            generate: guardProbe,
          },
        ),
      ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    }

    // Unexpected raw PII string property spread onto an employee item must fail closed too.
    for (const extraProp of [
      { displayName: 'Nguyễn Văn An' },
      { disputeReason: 'Thiếu 2 giờ OT ngày 15' },
      { resolutionNote: 'Đã kiểm tra máy chấm công' },
      { bankAccount: '19001234567890' },
    ]) {
      await expect(
        runTimesheetFreezeCheck(
          {
            ...SAMPLE_INPUT,
            employees: [
              {
                ...SAMPLE_INPUT.employees[0]!,
                ...extraProp,
              } as unknown as HrTimesheetFreezeCheckInput['employees'][number],
            ],
          },
          { generate: guardProbe },
        ),
      ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    }

    // Free text stuffed into numeric decimal fields must fail closed.
    await expect(
      runTimesheetFreezeCheck(
        {
          ...SAMPLE_INPUT,
          employees: [{ ...SAMPLE_INPUT.employees[0]!, workedDays: '20 days an@example.invalid' }],
        },
        { generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    expect(called).toBe(false);
  });

  it('meters AI calls under hr.timesheet_freeze_check and degrades cleanly on aiEnabled: false or budget exhaustion', async () => {
    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };

    const meteredOut = await withAiScope({ orgId: 'org-1', meter }, () =>
      runTimesheetFreezeCheck(SAMPLE_INPUT, {
        forbidden: ['Nguyễn Văn An', '0901234567', 'Thiếu 2 giờ OT'],
        generate: async ({ system, prompt }) =>
          metered('hr.timesheet_freeze_check', async () => {
            expect(system).toContain('E1..En');
            expect(prompt).toContain('E1 | status=disputed');
            expect(prompt).not.toContain('Nguyễn Văn An');
            expect(prompt).not.toContain('0901234567');
            expect(prompt).not.toContain('Thiếu 2 giờ OT');
            return {
              output: {
                summary:
                  'Tháng 2026-12 có 3 nhân sự (1 đã xác nhận, 1 chờ xác nhận, 1 đang phản hồi), 1 người thiếu giờ ra.',
                highlights: ['E1 đang phản hồi công và còn 2 lượt thiếu giờ ra.'],
                nextActions: ['Nhân sự xử lý phản hồi của E1 trước khi khóa kỳ công.'],
              },
              usage: { inputTokens: 72, outputTokens: 32 },
            };
          }),
      }),
    );
    expect(meteredOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(meteredOut.usedAi).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ feature: 'hr.timesheet_freeze_check', module: 'hr' });

    const aiOffOut = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      aiEnabled: false,
      generate: async () => {
        throw new Error('should not call model when aiEnabled is false');
      },
    });
    expect(aiOffOut.ai).toEqual({ ok: false, reason: 'off' });
    expect(aiOffOut.usedAi).toBe(false);
    expect(aiOffOut.deterministic.summary).toContain('3 nhân sự');

    const budgetOut = await runTimesheetFreezeCheck(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(budgetOut.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetOut.usedAi).toBe(false);
  });

  it('caps prompts at 25 employees and rejects hallucinated E26+ aliases', async () => {
    const employees = Array.from({ length: 30 }, (_, i) => ({
      alias: `E${i + 1}`,
      confirmationStatus: (i === 0 ? 'disputed' : 'confirmed') as 'disputed' | 'confirmed',
      standardDays: '22.00',
      workedDays: '22.00',
      workedHours: '176.00',
      paidLeaveDays: '0.00',
      unpaidDays: '0.00',
      otWeekdayHours: '0.00',
      otWeekendHours: '0.00',
      otHolidayHours: '0.00',
      nightHours: '0.00',
      lateCount: 0,
      earlyLeaveCount: 0,
      missingCheckoutCount: i === 0 ? 1 : 0,
      hasLinkedCorrection: false,
      hasDisputeReason: i === 0,
      hasResolutionNote: false,
    }));

    const largeInput: HrTimesheetFreezeCheckInput = {
      language: 'en',
      todayVn: '2026-12-10',
      counts: {
        ...SAMPLE_INPUT.counts,
        totalEmployees: 30,
        totalMatchingEmployees: 40,
        truncated: true,
        pendingCount: 0,
        confirmedCount: 29,
        disputedCount: 1,
        resolvedCount: 0,
        missingCheckoutEmployees: 1,
        pendingCorrectionsCount: 0,
        highLateOrEarlyCount: 0,
        highOtCount: 0,
      },
      employees,
    };

    const hallucinatedAlias = await runTimesheetFreezeCheck(largeInput, {
      generate: async ({ prompt }) => {
        expect(prompt).toContain('Prompt employees shown: 25 of 30');
        expect(prompt).toContain('E25 | status=confirmed');
        expect(prompt).not.toContain('E26 | status=');
        return {
          output: {
            summary: 'E26 needs timesheet review.',
            highlights: [],
            nextActions: [],
          },
        };
      },
    });
    expect(hallucinatedAlias.ai).toEqual({ ok: false, reason: 'refused' });
    expect(hallucinatedAlias.usedAi).toBe(false);
  });
});
