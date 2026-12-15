// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Circular 58/2026 B01-DNSN & B02-DNSN Statements panel (#8906, TT58-2).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { Tt58StatementsView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: { tt58: { exportStatementsXlsx: vi.fn() } },
  errorMessage: (e: unknown) => String(e),
}));

const { Tt58StatementsPanel } = await import('../src/components/tt58-statements-panel.tsx');

function render(ui: import('react').ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {ui}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const baseIncomeView: Tt58StatementsView = {
  legalEntityId: '00000000-0000-4000-8000-000000000001',
  entityName: 'Cong ty Sieu Nho',
  year: 2027,
  fiscalYearEndMonth: 12,
  period: { from: '2027-01-01', to: '2027-12-31' },
  priorPeriod: { from: '2026-01-01', to: '2026-12-31', asOf: '2026-12-31' },
  draftPreview: true,
  watermark: 'BẢN XEM THỬ / DRAFT PREVIEW - Chờ kế toán (#61) xác nhận nguyên văn Công báo',
  active: true,
  exempt: false,
  reason: null,
  profile: {
    id: '00000000-0000-4000-8000-000000000002',
    effectiveFrom: '2027-01-01',
    enabled: true,
    vatMethod: 'deduction',
    citMethod: 'income',
    createdAt: '2027-01-01T00:00:00.000Z',
  },
  group: 1,
  b01: {
    asOf: '2027-12-31',
    priorAsOf: '2026-12-31',
    lines: [
      { code: '110', label: 'Tiền và các khoản tương đương tiền', amount: '120000000', priorAmount: '80000000', total: false },
      { code: '200', label: 'TỔNG CỘNG TÀI SẢN', amount: '120000000', priorAmount: '80000000', total: true },
      { code: '500', label: 'TỔNG CỘNG NGUỒN VỐN', amount: '120000000', priorAmount: '80000000', total: true },
    ],
    balanced: true,
    priorBalanced: true,
    totalAssets: '120000000',
    totalSources: '120000000',
    unmappedCount: 0,
    unmappedAccounts: [],
    priorUnmappedCount: 0,
  },
  b02: {
    from: '2027-01-01',
    to: '2027-12-31',
    priorFrom: '2026-01-01',
    priorTo: '2026-12-31',
    lines: [
      { code: '01', label: 'Doanh thu bán hàng và cung cấp dịch vụ', amount: '50000000', priorAmount: '30000000', total: false },
      { code: '60', label: 'Lợi nhuận sau thuế thu nhập doanh nghiệp', amount: '40000000', priorAmount: '25000000', total: true },
    ],
    unmappedCount: 0,
    unmappedAccounts: [],
    priorUnmappedCount: 0,
  },
};

describe('Tt58StatementsPanel (#8906)', () => {
  it('renders Draft/Preview watermark, B01-DNSN, B02-DNSN, balanced check, and 44px export button for cit_method = income (vi & en)', () => {
    const htmlVi = render(<Tt58StatementsPanel data={baseIncomeView} legalEntityId={baseIncomeView.legalEntityId} />, 'vi');
    expect(htmlVi).toContain('data-testid="tt58-draft-watermark"');
    expect(htmlVi).toContain('Draft/Preview');
    expect(htmlVi).toContain('B01-DNSN');
    expect(htmlVi).toContain('B02-DNSN');
    expect(htmlVi).toContain('data-testid="tt58-b01-balanced"');
    expect(htmlVi).toContain('data-testid="tt58-export-xlsx"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toContain('683');

    const htmlEn = render(<Tt58StatementsPanel data={baseIncomeView} legalEntityId={baseIncomeView.legalEntityId} />, 'en');
    expect(htmlEn).toContain('Download B01/B02-DNSN Excel (.xlsx)');
    expect(htmlEn).toContain('Statement of Financial Position (B01-DNSN)');
    expect(htmlEn).toContain('Income Statement (B02-DNSN)');
  });

  it('renders unbalanced warning and unmapped account list when present', () => {
    const unbalancedView: Tt58StatementsView = {
      ...baseIncomeView,
      b01: {
        ...baseIncomeView.b01!,
        balanced: false,
        totalAssets: '100000000',
        totalSources: '115000000',
        unmappedCount: 1,
        unmappedAccounts: [
          { accountCode: '1211', accountName: 'Chứng khoán kinh doanh', partyName: null, amount: '15000000' },
        ],
      },
    };
    const html = render(<Tt58StatementsPanel data={unbalancedView} />);
    expect(html).toContain('data-testid="tt58-b01-unbalanced"');
    expect(html).toContain('data-testid="tt58-unmapped-alert"');
    expect(html).toContain('1211');
    expect(html).toContain('Chứng khoán kinh doanh');
  });

  it('renders exemption card and hides B01/B02 tables and export button for cit_method = percentage', () => {
    const exemptView: Tt58StatementsView = {
      ...baseIncomeView,
      exempt: true,
      reason: 'TT58_CIT_PERCENTAGE_EXEMPT',
      group: 4,
      profile: {
        ...baseIncomeView.profile!,
        vatMethod: 'percentage',
        citMethod: 'percentage',
      },
      b01: null,
      b02: null,
    };

    const htmlVi = render(<Tt58StatementsPanel data={exemptView} />, 'vi');
    expect(htmlVi).toContain('data-testid="tt58-statements-exempt"');
    expect(htmlVi).toContain('Miễn lập báo cáo tài chính (B01-DNSN, B02-DNSN)');
    expect(htmlVi).not.toContain('data-testid="tt58-export-xlsx"');
    expect(htmlVi).not.toContain('data-testid="tt58-b01-table"');

    const htmlEn = render(<Tt58StatementsPanel data={exemptView} />, 'en');
    expect(htmlEn).toContain('Exempt from annual financial statements (B01-DNSN, B02-DNSN)');
  });
});
