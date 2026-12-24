// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the GHTK (Giao Hang Tiet Kiem) shipping carrier adapter (#12305, Wave E3):
// strict HTTPS host allowlist, redirect: 'manual', decimal.js fee arithmetic, shipment creation,
// cancellation, tracking status mapping, connection test, 128 KB response cap, and zero token leaks.
import { describe, expect, it } from 'vitest';
import { createGhtkShippingAdapter, GHTK_HOSTS, mapGhtkTrackingStatus } from '../src/ghtk.ts';

const SECRET_TOKEN = 'ghtk-secret-token-888888';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('GhtkShippingAdapter (#12305)', () => {
  it('quotes a shipping fee using decimal arithmetic (base + insurance) with strict allowlisted host', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenRedirect: string | undefined;
    const adapter = createGhtkShippingAdapter(async (url, init) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenRedirect = init?.redirect;
      return jsonResponse({
        success: true,
        fee: {
          fee: 22000,
          insurance_fee: 3500,
          delivery: true,
          estimated_deliver_time: '2026-12-27T10:00:00Z',
        },
      });
    });

    const result = await adapter.quoteFee({
      token: SECRET_TOKEN,
      shopId: 'default',
      fromProvince: 'TP. Ho Chi Minh',
      fromDistrict: 'Quan 1',
      toProvince: 'Ha Noi',
      toDistrict: 'Quan Cau Giay',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 750,
      serviceTypeId: 2,
      insuranceValueVnd: '500000.00',
    });

    expect(GHTK_HOSTS).toEqual(['services.giaohangtietkiem.vn']);
    expect(seenUrl).toContain('https://services.giaohangtietkiem.vn/services/shipment/fee?');
    expect(seenHeaders.Token).toBe(SECRET_TOKEN);
    expect(seenRedirect).toBe('manual');
    expect(result).toEqual({
      kind: 'quoted',
      quotedFeeVnd: '25500.00',
      expectedDeliveryAt: '2026-12-27T10:00:00.000Z',
    });
  });

  it('requires pickup and destination province/district before calling fetch', async () => {
    let called = false;
    const adapter = createGhtkShippingAdapter(async () => {
      called = true;
      return jsonResponse({});
    });
    expect(
      await adapter.quoteFee({
        token: SECRET_TOKEN,
        shopId: 'default',
        toDistrictId: 0,
        toWardCode: '0',
        weightGrams: 500,
        serviceTypeId: 2,
      }),
    ).toEqual({ kind: 'failed', code: 'GHTK_PICKUP_LOCATION_REQUIRED' });
    expect(called).toBe(false);
  });

  it('creates and cancels a GHTK shipment and maps 3xx/4xx/5xx without token leaks', async () => {
    let seenUrl = '';
    let seenBody = '';
    const adapter = createGhtkShippingAdapter(async (url, init) => {
      seenUrl = String(url);
      seenBody = String(init?.body ?? '');
      return jsonResponse({
        success: true,
        order: {
          label: 'S123456.BO.MN1',
          tracking_id: 987654321,
          fee: 22000,
          insurance_fee: 3500,
          estimated_deliver_time: '2026-12-27T10:00:00Z',
        },
      });
    });

    const created = await adapter.createShipment({
      token: SECRET_TOKEN,
      shopId: 'pick-1',
      clientOrderCode: 'DH-2026-0010',
      fromAddress: '10 Nguyen Hue',
      fromProvince: 'TP. Ho Chi Minh',
      fromDistrict: 'Quan 1',
      toName: 'Tran Thi B',
      toPhone: '0909123456',
      toAddress: '55 Xuan Thuy',
      toProvince: 'Ha Noi',
      toDistrict: 'Quan Cau Giay',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 500,
      serviceTypeId: 2,
      codAmountVnd: '300000.00',
      items: [{ name: 'Ca phe', quantity: 10, weight: 500 }],
    });
    expect(seenUrl).toBe('https://services.giaohangtietkiem.vn/services/shipment/order');
    const parsedCreate = JSON.parse(seenBody) as {
      products: Array<{ weight: number; quantity: number }>;
      order: { total_weight: number };
    };
    expect(parsedCreate.order.total_weight).toBe(0.5);
    expect(parsedCreate.products[0]).toMatchObject({ quantity: 10, weight: 0.05 });
    expect(created).toEqual({
      kind: 'created',
      trackingCode: 'S123456.BO.MN1',
      carrierOrderId: '987654321',
      actualFeeVnd: '25500.00',
      expectedDeliveryAt: '2026-12-27T10:00:00.000Z',
    });

    const cancelAdapter = createGhtkShippingAdapter(async (url) => {
      expect(String(url)).toBe('https://services.giaohangtietkiem.vn/services/shipment/cancel/S123456.BO.MN1');
      return jsonResponse({ success: true });
    });
    expect(await cancelAdapter.cancelShipment({ token: SECRET_TOKEN, shopId: 'pick-1', trackingCode: 'S123456.BO.MN1' })).toEqual({
      kind: 'cancelled',
    });

    const redir = createGhtkShippingAdapter(async () => new Response(null, { status: 302, headers: { location: 'https://evil.invalid' } }));
    expect(await redir.cancelShipment({ token: SECRET_TOKEN, shopId: 'pick-1', trackingCode: 'S123456.BO.MN1' })).toEqual({
      kind: 'failed',
      code: 'GHTK_REDIRECT_BLOCKED',
    });

    const huge = createGhtkShippingAdapter(async () => new Response('x'.repeat(130 * 1024), { status: 200 }));
    const hugeRes = await huge.testConnection({ token: SECRET_TOKEN, shopId: 'default' });
    expect(hugeRes).toEqual({ status: 'failed', code: 'GHTK_BODY_TOO_LARGE' });
    expect(JSON.stringify(hugeRes)).not.toContain(SECRET_TOKEN);

    // Reject path-traversal tracking codes, missing pickup phone without pick_address_id, and fractional VND amounts.
    let touched = false;
    const guardAdapter = createGhtkShippingAdapter(async () => {
      touched = true;
      return jsonResponse({});
    });
    expect(await guardAdapter.cancelShipment({ token: SECRET_TOKEN, shopId: 'default', trackingCode: '..' })).toEqual({
      kind: 'failed',
      code: 'GHTK_ORDER_CODE_INVALID',
    });
    expect(await guardAdapter.getOrderDetail({ token: SECRET_TOKEN, shopId: 'default', orderCode: 'S123..456' })).toEqual({
      kind: 'failed',
      code: 'GHTK_ORDER_CODE_INVALID',
    });
    expect(
      await guardAdapter.createShipment({
        token: SECRET_TOKEN,
        shopId: 'default',
        clientOrderCode: 'DH-NO-PHONE',
        fromAddress: '10 Nguyen Hue',
        fromProvince: 'TP. Ho Chi Minh',
        fromDistrict: 'Quan 1',
        toName: 'Tran Thi B',
        toPhone: '0909123456',
        toAddress: '55 Xuan Thuy',
        toProvince: 'Ha Noi',
        toDistrict: 'Quan Cau Giay',
        toDistrictId: 0,
        toWardCode: '0',
        weightGrams: 500,
        serviceTypeId: 2,
        codAmountVnd: '100000.00',
        items: [{ name: 'Ca phe', quantity: 1, weight: 500 }],
      }),
    ).toEqual({ kind: 'failed', code: 'GHTK_PICKUP_PHONE_REQUIRED' });
    expect(
      await guardAdapter.createShipment({
        token: SECRET_TOKEN,
        shopId: 'pick-1',
        clientOrderCode: 'DH-FRAC',
        fromAddress: '10 Nguyen Hue',
        fromProvince: 'TP. Ho Chi Minh',
        fromDistrict: 'Quan 1',
        toName: 'Tran Thi B',
        toPhone: '0909123456',
        toAddress: '55 Xuan Thuy',
        toProvince: 'Ha Noi',
        toDistrict: 'Quan Cau Giay',
        toDistrictId: 0,
        toWardCode: '0',
        weightGrams: 500,
        serviceTypeId: 2,
        codAmountVnd: '25000.50',
        items: [{ name: 'Ca phe', quantity: 1, weight: 500 }],
      }),
    ).toEqual({ kind: 'failed', code: 'GHTK_AMOUNT_INVALID' });
    expect(touched).toBe(false);
  });

  it('fetches GHTK order detail, maps closed tracking statuses, handles 429, and tests connection', async () => {
    const adapter = createGhtkShippingAdapter(async (url) => {
      if (String(url).includes('/v2/')) {
        return jsonResponse({
          success: true,
          order: {
            status: 5,
            modified: '2026-12-27 09:15:00',
            ship_money: 25500,
            pick_money: 300000,
          },
        });
      }
      return jsonResponse({ success: true, data: [] });
    });

    expect(await adapter.getOrderDetail({ token: SECRET_TOKEN, shopId: 'default', orderCode: 'S123456.BO.MN1' })).toEqual({
      kind: 'ok',
      status: 'delivered',
      updatedAt: '2026-12-27T02:15:00.000Z',
      actualFeeVnd: '25500.00',
      codCollectedVnd: '300000.00',
    });
    expect(await adapter.testConnection({ token: SECRET_TOKEN, shopId: 'default' })).toEqual({ status: 'ok' });

    const rateLimited = createGhtkShippingAdapter(async () => jsonResponse({ success: false, message: SECRET_TOKEN }, 429, { 'retry-after': '45' }));
    const r429 = await rateLimited.getOrderDetail({ token: SECRET_TOKEN, shopId: 'default', orderCode: 'S123456' });
    expect(r429).toEqual({ kind: 'rate_limited', code: 'GHTK_RATE_LIMITED', retryAfterSeconds: 60 });
    expect(JSON.stringify(r429)).not.toContain(SECRET_TOKEN);

    expect(mapGhtkTrackingStatus(-1)).toBe('cancelled');
    expect(mapGhtkTrackingStatus(2)).toBe('picking');
    expect(mapGhtkTrackingStatus(3)).toBe('in_transit');
    expect(mapGhtkTrackingStatus(4)).toBe('delivering');
    expect(mapGhtkTrackingStatus(5)).toBe('delivered');
    expect(mapGhtkTrackingStatus(7)).toBe('delivery_failed');
    expect(mapGhtkTrackingStatus(9)).toBe('delivery_failed');
    expect(mapGhtkTrackingStatus(13)).toBe('lost');
    expect(mapGhtkTrackingStatus(20)).toBe('returning');
    expect(mapGhtkTrackingStatus(21)).toBe('returned');
    expect(mapGhtkTrackingStatus(127)).toBe('delivery_failed');
    expect(mapGhtkTrackingStatus(410)).toBe('delivery_failed');
    expect(mapGhtkTrackingStatus('lost')).toBe('lost');
    expect(mapGhtkTrackingStatus(99999)).toBeNull();
  });
});
