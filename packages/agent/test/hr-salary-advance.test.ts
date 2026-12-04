// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for HR Stage 10B (#6406, S10-2) Ly salary advance summary (`hr.salary_advance_summary`).
import { describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  PayrollPromptLeakError,
  buildDeterministicSalaryAdvanceSummary,
  createHrSalaryAdvanceSummaryGenerator,
  summarizeSalaryAdvanceWithLy,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrSalaryAdvanceSummaryInput,
} from '../src/index.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000701';

function sampleInput(overrides: Partial<HrSalaryAdvanceSummaryInput> = {}): HrSalaryAdvanceSummaryInput {
  return {
    language: 'vi',
    pseudonym: 'E1',
    capBasisKind: 'agreed_policy',
    advanceReasonKind: 'general',
    preview: {
      month: '2026-04',
      monthlySalaryBasis: '10000000',
      capPolicyPercent: '50',
      capMode: 'reject',
      statutoryMaxAmount: '5000000',
      earnedDays: '13',
      standardWorkingDays: '26',
      earnedSalaryEstimate: '5000000',
      activeUnOffsetBalance: '1000000',
      requestedAmount: '3000000',
      projectedTotalExposure: '4000000',
      remainingCapHeadroom: '4000000',
      exceedsStatutoryCap: false,
      exceedsEarnedWage: false,
      blockedByCap: false,
      payrollRunLocked: false,
      estimatedGross: '10000000',
      estimatedNetBeforeAdvance: '8950000',
      estimatedNetAfterFirstInstallment: '7450000',
      firstInstallmentAmount: '1500000',
      netBelowZero: false,
      installmentSchedule: [
        { installmentNo: 1, month: '2026-04', amount: '1500000' },
        { installmentNo: 2, month: '2026-05', amount: '1500000' },
      ],
    },
    ...overrides,
  };
}

