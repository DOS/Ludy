// SPDX-License-Identifier: AGPL-3.0-only
// GHTK (Giao Hang Tiet Kiem) shipping carrier adapter (#12305, Wave E3).
// Strictly bound to https://services.giaohangtietkiem.vn via allowlistedFetch (https only, redirect: 'manual',
// 15s timeout, 128 KB bounded response body). Uses the shop's own sealed API token (opened only in the worker)
// and never returns or logs the token.
import { allowlistedFetch, type Fetch } from './oauth.ts';
import {
  addVndDecimals,
  isSafeTrackingCode,
  isoDateOf,
  parseRetryAfterSeconds,
  readBoundedJson,
  SHIPPING_REQUEST_TIMEOUT_MS,
  strictVndIntegerOf,
  vndDecimalOf,
  type ShippingCancelShipmentInput,
  type ShippingCancelShipmentResult,
  type ShippingCarrierAdapter,
  type ShippingCreateShipmentInput,
  type ShippingCreateShipmentResult,
  type ShippingOrderDetailInput,
  type ShippingOrderDetailResult,
  type ShippingQuoteFeeInput,
  type ShippingQuoteFeeResult,
  type ShippingTestConnectionInput,
  type ShippingTestConnectionResult,
  type ShippingTrackingStatus,
} from './shipping-common.ts';

export const GHTK_HOSTS = ['services.giaohangtietkiem.vn'] as const;
const GHTK_BASE_URL = 'https://services.giaohangtietkiem.vn/services/shipment';

// GHTK numeric & string status mapping to Ludy's closed tracking enum (#12305).
const GHTK_STATUS_MAP: Readonly<Record<string, ShippingTrackingStatus>> = Object.freeze({
  '-1': 'cancelled',
  '1': 'picking',
  '2': 'picking',
  '3': 'in_transit',
  '4': 'delivering',
  '5': 'delivered',
  '6': 'delivered',
  '7': 'delivery_failed',
  '8': 'picking',
  '9': 'delivery_failed',
  '10': 'delivery_failed',
  '11': 'returned',
  '12': 'picking',
  '13': 'lost',
  '20': 'returning',
  '21': 'returned',
  '45': 'delivered',
  '49': 'delivery_failed',
  '123': 'picking',
  '127': 'delivery_failed',
  '128': 'picking',
  '410': 'delivery_failed',
  cancel: 'cancelled',
  cancelled: 'cancelled',
  picking: 'picking',
  in_transit: 'in_transit',
  delivering: 'delivering',
  delivery_failed: 'delivery_failed',
  delivered: 'delivered',
  returning: 'returning',
  returned: 'returned',
  lost: 'lost',
  damaged: 'lost',
});

export function mapGhtkTrackingStatus(raw: unknown): ShippingTrackingStatus | null {
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    return GHTK_STATUS_MAP[String(raw)] ?? null;
  }
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    return Object.hasOwn(GHTK_STATUS_MAP, key) ? (GHTK_STATUS_MAP[key] ?? null) : null;
  }
  return null;
}

export class GhtkShippingAdapter implements ShippingCarrierAdapter {
  readonly carrier = 'ghtk' as const;
  private readonly fetchFn: Fetch;

  constructor(fetchImpl?: Fetch) {
    this.fetchFn = allowlistedFetch(GHTK_HOSTS, fetchImpl);
  }

