// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 10C Ly coworker (`hr.asset_clearance_summary`, #6407).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicAssetClearanceSummary,
  summarizeAssetClearance,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrAssetClearanceSummaryInput,
} from '../src/index.ts';

function sampleInput(): HrAssetClearanceSummaryInput {
  return {
    language: 'vi',
    asOfDate: '2026-12-04',
    departmentName: 'Kỹ thuật',
    jobTitle: 'Kỹ sư Phần mềm',
    employeeStatus: 'active',
    unreturnedCount: 2,
    overdueCount: 1,
    unacknowledgedCount: 1,
    returnedCount: 1,
    lostWaivedCount: 0,
    unreturnedItems: [
      {
        assetCode: 'TS-MBP-10',
        assetName: 'MacBook Pro 14 M4',
        handedOverOn: '2026-01-15',
        returnDueOn: '2026-11-30',
        overdue: true,
        acknowledged: true,
        conditionOnIssue: 'Mới 100%, nguyên hộp',
      },
      {
        assetCode: 'TS-MON-11',
        assetName: 'Dell UltraSharp 27',
        handedOverOn: '2026-02-01',
        returnDueOn: '2026-12-20',
        overdue: false,
        acknowledged: false,
        conditionOnIssue: 'Tốt',
      },
    ],
  };
}

describe('Stage 10C Ly asset clearance coworker (#6407)', () => {
  it('registers hr.asset_clearance_summary under hr meter family with 100% AI-off deterministic fallbacks', async () => {
    expect(AI_FEATURES['hr.asset_clearance_summary']).toBe('hr');

    const detVi = buildDeterministicAssetClearanceSummary(sampleInput(), 'vi');
    expect(detVi).toContain('2 tài sản chưa thu hồi');
    expect(detVi).toContain('1 tài sản quá hạn trả');
    expect(detVi).toContain('TS-MBP-10');

    const detEn = buildDeterministicAssetClearanceSummary(
      { ...sampleInput(), unreturnedCount: 0, overdueCount: 0, unacknowledgedCount: 0, unreturnedItems: [] },
      'en',
    );
    expect(detEn).toContain('0 unreturned assets');

    const offRes = await summarizeAssetClearance(sampleInput(), { generate: null });
    expect(offRes).toEqual({ summary: null, ai: { ok: false, reason: 'off' } });
  });

  it('enforces P1 pseudonymization, leak refusal, and injection/autonomous-action guards', async () => {
    await expect(
      summarizeAssetClearance(sampleInput(), {
        forbidden: ['Nguyễn Văn An'],
        generate: async () => ({
          output: { summary: 'P1 còn 2 tài sản.' },
        }),
      }),
    ).resolves.toMatchObject({ ai: { ok: true, reason: 'ok' } });

    let scrubbedPrompt = '';
    const scrubbedInput: HrAssetClearanceSummaryInput = {
      ...sampleInput(),
      unreturnedItems: [
        {
          ...sampleInput().unreturnedItems[0]!,
          conditionOnIssue: 'Giao cho Nguyễn Văn An ngày 15/01',
        },
      ],
    };
    const scrubbedRes = await summarizeAssetClearance(scrubbedInput, {
      forbidden: ['Nguyễn Văn An'],
      generate: async ({ prompt }) => {
        scrubbedPrompt = prompt;
        return { output: { summary: 'P1 còn 2 tài sản.' } };
      },
    });
    expect(scrubbedRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(scrubbedPrompt).not.toContain('Nguyễn Văn An');

    const leakedInput: HrAssetClearanceSummaryInput = {
      ...sampleInput(),
      unreturnedItems: [
        {
          ...sampleInput().unreturnedItems[0]!,
          returnDueOn: 'Nguyễn Văn An',
        },
      ],
    };
    let called = false;
    await expect(
      summarizeAssetClearance(leakedInput, {
        forbidden: ['Nguyễn Văn An'],
        generate: async () => {
          called = true;
          return { output: { summary: 'Never called' } };
        },
      }),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);

    // Rejects hallucinated numbers or autonomous deduction directives.
    const hallucinated = await summarizeAssetClearance(sampleInput(), {
      generate: async () => ({
        output: { summary: 'P1 còn 99 tài sản và cần tự động trừ lương 5000000 VND.' },
      }),
    });
    expect(hallucinated).toEqual({ summary: null, ai: { ok: false, reason: 'refused' } });
  });

  it('tracks metered usage and degrades cleanly on budget exhaustion and rate limits', async () => {
    const calls: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        calls.push(call);
      },
    };

    const used = await withAiScope({ orgId: 'org-1', meter }, () =>
      summarizeAssetClearance(sampleInput(), {
        generate: async () => ({
          output: { summary: 'P1 hiện còn 2 tài sản chưa thu hồi, trong đó có 1 tài sản quá hạn (TS-MBP-10) và 1 tài sản chưa xác nhận nhận (TS-MON-11); nhân sự cần xác nhận trước khi chốt nghỉ việc.' },
          usage: { inputTokens: 120, outputTokens: 45 },
        }),
      }),
    );
    expect(used.ai).toEqual({ ok: true, reason: 'ok' });
    expect(used.summary).toContain('TS-MBP-10');

    const budgetOut = await summarizeAssetClearance(sampleInput(), {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(budgetOut).toEqual({ summary: null, ai: { ok: false, reason: 'budget' } });

    const rateOut = await summarizeAssetClearance(sampleInput(), {
      generate: async () => {
        const err = new Error('Too many requests') as Error & { status?: number };
        err.status = 429;
        throw err;
      },
    });
    expect(rateOut).toEqual({ summary: null, ai: { ok: false, reason: 'rate_limited' } });
    expect(calls).toHaveLength(0);
  });
});
