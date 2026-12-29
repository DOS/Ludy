// SPDX-License-Identifier: AGPL-3.0-only
// Focused SSR tests for Wave 39-3 close-intelligence UI cards (Refs #13831):
// - VarianceMemoCardContent (no_data, populated, deterministic fallback badge, zero chat buttons)
// - CashflowTaxTrendsCardContent (no_data, populated alerts & series)
// - CloseSummaryDraftCardContent (Email/Zalo draft, no auto-send notice, internal warning isolation)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  CashflowTaxTrendsOut,
  CloseSummaryDraftOut,
  VarianceMemoOut,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: new QueryClient(),
    apiFetch: vi.fn(),
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

const { VarianceMemoCardContent } = await import('../src/components/finance/variance-memo-card.tsx');
const { CashflowTaxTrendsCardContent } = await import('../src/components/finance/cashflow-tax-trends-card.tsx');
const { CloseSummaryDraftCardContent } = await import('../src/components/finance/close-summary-draft-card.tsx');

const ENTITY = '00000000-0000-4000-8000-000000000022';
const SHA = 'b'.repeat(64);

function render(locale: 'vi' | 'en', node: React.ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 39-3 close-intelligence UI cards', () => {
  it('renders VarianceMemoCardContent in no_data and populated states without chat buttons', () => {
    const emptyMemo: VarianceMemoOut = {
      period: '2026-11',
      legalEntityId: ENTITY,
      currency: 'VND',
      status: 'no_data',
      hasData: false,
      source: 'deterministic',
      headlineVi: 'Chưa có dữ liệu kế toán',
      headlineEn: 'No accounting data',
      summaryVi: 'Chưa phát sinh bút toán.',
      summaryEn: 'No ledger entries yet.',
      items: [],
      taxGlItems: [],
      fluxItems: [],
      missingSources: [],
      counts: { material: 0, moderate: 0, aligned: 0, zeroBaseline: 0, missingSource: 0, total: 0 },
      textVi: '',
      textEn: '',
      markdownVi: '',
      markdownEn: '',
      aiProse: null,
      aiState: 'skipped',
      aiFallback: true,
      payloadSha256: SHA,
    };

    const emptyHtml = render('vi', <VarianceMemoCardContent memo={emptyMemo} />);
    expect(emptyHtml).toContain('variance-memo-empty');
    expect(emptyHtml).toContain('Chưa có dữ liệu');
    expect(emptyHtml).not.toContain('Hỏi Ly');
    expect(emptyHtml).not.toContain('Ask Ly');

    const populated: VarianceMemoOut = {
      ...emptyMemo,
      status: 'ok',
      hasData: true,
      headlineVi: 'Ghi nhận 1 chênh lệch trọng yếu',
      summaryVi: 'Cần rà soát TK 133.',
      counts: { material: 1, moderate: 0, aligned: 0, zeroBaseline: 0, missingSource: 0, total: 1 },
      items: [
        {
          id: 'vat_input_133',
          category: 'vat_input',
          labelVi: 'Thuế GTGT đầu vào',
          labelEn: 'Input VAT',
          taxOrBaselineAmount: '10000000',
          glOrCurrentAmount: '16000000',
          deltaAmount: '6000000',
          deltaPct: '60',
          materiality: 'material',
          sourceStatus: 'compared',
          noteVi: 'Chênh lệch trọng yếu.',
          noteEn: 'Material variance.',
        },
      ],
      aiProse: 'Cần rà soát chênh lệch 6.000.000 VND trước khi khóa sổ.',
      aiState: 'off',
      aiFallback: true,
    };

    const html = render('vi', <VarianceMemoCardContent memo={populated} onCopy={() => undefined} />);
    expect(html).toContain('variance-memo-desktop-table');
    expect(html).toContain('variance-memo-mobile-cards');
    expect(html).toContain('AI tắt');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');

    const aiUsedHtml = render(
      'en',
      <VarianceMemoCardContent
        memo={{ ...populated, aiState: 'used', aiFallback: false }}
        copyStatus="failed"
        onCopy={() => undefined}
      />,
    );
    expect(aiUsedHtml).toContain('AI summary (grounded)');
    expect(aiUsedHtml).toContain('Copy failed');
  });

  it('renders CashflowTaxTrendsCardContent in no_data and populated alert states', () => {
    const emptyTrends: CashflowTaxTrendsOut = {
      legalEntityId: ENTITY,
      currency: 'VND',
      status: 'no_data',
      hasData: false,
      lookbackMonths: 6,
      windowStartPeriod: '2026-06',
      windowEndPeriod: '2026-11',
      series: [],
      summary: {
        periodsInWindow: 6,
        periodsWithData: 0,
        periodsWithBank: 0,
        periodsWithVat: 0,
        totalBankInflow: null,
        totalBankOutflow: null,
        totalNetCashflow: null,
        maxNegativeNetStreak: 0,
        currentNegativeNetStreak: 0,
        latestEndingCash: null,
        totalOutputVat: null,
        totalInputVat: null,
        totalInvoiceVatDiff: null,
        totalVatPayable: null,
        latestEffectiveVatRatePct: null,
        latestInputToOutputVatPct: null,
        latestDsoDays: null,
        latestDpoDays: null,
      },
      alerts: [],
      counts: { high: 0, medium: 0, low: 0, total: 0 },
      advisoryOnly: true,
      autoPosted: false,
      humanReviewRequired: true,
      summaryVi: 'Chưa có dữ liệu.',
      summaryEn: 'No data.',
    };
    const emptyHtml = render('en', <CashflowTaxTrendsCardContent trends={emptyTrends} lookback={6} />);
    expect(emptyHtml).toContain('trends-empty');

    const populated: CashflowTaxTrendsOut = {
      ...emptyTrends,
      status: 'ok',
      hasData: true,
      alerts: [
        {
          id: 'neg_cf',
          code: 'NEGATIVE_CASHFLOW_STREAK',
          category: 'cashflow',
          severity: 'high',
          period: '2026-11',
          titleVi: 'Dòng tiền thuần âm 3 tháng liên tiếp',
          titleEn: 'Negative net cashflow streak (3 consecutive months)',
          detailVi: 'Cần rà soát thu hồi công nợ.',
          detailEn: 'Review collections.',
          metricValue: '3',
          baselineValue: '2',
        },
      ],
      counts: { high: 1, medium: 0, low: 0, total: 1 },
    };
    const html = render('en', <CashflowTaxTrendsCardContent trends={populated} lookback={6} />);
    expect(html).toContain('trends-alert-NEGATIVE_CASHFLOW_STREAK');
    expect(html).toContain('Negative net cashflow streak');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('renders CloseSummaryDraftCardContent with no-auto-send notice and isolated internal warnings', () => {
    const draft: CloseSummaryDraftOut = {
      schemaVersion: 1,
      legalEntityId: ENTITY,
      period: '2026-11',
      currency: 'VND',
      companyName: 'Cong ty ABC',
      taxCode: '0312345678',
      regimeLabel: 'TT133',
      status: 'draft',
      requiresHumanApproval: true,
      autoSent: false,
      dataCompleteness: 'complete',
      financials: {
        revenueTotal: '500000000',
        cogsOrExpenseTotal: '300000000',
        interimProfitLoss: '200000000',
        vatPayable: '10000000',
        vatCreditCarriedForward: '0',
        pitPayable: '0',
        citPayable: '0',
        fctPayable: '0',
        totalTaxPayable: '10000000',
      },
      review: {
        periodLocked: false,
        riskBand: 'needs_review',
        hardBlockers: 1,
        highCount: 0,
        mediumCount: 1,
        filingStatus: 'not_filed',
      },
      missingSources: [],
      internalWarningsVi: ['Cảnh báo nội bộ: chưa khóa sổ'],
      internalWarningsEn: ['Internal: period unlocked'],
      humanReviewNoticeVi: 'Không tự động gửi tin nhắn hoặc email.',
      humanReviewNoticeEn: 'Never sends emails or messages automatically.',
      emailSubjectVi: 'Tóm tắt đóng sổ tháng 11/2026',
      emailBodyVi: 'Nội dung email an toàn.',
      zaloMessageVi: 'Nội dung Zalo an toàn.',
      emailSubjectEn: 'Monthly close summary 2026-11',
      emailBodyEn: 'Safe email body.',
      zaloMessageEn: 'Safe Zalo message.',
      draftSha256: SHA,
    };

    const html = render('vi', <CloseSummaryDraftCardContent draft={draft} onCopy={() => undefined} />);
    expect(html).toContain('close-summary-no-autosend-notice');
    expect(html).toContain('close-summary-internal-warnings');
    expect(html).toContain('Nội dung email an toàn.');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Em An');
  });
});
