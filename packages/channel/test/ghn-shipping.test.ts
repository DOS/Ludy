// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the GHN shipping carrier adapter (#6823): host allowlist, fee quote decimal formatting,
// shipment creation, deterministic 4xx failures, ambiguous 5xx/network unknown outcomes, and zero token leaks.
import { describe, expect, it } from 'vitest';
import { createGhnShippingAdapter, GHN_HOSTS, mapGhnTrackingStatus, parseRetryAfterSeconds } from '../src/ghn.ts';

const SECRET_TOKEN = 'ghn-secret-token-999999';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GhnShippingAdapter (#6823)', () => {
  it('quotes a shipping fee from GHN and returns a decimal string', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenRedirect: string | undefined;
    const adapter = createGhnShippingAdapter(async (url, init) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenRedirect = init?.redirect;
      return jsonResponse({
        code: 200,
        message: 'Success',
        data: { total: 32500, expected_delivery_time: '2026-12-10T10:00:00Z' },
      });
    });

    const result = await adapter.quoteFee({
      token: SECRET_TOKEN,
      shopId: '123456',
      fromDistrictId: 1442,
      fromWardCode: '20101',
      toDistrictId: 1450,
      toWardCode: '20804',
      weightGrams: 800,
      serviceTypeId: 2,
      insuranceValueVnd: '500000.00',
    });

    expect(GHN_HOSTS).toEqual(['online-gateway.ghn.vn']);
    expect(seenUrl).toBe('https://online-gateway.ghn.vn/shiip/public-api/v2/shipping-order/fee');
    expect(seenHeaders.Token).toBe(SECRET_TOKEN);
    expect(seenHeaders.ShopId).toBe('123456');
    expect(seenRedirect).toBe('manual');
    expect(result).toEqual({
      kind: 'quoted',
      quotedFeeVnd: '32500.00',
      expectedDeliveryAt: '2026-12-10T10:00:00.000Z',
    });
  });

  it('creates a GHN shipment and returns trackingCode and actualFeeVnd', async () => {
    let seenBody = '';
    const adapter = createGhnShippingAdapter(async (_url, init) => {
      seenBody = String(init?.body ?? '');
      return jsonResponse({
        code: 200,
        message: 'Success',
        data: {
          order_code: 'GHN-TRACK-8899',
          total_fee: 32500,
          expected_delivery_time: '2026-12-11T09:00:00Z',
        },
      });
    });

    const result = await adapter.createShipment({
      token: SECRET_TOKEN,
      shopId: '123456',
      clientOrderCode: 'DH-2026-0001',
      toName: 'Nguyen Van A',
      toPhone: '0901234567',
      toAddress: '123 Le Loi, Q1',
      toDistrictId: 1450,
      toWardCode: '20804',
      weightGrams: 800,
      serviceTypeId: 2,
      codAmountVnd: '250000.00',
      items: [{ name: 'Hop qua', quantity: 1, weight: 800 }],
    });

    expect(JSON.parse(seenBody)).toMatchObject({
      client_order_code: 'DH-2026-0001',
      cod_amount: 250000,
      weight: 800,
      service_type_id: 2,
    });
    expect(result).toEqual({
      kind: 'created',
      trackingCode: 'GHN-TRACK-8899',
      carrierOrderId: 'GHN-TRACK-8899',
      actualFeeVnd: '32500.00',
      expectedDeliveryAt: '2026-12-11T09:00:00.000Z',
    });
  });

  it('maps 401/403/400/3xx deterministically to failed and never leaks the token', async () => {
    const unauth = createGhnShippingAdapter(async () => jsonResponse({ code: 401, message: `bad ${SECRET_TOKEN}` }, 401));
    const r1 = await unauth.createShipment({
      token: SECRET_TOKEN,
      shopId: '123456',
      clientOrderCode: 'DH-1',
      toName: 'A',
      toPhone: '0901234567',
      toAddress: 'Addr',
      toDistrictId: 1450,
      toWardCode: '20804',
      weightGrams: 500,
      serviceTypeId: 2,
      codAmountVnd: '0.00',
      items: [],
    });
    expect(r1).toEqual({ kind: 'failed', code: 'GHN_AUTH_INVALID' });
    expect(JSON.stringify(r1)).not.toContain(SECRET_TOKEN);

    const redir = createGhnShippingAdapter(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }));
    const r2 = await redir.quoteFee({
      token: SECRET_TOKEN,
      shopId: '123456',
      toDistrictId: 1450,
      toWardCode: '20804',
      weightGrams: 500,
      serviceTypeId: 2,
    });
    expect(r2).toEqual({ kind: 'failed', code: 'GHN_REDIRECT_BLOCKED' });
  });

  it('maps 5xx, network errors, and missing order_code on createShipment to unknown', async () => {
    const serverErr = createGhnShippingAdapter(async () => jsonResponse({ code: 500 }, 502));
    const netErr = createGhnShippingAdapter(async () => {
      throw new Error(`network failure with ${SECRET_TOKEN}`);
    });
    const noCode = createGhnShippingAdapter(async () => jsonResponse({ code: 200, data: { total_fee: 30000 } }));

    const base = {
      token: SECRET_TOKEN,
      shopId: '123456',
      clientOrderCode: 'DH-2',
      toName: 'B',
      toPhone: '0901234567',
      toAddress: 'Addr',
      toDistrictId: 1450,
      toWardCode: '20804',
      weightGrams: 500,
      serviceTypeId: 2,
      codAmountVnd: '0.00',
      items: [],
    };
    expect(await serverErr.createShipment(base)).toEqual({ kind: 'unknown', code: 'GHN_HTTP_502' });
    const netRes = await netErr.createShipment(base);
    expect(netRes).toEqual({ kind: 'unknown', code: 'GHN_NETWORK_ERROR' });
    expect(JSON.stringify(netRes)).not.toContain(SECRET_TOKEN);
    expect(await noCode.createShipment(base)).toEqual({ kind: 'unknown', code: 'GHN_NO_TRACKING_CODE' });
  });

  it('rejects invalid shopId before calling fetch', async () => {
    let called = false;
    const adapter = createGhnShippingAdapter(async () => {
      called = true;
      return jsonResponse({});
    });
    const res = await adapter.quoteFee({
      token: SECRET_TOKEN,
      shopId: 'not-a-number',
      toDistrictId: 1450,
      toWardCode: '20804',
      weightGrams: 500,
      serviceTypeId: 2,
    });
    expect(res).toEqual({ kind: 'failed', code: 'GHN_SHOP_ID_INVALID' });
    expect(called).toBe(false);
  });

  it('fetches GHN order detail, maps all 9 closed tracking statuses, and formats actualFeeVnd and codCollectedVnd as decimal strings (#8176)', async () => {
    let seenUrl = '';
    let seenBody = '';
    const adapter = createGhnShippingAdapter(async (url, init) => {
      seenUrl = String(url);
      seenBody = String(init?.body ?? '');
      return jsonResponse({
        code: 200,
        message: 'Success',
        data: {
          order_code: 'GHN-TRACK-8899',
          status: 'delivered',
          updated_date: '2026-12-12T08:30:00Z',
          total_fee: '32500.50',
          cod_amount: '250000',
          cod_collect_date: '2026-12-12T08:29:00Z',
        },
      });
    });

    const res = await adapter.getOrderDetail({
      token: SECRET_TOKEN,
      shopId: '123456',
      orderCode: 'GHN-TRACK-8899',
    });

    expect(seenUrl).toBe('https://online-gateway.ghn.vn/shiip/public-api/v2/shipping-order/detail');
    expect(JSON.parse(seenBody)).toEqual({ order_code: 'GHN-TRACK-8899' });
    expect(res).toEqual({
      kind: 'ok',
      status: 'delivered',
      updatedAt: '2026-12-12T08:30:00.000Z',
      actualFeeVnd: '32500.50',
      codCollectedVnd: '250000.00',
    });

    expect(mapGhnTrackingStatus('ready_to_pick')).toBe('picking');
    expect(mapGhnTrackingStatus('picking')).toBe('picking');
    expect(mapGhnTrackingStatus('picked')).toBe('in_transit');
    expect(mapGhnTrackingStatus('transporting')).toBe('in_transit');
    expect(mapGhnTrackingStatus('delivering')).toBe('delivering');
    expect(mapGhnTrackingStatus('delivery_fail')).toBe('delivery_failed');
    expect(mapGhnTrackingStatus('delivered')).toBe('delivered');
    expect(mapGhnTrackingStatus('returning')).toBe('returning');
    expect(mapGhnTrackingStatus('returned')).toBe('returned');
    expect(mapGhnTrackingStatus('cancel')).toBe('cancelled');
    expect(mapGhnTrackingStatus('lost')).toBe('lost');
    expect(mapGhnTrackingStatus('unknown_ghn_status')).toBeNull();
  });

  it('handles HTTP 429 Retry-After backoff, unmapped statuses, and zero token leaks on getOrderDetail (#8176)', async () => {
    const rateLimited = createGhnShippingAdapter(
      async () => new Response(JSON.stringify({ code: 429, message: SECRET_TOKEN }), { status: 429, headers: { 'retry-after': '120' } }),
    );
    const r429 = await rateLimited.getOrderDetail({ token: SECRET_TOKEN, shopId: '123456', orderCode: 'GHN-429' });
    expect(r429).toEqual({ kind: 'rate_limited', code: 'GHN_RATE_LIMITED', retryAfterSeconds: 120 });
    expect(JSON.stringify(r429)).not.toContain(SECRET_TOKEN);

    const futureDate = new Date(Date.now() + 90_000).toUTCString();
    expect(parseRetryAfterSeconds('60')).toBe(60);
    expect(parseRetryAfterSeconds(futureDate)).toBeGreaterThanOrEqual(80);
    expect(parseRetryAfterSeconds('invalid')).toBeNull();

    const unmapped = createGhnShippingAdapter(async () => jsonResponse({ code: 200, data: { status: 'mystery_carrier_state' } }));
    expect(await unmapped.getOrderDetail({ token: SECRET_TOKEN, shopId: '123456', orderCode: 'GHN-X' })).toEqual({
      kind: 'unmapped',
      code: 'GHN_STATUS_UNMAPPED',
    });
  });

  it('cancels a GHN shipment and tests connection without leaking tokens (#12305)', async () => {
    let cancelUrl = '';
    let cancelBody = '';
    const cancelAdapter = createGhnShippingAdapter(async (url, init) => {
      cancelUrl = String(url);
      cancelBody = String(init?.body ?? '');
      return jsonResponse({ code: 200, message: 'Success', data: [{ order_code: 'GHN-TRACK-8899', result: true }] });
    });
    expect(await cancelAdapter.cancelShipment({ token: SECRET_TOKEN, shopId: '123456', trackingCode: 'GHN-TRACK-8899' })).toEqual({
      kind: 'cancelled',
    });
    expect(cancelUrl).toBe('https://online-gateway.ghn.vn/shiip/public-api/v2/switch-status/cancel');
    expect(JSON.parse(cancelBody)).toEqual({ order_codes: ['GHN-TRACK-8899'] });

    const cancelRefused = createGhnShippingAdapter(async () =>
      jsonResponse({ code: 200, message: 'OK', data: [{ order_code: 'GHN-TRACK-8899', result: false }] }),
    );
    expect(await cancelRefused.cancelShipment({ token: SECRET_TOKEN, shopId: '123456', trackingCode: 'GHN-TRACK-8899' })).toEqual({
      kind: 'failed',
      code: 'GHN_CANCEL_REFUSED',
    });

    const cancelUnconfirmed = createGhnShippingAdapter(async () => jsonResponse({ code: 200, message: 'OK', data: [] }));
    expect(await cancelUnconfirmed.cancelShipment({ token: SECRET_TOKEN, shopId: '123456', trackingCode: 'GHN-TRACK-8899' })).toEqual({
      kind: 'unknown',
      code: 'GHN_CANCEL_UNCONFIRMED',
    });

    const testOk = createGhnShippingAdapter(async (url) => {
      expect(String(url)).toBe('https://online-gateway.ghn.vn/shiip/public-api/v2/shop/all');
      return jsonResponse({ code: 200, data: { shops: [{ _id: 123456 }] } });
    });
    expect(await testOk.testConnection({ token: SECRET_TOKEN, shopId: '123456' })).toEqual({ status: 'ok' });

    const testUnauth = createGhnShippingAdapter(async () => jsonResponse({ code: 401, message: SECRET_TOKEN }, 401));
    const authRes = await testUnauth.testConnection({ token: SECRET_TOKEN, shopId: '123456' });
    expect(authRes).toEqual({ status: 'auth_error', code: 'GHN_AUTH_INVALID' });
    expect(JSON.stringify(authRes)).not.toContain(SECRET_TOKEN);
  });
});
