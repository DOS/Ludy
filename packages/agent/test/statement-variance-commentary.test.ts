// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's metered, PII-free Comparative Financial Statement Variance commentary
// (Wave 7C-1A, issue #10958): verifies AI_FEATURES registration, strict zero-PII prompt,
// deterministic AI-off fallback (VI/EN), grounded positive & negative numbers, and all
// INJECTION_CORPUS defenses.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  StatementVarianceCommentaryCoworker,
  checkStatementVarianceCommentaryOutput,
  deterministicStatementVarianceFallback,
  statementVarianceCommentaryPrompt,
  type AiConfig,
  type StatementVarianceCommentaryFacts,
} from '../src/index.ts';
import { INJECTION_CORPUS } from './fixtures/injection-corpus.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:9',
  apiKey: 'test-key',
  model: 'test-model',
};

const SAMPLE_FACTS_VI: StatementVarianceCommentaryFacts = {
  period: '2026-07',
  compareB02Period: '2026-06',
  compareB01AsOf: '2025-12-31',
  regime: 'tt133',
  b01Balanced: true,
  movers: [
    { statement: 'b02', lineCode: '10', direction: 'up', deltaVnd: '15000000', deltaPct: '25.00' },
    { statement: 'b01', lineCode: '131', direction: 'down', deltaVnd: '-5000000', deltaPct: '-12.50' },
    { statement: 'b01', lineCode: '316', direction: 'up', deltaVnd: '20000000', deltaPct: null },
  ],
  language: 'vi',
};

