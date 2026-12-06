// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for OpeningInvoiceCarryOverBanner (#6906, slice 2 of #6898): visibility based on inertInvoices, fitting/skipped rendering in Vietnamese and English, and 44px (min-h-11) accessible controls.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpeningInvoiceCarryOverPreviewResult, OpeningInvoiceListResult } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.reject(new Error('not called')) });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String, apiFetch: () => Promise.reject(new Error('not used')), getCurrentOrg: () => null };
});
vi.mock('../src/components/entity-switcher.tsx', () => ({ useChosenEntity: () => ({ ready: true, legalEntityId: undefined }) }));

const { OpeningInvoiceCarryOverBanner } = await import('../src/components/opening-invoice-carryover-banner.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const ENTITY = '0190a000-0000-7000-8000-000000000001';
const SOURCE = '0190a000-0000-7000-8000-000000000002';
const TARGET = '0190a000-0000-7000-8000-000000000003';
const PARTY_A = '0190a000-0000-7000-8000-000000000010';
const PARTY_B = '0190a000-0000-7000-8000-000000000011';
const PARTY_C = '0190a000-0000-7000-8000-000000000012';

const LIST_EMPTY: OpeningInvoiceListResult = {
  legalEntityId: ENTITY,
  openingEntry: { id: TARGET, entryDate: '2025-12-31' },
  lines: [],
  inertInvoices: 0,
  truncated: false,
};

const LIST_NO_OPENING: OpeningInvoiceListResult = {
  legalEntityId: ENTITY,
  openingEntry: null,
  lines: [],
  inertInvoices: 3,
  truncated: false,
};

const LIST_WITH_INERT: OpeningInvoiceListResult = {
  legalEntityId: ENTITY,
  openingEntry: { id: TARGET, entryDate: '2025-12-31' },
  lines: [],
  inertInvoices: 5,
  truncated: false,
};

const PREVIEW: OpeningInvoiceCarryOverPreviewResult = {
  legalEntityId: ENTITY,
  sourceEntryId: SOURCE,
  targetEntryId: TARGET,
  targetOpeningDate: '2025-12-31',
  fitting: [
    {
      accountCode: '131',
      partyId: PARTY_A,
      partyName: 'Công ty An Khang',
      side: 'receivable',
      targetLineNo: 1,
      invoiceNumber: 'HD-001',
      issueDate: '2025-11-15',
      dueDate: '2025-12-15',
      amount: '4500000',
    },
  ],
  skipped: [
    {
      accountCode: '131',
      partyId: PARTY_B,
      partyName: 'Công ty Bình Minh',
      invoiceNumber: 'HD-002',
      issueDate: '2025-10-01',
      dueDate: null,
      amount: '9000000',
      reason: 'exceeds_line',
    },
    {
      accountCode: '331',
      partyId: PARTY_C,
      partyName: 'Nhà cung cấp C',
      invoiceNumber: 'NCC-01',
      issueDate: '2025-10-05',
      dueDate: null,
      amount: '2000000',
      reason: 'party_missing',
    },
    {
      accountCode: '131',
      partyId: PARTY_A,
      partyName: 'Công ty An Khang',
      invoiceNumber: 'HD-003',
      issueDate: '2026-01-02',
      dueDate: null,
      amount: '1000000',
      reason: 'issue_date_after_opening',
    },
    {
      accountCode: '131',
      partyId: PARTY_B,
      partyName: 'Công ty Bình Minh',
      invoiceNumber: 'HD-004',
      issueDate: '2025-09-01',
      dueDate: null,
      amount: '500000',
      reason: 'already_has_invoices',
    },
  ],
};

function render(
  list: OpeningInvoiceListResult | undefined,
  preview: OpeningInvoiceCarryOverPreviewResult | undefined,
  locale: 'vi' | 'en',
  defaultOpen = false,
): string {
  cache.current.clear();
  if (list !== undefined) cache.current.setQueryData(['openingInvoice', 'list'], list, { updatedAt: 1000 });
  if (preview !== undefined) cache.current.setQueryData(['openingInvoice', 'carryOverPreview'], preview, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <OpeningInvoiceCarryOverBanner defaultOpen={defaultOpen} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('OpeningInvoiceCarryOverBanner (#6906)', () => {
  it('renders nothing when inertInvoices is zero or there is no opening entry in force', () => {
    expect(render(LIST_EMPTY, PREVIEW, 'vi')).toBe('');
    expect(render(LIST_NO_OPENING, PREVIEW, 'vi')).toBe('');
    expect(render(undefined, undefined, 'en')).toBe('');
  });

  it('shows the banner with fitting and skipped counts and min-h-11 action buttons', () => {
    const html = render(LIST_WITH_INERT, PREVIEW, 'vi', false);
    expect(html).toContain('data-testid="opening-invoice-carryover-banner"');
    expect(html).toContain('data-testid="opening-invoice-carryover-confirm"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Chuyển sang số dư mới');
    expect(html).toContain('1 hóa đơn chuyển được');
    expect(html).toContain('4 hóa đơn bỏ qua');
    expect(html).not.toContain('data-testid="opening-invoice-carryover-fitting-list"');
  });

  it('renders fitting and skipped invoice tables with plain Vietnamese and English skip reasons', () => {
    const viHtml = render(LIST_WITH_INERT, PREVIEW, 'vi', true);
    expect(viHtml).toContain('data-testid="opening-invoice-carryover-fitting-list"');
    expect(viHtml).toContain('data-testid="opening-invoice-carryover-skipped-list"');
    expect(viHtml).toContain('Công ty An Khang');
    expect(viHtml).toContain('HD-001');
    expect(viHtml).toContain('Tổng tiền hóa đơn vượt số dư đầu kỳ mới');
    expect(viHtml).toContain('Không có dòng số dư tương ứng ở bút toán mới');
    expect(viHtml).toContain('Ngày hóa đơn sau ngày số dư đầu kỳ mới');
    expect(viHtml).toContain('Dòng số dư mới đã có danh sách hóa đơn');

    const enHtml = render(LIST_WITH_INERT, PREVIEW, 'en', true);
    expect(enHtml).toContain('Carry over (1)');
    expect(enHtml).toContain('Invoices add up to more than the new opening balance');
    expect(enHtml).toContain('No matching line in the new opening entry');
    expect(enHtml).toContain('Invoice date is after the new opening date');
    expect(enHtml).toContain('The new opening line already has invoices');
  });
});
