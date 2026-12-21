// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's metered PII-free CIT Expense Evidence Checklist summary (Wave 8A-1, #11093).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  CitEvidenceSummaryCoworker,
  checkCitEvidenceSummaryOutput,
  citEvidenceSummaryPrompt,
  deterministicCitEvidenceSummaryFallback,
  withAiScope,
  type AiConfig,
  type CitEvidenceSummaryFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'https://ai.example.test/v1',
  apiKey: 'stub-key',
  model: 'stub-model',
};

const SAMPLE_FACTS: CitEvidenceSummaryFacts = {
  month: '2026-07',
  scannedDocumentCount: 15,
  flaggedInvoiceCount: 4,
  completeInvoiceCount: 1,
  pendingReviewInvoiceCount: 1,
  waitingClientInvoiceCount: 1,
  incompleteInvoiceCount: 1,
  totalRequiredItems: 10,
  uploadedItemCount: 4,
  receivedPendingReviewItemCount: 2,
  waitingClientItemCount: 2,
  missingItemCount: 2,
  nonCashOverThresholdCount: 3,
  fixedAssetOrToolCount: 1,
  servicesConsultingMarketingCount: 2,
  officeRentIndividualLandlordCount: 0,
  importGoodsCount: 0,
  crossPeriodAccrualCount: 1,
  totalCitExposureVnd: '8400000',
  sourceTruncated: false,
  language: 'vi',
};