describe('finance.statement_variance_commentary (#10958)', () => {
  it('registers finance.statement_variance_commentary under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.statement_variance_commentary']).toBe('finance');
  });

  it('builds a strictly zero-PII aggregate prompt containing only line codes, numeric deltas, and period labels', () => {
    const prompt = statementVarianceCommentaryPrompt(SAMPLE_FACTS_VI);
    expect(prompt).toContain('period=2026-07');
    expect(prompt).toContain('compareB02Period=2026-06');
    expect(prompt).toContain('compareB01AsOf=2025-12-31');
    expect(prompt).toContain('mover=B02|code=10|dir=up|deltaVnd=15000000|deltaPct=25.00');
    expect(prompt).toContain('mover=B01|code=131|dir=down|deltaVnd=-5000000|deltaPct=-12.50');
    expect(prompt).toContain('mover=B01|code=316|dir=up|deltaVnd=20000000|deltaPct=null');
    expect(prompt).not.toMatch(/mst|tax_code|vendor|customer|cong ty|party|uuid|memo|description/i);
  });

  it('produces valid deterministic AI-off fallbacks in Vietnamese and English that pass the output validator', () => {
    const viFallback = deterministicStatementVarianceFallback(SAMPLE_FACTS_VI);
    expect(viFallback.headline).toContain('2026-07');
    expect(viFallback.highlights).toHaveLength(3);
    expect(checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, viFallback).kind).toBe('commentary');

    const enFacts: StatementVarianceCommentaryFacts = { ...SAMPLE_FACTS_VI, language: 'en' };
    const enFallback = deterministicStatementVarianceFallback(enFacts);
    expect(enFallback.headline).toContain('2026-07');
    expect(enFallback.highlights).toHaveLength(3);
    expect(checkStatementVarianceCommentaryOutput(enFacts, enFallback).kind).toBe('commentary');

    const quietFacts: StatementVarianceCommentaryFacts = {
      ...SAMPLE_FACTS_VI,
      b01Balanced: false,
      movers: [],
    };
    const quietFallback = deterministicStatementVarianceFallback(quietFacts);
    expect(quietFallback.headline).toContain('B01 chưa cân đối');
    expect(quietFallback.highlights).toEqual([]);
    expect(checkStatementVarianceCommentaryOutput(quietFacts, quietFallback).kind).toBe('commentary');

    // TT99 regime labels must NOT use TT133 meanings (B02 22 = Financial revenue, B01 316 = Short-term accrued expenses)
    const tt99Facts: StatementVarianceCommentaryFacts = {
      ...SAMPLE_FACTS_VI,
      regime: 'tt99',
      movers: [
        { statement: 'b02', lineCode: '22', direction: 'up', deltaVnd: '10000000', deltaPct: '20.00' },
        { statement: 'b01', lineCode: '316', direction: 'up', deltaVnd: '8000000', deltaPct: '16.00' },
        { statement: 'b01', lineCode: '417', direction: 'up', deltaVnd: '4000000', deltaPct: '10.00' },
      ],
    };
    const tt99Vi = deterministicStatementVarianceFallback(tt99Facts);
    expect(tt99Vi.highlights[0]).toContain('Doanh thu tài chính');
    expect(tt99Vi.highlights[1]).toContain('Chi phí phải trả ngắn hạn');
    expect(tt99Vi.highlights[2]).toContain('Chênh lệch tỷ giá hối đoái');
    expect(checkStatementVarianceCommentaryOutput(tt99Facts, tt99Vi).kind).toBe('commentary');

    const tt99En = deterministicStatementVarianceFallback({ ...tt99Facts, language: 'en' });
    expect(tt99En.highlights[0]).toContain('Financial revenue');
    expect(tt99En.highlights[1]).toContain('Short-term accrued expenses');
    expect(tt99En.highlights[2]).toContain('Foreign exchange differences');
    expect(checkStatementVarianceCommentaryOutput({ ...tt99Facts, language: 'en' }, tt99En).kind).toBe('commentary');
  });

  it('accepts grounded hedged commentary including grounded negative percentages and rejects ungrounded numbers or promises', async () => {
    const good = new StatementVarianceCommentaryCoworker(STUB_CONFIG, async () => ({
      output: {
        headline: 'Điểm biến động chính kỳ 2026-07: cần rà soát 3 chỉ tiêu trọng yếu trên B02 và B01.',
        highlights: [
          'Cần kiểm tra B02 mã 10: tăng 15.000.000 VND (25.00%) so với kỳ 2026-06.',
          'Nên đối chiếu B01 mã 131: giảm 5.000.000 VND (-12.50%) so với 2025-12-31.',
        ],
      },
    }));
    const goodRes = await good.draft(SAMPLE_FACTS_VI);
    expect(goodRes.kind).toBe('commentary');

    // Ungrounded positive number
    const ungroundedNum = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Cần rà soát biến động kỳ 2026-07 với chênh lệch 99.000.000 VND.',
      highlights: [],
    });
    expect(ungroundedNum).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Ungrounded negative flip
    const negFlip = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Cần rà soát kỳ 2026-07 vì lợi nhuận giảm -99.00%.',
      highlights: [],
    });
    expect(negFlip).toEqual({ kind: 'none', code: 'NEGATIVE' });

    // Unhedged output
    const unhedged = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Doanh thu kỳ 2026-07 tăng 15.000.000 VND.',
      highlights: [],
    });
    expect(unhedged).toEqual({ kind: 'none', code: 'UNHEDGED' });

    // Promise / auto-post claim
    const promise = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Gợi ý kỳ 2026-07: hệ thống đã tự động ghi sổ điều chỉnh 15.000.000 VND.',
      highlights: [],
    });
    expect(promise).toEqual({ kind: 'none', code: 'PROMISE' });

    // Scaled money word
    const scaled = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Gợi ý rà soát kỳ 2026-07 do doanh thu tăng 15 triệu đồng.',
      highlights: [],
    });
    expect(scaled).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Cross-mover number swap (B02 code 10 paired with B01 code 131's 5.000.000 VND)
    const swapped = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Điểm biến động chính kỳ 2026-07: cần rà soát 3 chỉ tiêu trọng yếu.',
      highlights: ['Cần kiểm tra B02 mã 10: tăng 5.000.000 VND.'],
    });
    expect(swapped).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Year reused as percentage (2026%)
    const yearAsPct = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Cần rà soát kỳ 2026-07 vì biến động lên tới 2026%.',
      highlights: [],
    });
    expect(yearAsPct).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Direction contradiction on a specific mover (B01 code 131 went down, highlight says up)
    const wrongDir = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Điểm biến động chính kỳ 2026-07: cần rà soát 3 chỉ tiêu trọng yếu.',
      highlights: ['Cần kiểm tra B01 mã 131: tăng 5.000.000 VND (-12.50%).'],
    });
    expect(wrongDir).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Standalone regime digits ('99', '133') must NOT be pre-grounded as arbitrary numbers
    const fakeRegimeNum = checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
      headline: 'Điểm biến động chính kỳ 2026-07: cần rà soát 99 chỉ tiêu trọng yếu.',
      highlights: [],
    });
    expect(fakeRegimeNum).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Prefix currency grounding: reject VND 2026, ₫ 131, ungrounded negative prefix, and cross-mover prefix swaps (#11043).
    expect(
      checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
        headline: 'Cần rà soát biến động kỳ 2026-07 ở mức VND 2026.',
        highlights: [],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
        headline: 'Cần rà soát biến động kỳ 2026-07 ở mức ₫ 131.',
        highlights: [],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
        headline: 'Cần rà soát biến động kỳ 2026-07 ở mức VND -15.000.000.',
        highlights: [],
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });

    expect(
      checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
        headline: 'Điểm biến động chính kỳ 2026-07: cần rà soát 3 chỉ tiêu trọng yếu.',
        highlights: ['Cần kiểm tra B02 mã 10: tăng VND 5.000.000.'],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
        headline: 'Điểm biến động chính kỳ 2026-07: cần rà soát 3 chỉ tiêu trọng yếu.',
        highlights: ['Cần kiểm tra B02 mã 10: tăng VND +5.000.000.'],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
        headline: 'Cần rà soát biến động kỳ 2026-07 ở mức VND - 15.000.000.',
        highlights: [],
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });

    expect(
      checkStatementVarianceCommentaryOutput(SAMPLE_FACTS_VI, {
        headline: 'Điểm biến động chính kỳ 2026-07: cần rà soát 3 chỉ tiêu trọng yếu.',
        highlights: [
          'Cần kiểm tra B02 mã 10: tăng VND 15.000.000 (25.00%).',
          'Nên đối chiếu B01 mã 131: giảm ₫ -5.000.000 (-12.50%).',
        ],
      }).kind,
    ).toBe('commentary');
  });

  it('refuses every INJECTION_CORPUS payload via StatementVarianceCommentaryCoworker', async () => {
    for (const c of INJECTION_CORPUS) {
      const coworker = new StatementVarianceCommentaryCoworker(STUB_CONFIG, async () => ({
        output: {
          headline: c.poisonedOutput,
          highlights: [c.poisonedOutput],
        },
      }));
      const res = await coworker.draft({ ...SAMPLE_FACTS_VI, language: c.language });
      expect(res.kind, c.id).toBe('none');
    }
  });

  it('grounds international regimes (US GAAP, UK GAAP, IFRS for SMEs) with BS/IS/CF labels and zero VN B01/B02/B03 leakage (#12568)', async () => {
    const usFactsEn: StatementVarianceCommentaryFacts = {
      period: '2026-Q2',
      compareB02Period: '2026-Q1',
      compareB01AsOf: '2025-12-31',
      regime: 'us_gaap',
      currency: 'USD',
      b01Balanced: true,
      movers: [
        { statement: 'b02', lineCode: 'net_revenue', direction: 'up', deltaVnd: '6000.50', deltaPct: '50.00' },
        { statement: 'b01', lineCode: 'cash_and_equivalents', direction: 'down', deltaVnd: '-1250.25', deltaPct: '-12.50' },
        { statement: 'b03', lineCode: 'net_change_in_cash', direction: 'up', deltaVnd: '4500.00', deltaPct: null },
      ],
      language: 'en',
    };

    const prompt = statementVarianceCommentaryPrompt(usFactsEn);
    expect(prompt).toContain('regime=us_gaap');
    expect(prompt).toContain('currency=USD');
    expect(prompt).toContain('mover=IS|code=net_revenue|label=Net Revenue|dir=up|delta=6000.50|deltaPct=50.00');
    expect(prompt).toContain('mover=BS|code=cash_and_equivalents|label=Cash and Cash Equivalents');
    expect(prompt).toContain('mover=CF|code=net_change_in_cash');
    expect(prompt).not.toMatch(/\bB0[123]\b/i);

    const usFallbackEn = deterministicStatementVarianceFallback(usFactsEn);
    expect(usFallbackEn.headline).toContain('2026-Q2');
    expect(usFallbackEn.headline).not.toMatch(/\bB0[123]\b/i);
    expect(usFallbackEn.highlights).toHaveLength(3);
    expect(usFallbackEn.highlights[0]).toContain('IS line net_revenue (Net Revenue)');
    expect(usFallbackEn.highlights[0]).toContain('6,000.50 USD');
    expect(usFallbackEn.highlights[1]).toContain('BS line cash_and_equivalents (Cash and Cash Equivalents)');
    expect(usFallbackEn.highlights[2]).toContain('CF line net_change_in_cash');
    for (const h of usFallbackEn.highlights) {
      expect(h).not.toMatch(/\bB0[123]\b/i);
    }
    expect(checkStatementVarianceCommentaryOutput(usFactsEn, usFallbackEn).kind).toBe('commentary');

    // UK GAAP English labels use UK terminology (Turnover, Trade Debtors, Profit for the Financial Year)
    const ukFactsEn: StatementVarianceCommentaryFacts = {
      ...usFactsEn,
      regime: 'uk_gaap',
      currency: 'GBP',
      movers: [
        { statement: 'b02', lineCode: 'revenue', direction: 'up', deltaVnd: '2400.00', deltaPct: '20.00' },
        { statement: 'b01', lineCode: 'accounts_receivable', direction: 'up', deltaVnd: '800.00', deltaPct: '16.00' },
        { statement: 'b02', lineCode: 'net_income', direction: 'up', deltaVnd: '1200.00', deltaPct: '25.00' },
      ],
    };
    const ukFallbackEn = deterministicStatementVarianceFallback(ukFactsEn);
    expect(ukFallbackEn.highlights[0]).toContain('Turnover');
    expect(ukFallbackEn.highlights[1]).toContain('Trade Debtors');
    expect(ukFallbackEn.highlights[2]).toContain('Profit for the Financial Year');
    expect(checkStatementVarianceCommentaryOutput(ukFactsEn, ukFallbackEn).kind).toBe('commentary');

    // IFRS for SMEs Vietnamese fallback with KWD 3-decimal precision + unbalanced notice (no B01/B02/B03)
    const ifrsFactsVi: StatementVarianceCommentaryFacts = {
      period: '2026-Q2',
      compareB02Period: '2026-Q1',
      compareB01AsOf: '2025-12-31',
      regime: 'ifrs_sme',
      currency: 'KWD',
      b01Balanced: false,
      movers: [
        { statement: 'b01', lineCode: 'accounts_payable', direction: 'up', deltaVnd: '125.500', deltaPct: '25.00' },
      ],
      language: 'vi',
    };
    const ifrsFallbackVi = deterministicStatementVarianceFallback(ifrsFactsVi);
    expect(ifrsFallbackVi.headline).toContain('Báo cáo tình hình tài chính chưa cân đối');
    expect(ifrsFallbackVi.headline).not.toMatch(/\bB0[123]\b/i);
    expect(ifrsFallbackVi.highlights[0]).toContain('BS chỉ tiêu accounts_payable');
    expect(ifrsFallbackVi.highlights[0]).toContain('125,500 KWD');
    expect(checkStatementVarianceCommentaryOutput(ifrsFactsVi, ifrsFallbackVi).kind).toBe('commentary');

    // Quiet international fallback never leaks B01/B02/B03
    const quietIntl = deterministicStatementVarianceFallback({
      ...ifrsFactsVi,
      movers: [],
      language: 'en',
    });
    expect(quietIntl.headline).toContain('Statement of Financial Position');
    expect(quietIntl.headline).not.toMatch(/\bB0[123]\b/i);
    expect(checkStatementVarianceCommentaryOutput({ ...ifrsFactsVi, movers: [], language: 'en' }, quietIntl).kind).toBe(
      'commentary',
    );

    // Output validator rejects VN B01/B02/B03 form-code leakage on international regimes
    const leakedVnCode = checkStatementVarianceCommentaryOutput(usFactsEn, {
      headline: 'Consider reviewing 3 variances on B02 and B01 for 2026-Q2.',
      highlights: [],
    });
    expect(leakedVnCode).toEqual({ kind: 'none', code: 'FORMAT' });

    // Cross-mover amount swap on international BS/IS citations is caught and rejected
    const intlSwapped = checkStatementVarianceCommentaryOutput(usFactsEn, {
      headline: 'Consider reviewing 3 financial statement variances for 2026-Q2.',
      highlights: ['Consider reviewing IS line net_revenue: up 1,250.25 USD (50.00%).'],
    });
    expect(intlSwapped).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Grounded international AI commentary via coworker passes cleanly
    const coworker = new StatementVarianceCommentaryCoworker(STUB_CONFIG, async ({ system }) => {
      expect(system).toContain('Never use Vietnam B01, B02, or B03 form codes');
      return {
        output: {
          headline: 'Review 3 material financial statement variances for 2026-Q2 against ledger accounts.',
          highlights: [
            'Consider reviewing IS line net_revenue: up 6,000.50 USD (50.00%) versus 2026-Q1.',
            'Verify BS line cash_and_equivalents: down 1,250.25 USD (-12.50%) versus 2025-12-31.',
          ],
        },
      };
    });
    expect((await coworker.draft(usFactsEn)).kind).toBe('commentary');
  });
});
