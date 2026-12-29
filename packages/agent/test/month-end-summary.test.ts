// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  checkMonthEndSummary,
  deterministicMonthEndSummaryFallback,
  type MonthEndSummaryFacts,
} from '../src/month-end-summary.ts';

const SAMPLE_FACTS: MonthEndSummaryFacts = {
  language: 'vi',
  regime: 'tt133',
  riskBand: 'needs_review',
  riskScore: 75,
  severityCounts: { high: 1, medium: 1, low: 0, hardBlockers: 1 },
  openPairs: [
    { code: 'stock_ledger', severity: 'medium', hardBlocker: false },
    { code: 'vat_ledger', severity: 'high', hardBlocker: true },
  ],
  filingStatus: 'not_filed',
  pnlSummary: {
    netRevenueChangePct: '12.50',
    grossMarginPct: '34.20',
    grossMarginDeltaBps: '80',
    topChannelCode: 'shopee',
    topChannelSharePct: '55.00',
  },
};

describe('Ly finance.month_end_summary validator and fallback', () => {
  it('accepts a hedged, grounded Vietnamese executive summary with valid action keys', () => {
    const res = checkMonthEndSummary(SAMPLE_FACTS, {
      summary:
        'Điểm rủi ro thuế hiện đạt 75/100 với 1 điểm chặn cứng. Nên ưu tiên xử lý chênh lệch thuế GTGT và sổ 133/3331 trước khi khóa sổ.',
      topActions: [
        { actionKey: 'vat_ledger', reason: 'Cần đối chiếu chênh lệch thuế GTGT trên sổ 133/3331.' },
        { actionKey: 'stock_ledger', reason: 'Nên rà soát chốt kho cuối tháng trên sổ 156/632.' },
        { actionKey: 'file_vat_return', reason: 'Đánh dấu đã nộp tờ khai sau khi hoàn tất trên eTax.' },
      ],
    });
    expect(res.kind).toBe('summary');
    if (res.kind === 'summary') {
      expect(res.topActions.map((a) => a.actionKey)).toEqual([
        'vat_ledger',
        'stock_ledger',
        'file_vat_return',
      ]);
    }
  });

  it('refuses unhedged text, links, HTML, promises, ungrounded numbers, and invented action keys', () => {
    expect(
      checkMonthEndSummary(SAMPLE_FACTS, {
        summary: 'Điểm rủi ro thuế là 75/100 và có 1 điểm chặn.',
        topActions: [{ actionKey: 'vat_ledger', reason: 'Kiểm tra sổ 133/3331.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });

    expect(
      checkMonthEndSummary(SAMPLE_FACTS, {
        summary: 'Nên xem tại https://evil.example/fix ngay.',
        topActions: [{ actionKey: 'vat_ledger', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkMonthEndSummary(SAMPLE_FACTS, {
        summary: 'Nên kiểm tra <b>sổ cái</b> ngay.',
        topActions: [{ actionKey: 'vat_ledger', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });

    expect(
      checkMonthEndSummary(SAMPLE_FACTS, {
        summary: 'Nên kiểm tra và hệ thống sẽ tự khóa sổ.',
        topActions: [{ actionKey: 'vat_ledger', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkMonthEndSummary(SAMPLE_FACTS, {
        summary: 'Nên kiểm tra khoản lệch 999999999 đồng trước khi khóa sổ.',
        topActions: [{ actionKey: 'vat_ledger', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    expect(
      checkMonthEndSummary(SAMPLE_FACTS, {
        summary: 'Nên ưu tiên kiểm tra kỳ này.',
        topActions: [{ actionKey: 'invented_key', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'ACTIONS' });

    // Closed pair not in openPairs must be rejected.
    expect(
      checkMonthEndSummary(SAMPLE_FACTS, {
        summary: 'Nên ưu tiên kiểm tra kỳ này.',
        topActions: [{ actionKey: 'payroll_ledger', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'ACTIONS' });
  });

  it('produces deterministic AI-off fallback ranked by hardBlocker, severity, and pair order', () => {
    const fb = deterministicMonthEndSummaryFallback(SAMPLE_FACTS);
    expect(fb.summary).toContain('75/100');
    expect(fb.topActions.map((a) => a.actionKey)).toEqual([
      'vat_ledger',
      'stock_ledger',
      'file_vat_return',
    ]);

    const cleanFacts: MonthEndSummaryFacts = {
      ...SAMPLE_FACTS,
      language: 'en',
      riskBand: 'low_risk',
      riskScore: 100,
      severityCounts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      openPairs: [],
      filingStatus: 'filed',
    };
    const fbClean = deterministicMonthEndSummaryFallback(cleanFacts);
    expect(fbClean.summary).toContain('100/100');
    expect(fbClean.summary).toContain('all 7 cross-audit pairs are clean');
    expect(fbClean.topActions.map((a) => a.actionKey)).toEqual([
      'upload_filing_receipt',
      'lock_period',
    ]);

    const fbCleanVi = deterministicMonthEndSummaryFallback({ ...cleanFacts, language: 'vi' });
    expect(fbCleanVi.summary).toContain('toàn bộ 7 cặp đối chiếu đều khớp');

    const fbNoDataVi = deterministicMonthEndSummaryFallback({
      ...cleanFacts,
      language: 'vi',
      riskBand: 'no_data',
      riskScore: 0,
      filingStatus: 'not_filed',
    });
    expect(fbNoDataVi.summary).toContain('Chưa có dữ liệu kế toán');
    expect(fbNoDataVi.topActions.map((a) => a.actionKey)).toEqual(['bank_cash_arap', 'invoices_vat']);
    expect(fbNoDataVi.topActions.map((a) => a.actionKey)).not.toContain('lock_period');
    expect(fbNoDataVi.topActions.map((a) => a.actionKey)).not.toContain('file_vat_return');

    const fbNoDataIntl = deterministicMonthEndSummaryFallback({
      ...cleanFacts,
      language: 'en',
      regime: 'ifrs_sme',
      riskBand: 'no_data',
      riskScore: 0,
      filingStatus: 'not_filed',
    });
    expect(fbNoDataIntl.summary).toContain('No accounting data');
    expect(fbNoDataIntl.topActions.map((a) => a.actionKey)).toEqual(['bank_cash_arap']);
  });
});