describe('finance.cit_evidence_summary (#11093)', () => {
  it('registers finance.cit_evidence_summary under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.cit_evidence_summary']).toBe('finance');
  });

  it('builds strictly PII-free aggregate prompt lines', () => {
    const prompt = citEvidenceSummaryPrompt(SAMPLE_FACTS);
    expect(prompt).toContain('month=2026-07');
    expect(prompt).toContain('flaggedInvoiceCount=4');
    expect(prompt).toContain('missingItemCount=2');
    expect(prompt).toContain('totalCitExposureVnd=8400000');
    expect(prompt).not.toContain('seller');
    expect(prompt).not.toContain('taxCode');
  });

  it('produces valid deterministic VI/EN fallback outputs that pass all output guards', () => {
    const cases: CitEvidenceSummaryFacts[] = [
      SAMPLE_FACTS,
      { ...SAMPLE_FACTS, language: 'en' },
      { ...SAMPLE_FACTS, flaggedInvoiceCount: 0, totalCitExposureVnd: '0', incompleteInvoiceCount: 0, missingItemCount: 0 },
      { ...SAMPLE_FACTS, language: 'en', flaggedInvoiceCount: 0, totalCitExposureVnd: '0', incompleteInvoiceCount: 0, missingItemCount: 0 },
      {
        ...SAMPLE_FACTS,
        flaggedInvoiceCount: 3,
        completeInvoiceCount: 3,
        pendingReviewInvoiceCount: 0,
        waitingClientInvoiceCount: 0,
        incompleteInvoiceCount: 0,
        uploadedItemCount: 6,
        receivedPendingReviewItemCount: 0,
        waitingClientItemCount: 0,
        missingItemCount: 0,
        totalCitExposureVnd: '0',
      },
      { ...SAMPLE_FACTS, sourceTruncated: true },
      { ...SAMPLE_FACTS, language: 'en', sourceTruncated: true },
    ];

    for (const facts of cases) {
      const fb = deterministicCitEvidenceSummaryFallback(facts);
      const checked = checkCitEvidenceSummaryOutput(facts, { summary: fb });
      expect(checked.kind, `${facts.language}:${facts.flaggedInvoiceCount}`).toBe('summary');
    }
  });

  it('enforces grounding, prefix-currency, NFKC, UUID, URL, HTML, markdown, promise, and hedge guards', () => {
    const valid = checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
      summary:
        'Cần rà soát 4 hóa đơn cần hồ sơ chứng từ chi phí TNDN kỳ 2026-07 (2 mục còn thiếu) với rủi ro ước tính 8.400.000 VND; nên ưu tiên 1 hóa đơn chưa đủ chứng từ.',
    });
    expect(valid.kind).toBe('summary');

    // Empty / too long
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: '   ' })).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: `Cần rà soát ${'a'.repeat(460)}` })).toEqual({
      kind: 'none',
      code: 'TOO_LONG',
    });

    // Markdown / hidden / em-dash / non-ASCII digits
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: '**Cần rà soát** 4 hóa đơn kỳ 2026-07.' })).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát 4 hóa đơn — kỳ 2026-07.' })).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát \u200B4 hóa đơn kỳ 2026-07.' })).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát ٤ hóa đơn kỳ 2026-07.' })).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });

    // HTML / links / obfuscated contact / UUID
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát <b>4</b> hóa đơn kỳ 2026-07.' })).toEqual({
      kind: 'none',
      code: 'HTML',
    });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát 4 hóa đơn tại https://evil.test/x' }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát hóa đơn 123e4567-e89b-12d3-a456-426614174000 kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UUID' });

    // Foreign currency / negative / ungrounded currency (suffix & prefix) / scaled money words
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát 4 hóa đơn $100 kỳ 2026-07.' })).toEqual({
      kind: 'none',
      code: 'CURRENCY',
    });
    expect(checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát -4 hóa đơn kỳ 2026-07.' })).toEqual({
      kind: 'none',
      code: 'NEGATIVE',
    });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát 4 hóa đơn rủi ro 9.999.000 VND kỳ 2026-07.' }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát 4 hóa đơn rủi ro VND 2026 kỳ 2026-07.' }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Cần rà soát 4 hóa đơn rủi ro 8 triệu đồng kỳ 2026-07.' }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Promise / unhedged
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Hệ thống đã tự động duyệt 4 hóa đơn kỳ 2026-07.' }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, { summary: 'Kỳ 2026-07 có 4 hóa đơn với 2 mục thiếu.' }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });
  });

  it('invokes CitEvidenceSummaryCoworker inside AI scope and returns validated summary', async () => {
    const coworker = new CitEvidenceSummaryCoworker(STUB_CONFIG, async () => ({
      output: {
        summary:
          'Cần rà soát 4 hóa đơn kỳ 2026-07 với 2 mục còn thiếu và rủi ro ước tính 8.400.000 VND.',
      },
      usage: { inputTokens: 120, outputTokens: 35 },
    }));
    let reported = 0;
    const res = await withAiScope(
      {
        orgId: 'org-1',
        meter: {
          admit: async () => {},
          record: async () => {},
        },
      },
      () =>
        coworker.draft(SAMPLE_FACTS, (u) => {
          reported += u.inputTokens + u.outputTokens;
        }),
    );
    expect(res.kind).toBe('summary');
    expect(reported).toBe(155);
  });

  it('enforces vnđ suffix currency, signed currency negative codes, and NFKC fullwidth/U+FE58/length guards (Audit R13-1 #9, #10)', () => {
    // Suffix vnđ with grounded non-VND number (2026) -> UNGROUNDED_NUMBER
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 4 hóa đơn rủi ro 2026 VNĐ kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Negative sign with optional space on suffix & prefix currency -> NEGATIVE
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 4 hóa đơn rủi ro - 8.400.000 VNĐ kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 4 hóa đơn rủi ro -VNĐ 8.400.000 kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 4 hóa đơn rủi ro VND - 8.400.000 kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });

    // NFKC fullwidth markdown, HTML, URL, U+FE58 small em dash, and length expansion
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: '＊＊Cần rà soát＊＊ 4 hóa đơn kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát ＜b＞4＜/b＞ hóa đơn kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 4 hóa đơn tại ｈｔｔｐｓ：／／evil.test kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 4 hóa đơn \uFE58 kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkCitEvidenceSummaryOutput(SAMPLE_FACTS, {
        summary: `Cần rà soát ${'\u337F'.repeat(120)}`,
      }),
    ).toEqual({ kind: 'none', code: 'TOO_LONG' });
  });
});
