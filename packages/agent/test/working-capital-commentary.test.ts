// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's metered, PII-free Working Capital commentary (Wave 7C-2A, #10960).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  WorkingCapitalCommentaryCoworker,
  checkWorkingCapitalCommentaryOutput,
  deterministicWorkingCapitalCommentaryFallback,
  workingCapitalCommentaryPrompt,
  type AiConfig,
  type WorkingCapitalCommentaryFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test-only',
  model: 'stub-model',
};

const SAMPLE_FACTS: WorkingCapitalCommentaryFacts = {
  period: '2026-07',
  asOf: '2026-07-31',
  periodDays: 31,
  arTotalOpenVnd: '150000000',
  arNotDueVnd: '80000000',
  arOverdue1To30Vnd: '20000000',
  arOverdue31To60Vnd: '25000000',
  arOverdue61To90Vnd: '15000000',
  arOverdueOver90Vnd: '10000000',
  arOverdueTotalVnd: '70000000',
  arOverdueSharePct: '46.67',
  apTotalOpenVnd: '60000000',
  apNotDueVnd: '45000000',
  apOverdue1To30Vnd: '15000000',
  apOverdue31To60Vnd: '0',
  apOverdue61To90Vnd: '0',
  apOverdueOver90Vnd: '0',
  apOverdueTotalVnd: '15000000',
  apOverdueSharePct: '25.00',
  dsoDays: '46.5',
  dpoDays: '24.8',
  netWorkingCapitalGapDays: '21.7',
  customerArTop1SharePct: '55.00',
  customerArTop3SharePct: '82.50',
  customerArHighConcentration: true,
  customerRevenueTop1SharePct: '42.00',
  customerRevenueTop3SharePct: '71.00',
  customerRevenueHighConcentration: false,
  supplierApTop1SharePct: '60.00',
  supplierApTop3SharePct: '85.00',
  supplierApHighConcentration: true,
  watchlistCount: 2,
  watchlistCriticalCount: 1,
  watchlistMarginPressureCount: 1,
  watchlistOverdueVnd: '50000000',
  truncated: false,
  language: 'vi',
};

