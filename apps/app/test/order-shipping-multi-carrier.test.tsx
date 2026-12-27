// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for multi-carrier shipping panel (#12305 Wave E3):
// - Displays enabled carrier badges (GHN, GHTK, Viettel Post)
// - Renders side-by-side comparison cards with Recommended / Cheapest / Fastest badges and VND savings
// - Isolates a failed carrier quote error without hiding valid carrier quote cards
// - Shows Dy recommendation banner with ZERO coworker chat buttons ("Hoi Dy" forbidden per Vy-only rule)
// - Shows cancel shipment button on live shipments with 44px touch targets (min-h-11)
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient, role: 'owner' as string }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { client: node([]), orpc: node([]), queryClient: state.qc, getCurrentOrg: () => 'demo-org', errorMessage: (e: unknown) => String(e) };
});
vi.mock('../src/lib/permissions.ts', () => ({ useOrgPermissions: () => ({ role: state.role }) }));

const { OrderShippingPanel } = await import('../src/components/order-shipping-card.tsx');

const ORDER_ID = '01900000-0000-7000-8000-000000000010';

function carrierConfig(carrier: 'ghn' | 'ghtk' | 'viettel_post', over: Record<string, unknown> = {}) {
  const nowIso = new Date().toISOString();
  return {
    configured: true,
    enabled: true,
    carrier,
    channelConnectionId: '01900000-0000-7000-8000-000000000100',
    shopId: '123456',
    fromName: 'Shop Demo',
    fromPhone: '0901112222',
    fromAddress: '10 Nguyen Hue',
    fromProvince: 'TP. Ho Chi Minh',
    fromDistrict: 'Quan 1',
    fromProvinceId: 2,
    fromDistrictId: 1442,
    fromWardCode: '20101',
    defaultServiceTypeId: 2,
    lastTestedAt: nowIso,
    lastTestStatus: 'ok',
    lastErrorCode: null,
    updatedAt: nowIso,
    ...over,
  };
}

function shipmentRow(carrier: 'ghn' | 'ghtk' | 'viettel_post', over: Record<string, unknown> = {}) {
  const nowIso = new Date().toISOString();
  return {
    id: `01900000-0000-7000-8000-0000000000${carrier === 'ghn' ? '21' : carrier === 'ghtk' ? '22' : '23'}`,
    orderId: ORDER_ID,
    carrier,
    status: 'quoted',
    statusAt: nowIso,
    statusHistory: [],
    quotedFeeVnd: '30000.00',
    actualFeeVnd: null,
    codAmountVnd: '200000.00',
    codCollectedVnd: null,
    weightGrams: 500,
    serviceTypeId: 2,
    recipientName: 'Nguyen Van A',
    recipientPhone: '0901234567',
    recipientAddress: '123 Le Loi',
    toDistrictId: 1450,
    toWardCode: '20804',
    toProvince: 'Ha Noi',
    toDistrict: 'Quan Cau Giay',
    toProvinceId: 1,
    trackingCode: null,
    carrierOrderId: null,
    expectedDeliveryAt: '2026-12-26T09:00:00.000Z',
    errorCode: null,
    createdAt: nowIso,
    quotedAt: nowIso,
    settledAt: null,
    piiRedactedAt: null,
    lastPolledAt: null,
    cancelRequestedAt: null,
    ...over,
  };
}

