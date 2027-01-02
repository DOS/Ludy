// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's in-screen tax-risk explanation drafter (issue #8646 RISK-3).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  LegalCitedExceptionTriageCoworker,
  TaxRiskExplanationDraftCoworker,
  checkTaxRiskExplanationDraftOutput,
  deterministicLegalCitedTriageFallback,
  deterministicTaxRiskExplanationFallback,
  resolveLegalCitationsForTriage,
  taxRiskExplanationDraftPrompt,
  type AiConfig,
  type TaxRiskExplanationDraftFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = { baseURL: 'http://localhost:0/v1', apiKey: null, model: 'stub' };

const BASE_FACTS: TaxRiskExplanationDraftFacts = {
  findingCode: 'cit_decree132_interest_cap',
  pair: 'cit_deductibility_provisional',
  regime: 'tt133',
  severity: 'high',
  reopened: false,
  directionOfChange: 'initial',
  language: 'vi',
};

describe('finance.tax_risk_explanation_draft', () => {
  it('registers finance.tax_risk_explanation_draft under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.tax_risk_explanation_draft']).toBe('finance');
  });

  it('builds PII-free prompt containing only closed labels and structural buckets', () => {
    const prompt = taxRiskExplanationDraftPrompt({
      ...BASE_FACTS,
      reopened: true,
      directionOfChange: 'increased',
    });
    expect(prompt).toContain('findingCode=cit_decree132_interest_cap');
    expect(prompt).toContain('pair=cit_deductibility_provisional');
    expect(prompt).toContain('regime=tt133');
    expect(prompt).toContain('severity=high');
    expect(prompt).toContain('reopened=yes');
    expect(prompt).toContain('directionOfChange=increased');
  });

  it('returns deterministic Vietnamese and English fallbacks for Pair 7 and generic findings', () => {
    const codes = [
      'cit_decree132_interest_cap',
      'cit_decree132_carryforward_expiring',
      'cit_tt96_tk811_penalties',
      'cit_tt96_unpaid_charter_capital',
      'cit_tt96_welfare_cap',
      'cit_provisional_under_80pct',
      'cit_decree441_cash_purchase_review',
      'cit_decree441_cash_payroll_review',
      'vat_cut_late_spike',
      'vat_cut_rate_after_end',
      'vat_cut_timing_mismatch',
      'vat_cut_missing_evidence',
      'unknown_custom_code',
    ];
    for (const findingCode of codes) {
      const viRes = deterministicTaxRiskExplanationFallback({ ...BASE_FACTS, findingCode, language: 'vi' });
      expect(viRes.draft.length).toBeGreaterThan(20);
      expect(viRes.checklist.length).toBeGreaterThanOrEqual(2);
      expect(viRes.checklist.length).toBeLessThanOrEqual(4);

      const enRes = deterministicTaxRiskExplanationFallback({ ...BASE_FACTS, findingCode, language: 'en' });
      expect(enRes.draft.length).toBeGreaterThan(20);
      expect(enRes.checklist.length).toBeGreaterThanOrEqual(2);
      expect(enRes.checklist.length).toBeLessThanOrEqual(4);
    }

    const decree441PurchaseVi = deterministicTaxRiskExplanationFallback({
      ...BASE_FACTS,
      findingCode: 'cit_decree441_cash_purchase_review',
      language: 'vi',
    });
    expect(decree441PurchaseVi.draft).toContain('Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP');
    expect(decree441PurchaseVi.checklist.join(' ')).toContain('01/TNDN');

    const decree441PayrollEn = deterministicTaxRiskExplanationFallback({
      ...BASE_FACTS,
      findingCode: 'cit_decree441_cash_payroll_review',
      language: 'en',
    });
    expect(decree441PayrollEn.draft).toContain('Needs accountant verification under Decree 441/2026/ND-CP');
    expect(decree441PayrollEn.draft).toContain('never auto-concluded');

    const reopenedVi = deterministicTaxRiskExplanationFallback({
      ...BASE_FACTS,
      reopened: true,
      directionOfChange: 'increased',
      language: 'vi',
    });
    expect(reopenedVi.draft).toContain('tự mở lại');

    const reopenedEn = deterministicTaxRiskExplanationFallback({
      ...BASE_FACTS,
      reopened: true,
      directionOfChange: 'decreased',
      language: 'en',
    });
    expect(reopenedEn.draft).toContain('reopened');
  });

  it('accepts valid digit-free hedged output from TaxRiskExplanationDraftCoworker', async () => {
    const coworker = new TaxRiskExplanationDraftCoworker(STUB_CONFIG, async () => ({
      output: {
        draft:
          'Gợi ý giải trình: Doanh nghiệp có giao dịch liên kết nên cần đối chiếu bảng tính giới hạn chi phí lãi vay thuần theo quy định hiện hành và lưu hồ sơ giải trình trước khi quyết toán.',
        checklist: [
          'Bảng tính giới hạn chi phí lãi vay thuần được trừ theo thu nhập trước lãi vay thuế và khấu hao',
          'Hợp đồng vay và bảng kê chi phí lãi vay cùng doanh thu lãi tiền gửi',
          'Phụ lục thông tin giao dịch liên kết kèm tờ khai quyết toán',
        ],
      },
      usage: { inputTokens: 120, outputTokens: 90 },
    }));

    let recordedTokens = 0;
    const result = await coworker.draft(BASE_FACTS, (usage) => {
      recordedTokens = usage.inputTokens + usage.outputTokens;
    });
    expect(result.kind).toBe('draft');
    if (result.kind === 'draft') {
      expect(result.draft).toContain('Gợi ý giải trình');
      expect(result.checklist).toHaveLength(3);
    }
    expect(recordedTokens).toBe(210);
  });

  it('rejects digits/amounts, URLs, HTML, markdown, promise claims, unhedged text, and bad checklist bounds', () => {
    const validChecklist = ['Bảng đối chiếu sổ phụ và sổ cái', 'Chứng từ gốc liên quan'];

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý giải trình: Khoản chênh lệch 50000000 đồng cần rà soát.',
        checklist: validChecklist,
      }),
    ).toEqual({ kind: 'none', code: 'DIGIT' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý giải trình: Cần kiểm tra thêm tại https://evil.invalid/tax.',
        checklist: validChecklist,
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý giải trình: <b>Cần kiểm tra</b> chứng từ gốc.',
        checklist: validChecklist,
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý giải trình: **Cần kiểm tra** chứng từ gốc.',
        checklist: validChecklist,
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý: Hệ thống đã tự động phê duyệt và đã hạch toán điều chỉnh.',
        checklist: validChecklist,
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Khoản chi này sai hoàn toàn và không hợp lệ.',
        checklist: validChecklist,
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý giải trình: Cần rà soát chứng từ gốc.',
        checklist: ['Chỉ một tài liệu'],
      }),
    ).toEqual({ kind: 'none', code: 'CHECKLIST_BOUNDS' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý giải trình: Cần rà soát chứng từ gốc.',
        checklist: ['Tài liệu một', 'Tài liệu hai', 'Tài liệu ba', 'Tài liệu bốn', 'Tài liệu năm'],
      }),
    ).toEqual({ kind: 'none', code: 'CHECKLIST_BOUNDS' });

    expect(
      checkTaxRiskExplanationDraftOutput(BASE_FACTS, {
        draft: 'Gợi ý giải trình: Cần rà soát chứng từ gốc.',
        checklist: ['Bảng kê có 123 triệu đồng', 'Chứng từ gốc'],
      }),
    ).toEqual({ kind: 'none', code: 'DIGIT' });
  });

  it('grounds legal-cited exception triage in legal-registry.ts and warns on expired, future, and unknown citations (#13400)', async () => {
    const resolved = resolveLegalCitationsForTriage(
      [
        'vn/tt/219-2013-btc/art-15',
        'vn/nd/252-2026-nd-cp/art-43',
        'vn/nd/117-2025-nd-cp/art-1',
        'vn/fake/999',
      ],
      '2025-12-15',
      'en',
    );
    expect(resolved.citations.map((c) => [c.id, c.status])).toEqual([
      ['vn/tt/219-2013-btc/art-15', 'expired'],
      ['vn/nd/252-2026-nd-cp/art-43', 'not_yet_effective'],
      ['vn/nd/117-2025-nd-cp/art-1', 'effective'],
    ]);
    expect(resolved.warnings.map((w) => [w.citationId, w.status])).toEqual([
      ['vn/tt/219-2013-btc/art-15', 'expired'],
      ['vn/nd/252-2026-nd-cp/art-43', 'not_yet_effective'],
      ['vn/fake/999', 'unknown'],
    ]);

    // Deterministic AI-off fallback is always draftOnly and never auto-resolves
    const fallback = deterministicLegalCitedTriageFallback({
      ...BASE_FACTS,
      findingCode: 'non_cash_invoice_unchecked',
      pair: 'cash_threshold_unusual',
      language: 'vi',
      asOfDate: '2025-12-15',
      citationIds: ['vn/tt/219-2013-btc/art-15', 'vn/nd/181-2025-nd-cp/art-26'],
    });
    expect(fallback.kind).toBe('fallback');
    expect(fallback.draftOnly).toBe(true);
    expect(fallback.autoResolved).toBe(false);
    expect(fallback.draft).not.toContain('441/2026');
    expect(fallback.citationWarnings.map((w) => w.status)).toEqual(['expired']);
    expect(() => resolveLegalCitationsForTriage([], '2026-02-30', 'en')).toThrow(RangeError);

    // Metered coworker attaches verified citation warnings and rejects bad AI output back to fallback
    const coworker = new LegalCitedExceptionTriageCoworker(STUB_CONFIG, async () => ({
      output: {
        draft:
          'Suggested explanation: Please review the deferred payment contract and supporting bank transfer proof before closing this period.',
        checklist: ['Commercial contract with deferred payment terms', 'Bank transfer proof'],
      },
      usage: { inputTokens: 80, outputTokens: 40 },
    }));
    let tokens = 0;
    const drafted = await coworker.triage(
      {
        ...BASE_FACTS,
        findingCode: 'non_cash_invoice_unchecked',
        pair: 'cash_threshold_unusual',
        language: 'en',
        asOfDate: '2026-07-01',
        citationIds: ['vn/nd/117-2025-nd-cp/art-1', 'vn/nd/252-2026-nd-cp/art-43'],
      },
      (u) => {
        tokens = u.inputTokens + u.outputTokens;
      },
    );
    expect(tokens).toBe(120);
    expect(drafted.kind).toBe('draft');
    expect(drafted.draftOnly).toBe(true);
    expect(drafted.autoResolved).toBe(false);
    expect(drafted.citationWarnings.map((w) => [w.citationId, w.status])).toEqual([
      ['vn/nd/117-2025-nd-cp/art-1', 'expired'],
    ]);

    const rejectingCoworker = new LegalCitedExceptionTriageCoworker(STUB_CONFIG, async () => ({
      output: {
        draft: 'Suggested: auto-posted 5000000 VND now.',
        checklist: ['Receipt', 'Invoice'],
      },
    }));
    const degraded = await rejectingCoworker.triage({
      ...BASE_FACTS,
      findingCode: 'non_cash_invoice_unchecked',
      pair: 'cash_threshold_unusual',
      language: 'en',
      asOfDate: '2026-07-01',
      citationIds: ['vn/nd/117-2025-nd-cp/art-1'],
    });
    expect(degraded.kind).toBe('fallback');
    expect(degraded.draftOnly).toBe(true);
    expect(degraded.autoResolved).toBe(false);

    const throwingCoworker = new LegalCitedExceptionTriageCoworker(STUB_CONFIG, async () => {
      throw new Error('budget exhausted');
    });
    const recovered = await throwingCoworker.triage({
      ...BASE_FACTS,
      findingCode: 'non_cash_invoice_unchecked',
      pair: 'cash_threshold_unusual',
      language: 'en',
      asOfDate: '2025-12-15',
      citationIds: ['vn/tt/219-2013-btc/art-15'],
    });
    expect(recovered.kind).toBe('fallback');
    expect(recovered.draftOnly).toBe(true);
    expect(recovered.autoResolved).toBe(false);
    expect(recovered.draft).not.toContain('441/2026');
    expect(recovered.citationWarnings.map((w) => w.status)).toEqual(['expired']);
  });
});