  async quoteFee(input: ShippingQuoteFeeInput): Promise<ShippingQuoteFeeResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'GHTK_TOKEN_MISSING' };
    const pickProvince = input.fromProvince?.trim() ?? '';
    const pickDistrict = input.fromDistrict?.trim() ?? '';
    const province = input.toProvince?.trim() ?? '';
    const district = input.toDistrict?.trim() ?? '';
    if (!pickProvince || !pickDistrict) return { kind: 'failed', code: 'GHTK_PICKUP_LOCATION_REQUIRED' };
    if (!province || !district) return { kind: 'failed', code: 'GHTK_DEST_LOCATION_REQUIRED' };

    const insuranceInt = strictVndIntegerOf(input.insuranceValueVnd);
    if (!insuranceInt.ok) return { kind: 'failed', code: 'GHTK_AMOUNT_INVALID' };
    const isExpress = input.serviceTypeId === 1;
    const params = new URLSearchParams({
      pick_province: pickProvince.slice(0, 120),
      pick_district: pickDistrict.slice(0, 120),
      province: province.slice(0, 120),
      district: district.slice(0, 120),
      weight: String(Math.max(1, Math.trunc(input.weightGrams))),
      value: String(insuranceInt.value),
      deliver_option: isExpress ? 'xteam' : 'none',
      transport: isExpress ? 'fly' : 'road',
    });

    let response: Response;
    try {
      response = await this.fetchFn(`${GHTK_BASE_URL}/fee?${params.toString()}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          Token: token,
        },
      });
    } catch {
      return { kind: 'failed', code: 'GHTK_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHTK_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHTK_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'GHTK_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'failed', code: `GHTK_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'GHTK');
    if (!parsed.ok) return { kind: 'failed', code: parsed.code };
    if (response.status >= 400 || parsed.data.success === false) {
      return { kind: 'failed', code: response.status >= 400 ? `GHTK_HTTP_${response.status}` : 'GHTK_API_ERROR' };
    }
    const feeObj = parsed.data.fee;
    if (typeof feeObj !== 'object' || feeObj === null || Array.isArray(feeObj)) {
      return { kind: 'failed', code: 'GHTK_BAD_RESPONSE' };
    }
    const f = feeObj as Record<string, unknown>;
    if (f.delivery === false) return { kind: 'failed', code: 'GHTK_ROUTE_UNSUPPORTED' };
    const baseFee = vndDecimalOf(f.fee);
    if (baseFee === null) return { kind: 'failed', code: 'GHTK_FEE_MISSING' };
    const insuranceFee = vndDecimalOf(f.insurance_fee) ?? '0.00';
    const quotedFeeVnd = addVndDecimals(baseFee, insuranceFee);
    const expectedDeliveryAt = isoDateOf(f.estimated_deliver_time) ?? isoDateOf(f.delivery_time);
    return {
      kind: 'quoted',
      quotedFeeVnd,
      expectedDeliveryAt,
    };
  }

  async createShipment(input: ShippingCreateShipmentInput): Promise<ShippingCreateShipmentResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'GHTK_TOKEN_MISSING' };
    const pickProvince = input.fromProvince?.trim() ?? '';
    const pickDistrict = input.fromDistrict?.trim() ?? '';
    const province = input.toProvince?.trim() ?? '';
    const district = input.toDistrict?.trim() ?? '';
    if (!pickProvince || !pickDistrict) return { kind: 'failed', code: 'GHTK_PICKUP_LOCATION_REQUIRED' };
    if (!province || !district) return { kind: 'failed', code: 'GHTK_DEST_LOCATION_REQUIRED' };

    const codInt = strictVndIntegerOf(input.codAmountVnd);
    const insuranceInt = strictVndIntegerOf(input.insuranceValueVnd);
    if (!codInt.ok || !insuranceInt.ok) return { kind: 'failed', code: 'GHTK_AMOUNT_INVALID' };
    const hasPickAddressId = Boolean(input.shopId.trim() && input.shopId.trim() !== 'default');
    const pickTel = input.fromPhone?.trim() ?? '';
    if (!hasPickAddressId && !pickTel) {
      return { kind: 'failed', code: 'GHTK_PICKUP_PHONE_REQUIRED' };
    }
    const isExpress = input.serviceTypeId === 1;

    const parcelGrams = Math.max(1, Math.trunc(input.weightGrams));
    const items = input.items.length > 0 ? input.items.slice(0, 50) : [{ name: input.clientOrderCode, quantity: 1, weight: parcelGrams }];
    const normalizedItems = items.map((it) => ({
      name: it.name.slice(0, 120),
      quantity: Math.max(1, Math.trunc(it.quantity)),
      weightGrams: Math.max(1, Math.trunc(it.weight)),
    }));
    const declaredTotalGrams = normalizedItems.reduce((sum, it) => sum + it.weightGrams * it.quantity, 0);
    const totalUnits = normalizedItems.reduce((sum, it) => sum + it.quantity, 0);
    const matchesParcel = declaredTotalGrams <= parcelGrams && declaredTotalGrams >= Math.max(1, parcelGrams - totalUnits);
    const perUnitKg = Math.max(0.001, Math.round((parcelGrams / Math.max(1, totalUnits)) * 1000) / 1_000_000);
    const products = normalizedItems.map((it) => ({
      name: it.name,
      weight: matchesParcel ? Math.max(0.001, Math.round(it.weightGrams) / 1000) : perUnitKg,
      quantity: it.quantity,
    }));
    const body = {
      products,
      order: {
        id: input.clientOrderCode.slice(0, 50),
        total_weight: Math.max(0.01, parcelGrams / 1000),
        pick_name: (input.fromName?.trim() || 'Shop').slice(0, 120),
        pick_address: (input.fromAddress?.trim() || pickDistrict).slice(0, 300),
        pick_province: pickProvince.slice(0, 120),
        pick_district: pickDistrict.slice(0, 120),
        ...(pickTel ? { pick_tel: pickTel.slice(0, 32) } : {}),
        ...(hasPickAddressId ? { pick_address_id: input.shopId.trim().slice(0, 64) } : {}),
        name: input.toName.slice(0, 120),
        address: input.toAddress.slice(0, 300),
        province: province.slice(0, 120),
        district: district.slice(0, 120),
        ward: input.toWardCode && input.toWardCode !== '0' ? input.toWardCode.slice(0, 32) : 'Khac',
        hamlet: 'Khac',
        tel: input.toPhone.slice(0, 32),
        is_freeship: 1,
        pick_money: codInt.value,
        value: insuranceInt.value,
        deliver_option: isExpress ? 'xteam' : 'none',
        transport: isExpress ? 'fly' : 'road',
        ...(input.note ? { note: input.note.slice(0, 200) } : {}),
      },
    };

    let response: Response;
    try {
      response = await this.fetchFn(`${GHTK_BASE_URL}/order`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: token,
        },
        body: JSON.stringify(body),
      });
    } catch {
      return { kind: 'unknown', code: 'GHTK_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHTK_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHTK_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'GHTK_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'unknown', code: `GHTK_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'GHTK');
    if (!parsed.ok) return { kind: 'unknown', code: parsed.code };
    if (response.status >= 400 || parsed.data.success === false) {
      return { kind: 'failed', code: response.status >= 400 ? `GHTK_HTTP_${response.status}` : 'GHTK_API_ERROR' };
    }
    const orderObj = parsed.data.order;
    if (typeof orderObj !== 'object' || orderObj === null || Array.isArray(orderObj)) {
      return { kind: 'unknown', code: 'GHTK_BAD_RESPONSE' };
    }
    const o = orderObj as Record<string, unknown>;
    const label = typeof o.label === 'string' ? o.label.trim() : '';
    if (!label) return { kind: 'unknown', code: 'GHTK_NO_TRACKING_CODE' };
    const baseFee = vndDecimalOf(o.fee);
    const insuranceFee = vndDecimalOf(o.insurance_fee) ?? '0.00';
    const actualFeeVnd = baseFee !== null ? addVndDecimals(baseFee, insuranceFee) : null;
    const trackingId = typeof o.tracking_id === 'string' || typeof o.tracking_id === 'number' ? String(o.tracking_id).trim() : label;
    return {
      kind: 'created',
      trackingCode: label.slice(0, 120),
      carrierOrderId: (trackingId || label).slice(0, 120),
      actualFeeVnd,
      expectedDeliveryAt: isoDateOf(o.estimated_deliver_time),
    };
  }

  async cancelShipment(input: ShippingCancelShipmentInput): Promise<ShippingCancelShipmentResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'GHTK_TOKEN_MISSING' };
    const trackingCode = input.trackingCode.trim();
    if (!isSafeTrackingCode(trackingCode)) return { kind: 'failed', code: 'GHTK_ORDER_CODE_INVALID' };

    let response: Response;
    try {
      response = await this.fetchFn(`${GHTK_BASE_URL}/cancel/${encodeURIComponent(trackingCode)}`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          Token: token,
        },
      });
    } catch {
      return { kind: 'unknown', code: 'GHTK_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHTK_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHTK_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'GHTK_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'unknown', code: `GHTK_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'GHTK');
    if (!parsed.ok) return { kind: 'unknown', code: parsed.code };
    if (response.status >= 400 || parsed.data.success !== true) {
      return { kind: 'failed', code: response.status >= 400 ? `GHTK_HTTP_${response.status}` : 'GHTK_CANCEL_REFUSED' };
    }
    return { kind: 'cancelled' };
  }

  async getOrderDetail(input: ShippingOrderDetailInput): Promise<ShippingOrderDetailResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'GHTK_TOKEN_MISSING' };
    const orderCode = input.orderCode.trim();
    if (!isSafeTrackingCode(orderCode)) return { kind: 'failed', code: 'GHTK_ORDER_CODE_INVALID' };

    let response: Response;
    try {
      response = await this.fetchFn(`${GHTK_BASE_URL}/v2/${encodeURIComponent(orderCode)}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          Token: token,
        },
      });
    } catch {
      return { kind: 'failed', code: 'GHTK_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHTK_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHTK_AUTH_INVALID' };
    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        retryAfterSeconds: parseRetryAfterSeconds(response.headers.get('retry-after')),
        code: 'GHTK_RATE_LIMITED',
      };
    }
    if (response.status >= 500) return { kind: 'failed', code: `GHTK_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'GHTK');
    if (!parsed.ok) return { kind: 'failed', code: parsed.code };
    if (response.status >= 400 || parsed.data.success === false) {
      return { kind: 'failed', code: response.status >= 400 ? `GHTK_HTTP_${response.status}` : 'GHTK_API_ERROR' };
    }
    const orderObj = parsed.data.order;
    if (typeof orderObj !== 'object' || orderObj === null || Array.isArray(orderObj)) {
      return { kind: 'failed', code: 'GHTK_BAD_RESPONSE' };
    }
    const o = orderObj as Record<string, unknown>;
    const mapped = mapGhtkTrackingStatus(o.status);
    if (!mapped) return { kind: 'unmapped', code: 'GHTK_STATUS_UNMAPPED' };
    const updatedAt = isoDateOf(o.modified) ?? isoDateOf(o.deliver_date) ?? isoDateOf(o.pick_date) ?? new Date().toISOString();
    const actualFeeVnd = vndDecimalOf(o.ship_money);
    const codCollectedVnd = mapped === 'delivered' ? vndDecimalOf(o.pick_money) : null;
    return {
      kind: 'ok',
      status: mapped,
      updatedAt,
      actualFeeVnd,
      codCollectedVnd,
    };
  }

  async testConnection(input: ShippingTestConnectionInput): Promise<ShippingTestConnectionResult> {
    const token = input.token.trim();
    if (!token) return { status: 'auth_error', code: 'GHTK_TOKEN_MISSING' };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHTK_BASE_URL}/list_pick_add`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          Token: token,
        },
      });
    } catch {
      return { status: 'unreachable', code: 'GHTK_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { status: 'failed', code: 'GHTK_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { status: 'auth_error', code: 'GHTK_AUTH_INVALID' };
    if (response.status === 429) return { status: 'rate_limited', code: 'GHTK_RATE_LIMITED' };
    if (response.status >= 500) return { status: 'unreachable', code: `GHTK_HTTP_${response.status}` };
    const parsed = await readBoundedJson(response, 'GHTK');
    if (!parsed.ok) return { status: 'failed', code: parsed.code };
    if (response.status >= 400 || parsed.data.success !== true) {
      return { status: 'auth_error', code: 'GHTK_AUTH_INVALID' };
    }
    return { status: 'ok' };
  }
}

export function createGhtkShippingAdapter(fetchImpl?: Fetch): GhtkShippingAdapter {
  return new GhtkShippingAdapter(fetchImpl);
}
