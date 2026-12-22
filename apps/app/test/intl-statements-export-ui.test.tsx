// SPDX-License-Identifier: AGPL-3.0-only
// UI & print-builder unit tests for International Financial Statements Excel/PDF export (#11830, Refs #11253).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { InternationalAccountingRegime, InternationalStatementsPayload } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildInternationalStatementsPrintHtml,
  formatIntlPrintAmount,
  internationalStatementsPrintFilename,
  sameOriginStylesheetHrefs,
} from '../src/lib/intl-statements-print.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    chart: {
      get: {
        queryOptions: () => ({ queryKey: ['chart'], queryFn: async () => ({ agents: [] }) }),
      },
      templates: {
        queryOptions: () => ({ queryKey: ['chart', 'templates'], queryFn: async () => [] }),
      },
    },
  },
  errorMessage: (e: unknown) => String(e),
}));

const { InternationalStatementsPanel } = await import('../src/components/finance/international-statements-panel.tsx');

function makePayload(regime: InternationalAccountingRegime, currency: string): InternationalStatementsPayload {
  const titles: Record<InternationalAccountingRegime, { bsEn: string; bsVi: string; isEn: string; isVi: string }> = {
    us_gaap: {
      bsEn: 'Balance Sheet',
      bsVi: 'Bảng cân đối kế toán (US GAAP)',
      isEn: 'Income Statement',
      isVi: 'Báo cáo kết quả hoạt động kinh doanh (US GAAP)',
    },
    uk_gaap: {
      bsEn: 'Balance Sheet',
      bsVi: 'Bảng cân đối kế toán (UK GAAP)',
      isEn: 'Profit and Loss Account',
      isVi: 'Báo cáo lãi lỗ (UK GAAP)',
    },
    ifrs_sme: {
      bsEn: 'Statement of Financial Position',
      bsVi: 'Báo cáo tình hình tài chính (IFRS for SMEs)',
      isEn: 'Statement of Comprehensive Income',
      isVi: 'Báo cáo thu nhập toàn diện (IFRS for SMEs)',
    },
  };
  const t = titles[regime];
  const amt = currency === 'KWD' ? '1250.5' : '15000.25';
  const rev = currency === 'KWD' ? '250.125' : '4000.5';
  return {
    regime,
    currency,
    balanceSheet: {
      regime,
      titleEn: t.bsEn,
      titleVi: t.bsVi,
      currency,
      currentAssets: {
        key: 'current_assets',
        labelEn: 'Current Assets',
        labelVi: 'Tài sản ngắn hạn',
        lines: [
          {
            key: 'cash_and_equivalents',
            labelEn: 'Cash and Cash Equivalents',
            labelVi: 'Tiền và các khoản tương đương tiền',
            amount: amt,
            accountCodes: ['1010'],
          },
        ],
        total: amt,
      },
      nonCurrentAssets: {
        key: 'non_current_assets',
        labelEn: 'Non-Current Assets',
        labelVi: 'Tài sản dài hạn',
        lines: [],
        total: '0',
      },
      totalAssets: amt,
      currentLiabilities: {
        key: 'current_liabilities',
        labelEn: 'Current Liabilities',
        labelVi: 'Nợ ngắn hạn',
        lines: [],
        total: '0',
      },
      nonCurrentLiabilities: {
        key: 'non_current_liabilities',
        labelEn: 'Non-Current Liabilities',
        labelVi: 'Nợ dài hạn',
        lines: [],
        total: '0',
      },
      totalLiabilities: '0',
      equity: {
        key: 'equity',
        labelEn: 'Equity',
        labelVi: 'Vốn chủ sở hữu',
        lines: [
          {
            key: 'share_capital',
            labelEn: 'Share Capital',
            labelVi: 'Vốn góp',
            amount: amt,
            accountCodes: ['3000'],
          },
        ],
        total: amt,
      },
      totalEquity: amt,
      totalLiabilitiesAndEquity: amt,
      balanced: true,
      diff: '0',
      unmapped: [],
      totalLabels: {
        totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
        totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
        totalEquity: { en: 'Total Equity', vi: 'Tổng vốn chủ sở hữu' },
        totalLiabilitiesAndEquity: { en: 'Total Liabilities and Equity', vi: 'Tổng nguồn vốn' },
      },
    },
    incomeStatement: {
      regime,
      titleEn: t.isEn,
      titleVi: t.isVi,
      currency,
      lines: [
        { key: 'revenue', labelEn: 'Revenue', labelVi: 'Doanh thu', amount: rev, accountCodes: ['4000'] },
        { key: 'net_income', labelEn: 'Net Income', labelVi: 'Lợi nhuận sau thuế', amount: rev, total: true },
      ],
      revenue: rev,
      salesDeductions: '0',
      netRevenue: rev,
      costOfGoodsSold: '0',
      grossProfit: rev,
      sellingExpense: '0',
      adminExpense: '0',
      otherOperatingExpense: '0',
      totalOperatingExpenses: '0',
      operatingIncome: rev,
      financeIncome: '0',
      fxGain: '0',
      financeExpense: '0',
      fxLoss: '0',
      netFinanceAndFx: '0',
      otherIncome: '0',
      otherExpense: '0',
      netOtherIncome: '0',
      profitBeforeTax: rev,
      incomeTaxExpense: '0',
      netIncome: rev,
      unmapped: [],
    },
    cashFlow: {
      regime,
      method: 'direct',
      titleEn: 'Statement of Cash Flows (Direct Method)',
      titleVi: 'Báo cáo lưu chuyển tiền tệ - Phương pháp trực tiếp',
      currency,
      operating: {
        key: 'operating',
        labelEn: 'Cash Flows from Operating Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động kinh doanh',
        lines: [],
        total: rev,
      },
      investing: {
        key: 'investing',
        labelEn: 'Cash Flows from Investing Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động đầu tư',
        lines: [],
        total: '0',
      },
      financing: {
        key: 'financing',
        labelEn: 'Cash Flows from Financing Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động tài chính',
        lines: [],
        total: '0',
      },
      fxEffectOnCash: '0',
      netChangeBeforeFx: rev,
      netChangeInCash: rev,
      openingCash: '0',
      closingCash: rev,
      actualClosingCash: rev,
      balanced: true,
      diff: '0',
      summaryLines: [
        { key: 'closing_cash', labelEn: 'Closing Cash', labelVi: 'Tiền cuối kỳ', amount: rev, total: true },
      ],
    },
  };
}

