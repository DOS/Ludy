// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 16C Ly contractor PIT compliance assistant (`hr.contractor_payout_check`, #7408).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicContractorCheck,
  findForbiddenLeaks,
  metered,
  summarizeContractorCompliance,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrContractorCheckInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrContractorCheckInput = {
  language: 'vi',
  taxYear: 2026,
  todayVn: '2026-12-09',
  counts: {
    totalContractors: 3,
    activeContractors: 3,
    residentCount: 2,
    nonResidentCount: 1,
    missingTaxCodeCount: 1,
    missingNationalIdCount: 1,
    active08CkCount: 1,
    over2MTaxableWithoutExemptionCount: 1,
    nonResidentZeroPitCount: 1,
    monthlySplitWarningCount: 1,
    totalApprovedOrPaidPayouts: 4,
    draftPayoutCount: 1,
  },
  contractors: [
    {
      alias: 'C1',
      residencyStatus: 'resident',
      status: 'active',
      missingTaxCode: false,
      missingNationalId: false,
      hasActive08Ck: true,
      hasMonthlySplitWarning: false,
      payoutCount: 2,
      draftPayoutCount: 0,
      over2MTaxableWithoutExemptionCount: 0,
      nonResidentZeroPitCount: 0,
      erased: false,
    },
    {
      alias: 'C2',
      residencyStatus: 'resident',
      status: 'active',
      missingTaxCode: true,
      missingNationalId: false,
      hasActive08Ck: false,
      hasMonthlySplitWarning: true,
      payoutCount: 1,
      draftPayoutCount: 1,
      over2MTaxableWithoutExemptionCount: 1,
      nonResidentZeroPitCount: 0,
      erased: false,
    },
    {
      alias: 'C3',
      residencyStatus: 'non_resident',
      status: 'active',
      missingTaxCode: false,
      missingNationalId: true,
      hasActive08Ck: false,
      hasMonthlySplitWarning: false,
      payoutCount: 1,
      draftPayoutCount: 0,
      over2MTaxableWithoutExemptionCount: 0,
      nonResidentZeroPitCount: 1,
      erased: false,
    },
  ],
};

