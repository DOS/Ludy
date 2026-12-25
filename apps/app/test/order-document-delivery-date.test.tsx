// SPDX-License-Identifier: AGPL-3.0-only
// The public order page (/-/order#<token>) prints the expected delivery day of Vietnam, not the first ten characters of a UTC instant (#12424):
// GHTK answers a bare date, stored as 17:00 UTC of the day before.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OrderPublicDocument } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  return { errorMessage: (e: unknown) => String(e), queryClient: client.current };
});

const { OrderDocumentPage } = await import('../src/routes/order-document.tsx');

const TOKEN = 'o'.repeat(43);
const doc = (expectedDeliveryAt: string | null): OrderPublicDocument => ({
  number: 'DH-2026-0001',
  orderDate: '2026-12-24',
  status: 'confirmed',
  confirmedAt: '2026-12-24T03:00:00.000Z',
  cancelledAt: null,
  currency: 'VND',
  localizationPack: 'vn',
  subtotal: '100000',
  vatAmount: '0',
  total: '100000',
  paymentCode: null,
  paymentStatus: 'paid',
  paymentPaidAt: null,
  seller: { name: 'Hoa Mai', taxCode: null, address: null, phone: null, email: null, bankNote: null },
  hasLogo: false,
  lines: [
    { lineNo: 1, kind: 'item', description: 'Hoa', unit: null, quantity: '1', unitPrice: '100000', discountPercent: '0', vatRate: null, amount: '100000', vatAmount: '0', deliveredQuantity: '0' },
  ],
  fulfillment: {
    status: 'pending',
    deliveredLines: 0,
    totalLines: 1,
    shipments: [{ carrier: 'ghtk', status: 'in_transit', trackingCode: 'GHTK-1', expectedDeliveryAt, statusAt: null }],
  },
  paymentCollection: null,
  vietQr: null,
});

function render(expectedDeliveryAt: string | null): string {
  const qc = client.current;
  qc.clear();
  qc.setQueryData(['order-document', TOKEN], doc(expectedDeliveryAt));
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <OrderDocumentPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('expected delivery day on the public order page (#12424)', () => {
  const saved = (globalThis as { window?: unknown }).window;
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = { location: { hash: `#${TOKEN}` }, localStorage: { getItem: () => null, setItem: () => undefined } };
  });
  afterAll(() => {
    (globalThis as { window?: unknown }).window = saved;
  });

  it.each([
    ['a date-only carrier answer stored as 17:00 UTC of the day before', '2026-12-26T17:00:00.000Z', '27/12/2026'],
    ['the last minute of a Vietnam day', '2026-12-26T16:59:00.000Z', '26/12/2026'],
    ['the last day of the year', '2026-12-31T17:00:00.000Z', '01/01/2027'],
  ])('prints the Vietnam day of %s', (_label, instant, day) => {
    expect(render(instant)).toContain(`Dự kiến giao: ${day}`);
  });

  it('prints no delivery line without a date', () => {
    const html = render(null);
    expect(html).toContain('GHTK-1');
    expect(html).not.toContain('Dự kiến giao');
  });
});