function renderPanel(configs: unknown[], shipments: unknown[], role = 'owner'): string {
  state.role = role;
  state.qc.setQueryData(['crm', 'salesOrders', 'ghnConfig'], configs[0] ?? { configured: false, enabled: false, carrier: 'ghn', channelConnectionId: null, shopId: null });
  state.qc.setQueryData(['crm', 'salesOrders', 'carrierConfigs'], configs);
  state.qc.setQueryData(['crm', 'salesOrders', 'shipments'], shipments);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <OrderShippingPanel orderId={ORDER_ID} orderNumber="DH-2026-0099" canEdit />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Multi-carrier OrderShippingPanel (#12305 Wave E3)', () => {
  beforeEach(() => state.qc.clear());

  it('renders comparison cards with cheapest, fastest, recommended badges, partial error isolation, and zero Hoi Dy buttons', () => {
    const html = renderPanel(
      [carrierConfig('ghn'), carrierConfig('ghtk'), carrierConfig('viettel_post')],
      [
        shipmentRow('ghn', { quotedFeeVnd: '32000.00', expectedDeliveryAt: '2026-12-25T09:00:00.000Z' }),
        shipmentRow('ghtk', { quotedFeeVnd: '24000.00', expectedDeliveryAt: '2026-12-27T09:00:00.000Z' }),
        shipmentRow('viettel_post', { status: 'failed', quotedFeeVnd: '0.00', quotedAt: null, expectedDeliveryAt: null, errorCode: 'VTP_RATE_LIMITED' }),
      ],
    );

    expect(html).toContain('data-testid="shipping-compare-quotes"');
    expect(html).toContain('data-testid="shipping-compare-grid"');
    expect(html).toContain('data-testid="carrier-quote-card-ghn"');
    expect(html).toContain('data-testid="carrier-quote-card-ghtk"');
    expect(html).toContain('data-testid="carrier-quote-card-viettel_post"');
    expect(html).toContain('data-testid="badge-recommended-ghtk"');
    expect(html).toContain('data-testid="badge-cheapest-ghtk"');
    expect(html).toContain('data-testid="badge-fastest-ghn"');
    expect(html).toContain('data-testid="carrier-quote-error-viettel_post"');
    expect(html).toContain('VTP_RATE_LIMITED');
    expect(html).toContain('data-testid="shipping-dy-recommendation"');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('Hỏi Dy');
    expect(html).not.toContain('Ask Dy');
  });

  it.each([
    ['the other carrier gives no delivery time', null],
    ['both deliver on the same Vietnam day', '2026-12-25T12:00:00.000Z'],
  ])('gives no fastest badge when %s (#12424)', (_label, expectedDeliveryAt) => {
    const html = renderPanel(
      [carrierConfig('ghn'), carrierConfig('ghtk')],
      [
        shipmentRow('ghn', { quotedFeeVnd: '32000.00', expectedDeliveryAt: '2026-12-25T09:00:00.000Z' }),
        shipmentRow('ghtk', { quotedFeeVnd: '24000.00', expectedDeliveryAt }),
      ],
    );
    expect(html).toContain('data-testid="badge-recommended-ghtk"');
    expect(html).not.toContain('data-testid="badge-fastest-');
  });

  it('tells a person to quote again when the carrier settings changed after approval (#12424)', () => {
    const html = renderPanel([carrierConfig('ghtk')], [shipmentRow('ghtk', { status: 'failed', errorCode: 'CARRIER_CONFIG_CHANGED' })], 'owner');
    expect(html).not.toContain('CARRIER_CONFIG_CHANGED');
    expect(html).toContain(viMessages.quotes.orders.shipping.shipmentConfigChanged);
  });

  it('shows cancel button on created shipments and hides it for member role', () => {
    const created = shipmentRow('ghtk', { status: 'created', trackingCode: 'S123456.BO.MN1', actualFeeVnd: '24000.00' });
    const ownerHtml = renderPanel([carrierConfig('ghtk')], [created], 'owner');
    expect(ownerHtml).toContain(`data-testid="shipment-cancel-${created.id}"`);
    expect(ownerHtml).toContain(viMessages.quotes.orders.shipping.cancelShipment);
    expect(ownerHtml).toContain('S123456.BO.MN1');

    const memberHtml = renderPanel([carrierConfig('ghtk')], [created], 'member');
    expect(memberHtml).not.toContain(`data-testid="shipment-cancel-${created.id}"`);
  });

  it('shows pending cancel badge with disabled button while cancelRequestedAt is set, and surfaces cancel/create errorCode inline', () => {
    const cancelling = shipmentRow('ghtk', {
      status: 'created',
      trackingCode: 'S123456.BO.MN2',
      actualFeeVnd: '24000.00',
      cancelRequestedAt: new Date().toISOString(),
    });
    const cancellingHtml = renderPanel([carrierConfig('ghtk')], [cancelling], 'owner');
    expect(cancellingHtml).toContain(`data-testid="shipment-cancelling-${cancelling.id}"`);
    expect(cancellingHtml).toContain(`data-testid="shipment-cancel-disabled-${cancelling.id}"`);
    expect(cancellingHtml).not.toContain(`data-testid="shipment-cancel-${cancelling.id}"`);
    expect(cancellingHtml).toContain(viMessages.quotes.orders.shipping.cancellingShipment);

    const errored = shipmentRow('ghn', {
      status: 'created',
      trackingCode: 'GHN-ERR-1',
      actualFeeVnd: '32000.00',
      errorCode: 'GHN_CANCEL_REFUSED',
    });
    const errorHtml = renderPanel([carrierConfig('ghn')], [errored], 'owner');
    expect(errorHtml).toContain(`data-testid="shipment-error-${errored.id}"`);
    expect(errorHtml).toContain('GHN_CANCEL_REFUSED');

    const unknownGhtk = shipmentRow('ghtk', { status: 'unknown', trackingCode: null });
    const unknownHtml = renderPanel([carrierConfig('ghtk')], [unknownGhtk], 'owner');
    expect(unknownHtml).toContain('Cần kiểm tra trên GHTK');
    expect(unknownHtml).not.toContain('Cần kiểm tra trên GHN');
  });
});