describe('HR Stage 16C Ly contractor PIT compliance check (hr.contractor_payout_check, #7408)', () => {
  it('registers hr.contractor_payout_check under hr meter and builds deterministic fallbacks in vi and en', () => {
    expect(AI_FEATURES['hr.contractor_payout_check']).toBe('hr');

    const viOut = buildDeterministicContractorCheck(SAMPLE_INPUT);
    expect(viOut.summary).toContain('2026');
    expect(viOut.summary).toContain('3 CTV');
    expect(viOut.highlights.some((h) => h.includes('C2'))).toBe(true);
    expect(viOut.highlights.some((h) => h.includes('C3'))).toBe(true);

    const enOut = buildDeterministicContractorCheck({ ...SAMPLE_INPUT, language: 'en' });
    expect(enOut.summary).toContain('3 contractor(s)');
    expect(enOut.highlights.some((h) => h.includes('C2'))).toBe(true);
    expect(enOut.highlights.some((h) => h.includes('C3'))).toBe(true);
  });

  it('rejects real names, VND amounts, scale words, E/P aliases, and auto-approval claims in LLM output', async () => {
    const ok = await summarizeContractorCompliance(SAMPLE_INPUT, {
      forbidden: ['Lê Thị Thanh Mai', '079092000001', '8234567890', '0071001234567', '15000000'],
      generate: async () => ({
        output: {
          summary:
            'Năm 2026 tính đến 2026-12-09 có 3 CTV, trong đó 1 thiếu MST và 1 lượt chi trả vượt ngưỡng chưa có 08/CK-TNCN.',
          highlights: [
            'C2 cần bổ sung MST và kiểm tra cảnh báo tách chi trả trong tháng.',
            'C3 là cá nhân không cư trú còn thiếu CCCD/hộ chiếu và khấu trừ 20%.',
          ],
        },
        usage: { inputTokens: 90, outputTokens: 45 },
      }),
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.highlights).toHaveLength(2);

    const nameLeak = await summarizeContractorCompliance(SAMPLE_INPUT, {
      forbidden: ['Lê Thị Thanh Mai'],
      generate: async () => ({
        output: {
          summary: 'CTV Lê Thị Thanh Mai đang thiếu MST.',
          highlights: [],
        },
      }),
    });
    expect(nameLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const moneyLeak = await summarizeContractorCompliance(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'C2 nhận 15000000 đồng nhưng chưa khấu trừ.',
          highlights: [],
        },
      }),
    });
    expect(moneyLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const scaleWordLeak = await summarizeContractorCompliance(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'C2 vượt ngưỡng hai triệu đồng trong tháng.',
          highlights: [],
        },
      }),
    });
    expect(scaleWordLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const wrongAliasLeak = await summarizeContractorCompliance(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Nhân sự E1 chưa có cam kết.',
          highlights: [],
        },
      }),
    });
    expect(wrongAliasLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const autoApproveLeak = await summarizeContractorCompliance(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động duyệt chi trả cho C1 và C2.',
          highlights: [],
        },
      }),
    });
    expect(autoApproveLeak.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('throws PayrollPromptLeakError and blocks findForbiddenLeaks if raw name, CCCD, MST, bank account, or money enters the prompt', async () => {
    let called = false;
    const guardProbe = async () => {
      called = true;
      return { output: { summary: 'C1 ok', highlights: [] } };
    };

    expect(findForbiddenLeaks('Hồ sơ Lê Thị Thanh Mai 079092000001', ['Lê Thị Thanh Mai'])).toEqual([
      'Lê Thị Thanh Mai',
    ]);

    // 1. Raw display name leaking into alias
    await expect(
      summarizeContractorCompliance(
        {
          ...SAMPLE_INPUT,
          contractors: [{ ...SAMPLE_INPUT.contractors[0]!, alias: 'Lê Thị Thanh Mai' }],
        },
        { forbidden: ['Lê Thị Thanh Mai'], generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);

    // 2. Raw CCCD / national ID leaking into prompt
    await expect(
      summarizeContractorCompliance(
        {
          ...SAMPLE_INPUT,
          contractors: [{ ...SAMPLE_INPUT.contractors[0]!, alias: '079092000001' }],
        },
        { forbidden: ['079092000001'], generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    // 3. Raw MST / tax code leaking into prompt
    await expect(
      summarizeContractorCompliance(
        {
          ...SAMPLE_INPUT,
          contractors: [{ ...SAMPLE_INPUT.contractors[0]!, alias: '8234567890' }],
        },
        { forbidden: ['8234567890'], generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    // 4. Raw bank account leaking into prompt
    await expect(
      summarizeContractorCompliance(
        {
          ...SAMPLE_INPUT,
          contractors: [{ ...SAMPLE_INPUT.contractors[0]!, alias: '0071001234567' }],
        },
        { forbidden: ['0071001234567'], generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    // 5. Raw payout money amount leaking into prompt
    await expect(
      summarizeContractorCompliance(
        {
          ...SAMPLE_INPUT,
          contractors: [{ ...SAMPLE_INPUT.contractors[0]!, alias: '15000000' }],
        },
        { forbidden: ['15000000'], generate: guardProbe },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);
  });

  it('meters AI calls under hr.contractor_payout_check and degrades cleanly on off or budget exhaustion', async () => {
    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };

    const meteredOut = await withAiScope({ orgId: 'org-1', meter }, () =>
      summarizeContractorCompliance(SAMPLE_INPUT, {
        forbidden: ['Lê Thị Thanh Mai', '079092000001', '8234567890', '0071001234567', '15000000'],
        generate: async ({ system, prompt }) =>
          metered('hr.contractor_payout_check', async () => {
            expect(system).toContain('05-2/BK-QTT-TNCN');
            expect(prompt).toContain('C1 | residency=resident');
            expect(prompt).not.toContain('Lê Thị Thanh Mai');
            expect(prompt).not.toContain('079092000001');
            expect(prompt).not.toContain('8234567890');
            expect(prompt).not.toContain('0071001234567');
            expect(prompt).not.toContain('15000000');
            return {
              output: {
                summary: 'Năm 2026 có 3 CTV: C2 cần bổ sung MST và kiểm tra tách chi trả, C3 cần kiểm tra khấu trừ 20%.',
                highlights: ['C2 thiếu MST và có cảnh báo tách chi trả trong tháng.'],
              },
              usage: { inputTokens: 70, outputTokens: 30 },
            };
          }),
      }),
    );
    expect(meteredOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ feature: 'hr.contractor_payout_check', module: 'hr' });

    const budgetOut = await summarizeContractorCompliance(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(budgetOut.ai).toEqual({ ok: false, reason: 'budget' });

    const offOut = await summarizeContractorCompliance(SAMPLE_INPUT, { generate: null });
    expect(offOut.ai).toEqual({ ok: false, reason: 'off' });
  });

  it('caps prompts at 60 items with explicit alias bounds and rejects hallucinated C61+ aliases when >60 contractors', async () => {
    const contractors = Array.from({ length: 65 }, (_, i) => ({
      alias: `C${i + 1}`,
      residencyStatus: 'resident' as const,
      status: 'active' as const,
      missingTaxCode: i === 0,
      missingNationalId: false,
      hasActive08Ck: true,
      hasMonthlySplitWarning: false,
      payoutCount: 1,
      draftPayoutCount: 0,
      over2MTaxableWithoutExemptionCount: 0,
      nonResidentZeroPitCount: 0,
      erased: false,
    }));
    const largeInput: HrContractorCheckInput = {
      language: 'en',
      taxYear: 2026,
      todayVn: '2026-12-09',
      counts: {
        ...SAMPLE_INPUT.counts,
        totalContractors: 65,
        activeContractors: 65,
        residentCount: 65,
        nonResidentCount: 0,
        missingTaxCodeCount: 1,
        missingNationalIdCount: 0,
        active08CkCount: 65,
        over2MTaxableWithoutExemptionCount: 0,
        nonResidentZeroPitCount: 0,
        monthlySplitWarningCount: 0,
        totalApprovedOrPaidPayouts: 65,
        draftPayoutCount: 0,
        totalMatchingContractors: 65,
        truncated: false,
      },
      contractors,
    };

    let capturedPrompt = '';
    const ok = await summarizeContractorCompliance(largeInput, {
      generate: async ({ prompt }) => {
        capturedPrompt = prompt;
        return {
          output: {
            summary: 'Tax year 2026 has 65 contractors; 60 prioritized items reviewed and C60 is valid.',
            highlights: ['C1 missing personal tax code.'],
          },
          usage: { inputTokens: 50, outputTokens: 20 },
        };
      },
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(capturedPrompt).toContain(
      'Prompt items shown: 60 of 65 (prioritized by compliance gaps; only cite C1..C60; do not invent C61+)',
    );
    expect(capturedPrompt).toContain('C60 | residency=');
    expect(capturedPrompt).not.toContain('C61 | residency=');

    const hallucinatedAlias = await summarizeContractorCompliance(largeInput, {
      generate: async () => ({
        output: {
          summary: 'C61 is missing tax code in 2026.',
          highlights: [],
        },
      }),
    });
    expect(hallucinatedAlias.ai).toEqual({ ok: false, reason: 'refused' });
  });
});
