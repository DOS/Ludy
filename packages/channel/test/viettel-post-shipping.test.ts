// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Viettel Post shipping carrier adapter (#12305, Wave E3):
// strict HTTPS host allowlist, redirect: 'manual', 63-province resolver, decimal fee formatting,
// shipment creation, cancellation, tracking status mapping, connection test, and zero token leaks.
import { describe, expect, it } from 'vitest';
import {
  createViettelPostShippingAdapter,
  mapViettelPostTrackingStatus,
  resolveViettelPostProvinceId,
  VIETTEL_POST_HOSTS,
  VTP_PROVINCE_IDS,
} from '../src/viettel-post.ts';

const SECRET_TOKEN = 'vtp-secret-token-777777';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('ViettelPostShippingAdapter (#12305)', () => {
  it('resolves Vietnamese province names (diacritics, aliases, explicit IDs) to Viettel Post province IDs', () => {
    expect(resolveViettelPostProvinceId(null, 'Hà Nội')).toBe(1);
    expect(resolveViettelPostProvinceId(null, 'Thành phố Hà Nội')).toBe(1);
    expect(resolveViettelPostProvinceId(null, 'TP. Hồ Chí Minh')).toBe(2);
    expect(resolveViettelPostProvinceId(null, 'Đà Nẵng')).toBe(4);
    expect(resolveViettelPostProvinceId(null, 'Cần Thơ')).toBe(5);
    expect(resolveViettelPostProvinceId(null, 'Hà Tĩnh')).toBe(34);
    expect(resolveViettelPostProvinceId(null, 'Tỉnh Hà Tĩnh')).toBe(34);
    expect(resolveViettelPostProvinceId(null, 'Tỉnh Đắk Lắk')).toBe(45);
    expect(resolveViettelPostProvinceId(null, 'Bình Dương')).toBe(50);
    expect(resolveViettelPostProvinceId(null, 'Kiên Giang')).toBe(59);
    expect(resolveViettelPostProvinceId(null, 'Điện Biên')).toBe(64);
    expect(resolveViettelPostProvinceId(48, 'Ignored')).toBe(48);
    expect(resolveViettelPostProvinceId(null, 'Unknown Atlantis')).toBeNull();
    for (const [key, expectedId] of Object.entries(VTP_PROVINCE_IDS)) {
      expect(resolveViettelPostProvinceId(null, key)).toBe(expectedId);
    }
  });

  it('quotes a Viettel Post shipping fee and computes ETA from KPI_HT hours', async () => {
    let seenUrl = '';
    let seenBody = '';
    let seenRedirect: string | undefined;
    const adapter = createViettelPostShippingAdapter(async (url, init) => {
      seenUrl = String(url);
      seenBody = String(init?.body ?? '');
      seenRedirect = init?.redirect;
      return jsonResponse({
        status: 200,
        error: false,
        data: {
          MONEY_TOTAL: 28500,
          KPI_HT: 36,
        },
      });
    });

    const result = await adapter.quoteFee({
      token: SECRET_TOKEN,
      shopId: '1001',
      fromProvince: 'TP. Hồ Chí Minh',
      toProvince: 'Hà Nội',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 1000,
      serviceTypeId: 2,
      codAmountVnd: '450000.00',
    });

    expect(VIETTEL_POST_HOSTS).toEqual(['partner.viettelpost.vn']);
    expect(seenUrl).toBe('https://partner.viettelpost.vn/v2/order/getPrice');
    expect(seenRedirect).toBe('manual');
    const parsedBody = JSON.parse(seenBody) as Record<string, unknown>;
    expect(parsedBody).toMatchObject({
      SENDER_PROVINCE: 2,
      RECEIVER_PROVINCE: 1,
      PRODUCT_WEIGHT: 1000,
      MONEY_COLLECTION: 450000,
      ORDER_SERVICE: 'VTK',
    });
    expect(parsedBody.SENDER_DISTRICT).toBeUndefined();
    expect(parsedBody.RECEIVER_DISTRICT).toBeUndefined();
    expect(result.kind).toBe('quoted');
    if (result.kind === 'quoted') {
      expect(result.quotedFeeVnd).toBe('28500.00');
      expect(result.expectedDeliveryAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }

    // String numeric KPI_HT ("36") must be interpreted as 36 hours from now, never as year 2036.
    const stringKpiAdapter = createViettelPostShippingAdapter(async () =>
      jsonResponse({ status: 200, error: false, data: { MONEY_TOTAL: 28500, KPI_HT: '36' } }),
    );
    const beforeMs = Date.now();
    const stringKpi = await stringKpiAdapter.quoteFee({
      token: SECRET_TOKEN,
      shopId: '1001',
      fromProvince: 'TP. Hồ Chí Minh',
      toProvince: 'Hà Nội',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 1000,
      serviceTypeId: 2,
    });
    expect(stringKpi.kind).toBe('quoted');
    if (stringKpi.kind === 'quoted' && stringKpi.expectedDeliveryAt) {
      const deltaHours = (Date.parse(stringKpi.expectedDeliveryAt) - beforeMs) / 3_600_000;
      expect(deltaHours).toBeGreaterThan(35);
      expect(deltaHours).toBeLessThan(37);
    }
  });

  it('creates and cancels a Viettel Post shipment and enforces strict error mapping with zero token leaks', async () => {
    const adapter = createViettelPostShippingAdapter(async (url, init) => {
      if (String(url).endsWith('/order/createOrder')) {
        expect(JSON.parse(String(init?.body ?? ''))).toMatchObject({
          ORDER_NUMBER: 'DH-2026-0020',
          SENDER_PROVINCE: 2,
          SENDER_ADDRESS: '10 Nguyen Hue, Quan 1, TP. Ho Chi Minh',
          RECEIVER_PROVINCE: 1,
          RECEIVER_ADDRESS: '20 Kim Ma, Quan Ba Dinh, Ha Noi',
        });
        return jsonResponse({
          status: 200,
          error: false,
          data: {
            ORDER_NUMBER: 'VTP99887766',
            MONEY_TOTAL: 28500,
          },
        });
      }
      expect(String(url)).toBe('https://partner.viettelpost.vn/v2/order/UpdateOrder');
      expect(JSON.parse(String(init?.body ?? ''))).toMatchObject({ TYPE: 4, ORDER_NUMBER: 'VTP99887766' });
      return jsonResponse({ status: 200, error: false });
    });

    const created = await adapter.createShipment({
      token: SECRET_TOKEN,
      shopId: '1001',
      clientOrderCode: 'DH-2026-0020',
      fromAddress: '10 Nguyen Hue',
      fromProvince: 'TP. Ho Chi Minh',
      fromDistrict: 'Quan 1',
      toName: 'Le Van C',
      toPhone: '0912345678',
      toAddress: '20 Kim Ma',
      toProvince: 'Ha Noi',
      toDistrict: 'Quan Ba Dinh',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 1000,
      serviceTypeId: 2,
      codAmountVnd: '450000.00',
      items: [{ name: 'Tra oolong', quantity: 2, weight: 500 }],
    });
    expect(created).toEqual({
      kind: 'created',
      trackingCode: 'VTP99887766',
      carrierOrderId: 'VTP99887766',
      actualFeeVnd: '28500.00',
      expectedDeliveryAt: null,
    });

    // Long street address (300 chars) must truncate street first so district and province are preserved.
    let longBody = '';
    const longAdapter = createViettelPostShippingAdapter(async (_url, init) => {
      longBody = String(init?.body ?? '');
      return jsonResponse({ status: 200, error: false, data: { ORDER_NUMBER: 'VTP-LONG', MONEY_TOTAL: 28500 } });
    });
    await longAdapter.createShipment({
      token: SECRET_TOKEN,
      shopId: '1001',
      clientOrderCode: 'DH-LONG-ADDR',
      fromAddress: '10 Nguyen Hue',
      fromProvince: 'TP. Ho Chi Minh',
      fromDistrict: 'Quan 1',
      toName: 'Le Van C',
      toPhone: '0912345678',
      toAddress: 'A'.repeat(300),
      toProvince: 'Ha Noi',
      toDistrict: 'Quan Cau Giay',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 500,
      serviceTypeId: 2,
      codAmountVnd: '0.00',
      items: [{ name: 'Ao so mi', quantity: 1, weight: 500 }],
    });
    const parsedLong = JSON.parse(longBody) as { RECEIVER_ADDRESS: string };
    expect(parsedLong.RECEIVER_ADDRESS.length).toBeLessThanOrEqual(300);
    expect(parsedLong.RECEIVER_ADDRESS.endsWith(', Quan Cau Giay, Ha Noi')).toBe(true);

    // Street names that share a substring with the district (e.g. "45 đường Tân Bình" or numeric district "3") must still append the district.
    const seenAddresses: string[] = [];
    const segAdapter = createViettelPostShippingAdapter(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '')) as { RECEIVER_ADDRESS: string };
      seenAddresses.push(parsed.RECEIVER_ADDRESS);
      return jsonResponse({ status: 200, error: false, data: { ORDER_NUMBER: 'VTP-SEG', MONEY_TOTAL: 25000 } });
    });
    await segAdapter.createShipment({
      token: SECRET_TOKEN,
      shopId: '1001',
      clientOrderCode: 'DH-SEG-1',
      fromAddress: '10 Nguyen Hue',
      fromProvince: 'TP. Ho Chi Minh',
      fromDistrict: 'Quan 1',
      toName: 'Le Van D',
      toPhone: '0912345678',
      toAddress: '45 đường Tân Bình',
      toProvince: 'TP. Hồ Chí Minh',
      toDistrict: 'Tân Bình',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 500,
      serviceTypeId: 2,
      codAmountVnd: '0.00',
      items: [{ name: 'Ao so mi', quantity: 1, weight: 500 }],
    });
    await segAdapter.createShipment({
      token: SECRET_TOKEN,
      shopId: '1001',
      clientOrderCode: 'DH-SEG-2',
      fromAddress: '10 Nguyen Hue',
      fromProvince: 'TP. Ho Chi Minh',
      fromDistrict: 'Quan 1',
      toName: 'Le Van E',
      toPhone: '0912345678',
      toAddress: '35 Nguyễn Trãi',
      toProvince: 'TP. Hồ Chí Minh',
      toDistrict: '3',
      toDistrictId: 0,
      toWardCode: '0',
      weightGrams: 500,
      serviceTypeId: 2,
      codAmountVnd: '0.00',
      items: [{ name: 'Ao so mi', quantity: 1, weight: 500 }],
    });
    expect(seenAddresses).toEqual(['45 đường Tân Bình, Tân Bình, TP. Hồ Chí Minh', '35 Nguyễn Trãi, 3, TP. Hồ Chí Minh']);
    expect(await adapter.cancelShipment({ token: SECRET_TOKEN, shopId: '1001', trackingCode: 'VTP99887766' })).toEqual({
      kind: 'cancelled',
    });

    // HTTP 200 with missing confirmation status (e.g., empty `{}`) must return `unknown`, never `cancelled`.
    const unconfirmedCancel = createViettelPostShippingAdapter(async () => jsonResponse({}));
    expect(await unconfirmedCancel.cancelShipment({ token: SECRET_TOKEN, shopId: '1001', trackingCode: 'VTP99887766' })).toEqual({
      kind: 'unknown',
      code: 'VTP_CANCEL_UNCONFIRMED',
    });

    const unauth = createViettelPostShippingAdapter(async () => jsonResponse({ status: 401, message: SECRET_TOKEN }, 401));
    const authRes = await unauth.testConnection({ token: SECRET_TOKEN, shopId: '1001' });
    expect(authRes).toEqual({ status: 'auth_error', code: 'VTP_AUTH_INVALID' });
    expect(JSON.stringify(authRes)).not.toContain(SECRET_TOKEN);

    let calledWithoutPhone = false;
    const phoneGuard = createViettelPostShippingAdapter(async () => {
      calledWithoutPhone = true;
      return jsonResponse({});
    });
    expect(
      await phoneGuard.createShipment({
        token: SECRET_TOKEN,
        shopId: 'default',
        clientOrderCode: 'DH-VTP-NO-PHONE',
        fromAddress: '10 Nguyen Hue',
        fromProvince: 'TP. Ho Chi Minh',
        toName: 'Le Van C',
        toPhone: '0912345678',
        toAddress: '20 Kim Ma',
        toProvince: 'Ha Noi',
        toDistrictId: 0,
        toWardCode: '0',
        weightGrams: 1000,
        serviceTypeId: 2,
        codAmountVnd: '0.00',
        items: [{ name: 'Tra', quantity: 1, weight: 1000 }],
      }),
    ).toEqual({ kind: 'failed', code: 'VTP_SENDER_PHONE_REQUIRED' });
    expect(calledWithoutPhone).toBe(false);
  });

  it('fetches Viettel Post order detail, maps closed tracking statuses, and handles 429 and connection test', async () => {
    const adapter = createViettelPostShippingAdapter(async (url) => {
      if (String(url).endsWith('/order/getOrderDetail')) {
        return jsonResponse({
          status: 200,
          error: false,
          data: {
            ORDER_STATUS: 501,
            ORDER_STATUSDATE: '05/12/2026 14:30:00',
            MONEY_TOTAL: 28500,
            MONEY_COLLECTION: 450000,
          },
        });
      }
      expect(String(url)).toBe('https://partner.viettelpost.vn/v2/user/listInventory');
      return jsonResponse({ status: 200, error: false, data: [] });
    });

    expect(await adapter.getOrderDetail({ token: SECRET_TOKEN, shopId: '1001', orderCode: 'VTP99887766' })).toEqual({
      kind: 'ok',
      status: 'delivered',
      updatedAt: '2026-12-05T07:30:00.000Z',
      actualFeeVnd: '28500.00',
      codCollectedVnd: '450000.00',
    });
    expect(await adapter.testConnection({ token: SECRET_TOKEN, shopId: '1001' })).toEqual({ status: 'ok' });

    const rateLimited = createViettelPostShippingAdapter(async () => jsonResponse({ status: 429 }, 429, { 'retry-after': '90' }));
    expect(await rateLimited.getOrderDetail({ token: SECRET_TOKEN, shopId: '1001', orderCode: 'VTP99887766' })).toEqual({
      kind: 'rate_limited',
      code: 'VTP_RATE_LIMITED',
      retryAfterSeconds: 90,
    });

    expect(mapViettelPostTrackingStatus(-100)).toBe('picking');
    expect(mapViettelPostTrackingStatus(-108)).toBe('picking');
    expect(mapViettelPostTrackingStatus(-109)).toBe('picking');
    expect(mapViettelPostTrackingStatus(-110)).toBe('picking');
    expect(mapViettelPostTrackingStatus(100)).toBe('picking');
    expect(mapViettelPostTrackingStatus(101)).toBe('cancelled');
    expect(mapViettelPostTrackingStatus(107)).toBe('cancelled');
    expect(mapViettelPostTrackingStatus(200)).toBe('in_transit');
    expect(mapViettelPostTrackingStatus(500)).toBe('delivering');
    expect(mapViettelPostTrackingStatus(501)).toBe('delivered');
    expect(mapViettelPostTrackingStatus(502)).toBe('returning');
    expect(mapViettelPostTrackingStatus(503)).toBe('cancelled');
    expect(mapViettelPostTrackingStatus(504)).toBe('returned');
    expect(mapViettelPostTrackingStatus(505)).toBe('delivery_failed');
    expect(mapViettelPostTrackingStatus(508)).toBe('delivering');
    expect(mapViettelPostTrackingStatus(510)).toBe('delivery_failed');
    expect(mapViettelPostTrackingStatus(550)).toBe('delivering');
    expect(mapViettelPostTrackingStatus('lost')).toBe('lost');
    expect(mapViettelPostTrackingStatus(99999)).toBeNull();
  });
});
