// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 18 S18-3 Ly weekly shift schedule check (`hr.shift_schedule_check`, #7866).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicShiftScheduleCheck,
  findForbiddenLeaks,
  metered,
  runShiftScheduleCheck,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrShiftScheduleCheckInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrShiftScheduleCheckInput = {
  language: 'vi',
  todayVn: '2026-12-09',
  counts: {
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    totalEmployees: 3,
    totalMatchingEmployees: 3,
    truncated: false,
    totalAssignments: 5,
    draftCount: 2,
    publishedCount: 3,
    openSlotsCount: 1,
    unfilledSlotsCount: 1,
    pendingOpenClaimsCount: 1,
    restConflictCount: 1,
    nightShiftCount: 3,
    nightImbalanceCount: 1,
    nearOtCapCount: 1,
    exceedsOtCapCount: 0,
  },
  employees: [
    {
      alias: 'E1',
      shiftCount: 3,
      draftCount: 1,
      nightShiftCount: 3,
      restConflictCount: 1,
      annualOtHoursUsed: 170,
      annualOtLimitHours: 200,
      otCapPercent: 85,
      nearOtCap: true,
      exceedsOtCap: false,
      shiftCodes: ['CA_DEM', 'CA_SANG'],
      dates: ['2026-12-07', '2026-12-08', '2026-12-09'],
    },
    {
      alias: 'E2',
      shiftCount: 1,
      draftCount: 1,
      nightShiftCount: 0,
      restConflictCount: 0,
      annualOtHoursUsed: 40,
      annualOtLimitHours: 200,
      otCapPercent: 20,
      nearOtCap: false,
      exceedsOtCap: false,
      shiftCodes: ['CA_HC'],
      dates: ['2026-12-10'],
    },
    {
      alias: 'E3',
      shiftCount: 1,
      draftCount: 0,
      nightShiftCount: 0,
      restConflictCount: 0,
      annualOtHoursUsed: 10,
      annualOtLimitHours: 200,
      otCapPercent: 5,
      nearOtCap: false,
      exceedsOtCap: false,
      shiftCodes: ['CA_SANG'],
      dates: ['2026-12-11'],
    },
  ],
  openSlots: [
    {
      workDate: '2026-12-12',
      shiftCode: 'CA_CHIEU',
      slotsNeeded: 2,
      remainingSlots: 1,
      pendingClaimsCount: 1,
    },
  ],
};

