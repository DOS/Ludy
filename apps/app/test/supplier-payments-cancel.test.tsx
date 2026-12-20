// SPDX-License-Identifier: AGPL-3.0-only
// The approved supplier payments list (#7272): each approved payment has a cancel button (the reason is asked after the press), a payment stopped by a changed supplier account is named instead of vanishing,
// and the bank file controls show only while something approved waits. Rendered on the server with the answer of supplierPayment.list seeded in the cache; the press and the supplierPayment.cancel call itself
// are not exercised here (no DOM), the kernel command has its own tests.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupplierPayment } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (options: object) => ({ mutationFn: () => Promise.resolve(), ...options });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: cache.current, errorMessage: (e: unknown) => String(e), apiFetch: () => Promise.reject(new Error('not called')), isStepUpRequired: () => false };
});

const { PaymentCancel, SupplierPaymentsPanel } = await import('../src/components/supplier-payments-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const partyId = '00000000-0000-4000-8000-0000000000e1';
const base: SupplierPayment = {
  id: '00000000-0000-4000-8000-0000000000f1',
  partyId,
  purchaseDocumentId: '00000000-0000-4000-8000-0000000000d1',
  amount: '110000',
  currency: 'VND',
  status: 'approved',
  bankName: 'Vietcombank',
  last4: '1234',
  approvedAt: '2026-12-01T03:00:00.000Z',
  payableAfter: null,
  holdReason: null,
  confirmedAt: null,
  confirmedChannel: null,
  staleAt: null,
  cancelledAt: null,
  paidAt: null,
  exportedAt: null,
  exportCount: 0,
};
const names = new Map([[partyId, 'Cong ty Anh Duong']]);

function render(list: SupplierPayment[], locale: 'vi' | 'en' = 'en'): string {
  setActiveLocale(locale);
  cache.current.setQueryData(['supplierPayment', 'list'], list);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <SupplierPaymentsPanel names={names} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('cancel an approved supplier payment, and name a stale one (#7272)', () => {
  beforeEach(() => cache.current.clear());

  it('gives an approved payment a cancel button named for its supplier, and asks for the reason only after the press', () => {
    const html = render([base]);
    expect(html).toContain('data-testid="supplier-payment-cancel"');
    // The accessible name starts with the visible text (WCAG 2.5.3).
    expect(html).toContain('aria-label="Cancel this payment to Cong ty Anh Duong"');
    expect(html).not.toContain('supplier-payment-cancel-form');
    expect(html).toContain('data-testid="supplier-payments-download"');
    expect(html).not.toContain('supplier-payments-stale');
  });

  it('names a payment stopped by a changed supplier account, with no bank file controls when nothing approved waits', () => {
    const html = render([{ ...base, status: 'stale', staleAt: '2026-12-02T03:00:00.000Z' }]);
    expect(html).toContain('data-testid="supplier-payments-stale"');
    expect(html).toContain('Cong ty Anh Duong');
    expect(html).not.toContain('supplier-payment-cancel');
    expect(html).not.toContain('supplier-payments-download');
  });

  it('does not name a stale payment whose invoice was asked for again and approved or paid', () => {
    const stale: SupplierPayment = { ...base, id: '00000000-0000-4000-8000-0000000000f3', status: 'stale', staleAt: '2026-12-02T03:00:00.000Z' };
    expect(render([stale, { ...base, status: 'paid' }])).toBe('');
    cache.current.clear();
    expect(render([stale, base])).not.toContain('supplier-payments-stale');
    cache.current.clear();
    const otherInvoice = render([stale, { ...base, purchaseDocumentId: '00000000-0000-4000-8000-0000000000d2' }]);
    expect(otherInvoice).toContain('supplier-payments-stale');
  });

  it('says the list could not be read, with a retry, instead of showing nothing', () => {
    setActiveLocale('en');
    cache.current.getQueryCache().build(cache.current, { queryKey: ['supplierPayment', 'list'] }).setState({ status: 'error', error: new Error('Could not load'), fetchStatus: 'idle', data: undefined });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <SupplierPaymentsPanel names={names} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain('data-testid="load-error-retry"');
    expect(html).not.toContain('data-testid="supplier-payments"');
  });

  it('names no supplier when none is loaded yet, without empty brackets', () => {
    setActiveLocale('en');
    cache.current.setQueryData(['supplierPayment', 'list'], [{ ...base, status: 'stale' }]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <SupplierPaymentsPanel names={new Map()} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('supplier-payments-stale');
    expect(html).not.toContain('()');
  });

  it('the opened cancel form asks for the reason, warns when the bank file was made, and keeps confirm off until a reason is typed', () => {
    const open = (payment: SupplierPayment) => {
      setActiveLocale('en');
      return renderToStaticMarkup(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <PaymentCancel payment={payment} name="Cong ty Anh Duong" defaultOpen />
          </I18nProvider>
        </QueryClientProvider>,
      );
    };
    const plain = open(base);
    expect(plain).toContain('data-testid="supplier-payment-cancel-form"');
    expect(plain).toContain('data-testid="supplier-payment-cancel-reason"');
    // A visible label above the field, which names it; the placeholder is not the label (DESIGN.md 4.2).
    expect(plain).toMatch(/<label[^>]*for="([^"]+)"[^>]*>Reason for cancelling<\/label>/);
    expect(plain).not.toMatch(/data-testid="supplier-payment-cancel-reason"[^>]*placeholder=/);
    const confirm = /<button[^>]*data-testid="supplier-payment-cancel-confirm"[^>]*>/.exec(plain)?.[0] ?? '';
    // The attribute itself, not the `disabled:` utility classes in the class list.
    expect(confirm).toMatch(/ disabled(?:=""| |>)/);
    expect(plain).toContain('can be asked for again from the invoice');
    expect(plain).not.toContain('already made');
    expect(open({ ...base, exportedAt: '2026-12-02T03:00:00.000Z', exportCount: 1 })).toContain('already made');
  });

  it('shows nothing for paid and cancelled payments, and speaks Vietnamese', () => {
    expect(render([{ ...base, status: 'paid' }, { ...base, id: '00000000-0000-4000-8000-0000000000f2', status: 'cancelled' }])).toBe('');
    cache.current.clear();
    const html = render([base], 'vi');
    expect(html).toContain('Hủy khoản này');
  });

  it('the labels exist in both languages', () => {
    for (const key of ['cancel', 'cancelOf', 'cancelHint', 'cancelExportedHint', 'cancelReason', 'cancelConfirm', 'cancelBack', 'stale', 'staleBare'] as const) {
      expect(viMessages.vendors.payments[key], key).toBeTruthy();
      expect(en.vendors.payments[key], key).toBeTruthy();
    }
  });
});
