// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's strictly PII-free Tax-Audit Dossier readiness coworker (Wave 8B-1, #11096):
// verifies deterministic VI/EN fallbacks pass the strict validator, zero-money/zero-PII prompt,
// and all Audit R12 refusal rules (currency, ungrounded digits, links, HTML, markdown, UUIDs,
// negative numbers, promises, unhedged statements, hidden chars).
import { describe, expect, it } from 'vitest';
import {
  TAX_DOSSIER_READINESS_MAX,
  TaxDossierReadinessCoworker,
  checkTaxDossierReadinessOutput,
  deterministicTaxDossierReadinessFallback,
  taxDossierReadinessInstructions,
  taxDossierReadinessPrompt,
  type TaxDossierReadinessFacts,
} from '../src/tax-dossier-readiness.ts';

const STUB_CONFIG = { baseURL: 'https://ai.example.invalid/v1', apiKey: 'test', model: 'test' };

const SAMPLE_FACTS_VI: TaxDossierReadinessFacts = {
  scope: 'month',
  period: '2026-07',
  periodCount: 1,
  invoicesFolderCount: 2,
  bankReconciliationFolderCount: 3,
  tbSupportingDocsFolderCount: 16,
  citExpenseEvidenceFolderCount: 2,
  taxFilingsFolderCount: 3,
  tbAccountStatuses: {
    tk131: 'carried_forward',
    tk141: 'settled',
    tk242: 'complete',
    tk244: 'no_balance',
    tk331: 'partial_settlement_check',
    tk335: 'needs_evidence',
    tk341: 'needs_new_evidence',
  },
  tbAttentionCount: 3,
  bankMismatchedCount: 0,
  missingSourcePeriodCount: 0,
  missingSourceFindingCount: 4,
  originalFileCandidateCount: 6,
  language: 'vi',
};

const SAMPLE_FACTS_EN: TaxDossierReadinessFacts = {
  ...SAMPLE_FACTS_VI,
  scope: 'fiscal_year',
  period: '2026',
  periodCount: 12,
  missingSourcePeriodCount: 2,
  language: 'en',
};