function renderPanel(ui: import('react').ReactElement, locale: 'en' | 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {ui}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('InternationalStatementsPanel Export UI (#11830)', () => {
  it('renders 44px Export Excel and Export PDF buttons in en and vi with zero Hỏi Ly or TT133 copy', () => {
    const onExportExcel = vi.fn();
    const payload = makePayload('us_gaap', 'USD');
    const enHtml = renderPanel(
      <InternationalStatementsPanel
        international={payload}
        period={{ period: '2026-Q1', from: '2026-01-01', to: '2026-03-31' }}
        orgName="Acme US Inc."
        onExportExcel={onExportExcel}
      />,
      'en',
    );
    expect(enHtml).toContain('data-testid="intl-export-excel"');
    expect(enHtml).toContain('data-testid="intl-export-pdf"');
    expect(enHtml).toContain('Export Excel (.xlsx)');
    expect(enHtml).toContain('Export PDF');
    expect(enHtml).toContain('min-h-11');
    expect(enHtml).toContain('role="group"');
    expect(enHtml).toContain('aria-label="Export financial statements"');
    expect(enHtml).not.toContain('Ask Ly');
    expect(enHtml).not.toContain('Hỏi Ly');
    expect(enHtml).not.toContain('TT133');

    const viHtml = renderPanel(
      <InternationalStatementsPanel
        international={makePayload('ifrs_sme', 'KWD')}
        period={{ period: '2026-Q1', from: '2026-01-01', to: '2026-03-31' }}
        orgName="Gulf Ventures"
        onExportExcel={onExportExcel}
        exportExcelError="Không thể tải tệp Excel"
      />,
      'vi',
    );
    expect(viHtml).toContain('Xuất Excel (.xlsx)');
    expect(viHtml).toContain('Xuất PDF');
    expect(viHtml).toContain('aria-label="Xuất báo cáo tài chính"');
    expect(viHtml).toContain('Không thể tải tệp Excel');
    expect(viHtml).not.toContain('Hỏi Ly');
  });

  it('builds CSP-safe print-ready HTML with same-origin stylesheets, exact currency decimals, mixedCharts warning, and XSS escaping', () => {
    expect(formatIntlPrintAmount('1250.5', 'KWD')).toBe('1,250.500');
    expect(formatIntlPrintAmount('15000.25', 'USD')).toBe('15,000.25');
    expect(formatIntlPrintAmount('500000', 'JPY')).toBe('500,000');

    const filtered = sameOriginStylesheetHrefs(
      ['https://app.ludy.vn/assets/index.css', 'https://evil.example/a.css', 'javascript:alert(1)', '/assets/print.css'],
      'https://app.ludy.vn',
    );
    expect(filtered).toEqual(['https://app.ludy.vn/assets/index.css', 'https://app.ludy.vn/assets/print.css']);

    const html = buildInternationalStatementsPrintHtml({
      international: makePayload('ifrs_sme', 'KWD'),
      period: { period: '2026-Q1', from: '2026-01-01', to: '2026-03-31' },
      orgName: '<img src=x onerror=alert(1)> Co.',
      mixedCharts: true,
      locale: 'en',
      printHint: 'Print to PDF',
      stylesheetHrefs: filtered,
    });
    expect(html).toContain('<link rel="stylesheet" href="https://app.ludy.vn/assets/index.css">');
    expect(html).toContain('print:hidden');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('IFRS for SMEs');
    expect(html).toContain('1,250.500');
    expect(html).toContain('250.125');
    expect(html).toContain('different chart of accounts');
    // Equity total row appears once (not duplicated).
    expect(html.match(/Total Equity/g)?.length).toBe(1);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; Co.');
    expect(html).not.toContain('<img ');

    const htmlVi = buildInternationalStatementsPrintHtml({
      international: makePayload('uk_gaap', 'GBP'),
      period: { period: '2026-Q1', from: '2026-01-01', to: '2026-03-31' },
      orgName: 'Thames Trading Ltd',
      mixedCharts: true,
      locale: 'vi',
      printHint: 'In ra PDF',
    });
    expect(htmlVi).toContain('lang="vi"');
    expect(htmlVi).toContain('Báo cáo lãi lỗ (UK GAAP)');
    expect(htmlVi).toContain('Người lập biểu');
    expect(htmlVi).toContain('hệ thống tài khoản khác');
    expect(internationalStatementsPrintFilename('uk_gaap', '2026-Q1', 'Thames Ltd.')).toBe(
      'financial-statements-uk-gaap-2026-q1-thames-ltd.html',
    );
  });
});
