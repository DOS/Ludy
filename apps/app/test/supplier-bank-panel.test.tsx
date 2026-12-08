// SPDX-License-Identifier: AGPL-3.0-only
// A supplier's bank accounts on the vendors screen (#3113 S1), rendered on the server with the account list seeded in the cache: each account is its bank and last four digits, never a full number or
// a holder; the history lists the kinds of change; "Xóa dữ liệu ngân hàng" shows for an owner only; the add form is there for a manager. No screen offers a way to read a number.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SupplierBankAccountList, SupplierPayment } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts?: { input?: unknown }) => ({ queryKey: [...path, opts?.input], queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not run')), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: cache.current,
    apiFetch: async () => new Response(),
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { SupplierBankPanel } = await import('../src/components/supplier-bank-panel.tsx');
const { SupplierPaymentsPanel } = await import('../src/components/supplier-payments-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const PARTY = '00000000-0000-4000-8000-0000000000c1';
const list = (): SupplierBankAccountList => ({
  accounts: [
    { id: '00000000-0000-4000-8000-0000000000d2', partyId: PARTY, bankName: 'Vietcombank', last4: '8901', status: 'active', createdAt: '2026-11-18T01:00:00.000Z', retiredAt: null },
    { id: '00000000-0000-4000-8000-0000000000d1', partyId: PARTY, bankName: 'ACB', last4: '6655', status: 'retired', createdAt: '2026-10-01T01:00:00.000Z', retiredAt: '2026-11-18T01:00:00.000Z' },
  ],
  changes: [
    { id: '00000000-0000-4000-8000-0000000000e2', accountId: '00000000-0000-4000-8000-0000000000d2', kind: 'replaced', changedAt: '2026-11-18T01:00:00.000Z' },
    { id: '00000000-0000-4000-8000-0000000000e1', accountId: '00000000-0000-4000-8000-0000000000d1', kind: 'added', changedAt: '2026-10-01T01:00:00.000Z' },
  ],
});

function render(canErase: boolean, data: SupplierBankAccountList | null = list(), locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  cache.current.clear();
  if (data) cache.current.setQueryData(['supplierBank', 'list', { partyId: PARTY }], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <SupplierBankPanel partyId={PARTY} canErase={canErase} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('the bank accounts panel of a supplier', () => {
  it('shows each account by its bank and last four digits, with Đổi and Ngừng dùng only on the active one, and never a long number', () => {
    const html = render(false);
    expect(html).toContain('Vietcombank');
    expect(html).toContain('••••8901');
    expect(html).toContain('••••6655');
    expect(html.match(/data-testid="supplier-bank-account"/g)).toHaveLength(2);
    expect(html.match(/data-testid="supplier-bank-change"/g)).toHaveLength(1);
    expect(html.match(/data-testid="supplier-bank-retire"/g)).toHaveLength(1);
    expect(html).not.toMatch(/[0-9]{7,}/);
  });

  it('lists the history of changes and offers the add form with its three fields', () => {
    const html = render(false);
    expect(html).toContain('data-testid="supplier-bank-history"');
    expect(html).toContain('đổi tài khoản');
    expect(html).toContain('thêm tài khoản');
    for (const id of ['supplier-bank-name', 'supplier-bank-holder', 'supplier-bank-number', 'supplier-bank-add']) expect(html).toContain(`data-testid="${id}"`);
  });

  it('offers the erasure to an owner only', () => {
    expect(render(true)).toContain('data-testid="supplier-bank-erase"');
    expect(render(false)).not.toContain('data-testid="supplier-bank-erase"');
  });

  it('writes the dates of accounts and changes as dd/mm/yyyy', () => {
    const html = render(false);
    expect(html).toContain('18/11/2026');
    expect(html).toContain('01/10/2026');
    expect(html).not.toMatch(/2026-1[01]-/);
  });

  it('says the list could not be read, with a retry, and does not show the empty message', () => {
    setActiveLocale('vi');
    cache.current.clear();
    const key = ['supplierBank', 'list', { partyId: PARTY }];
    cache.current.getQueryCache().build(cache.current, { queryKey: key }).setState({ status: 'error', error: new Error('Không tải được'), fetchStatus: 'idle', data: undefined });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <SupplierBankPanel partyId={PARTY} canErase={false} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain('data-testid="load-error-retry"');
    expect(html).not.toContain('Chưa có tài khoản ngân hàng nào.');
  });

  it('says there is no account yet when the list is empty, and reads in English too', () => {
    expect(render(false, { accounts: [], changes: [] })).toContain('Chưa có tài khoản ngân hàng nào.');
    const en = render(true, list(), 'en');
    // Days read dd/mm/yyyy (DESIGN.md 5.5), never the stored yyyy-mm-dd.
    expect(en).toContain('In use since 18/11/2026');
    expect(en).not.toContain('2026-11-18');
    expect(en).toContain("Erase the supplier&#x27;s bank data");
    expect(en).not.toContain('Chưa có');
  });

  it('renders an erased last4 tombstone as dots without literal asterisks', () => {
    const html = render(true, {
      accounts: [
        { id: '00000000-0000-4000-8000-0000000000d3', partyId: PARTY, bankName: 'Vietcombank', last4: '****', status: 'retired', createdAt: '2026-10-01T01:00:00.000Z', retiredAt: '2026-11-18T01:00:00.000Z' },
      ],
      changes: [],
    });
    expect(html).toContain('aria-hidden="true">••••</span>');
    expect(html).toContain('<span class="sr-only">Số tài khoản đã xóa</span>');
    expect(html).not.toContain('****');
  });

  it('hides visual bullets from screen readers and exposes accessible account labels in vi and en', () => {
    const accounts: SupplierBankAccountList = {
      accounts: [
        { id: '00000000-0000-4000-8000-0000000000d4', partyId: PARTY, bankName: 'Vietcombank', last4: '4321', status: 'active', createdAt: '2026-11-18T01:00:00.000Z', retiredAt: null },
        { id: '00000000-0000-4000-8000-0000000000d5', partyId: PARTY, bankName: 'ACB', last4: '****', status: 'retired', createdAt: '2026-10-01T01:00:00.000Z', retiredAt: '2026-11-18T01:00:00.000Z' },
      ],
      changes: [],
    };
    const viHtml = render(false, accounts, 'vi');
    expect(viHtml).toContain('aria-hidden="true">••••4321</span>');
    expect(viHtml).toContain('<span class="sr-only">Số tài khoản đuôi 4321</span>');
    expect(viHtml).toContain('aria-hidden="true">••••</span>');
    expect(viHtml).toContain('<span class="sr-only">Số tài khoản đã xóa</span>');

    const enHtml = render(false, accounts, 'en');
    expect(enHtml).toContain('aria-hidden="true">••••4321</span>');
    expect(enHtml).toContain('<span class="sr-only">Account number ending in 4321</span>');
    expect(enHtml).toContain('aria-hidden="true">••••</span>');
    expect(enHtml).toContain('<span class="sr-only">Account number erased</span>');
  });
});

function renderPayments(payments: SupplierPayment[], locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  cache.current.clear();
  cache.current.setQueryData(['supplierPayment', 'list', {}], payments);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <SupplierPaymentsPanel names={new Map([[PARTY, 'Cong ty ABC']])} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const makePayment = (id: string, last4: string): SupplierPayment => ({
  id,
  partyId: PARTY,
  purchaseDocumentId: '00000000-0000-4000-8000-0000000000a1',
  amount: '1500000',
  currency: 'VND',
  status: 'approved',
  bankName: 'Vietcombank',
  last4,
  approvedAt: '2026-11-18T01:00:00.000Z',
  payableAfter: null,
  holdReason: null,
  confirmedAt: null,
  confirmedChannel: null,
  staleAt: null,
  cancelledAt: null,
  paidAt: null,
  exportedAt: null,
  exportCount: 0,
});

describe('the supplier payments panel account masking', () => {
  it('hides visual bullets from screen readers and provides sr-only labels for normal and erased accounts in vi and en', () => {
    const payments = [
      makePayment('00000000-0000-4000-8000-0000000000f1', '4321'),
      makePayment('00000000-0000-4000-8000-0000000000f2', '****'),
    ];

    const viHtml = renderPayments(payments, 'vi');
    expect(viHtml).toContain('<span aria-hidden="true">••••4321</span>');
    expect(viHtml).toContain('<span class="sr-only">Số tài khoản đuôi 4321</span>');
    expect(viHtml).toContain('<span aria-hidden="true">••••</span>');
    expect(viHtml).toContain('<span class="sr-only">Số tài khoản đã xóa</span>');
    expect(viHtml).not.toContain('****');

    const enHtml = renderPayments(payments, 'en');
    expect(enHtml).toContain('<span aria-hidden="true">••••4321</span>');
    expect(enHtml).toContain('<span class="sr-only">Account number ending in 4321</span>');
    expect(enHtml).toContain('<span aria-hidden="true">••••</span>');
    expect(enHtml).toContain('<span class="sr-only">Account number erased</span>');
    expect(enHtml).not.toContain('****');
  });
});