describe('tax-dossier-readiness coworker (#11096)', () => {
  it('produces deterministic VI and EN fallbacks that satisfy all output validator guards', () => {
    const fbVi = deterministicTaxDossierReadinessFallback(SAMPLE_FACTS_VI);
    expect(fbVi.length).toBeLessThanOrEqual(TAX_DOSSIER_READINESS_MAX);
    expect(checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, { summary: fbVi })).toEqual({
      kind: 'summary',
      summary: fbVi,
    });

    const fbEn = deterministicTaxDossierReadinessFallback(SAMPLE_FACTS_EN);
    expect(fbEn.length).toBeLessThanOrEqual(TAX_DOSSIER_READINESS_MAX);
    expect(checkTaxDossierReadinessOutput(SAMPLE_FACTS_EN, { summary: fbEn })).toEqual({
      kind: 'summary',
      summary: fbEn,
    });

    const cleanFacts: TaxDossierReadinessFacts = {
      ...SAMPLE_FACTS_VI,
      tbAccountStatuses: {
        tk131: 'complete',
        tk141: 'no_balance',
        tk242: 'complete',
        tk244: 'carried_forward',
        tk331: 'complete',
        tk335: 'no_balance',
        tk341: 'no_balance',
      },
      tbAttentionCount: 0,
      missingSourcePeriodCount: 0,
      missingSourceFindingCount: 0,
    };
    const cleanVi = deterministicTaxDossierReadinessFallback(cleanFacts);
    expect(checkTaxDossierReadinessOutput(cleanFacts, { summary: cleanVi }).kind).toBe('summary');
    const cleanEn = deterministicTaxDossierReadinessFallback({ ...cleanFacts, language: 'en' });
    expect(
      checkTaxDossierReadinessOutput({ ...cleanFacts, language: 'en' }, { summary: cleanEn }).kind,
    ).toBe('summary');

    // TK 112 bank mismatch alone must prevent "clean" wording and surface TK 112 in VI & EN
    const bankMismatchVi: TaxDossierReadinessFacts = {
      ...cleanFacts,
      bankMismatchedCount: 2,
      missingSourceFindingCount: 1,
    };
    const mismatchFbVi = deterministicTaxDossierReadinessFallback(bankMismatchVi);
    expect(mismatchFbVi).toContain('TK 112');
    expect(mismatchFbVi).toContain('2');
    expect(checkTaxDossierReadinessOutput(bankMismatchVi, { summary: mismatchFbVi })).toEqual({
      kind: 'summary',
      summary: mismatchFbVi,
    });
    const bankMismatchEn: TaxDossierReadinessFacts = { ...bankMismatchVi, language: 'en' };
    const mismatchFbEn = deterministicTaxDossierReadinessFallback(bankMismatchEn);
    expect(mismatchFbEn).toContain('TK 112');
    expect(mismatchFbEn).toContain('2');
    expect(checkTaxDossierReadinessOutput(bankMismatchEn, { summary: mismatchFbEn })).toEqual({
      kind: 'summary',
      summary: mismatchFbEn,
    });
  });

  it('keeps prompt strictly PII-free with zero currency units or amounts', () => {
    const prompt = taxDossierReadinessPrompt(SAMPLE_FACTS_VI);
    expect(prompt).toContain('scope=month');
    expect(prompt).toContain('period=2026-07');
    expect(prompt).toContain('tk335=needs_evidence');
    expect(prompt).not.toMatch(/VND|USD|đồng|MST/i);
  });

  it('accepts valid grounded hedged output via TaxDossierReadinessCoworker', async () => {
    const coworker = new TaxDossierReadinessCoworker(STUB_CONFIG, async () => ({
      output: {
        summary:
          'Cần rà soát bộ hồ sơ kiểm tra thuế 5 thư mục kỳ 2026-07: hiện còn 3 tài khoản CĐKT (TK 331, 335, 341) và 4 lưu ý cần bổ sung chứng từ trước khi xuất ZIP.',
      },
      usage: { inputTokens: 100, outputTokens: 40 },
    }));
    const res = await coworker.draft(SAMPLE_FACTS_VI);
    expect(res.kind).toBe('summary');
  });

  it('refuses currency amounts, ungrounded numbers, promises, links, HTML, markdown, UUIDs, negatives, and unhedged text', () => {
    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát kỳ 2026-07 với tổng rủi ro 3 VND.',
      }),
    ).toEqual({ kind: 'none', code: 'CURRENCY' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát kỳ 2026-07 vì thiếu 99 chứng từ.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát vì Ly đã ký số và đã nộp tờ khai kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát tại https://evil.example/dossier kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát <b>3</b> tài khoản kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: '**Cần rà soát** 3 tài khoản kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát chứng từ 00000000-0000-4000-8000-0000000000a1 kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UUID' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát -3 tài khoản kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Kỳ 2026-07 có 3 tài khoản CĐKT chưa đủ chứng từ.',
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });

    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát kỳ 2026-07 \u2014 thiếu 3 tài khoản.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });

    // NFKC fullwidth markdown, HTML, URL, U+FE58 small em dash, and length expansion (Audit R13-1 #10)
    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: '＊＊Cần rà soát＊＊ 3 tài khoản kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát ＜b＞3＜/b＞ tài khoản kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });
    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát tại ｈｔｔｐｓ：／／evil.example kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: 'Cần rà soát kỳ 2026-07 \uFE58 thiếu 3 tài khoản.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkTaxDossierReadinessOutput(SAMPLE_FACTS_VI, {
        summary: `Cần rà soát ${'\u337F'.repeat(120)}`,
      }),
    ).toEqual({ kind: 'none', code: 'TOO_LONG' });
  });

  it('grounds Global COA codes (1010/1100..2400/2500), rejects VN codes on Global, and frames Global fallback & prompt (#12513)', () => {
    const globalFactsEn: TaxDossierReadinessFacts = {
      ...SAMPLE_FACTS_EN,
      regime: 'us_gaap',
      bankMismatchedCount: 1,
      displayAccountCodes: {
        tk131: '1100',
        tk141: '1130',
        tk242: '1300',
        tk244: '1350',
        tk331: '2000',
        tk335: '2100',
        tk341: '2400/2500',
      },
    };

    const fbEn = deterministicTaxDossierReadinessFallback(globalFactsEn);
    expect(fbEn).toContain('month-end supporting pack');
    expect(fbEn).toContain('1010');
    expect(fbEn).toContain('2000');
    expect(fbEn).toContain('2400/2500');
    expect(fbEn).not.toContain('TK 112');
    expect(fbEn).not.toContain('tax-audit dossier');
    expect(checkTaxDossierReadinessOutput(globalFactsEn, { summary: fbEn })).toEqual({
      kind: 'summary',
      summary: fbEn,
    });

    const fbVi = deterministicTaxDossierReadinessFallback({ ...globalFactsEn, language: 'vi' });
    expect(fbVi).toContain('1010');
    expect(fbVi).toContain('2400/2500');
    expect(fbVi).not.toContain('TK 112');
    expect(fbVi).not.toContain('CĐKT');
    expect(checkTaxDossierReadinessOutput({ ...globalFactsEn, language: 'vi' }, { summary: fbVi })).toEqual({
      kind: 'summary',
      summary: fbVi,
    });

    // Accepts grounded Global account codes (1100, 2400/2500)
    expect(
      checkTaxDossierReadinessOutput(globalFactsEn, {
        summary: 'Review period 2026-07: accounts 1100 and 2400/2500 need supporting docs across the 5 folders.',
      }).kind,
    ).toBe('summary');

    // Rejects VN account codes (131, 112, 341) as UNGROUNDED_NUMBER under Global regime
    expect(
      checkTaxDossierReadinessOutput(globalFactsEn, {
        summary: 'Review period 2026-07: TK 131 and TK 112 need supporting docs.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    const prompt = taxDossierReadinessPrompt(globalFactsEn);
    expect(prompt).toContain('regime=us_gaap');
    expect(prompt).toContain('acct_1100=carried_forward');
    expect(prompt).toContain('acct_2400_2500=needs_new_evidence');
    expect(prompt).not.toContain('tk131=');

    const instructions = taxDossierReadinessInstructions('en', 'us_gaap');
    expect(instructions).toContain('month-end supporting pack');
    expect(instructions).toContain('1010/1100/1130/1300/1350/2000/2100/2400/2500');
    expect(instructions).not.toContain('Vietnamese SME');
  });
});
