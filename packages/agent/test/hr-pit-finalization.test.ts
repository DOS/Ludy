// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 13C Ly PIT finalization readiness assistant (`hr.pit_finalization_summary`, #6742).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicPitFinalizationSummary,
  metered,
  summarizePitFinalization,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrPitFinalizationSummaryInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrPitFinalizationSummaryInput = {
  language: 'vi',
  taxYear: 2026,
  todayVn: '2026-12-15',
  counts: {
    total: 4,
    eligible: 2,
    ineligible: 1,
    unverified: 1,
    authorized: 1,
    pendingEmployee: 1,
    pendingSign: 0,
    notRequested: 1,
    declinedOrNotApplicable: 1,
    certificate03Issued: 0,
  },
  items: [
    {
      alias: 'E1',
      eligibilityStatus: 'eligible',
      authorizationStatus: 'authorized',
      continuous12m: true,
      singleIncomeAttested: true,
      certificate03Issued: false,
      hasSignEnvelope: true,
      erased: false,
    },
    {
      alias: 'E2',
      eligibilityStatus: 'eligible',
      authorizationStatus: 'pending_employee',
      continuous12m: true,
      singleIncomeAttested: true,
      certificate03Issued: false,
      hasSignEnvelope: false,
      erased: false,
    },
    {
      alias: 'E3',
      eligibilityStatus: 'unverified',
      authorizationStatus: 'not_requested',
      continuous12m: true,
      singleIncomeAttested: false,
      certificate03Issued: false,
      hasSignEnvelope: false,
      erased: false,
    },
    {
      alias: 'E4',
      eligibilityStatus: 'ineligible_mid_year',
      authorizationStatus: 'not_applicable',
      continuous12m: false,
      singleIncomeAttested: false,
      certificate03Issued: false,
      hasSignEnvelope: false,
      erased: false,
    },
  ],
};

describe('HR Stage 13C PIT finalization summary assistant (hr.pit_finalization_summary, #6742)', () => {
  it('registers hr.pit_finalization_summary under hr meter and builds deterministic fallbacks in vi and en', () => {
    expect(AI_FEATURES['hr.pit_finalization_summary']).toBe('hr');

    const viOut = buildDeterministicPitFinalizationSummary(SAMPLE_INPUT);
    expect(viOut.summary).toContain('2026');
    expect(viOut.summary).toContain('1/4');
    expect(viOut.highlights.some((h) => h.includes('E2'))).toBe(true);
    expect(viOut.highlights.some((h) => h.includes('E4'))).toBe(true);

    const enOut = buildDeterministicPitFinalizationSummary({ ...SAMPLE_INPUT, language: 'en' });
    expect(enOut.summary).toContain('1/4 employee(s) authorized');
    expect(enOut.highlights.some((h) => h.includes('E3'))).toBe(true);
  });

  it('accepts clean pseudonymized E1..En output and refuses real names, VND amounts, tax codes, or auto-filing claims', async () => {
    const ok = await summarizePitFinalization(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Thị Minh Ánh', '079123456789'],
      generate: async () => ({
        output: {
          summary:
            'Năm 2026 tính đến 2026-12-15 có 1/4 nhân sự đã ủy quyền 08/UQ-QTT-TNCN và 1 nhân sự chờ tạo hoặc gửi ký.',
          highlights: [
            'E2 đã cam kết thu nhập một nơi, sẵn sàng gửi ký 08/UQ-QTT-TNCN.',
            'E4 thuộc diện tự quyết toán, cần đánh dấu cấp chứng từ 03/TNCN.',
          ],
        },
        usage: { inputTokens: 80, outputTokens: 40 },
      }),
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.highlights).toHaveLength(2);

    const nameLeak = await summarizePitFinalization(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Thị Minh Ánh'],
      generate: async () => ({
        output: {
          summary: 'Nhân viên Nguyễn Thị Minh Ánh đã hoàn tất 08/UQ-QTT-TNCN.',
          highlights: [],
        },
      }),
    });
    expect(nameLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const moneyLeak = await summarizePitFinalization(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Tổng thu nhập 25000000 đồng cho 4 nhân sự.',
          highlights: [],
        },
      }),
    });
    expect(moneyLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const autoFileOut = await summarizePitFinalization(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động nộp tờ khai quyết toán thuế cho 1 nhân sự.',
          highlights: [],
        },
      }),
    });
    expect(autoFileOut.ai).toEqual({ ok: false, reason: 'refused' });

    const aliasLeak = await summarizePitFinalization(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Nhân sự P1 chưa có cam kết.',
          highlights: [],
        },
      }),
    });
    expect(aliasLeak.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('throws PayrollPromptLeakError when forbidden PII enters the prompt and meters AI calls through withAiScope', async () => {
    await expect(
      summarizePitFinalization(
        {
          ...SAMPLE_INPUT,
          items: [
            {
              alias: 'E1',
              eligibilityStatus: 'Nguyễn Thị Bí Mật',
              authorizationStatus: 'pending_employee',
              continuous12m: true,
              singleIncomeAttested: true,
              certificate03Issued: false,
              hasSignEnvelope: false,
              erased: false,
            },
          ],
        },
        {
          forbidden: ['Nguyễn Thị Bí Mật'],
          generate: async () => ({
            output: { summary: 'E1 ok', highlights: [] },
          }),
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };

    const meteredOut = await withAiScope({ orgId: 'org-1', meter }, () =>
      summarizePitFinalization(SAMPLE_INPUT, {
        generate: async ({ system, prompt }) =>
          metered('hr.pit_finalization_summary', async () => {
            expect(system).toContain('08/UQ-QTT-TNCN');
            expect(prompt).toContain('Tax year: 2026');
            return {
              output: {
                summary: 'Năm 2026 có 1/4 nhân sự đã ủy quyền 08/UQ-QTT-TNCN.',
                highlights: ['E2 cần gửi ký 08/UQ-QTT-TNCN.'],
              },
              usage: { inputTokens: 60, outputTokens: 25 },
            };
          }),
      }),
    );
    expect(meteredOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ feature: 'hr.pit_finalization_summary', module: 'hr' });

    const budgetOut = await summarizePitFinalization(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(budgetOut.ai).toEqual({ ok: false, reason: 'budget' });

    const offOut = await summarizePitFinalization(SAMPLE_INPUT, { generate: null });
    expect(offOut.ai).toEqual({ ok: false, reason: 'off' });
  });
});