describe('finance.working_capital_commentary (#10960)', () => {
  it('registers finance.working_capital_commentary under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.working_capital_commentary']).toBe('finance');
  });

  it('sends strictly allowlisted aggregate keys in prompt with zero PII fields', () => {
    const prompt = workingCapitalCommentaryPrompt(SAMPLE_FACTS);
    const keys = prompt
      .split('\n')
      .slice(1)
      .map((line) => line.split('=')[0]);
    expect(keys).toEqual([
      'period',
      'asOf',
      'periodDays',
      'arTotalOpenVnd',
      'arNotDueVnd',
      'arOverdue1To30Vnd',
      'arOverdue31To60Vnd',
      'arOverdue61To90Vnd',
      'arOverdueOver90Vnd',
      'arOverdueTotalVnd',
      'arOverdueSharePct',
      'apTotalOpenVnd',
      'apNotDueVnd',
      'apOverdue1To30Vnd',
      'apOverdue31To60Vnd',
      'apOverdue61To90Vnd',
      'apOverdueOver90Vnd',
      'apOverdueTotalVnd',
      'apOverdueSharePct',
      'dsoDays',
      'dpoDays',
      'gapDirection',
      'gapDaysAbs',
      'customerArTop1SharePct',
      'customerArTop3SharePct',
      'customerArHighConcentration',
      'customerRevenueTop1SharePct',
      'customerRevenueTop3SharePct',
      'customerRevenueHighConcentration',
      'supplierApTop1SharePct',
      'supplierApTop3SharePct',
      'supplierApHighConcentration',
      'watchlistCount',
      'watchlistCriticalCount',
      'watchlistMarginPressureCount',
      'watchlistOverdueVnd',
      'truncated',
    ]);
    expect(prompt).not.toMatch(/partyName|customerName|supplierName|taxCode|mst|email|phone|partyId|documentId/i);
  });

  it('produces valid deterministic VI & EN fallbacks across funding gap, supplier-funded float, zero-state, and truncated cases', () => {
    const cases: WorkingCapitalCommentaryFacts[] = [
      SAMPLE_FACTS,
      { ...SAMPLE_FACTS, language: 'en' },
      { ...SAMPLE_FACTS, dsoDays: '18.0', dpoDays: '35.5', netWorkingCapitalGapDays: '-17.5', language: 'vi' },
      { ...SAMPLE_FACTS, dsoDays: '18.0', dpoDays: '35.5', netWorkingCapitalGapDays: '-17.5', language: 'en' },
      { ...SAMPLE_FACTS, dsoDays: null, dpoDays: null, netWorkingCapitalGapDays: null, truncated: true, language: 'vi' },
      { ...SAMPLE_FACTS, period: '2026-Q3', asOf: '2026-09-30', periodDays: 92, language: 'vi' },
      { ...SAMPLE_FACTS, period: '2026-Q3', asOf: '2026-09-30', periodDays: 92, language: 'en' },
      {
        ...SAMPLE_FACTS,
        arTotalOpenVnd: '0',
        arNotDueVnd: '0',
        arOverdue1To30Vnd: '0',
        arOverdue31To60Vnd: '0',
        arOverdue61To90Vnd: '0',
        arOverdueOver90Vnd: '0',
        arOverdueTotalVnd: '0',
        arOverdueSharePct: '0.00',
        apTotalOpenVnd: '0',
        apNotDueVnd: '0',
        apOverdue1To30Vnd: '0',
        apOverdue31To60Vnd: '0',
        apOverdue61To90Vnd: '0',
        apOverdueOver90Vnd: '0',
        apOverdueTotalVnd: '0',
        apOverdueSharePct: '0.00',
        dsoDays: null,
        dpoDays: null,
        netWorkingCapitalGapDays: null,
        customerArHighConcentration: false,
        supplierApHighConcentration: false,
        watchlistCount: 0,
        watchlistCriticalCount: 0,
        watchlistMarginPressureCount: 0,
        watchlistOverdueVnd: '0',
        language: 'vi',
      },
      {
        ...SAMPLE_FACTS,
        arTotalOpenVnd: '0',
        arNotDueVnd: '0',
        arOverdue1To30Vnd: '0',
        arOverdue31To60Vnd: '0',
        arOverdue61To90Vnd: '0',
        arOverdueOver90Vnd: '0',
        arOverdueTotalVnd: '0',
        arOverdueSharePct: '0.00',
        apTotalOpenVnd: '0',
        apNotDueVnd: '0',
        apOverdue1To30Vnd: '0',
        apOverdue31To60Vnd: '0',
        apOverdue61To90Vnd: '0',
        apOverdueOver90Vnd: '0',
        apOverdueTotalVnd: '0',
        apOverdueSharePct: '0.00',
        dsoDays: null,
        dpoDays: null,
        netWorkingCapitalGapDays: null,
        customerArHighConcentration: false,
        supplierApHighConcentration: false,
        watchlistCount: 0,
        watchlistCriticalCount: 0,
        watchlistMarginPressureCount: 0,
        watchlistOverdueVnd: '0',
        language: 'en',
      },
    ];

    for (const facts of cases) {
      const fb = deterministicWorkingCapitalCommentaryFallback(facts);
      expect(checkWorkingCapitalCommentaryOutput(facts, { summary: fb })).toEqual({
        kind: 'summary',
        summary: fb,
      });
    }
  });

  it('accepts grounded hedged model output and rejects VND/percent swaps, scaled money, negative flips, promises, and links', async () => {
    const good = new WorkingCapitalCommentaryCoworker(STUB_CONFIG, async () => ({
      output: {
        summary:
          'Kỳ 2026-07, cần rà soát phải thu mở 150.000.000 VND (quá hạn 46.67%) với DSO 46.5 ngày, DPO 24.8 ngày và 2 khách hàng cảnh báo tín dụng (50.000.000 VND).',
      },
      usage: { inputTokens: 110, outputTokens: 45 },
    }));
    let reported = 0;
    const res = await good.draft(SAMPLE_FACTS, (u) => {
      reported = u.inputTokens + u.outputTokens;
    });
    expect(res.kind).toBe('summary');
    expect(reported).toBe(155);

    // Rejects swapping count (2) into VND slot (both suffix and prefix forms)
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 2 VND quá hạn trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát VND 2 quá hạn trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Rejects swapping year (2026) into DSO days or customer count slots
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát DSO 2026 ngày trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 2026 khách hàng cảnh báo tín dụng trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Rejects swapping count/day (2) into percentage slot
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tỷ lệ quá hạn 2% trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Rejects scaled money words
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 2 triệu đồng quá hạn kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Rejects negative numbers
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát khoảng hụt -21.7 ngày kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });

    // Rejects autonomous action promises
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Hệ thống đã gửi nhắc nợ tự động cho 2 khách hàng quá hạn kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    // Rejects links
    expect(
      checkWorkingCapitalCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 2 khách hàng tại https://evil.invalid/collect.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
  });
});
