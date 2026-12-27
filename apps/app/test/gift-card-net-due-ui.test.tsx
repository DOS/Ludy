// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #12629 P1 UI guards:
// - Customer portal OrderHubCard renders net due (total - giftCardAppliedAmount) via Decimal and suppresses
//   order.paymentCode when net due <= 0.
// - Public order document page computes isZeroTotal and showBankNoteFallback from net due so a 100%
//   gift-card-covered order hides bank transfer instructions and the copy-code button.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CustomerPortalPublicHub, CustomerPortalPublicOrder, OrderPublicDocument } from '@ludy/kernel-contract';
import { activeLocale, catalog } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  return { errorMessage: (e: unknown) => String(e), queryClient: client.current };
});

const { CustomerPortalPage } = await import('../src/routes/customer-portal.tsx');
const { OrderDocumentPage } = await import('../src/routes/order-document.tsx');

const PORTAL_TOKEN = 'p'.repeat(43);
const ORDER_TOKEN = 'o'.repeat(43);

function makePortalHub(orderOverrides: Partial<CustomerPortalPublicOrder>): CustomerPortalPublicHub {
  return {
    localizationPack: 'vn',
    seller: {
      name: 'Hoa Mai',
      taxCode: null,
      address: null,
      phone: null,
      email: null,
      bankNote: 'VCB 0123456789',
    },
    hasLogo: false,
    quotes: [],
    orders: [
      {
        number: 'DH-2026-0101',
        orderDate: '2026-12-24',
        status: 'confirmed',
        confirmedAt: '2026-12-24T03:00:00.000Z',
        cancelledAt: null,
        currency: 'VND',
        subtotal: '500000',
        vatAmount: '0',
        total: '500000',
        paymentCode: 'LUDY1234',
        paymentStatus: 'unpaid',
        paymentPaidAt: null,
        hasPartialCollection: false,
        vietQr: null,
        fulfillment: {
          status: 'pending',
          deliveredLines: 0,
          totalLines: 1,
          shipments: [],
        },
        ...orderOverrides,
      },
    ],
    retainers: [],
    bookings: [],
    servicePacks: [],
    giftCards: [],
  };
}

function makeOrderDoc(overrides: Partial<OrderPublicDocument>): OrderPublicDocument {
  return {
    number: 'DH-2026-0202',
    orderDate: '2026-12-24',
    status: 'confirmed',
    confirmedAt: '2026-12-24T03:00:00.000Z',
    cancelledAt: null,
    currency: 'VND',
    localizationPack: 'vn',
    subtotal: '500000',
    vatAmount: '0',
    total: '500000',
    paymentCode: 'LUDY5678',
    paymentStatus: 'unpaid',
    paymentPaidAt: null,
    seller: {
      name: 'Hoa Mai',
      taxCode: null,
      address: null,
      phone: null,
      email: null,
      bankNote: 'VCB 0123456789',
    },
    hasLogo: false,
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Bo hoa tuoi',
        unit: null,
        quantity: '1',
        unitPrice: '500000',
        discountPercent: '0',
        vatRate: null,
        amount: '500000',
        vatAmount: '0',
        deliveredQuantity: '0',
      },
    ],
    fulfillment: {
      status: 'pending',
      deliveredLines: 0,
      totalLines: 1,
      shipments: [],
    },
    paymentCollection: null,
    vietQr: null,
    ...overrides,
  };
}

function renderPortal(orderOverrides: Partial<CustomerPortalPublicOrder>): string {
  (globalThis as { window?: unknown }).window = {
    location: { hash: `#${PORTAL_TOKEN}` },
    localStorage: { getItem: () => null, setItem: () => undefined },
  };
  const qc = client.current;
  qc.clear();
  qc.setQueryData(['customer-portal', PORTAL_TOKEN], makePortalHub(orderOverrides));
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <CustomerPortalPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderOrderDoc(overrides: Partial<OrderPublicDocument>): string {
  (globalThis as { window?: unknown }).window = {
    location: { hash: `#${ORDER_TOKEN}` },
    localStorage: { getItem: () => null, setItem: () => undefined },
  };
  const qc = client.current;
  qc.clear();
  qc.setQueryData(['order-document', ORDER_TOKEN], makeOrderDoc(overrides));
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <OrderDocumentPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Gift card net-due rendering on Customer Portal and Public Order page (#12629)', () => {
  const saved = (globalThis as { window?: unknown }).window;
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      location: { hash: `#${PORTAL_TOKEN}` },
      localStorage: { getItem: () => null, setItem: () => undefined },
    };
  });
  afterAll(() => {
    (globalThis as { window?: unknown }).window = saved;
  });

  it('CustomerPortalPage renders net due and keeps paymentCode for partial gift card coverage', () => {
    const locale = activeLocale();
    const html = renderPortal({ giftCardAppliedAmount: '200000' });
    expect(html).toContain('data-testid="customer-portal-order-amount"');
    expect(html).toContain(formatMoney('300000', locale, 'VND'));
    expect(html).toContain('data-testid="customer-portal-order-gift-card"');
    expect(html).toContain(formatMoney('200000', locale, 'VND'));
    expect(html).toContain('LUDY1234');
  });

  it('CustomerPortalPage renders zero net due and suppresses paymentCode when gift card covers 100%', () => {
    const html = renderPortal({ giftCardAppliedAmount: '500000' });
    expect(html).toContain('data-testid="customer-portal-order-amount"');
    expect(html).toContain('data-testid="customer-portal-order-gift-card"');
    expect(html).not.toContain('LUDY1234');
  });

  it('OrderDocumentPage shows bank transfer fallback when partial gift card leaves positive net due', () => {
    const locale = activeLocale();
    const html = renderOrderDoc({ giftCardAppliedAmount: '200000', giftCardCode: '••••-ABCD' });
    expect(html).toContain('data-testid="order-document-payment"');
    expect(html).toContain('data-testid="order-document-bank-note"');
    expect(html).toContain('VCB 0123456789');
    expect(html).toContain('LUDY5678');
    expect(html).toContain('data-testid="order-document-amount-due"');
    expect(html).toContain(formatMoney('300000', locale, 'VND'));
  });

  it('OrderDocumentPage hides bank transfer fallback and paymentCode when gift card covers 100%', () => {
    const html = renderOrderDoc({ giftCardAppliedAmount: '500000', giftCardCode: '••••-ABCD' });
    expect(html).not.toContain('data-testid="order-document-payment"');
    expect(html).not.toContain('data-testid="order-document-bank-note"');
    expect(html).not.toContain('VCB 0123456789');
    expect(html).not.toContain('LUDY5678');
    expect(html).toContain('data-testid="order-document-amount-due"');
  });
});
