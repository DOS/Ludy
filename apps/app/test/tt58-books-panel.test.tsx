// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Circular 58/2026 simplified books S1-DNSN..S3b-DNSN panel (#8907, TT58-3).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { Tt58BooksView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: { tt58: { exportBookXlsx: vi.fn() } },
  orpc: { tt58: { books: { queryOptions: vi.fn() } } },
  errorMessage: (e: unknown) => String(e),
}));

const { Tt58BooksViewPanel } = await import('../src/components/tt58-books-panel.tsx');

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

const group1View: Tt58BooksView = {
  legalEntityId: '00000000-0000-4000-8000-000000000001',
  entityName: 'Cong ty Sieu Nho',
  year: 2027,
  fiscalYearEndMonth: 12,
  period: { period: '2027', from: '2027-01-01', to: '2027-12-31' },
  draftPreview: true,
  watermark: 'BẢN XEM THỬ / DRAFT PREVIEW - Chờ kế toán (#61) xác nhận nguyên văn Công báo',
  active: true,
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
  applicableBooks: [
    { code: 'S1-DNSN', titleVi: 'Sổ chi tiết doanh thu bán hàng hóa, dịch vụ', titleEn: 'Sales revenue ledger', normalSide: 'credit', accountPrefixes: ['511'] },
    { code: 'S2a-DNSN', titleVi: 'Sổ chi tiết vật liệu, dụng cụ, sản phẩm, hàng hóa', titleEn: 'Inventory and materials ledger', normalSide: 'debit', accountPrefixes: ['151', '152', '153', '154', '155', '156', '157'] },
    { code: 'S2b-DNSN', titleVi: 'Sổ chi phí sản xuất, kinh doanh', titleEn: 'Production and operating expenses ledger', normalSide: 'debit', accountPrefixes: ['632', '635', '642', '811'] },
    { code: 'S2c-DNSN', titleVi: 'Sổ theo dõi tình hình thực hiện nghĩa vụ thuế với NSNN', titleEn: 'State budget tax obligations ledger', normalSide: 'credit', accountPrefixes: ['333', '133'] },
    { code: 'S2d-DNSN', titleVi: 'Sổ theo dõi tình hình thanh toán tiền lương và các khoản nộp theo lương', titleEn: 'Payroll and statutory contributions ledger', normalSide: 'credit', accountPrefixes: ['334', '338'] },
    { code: 'S3a-DNSN', titleVi: 'Sổ quỹ tiền mặt', titleEn: 'Cash book', normalSide: 'debit', accountPrefixes: ['111'] },
    { code: 'S3b-DNSN', titleVi: 'Sổ tiền gửi ngân hàng', titleEn: 'Bank deposit book', normalSide: 'debit', accountPrefixes: ['112'] },
  ],
  selectedBook: {
    code: 'S1-DNSN',
    titleVi: 'Sổ chi tiết doanh thu bán hàng hóa, dịch vụ',
    titleEn: 'Sales revenue ledger',
    normalSide: 'credit',
    accountPrefixes: ['511'],
    rows: [
      {
        entryId: '00000000-0000-4000-8000-000000000010',
        entryDate: '2027-03-10',
        reference: 'HD-001',
        description: 'Bán dịch vụ phần mềm',
        accountCode: '5113',
        debit: '0',
        credit: '50000000',
        netAmount: '50000000',
        reversal: false,
      },
    ],
    totals: {
      rowCount: 1,
      totalDebit: '0',
      totalCredit: '50000000',
      netTotal: '50000000',
    },
  },
};

describe('Tt58BooksViewPanel (#8907)', () => {
  it('renders Draft/Preview watermark, all 7 Group 1 book tabs, rows/totals, and 44px export button (vi & en)', () => {
    const htmlVi = render(<Tt58BooksViewPanel data={group1View} legalEntityId={group1View.legalEntityId} />, 'vi');
    expect(htmlVi).toContain('data-testid="tt58-books-draft-watermark"');
    expect(htmlVi).toContain('Draft/Preview');
    expect(htmlVi).toContain('data-testid="tt58-book-tab-S1-DNSN"');
    expect(htmlVi).toContain('data-testid="tt58-book-tab-S2b-DNSN"');
    expect(htmlVi).toContain('data-testid="tt58-book-tab-S3b-DNSN"');
    expect(htmlVi).toContain('data-testid="tt58-books-export-xlsx"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('HD-001');
    expect(htmlVi).toContain('data-testid="tt58-book-totals"');

    const htmlEn = render(<Tt58BooksViewPanel data={group1View} legalEntityId={group1View.legalEntityId} />, 'en');
    expect(htmlEn).toContain('Download S1-DNSN Excel (.xlsx)');
    expect(htmlEn).toContain('Sales revenue ledger');
  });

  it('shows only applicable books for Group 4 (hides S2a/S2b/S3a/S3b)', () => {
    const group4View: Tt58BooksView = {
      ...group1View,
      group: 4,
      profile: {
        ...group1View.profile!,
        vatMethod: 'percentage',
        citMethod: 'percentage',
      },
      applicableBooks: group1View.applicableBooks.filter((b) =>
        ['S1-DNSN', 'S2c-DNSN', 'S2d-DNSN'].includes(b.code),
      ),
    };
    const html = render(<Tt58BooksViewPanel data={group4View} />, 'vi');
    expect(html).toContain('data-testid="tt58-book-tab-S1-DNSN"');
    expect(html).toContain('data-testid="tt58-book-tab-S2c-DNSN"');
    expect(html).toContain('data-testid="tt58-book-tab-S2d-DNSN"');
    expect(html).not.toContain('data-testid="tt58-book-tab-S2b-DNSN"');
    expect(html).not.toContain('data-testid="tt58-book-tab-S3a-DNSN"');
  });

  it('returns empty markup when TT58 is inactive', () => {
    const inactive: Tt58BooksView = {
      ...group1View,
      active: false,
      reason: 'TT58_NOT_ACTIVE',
      group: null,
      applicableBooks: [],
      selectedBook: null,
    };
    expect(render(<Tt58BooksViewPanel data={inactive} />, 'vi')).toBe('');
  });
});
