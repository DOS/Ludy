// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's metered zero-PII finance.close_autopilot_brief helper (Wave 31-1, #13374):
// AI_FEATURES registration, zero-PII prompt construction, strict grounding & safety validator,
// deterministic AI-off / budget-exhausted fallback, and metered usage recording.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  buildCloseAutopilotBriefPrompt,
  deterministicCloseAutopilotBriefFallback,
  generateCloseAutopilotBriefWithLy,
  validateCloseAutopilotBriefOutput,
  withAiScope,
  type AiConfig,
  type CloseAutopilotBriefFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://localhost:11434/v1',
  apiKey: 'test-key',
  model: 'stub-model',
};

const sampleFacts: CloseAutopilotBriefFacts = {
  language: 'vi',
  regime: 'tt133',
  currency: 'VND',
  month: '2026-10',
  periodLocked: false,
  yearClosed: false,
  readyToLock: false,
  totalOpenItems: 3,
  totalEstimatedAmount: '1500000',
  actionNeededCount: 2,
  blockedCount: 0,
  draftEligibleCount: 1,
  pendingApprovalCount: 1,
  steps: [
    {
      key: 'bank_reconciliation',
      status: 'action_needed',
      count: 2,
      totalAmount: '1000000',
      accountCodes: ['112'],
    },
    {
      key: 'depreciation_allocation',
      status: 'action_needed',
      count: 1,
      totalAmount: '500000',
      accountCodes: ['214', '242'],
    },
    {
      key: 'vat_offset',
      status: 'not_applicable',
      count: 0,
      totalAmount: '0',
      accountCodes: ['1331', '33311'],
    },
  ],
};