describe('Stage 10B Ly salary advance summary (hr.salary_advance_summary, #6406)', () => {
  it('registers hr.salary_advance_summary under the hr AI budget bucket and builds deterministic fallbacks accurately', () => {
    expect(AI_FEATURES['hr.salary_advance_summary']).toBe('hr');

    const detViGeneral = buildDeterministicSalaryAdvanceSummary(sampleInput({ language: 'vi', capBasisKind: 'agreed_policy' }));
    expect(detViGeneral.summary).toContain('101(1)');
    expect(detViGeneral.summary).toContain('chế độ từ chối');
    expect(detViGeneral.summary).toContain('5,000,000 VND');
    expect(detViGeneral.summary).toContain('4,000,000 VND');
    expect(detViGeneral.summary).not.toMatch(/Decree 145|Nghị định 145|102/);
    expect(detViGeneral.highlights).toHaveLength(4);

    const detEnCivic = buildDeterministicSalaryAdvanceSummary(
      sampleInput({
        language: 'en',
        capBasisKind: 'statutory_civic_duty',
        advanceReasonKind: 'civic_duty',
        preview: {
          ...sampleInput().preview,
          capPolicyPercent: '100',
          statutoryMaxAmount: '10000000',
          remainingCapHeadroom: '9000000',
        },
      }),
    );
    expect(detEnCivic.summary).toContain('Art. 101(2)');
    expect(detEnCivic.summary).toContain('10,000,000 VND');
    expect(detEnCivic.summary).toContain('Informational');
  });

  it('throws PayrollPromptLeakError when forbidden real names appear in prompt payload and rejects leaked/ungrounded outputs', async () => {
    await expect(
      summarizeSalaryAdvanceWithLy(
        sampleInput({
          preview: {
            ...sampleInput().preview,
            month: 'Nguyen Thi Lan Canary',
          },
        }),
        {
          forbidden: ['Nguyen Thi Lan Canary'],
          generate: async () => ({
            output: { summary: 'Unused', highlights: ['Unused'] },
          }),
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    const leakOut = await summarizeSalaryAdvanceWithLy(sampleInput(), {
      forbidden: ['Nguyen Thi Lan Canary'],
      generate: async () => ({
        output: {
          summary: 'Nguyen Thi Lan Canary xin tạm ứng 3,000,000 VND.',
          highlights: ['Hạn mức 5,000,000 VND.'],
        },
      }),
    });
    expect(leakOut.ai).toEqual({ ok: false, reason: 'refused' });
    expect(leakOut.summary).toBeNull();

    const wrongAliasOut = await summarizeSalaryAdvanceWithLy(sampleInput(), {
      generate: async () => ({
        output: {
          summary: 'E2 xin tạm ứng 3,000,000 VND.',
          highlights: ['Hạn mức 5,000,000 VND.'],
        },
      }),
    });
    expect(wrongAliasOut.ai).toEqual({ ok: false, reason: 'refused' });

    // Consecutive unauthorized alias at index 0 must also be rejected (no sticky /g lastIndex).
    const consecutiveAliasOut = await summarizeSalaryAdvanceWithLy(sampleInput(), {
      generate: async () => ({
        output: {
          summary: 'P1 xin tạm ứng 3,000,000 VND.',
          highlights: ['Hạn mức 5,000,000 VND.'],
        },
      }),
    });
    expect(consecutiveAliasOut.ai).toEqual({ ok: false, reason: 'refused' });

    const ungroundedOut = await summarizeSalaryAdvanceWithLy(sampleInput(), {
      generate: async () => ({
        output: {
          summary: 'E1 được tạm ứng tối đa 99,999,000 VND.',
          highlights: ['Hạn mức 5,000,000 VND.'],
        },
      }),
    });
    expect(ungroundedOut.ai).toEqual({ ok: false, reason: 'refused' });

    const scaledWordOut = await summarizeSalaryAdvanceWithLy(sampleInput(), {
      generate: async () => ({
        output: {
          summary: 'E1 xin tạm ứng 3 triệu đồng.',
          highlights: ['Hạn mức 5,000,000 VND.'],
        },
      }),
    });
    expect(scaledWordOut.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('requires withAiScope + metered and handles off, no_data, budget, rate_limited, and valid AI output cleanly', async () => {
    const gen = createHrSalaryAdvanceSummaryGenerator({
      baseURL: 'https://model.example/v1',
      apiKey: 'test-key',
      model: 'test-model',
    });
    await expect(gen({ system: 's', prompt: 'p' })).rejects.toBeInstanceOf(AiMeterMissingError);

    const exhaustingMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
      record: async () => {},
    };
    const budgetOutcome = await withAiScope({ orgId: ORG_ID, meter: exhaustingMeter }, () =>
      summarizeSalaryAdvanceWithLy(sampleInput(), { generate: gen }),
    );
    expect(budgetOutcome.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetOutcome.summary).toBeNull();
    expect(budgetOutcome.deterministicSummary).toContain('5,000,000 VND');

    const offOutcome = await summarizeSalaryAdvanceWithLy(sampleInput(), { generate: null });
    expect(offOutcome.ai).toEqual({ ok: false, reason: 'off' });

    const noDataOutcome = await summarizeSalaryAdvanceWithLy(
      sampleInput({
        preview: {
          ...sampleInput().preview,
          monthlySalaryBasis: '0',
          requestedAmount: '0',
        },
      }),
      { generate: vi.fn() },
    );
    expect(noDataOutcome.ai).toEqual({ ok: false, reason: 'no_data' });

    const rateLimitedOutcome = await summarizeSalaryAdvanceWithLy(sampleInput(), {
      generate: async () => {
        const err = new Error('Too Many Requests') as Error & { status: number };
        err.status = 429;
        throw err;
      },
    });
    expect(rateLimitedOutcome.ai).toEqual({ ok: false, reason: 'rate_limited' });

    const seenCalls: AiCall[] = [];
    const trackingMeter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        seenCalls.push(call);
      },
    };
    const reader = new InboxReader(
      { baseURL: 'https://model.example/v1', apiKey: 'test-key', model: 'test-model' },
      {
        hrSalaryAdvanceSummary: async () => ({
          output: {
            summary: 'E1 đề nghị 3,000,000 VND trên cơ sở 10,000,000 VND (mức chính sách 50% là 5,000,000 VND), chia 2 kỳ.',
            highlights: ['Tổng dư dự kiến 4,000,000 VND vẫn trong mức 5,000,000 VND.', 'Thực nhận kỳ đầu tham khảo 8,950,000 VND -> 7,450,000 VND.'],
          },
          usage: { inputTokens: 120, outputTokens: 45 },
        }),
      },
    );
    const okRes = await withAiScope({ orgId: ORG_ID, meter: trackingMeter }, () =>
      reader.hrSalaryAdvanceSummary(sampleInput()),
    );
    expect(okRes.ai).toEqual({ ok: true });
    expect(okRes.summary).toContain('E1 đề nghị 3,000,000 VND');
    expect(okRes.highlights).toHaveLength(2);
    expect(seenCalls).toHaveLength(0);
  });
});