describe('HR Stage 18 S18-3 Ly shift schedule check (hr.shift_schedule_check, #7866)', () => {
  it('registers hr.shift_schedule_check under hr meter and builds deterministic briefs in vi and en', () => {
    expect(AI_FEATURES['hr.shift_schedule_check']).toBe('hr');

    const viBrief = buildDeterministicShiftScheduleCheck(SAMPLE_INPUT);
    expect(viBrief.usedAi).toBe(false);
    expect(viBrief.summary).toContain('5 ca phân công');
    expect(viBrief.summary).toContain('2 nháp');
    expect(viBrief.summary).toContain('1 ca trống chưa đủ');
    expect(viBrief.summary).toContain('1 lỗi nghỉ < 12 giờ');
    expect(viBrief.highlights.some((h) => h.includes('E1') && h.includes('12 giờ'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('E1') && h.includes('170/200'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('CA_CHIEU'))).toBe(true);
    expect(viBrief.nextActions.length).toBeGreaterThan(0);

    const enBrief = buildDeterministicShiftScheduleCheck({ ...SAMPLE_INPUT, language: 'en' });
    expect(enBrief.usedAi).toBe(false);
    expect(enBrief.summary).toContain('5 assignment(s)');
    expect(enBrief.summary).toContain('1 unfilled open slot(s)');
    expect(enBrief.summary).toContain('1 < 12h rest gap(s)');
    expect(enBrief.highlights.some((h) => h.includes('E1'))).toBe(true);
    expect(enBrief.nextActions.length).toBeGreaterThan(0);
  });

  it('rejects real names, emails, phones, VND amounts, C/P/D aliases, and auto-publish/approve claims in LLM output', async () => {
    const ok = await runShiftScheduleCheck(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn An', 'an@example.invalid', '0901234567'],
      generate: async () => ({
        output: {
          summary:
            'Tuần 2026-12-07 đến 2026-12-13 có 5 ca phân công (2 nháp), 1 ca trống chưa đủ và 1 lỗi nghỉ dưới 12 giờ.',
          highlights: [
            'E1 có 1 lần nghỉ giữa ca dưới 12 giờ và đã dùng 170/200 giờ OT năm (85%).',
            'Ngày 2026-12-12 (CA_CHIEU) còn 1 ca trống và 1 đăng ký chờ duyệt.',
          ],
          nextActions: [
            'Quản lý điều chỉnh ca của E1 để đủ 12 giờ nghỉ và duyệt đăng ký ca trống trước khi phát hành tuần.',
          ],
        },
        usage: { inputTokens: 85, outputTokens: 40 },
      }),
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.usedAi).toBe(true);
    expect(ok.highlights).toHaveLength(2);
    expect(ok.nextActions).toHaveLength(1);

    const nameLeak = await runShiftScheduleCheck(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn An'],
      generate: async () => ({
        output: {
          summary: 'Nhân viên Nguyễn Văn An có 1 lỗi nghỉ dưới 12 giờ.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(nameLeak.ai).toEqual({ ok: false, reason: 'refused' });
    expect(nameLeak.usedAi).toBe(false);

    const emailLeak = await runShiftScheduleCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Liên hệ E1 qua email leak@evil.example để đổi ca.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(emailLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const moneyLeak = await runShiftScheduleCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'E1 có phụ cấp ca đêm 1500000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(moneyLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const wrongAliasLeak = await runShiftScheduleCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Ứng viên C1 đang chờ xếp ca.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(wrongAliasLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const autoPublishLeak = await runShiftScheduleCheck(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động phát hành lịch tuần và tự động duyệt ca trống cho E1.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoPublishLeak.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('throws PayrollPromptLeakError before model call if raw PII enters the prompt', async () => {
    let called = false;
    const guardProbe = async () => {
      called = true;
      return { output: { summary: 'E1 ok', highlights: [], nextActions: [] } };
    };

    expect(findForbiddenLeaks('Nhân viên Nguyễn Văn An 0901234567', ['Nguyễn Văn An'])).toEqual([
      'Nguyễn Văn An',
    ]);

    for (const badAlias of [
      'Nguyễn Văn An',
      'an@example.invalid',
      '0901234567',
      '079092000001',
    ]) {
      await expect(
        runShiftScheduleCheck(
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
    await expect(
      runShiftScheduleCheck(
        {
          ...SAMPLE_INPUT,
          employees: [
            {
              ...SAMPLE_INPUT.employees[0]!,
              displayName: 'Nguyễn Văn An',
            } as unknown as HrShiftScheduleCheckInput['employees'][number],
          ],
        },
        { generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    expect(called).toBe(false);
  });

  it('meters AI calls under hr.shift_schedule_check and degrades cleanly on aiEnabled: false or budget exhaustion', async () => {
    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };

    const meteredOut = await withAiScope({ orgId: 'org-1', meter }, () =>
      runShiftScheduleCheck(SAMPLE_INPUT, {
        forbidden: ['Nguyễn Văn An', '0901234567'],
        generate: async ({ system, prompt }) =>
          metered('hr.shift_schedule_check', async () => {
            expect(system).toContain('E1..En');
            expect(prompt).toContain('E1 | shifts=3');
            expect(prompt).not.toContain('Nguyễn Văn An');
            expect(prompt).not.toContain('0901234567');
            return {
              output: {
                summary:
                  'Tuần 2026-12-07 đến 2026-12-13 có 5 ca phân công (2 nháp), E1 có 1 lỗi nghỉ dưới 12 giờ.',
                highlights: ['E1 đạt 170/200 giờ OT năm (85%).'],
                nextActions: ['Quản lý kiểm tra lịch E1 trước khi phát hành tuần.'],
              },
              usage: { inputTokens: 70, outputTokens: 30 },
            };
          }),
      }),
    );
    expect(meteredOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(meteredOut.usedAi).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ feature: 'hr.shift_schedule_check', module: 'hr' });

    const aiOffOut = await runShiftScheduleCheck(SAMPLE_INPUT, {
      aiEnabled: false,
      generate: async () => {
        throw new Error('should not call model when aiEnabled is false');
      },
    });
    expect(aiOffOut.ai).toEqual({ ok: false, reason: 'off' });
    expect(aiOffOut.usedAi).toBe(false);
    expect(aiOffOut.deterministic.summary).toContain('5 ca phân công');

    const budgetOut = await runShiftScheduleCheck(SAMPLE_INPUT, {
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
      shiftCount: 2,
      draftCount: 1,
      nightShiftCount: i === 0 ? 2 : 0,
      restConflictCount: 0,
      annualOtHoursUsed: 20,
      annualOtLimitHours: 200,
      otCapPercent: 10,
      nearOtCap: false,
      exceedsOtCap: false,
      shiftCodes: ['CA_HC'],
      dates: ['2026-12-07', '2026-12-08'],
    }));

    const largeInput: HrShiftScheduleCheckInput = {
      language: 'en',
      todayVn: '2026-12-09',
      counts: {
        ...SAMPLE_INPUT.counts,
        totalEmployees: 30,
        totalMatchingEmployees: 40,
        truncated: true,
        totalAssignments: 60,
        draftCount: 30,
        publishedCount: 30,
      },
      employees,
      openSlots: [],
    };

    const hallucinatedAlias = await runShiftScheduleCheck(largeInput, {
      generate: async ({ prompt }) => {
        expect(prompt).toContain('Prompt employees shown: 25 of 30');
        expect(prompt).toContain('E25 | shifts=2');
        expect(prompt).not.toContain('E26 | shifts=');
        return {
          output: {
            summary: 'E26 needs schedule review.',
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