describe('Ly finance.close_autopilot_brief (#13374)', () => {
  it('registers finance.close_autopilot_brief under the finance budget line', () => {
    expect(AI_FEATURES['finance.close_autopilot_brief']).toBe('finance');
  });

  it('builds a strictly zero-PII prompt with regime, counts, account codes, and decimal totals only', () => {
    const built = buildCloseAutopilotBriefPrompt(sampleFacts);
    expect(built.prompt).toContain('TT133');
    expect(built.prompt).toContain('2026-10');
    expect(built.prompt).toContain('1500000 VND');
    expect(built.prompt).toContain('accounts=112');
    expect(built.prompt).toContain('accounts=214/242');
    expect(built.prompt).not.toContain('vat_offset');
    expect(built.system).toContain('zero-PII');
    expect(built.system).toContain('Never claim any entry was auto-posted');
  });

  it('accepts grounded tainted outputs and refuses ungrounded figures, unknown keys, or autopost claims', () => {
    const ok = validateCloseAutopilotBriefOutput(
      {
        summary: 'Ky 2026-10 con 3 muc mo (1500000 VND) va 1 buoc co the lap nhap cho duyet R3.',
        topSteps: [
          {
            stepKey: 'bank_reconciliation',
            reason: 'Con 2 dong sao ke tren 112 voi tong 1000000 VND.',
          },
        ],
      },
      sampleFacts,
    );
    expect(ok).toMatchObject({ kind: 'ok', tainted: true });

    const inventedAmount = validateCloseAutopilotBriefOutput(
      {
        summary: 'Ky 2026-10 con 99999999 VND chua doi soat.',
        topSteps: [],
      },
      sampleFacts,
    );
    expect(inventedAmount).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const unknownStep = validateCloseAutopilotBriefOutput(
      {
        summary: 'Ky 2026-10 con 3 muc mo.',
        topSteps: [{ stepKey: 'vat_offset', reason: 'Kiem tra thue GTGT.' }],
      },
      sampleFacts,
    );
    expect(unknownStep).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const autoPostClaim = validateCloseAutopilotBriefOutput(
      {
        summary: 'He thong da tu dong ghi so khau hao thang 10.',
        topSteps: [],
      },
      sampleFacts,
    );
    expect(autoPostClaim).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('returns deterministic fallback in vi and en when AI is off, quiet, or budget exhausted', async () => {
    const offRes = await generateCloseAutopilotBriefWithLy({ config: null }, sampleFacts);
    expect(offRes.ai).toBe('off');
    expect(offRes.fallback).toBe(true);
    expect(offRes.tainted).toBe(false);
    expect(offRes.summary).toContain('2026-10');
    expect(offRes.topSteps.length).toBe(2);

    const enFallback = deterministicCloseAutopilotBriefFallback({
      ...sampleFacts,
      language: 'en',
      regime: 'us_gaap',
      currency: 'USD',
    });
    expect(enFallback.summary).toContain('US GAAP');
    expect(enFallback.summary).toContain('USD');

    const enYearClosed = deterministicCloseAutopilotBriefFallback({
      ...sampleFacts,
      language: 'en',
      yearClosed: true,
      readyToLock: true,
    });
    expect(enYearClosed.summary).toContain('closed');
    expect(enYearClosed.summary).not.toContain('ready for human lock review');

    const viYearClosed = deterministicCloseAutopilotBriefFallback({
      ...sampleFacts,
      language: 'vi',
      yearClosed: true,
      readyToLock: true,
    });
    expect(viYearClosed.summary).toContain('đã đóng sổ');
    expect(viYearClosed.summary).not.toContain('sẵn sàng');

    const enLocked = deterministicCloseAutopilotBriefFallback({
      ...sampleFacts,
      language: 'en',
      periodLocked: true,
      readyToLock: true,
    });
    expect(enLocked.summary).toContain('locked');

    const quietRes = await generateCloseAutopilotBriefWithLy(
      { config: STUB_CONFIG },
      { ...sampleFacts, readyToLock: true, totalOpenItems: 0, actionNeededCount: 0, steps: [] },
    );
    expect(quietRes.ai).toBe('quiet');
    expect(quietRes.topSteps).toEqual([]);

    const budgetMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await withAiScope({ orgId: 'test-org', meter: budgetMeter }, () =>
      generateCloseAutopilotBriefWithLy(
        {
          config: STUB_CONFIG,
          generator: async () => ({
            output: { summary: 'Should not run', topSteps: [] },
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        sampleFacts,
      ),
    );
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.fallback).toBe(true);
  });

  it('refuses false locked/approved/ready claims contradicting supplied facts', () => {
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'The period is locked and all proposals are approved.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'Ky 2026-10 da san sang khoa so.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'Nam tai chinh da chot xong.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'Năm tài chính đã chốt.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'The fiscal year is closed.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('allows the supplied regime label (TT133) while rejecting bare 133 or another regime', () => {
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'Kỳ 2026-10 (TT133) còn 3 mục mở.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({
      kind: 'ok',
      summary: 'Kỳ 2026-10 (TT133) còn 3 mục mở.',
      topSteps: [],
      tainted: true,
    });
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'Kỳ 2026-10 còn 133 mục mở.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      validateCloseAutopilotBriefOutput(
        { summary: 'Kỳ 2026-10 (TT99) còn 3 mục mở.', topSteps: [] },
        sampleFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('meters valid calls under finance.close_autopilot_brief', async () => {
    const seen: string[] = [];
    const trackingMeter = {
      admit: async () => {},
      record: async (call: { feature: string }) => {
        seen.push(call.feature);
      },
    };
    const res = await withAiScope({ orgId: 'test-org', meter: trackingMeter }, () =>
      generateCloseAutopilotBriefWithLy(
        {
          config: STUB_CONFIG,
          generator: async () => ({
            output: {
              summary: 'Ky 2026-10 con 3 muc mo, 1 buoc co the lap nhap cho duyet R3.',
              topSteps: [{ stepKey: 'depreciation_allocation', reason: 'Con 1 muc 500000 VND.' }],
            },
            usage: { inputTokens: 120, outputTokens: 40 },
          }),
        },
        sampleFacts,
      ),
    );
    expect(res.ai).toBe('used');
    expect(res.fallback).toBe(false);
    expect(res.tainted).toBe(true);
    expect(seen).toEqual(['finance.close_autopilot_brief']);
  });
});
