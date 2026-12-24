// SPDX-License-Identifier: AGPL-3.0-only
// GHN (Giao Hang Nhanh) shipping carrier adapter (#6823, owner decision 2026-12-06).
// Strictly bound to https://online-gateway.ghn.vn via allowlistedFetch (https only, redirect: 'manual',
// 15s timeout, bounded response body). Uses the shop's own sealed API token (opened only in the worker)
// and never returns or logs the token.
import { allowlistedFetch, type Fetch } from './oauth.ts';
import {
  isSafeTrackingCode,
  isoDateOf,
  parseRetryAfterSeconds,
  readBoundedJson,
  SHIPPING_REQUEST_TIMEOUT_MS,
  SHIPPING_TRACKING_STATUSES,
  strictVndIntegerOf,
  vndDecimalOf,
  type ShippingCancelShipmentInput,
  type ShippingCancelShipmentResult,
  type ShippingCarrierAdapter,
  type ShippingCreateShipmentInput,
  type ShippingCreateShipmentItem,
  type ShippingCreateShipmentResult,
  type ShippingOrderDetailInput,
  type ShippingOrderDetailResult,
  type ShippingQuoteFeeInput,
  type ShippingQuoteFeeResult,
  type ShippingTestConnectionInput,
  type ShippingTestConnectionResult,
  type ShippingTrackingStatus,
} from './shipping-common.ts';

export const GHN_HOSTS = ['online-gateway.ghn.vn'] as const;
const GHN_BASE_URL = 'https://online-gateway.ghn.vn/shiip/public-api/v2';
const SHOP_ID_RE = /^[0-9]{1,32}$/;

export type GhnQuoteFeeInput = ShippingQuoteFeeInput;
export type GhnQuoteFeeResult = ShippingQuoteFeeResult;
export type GhnCreateShipmentItem = ShippingCreateShipmentItem;
export type GhnCreateShipmentInput = ShippingCreateShipmentInput;
export type GhnCreateShipmentResult = ShippingCreateShipmentResult;
export const GHN_TRACKING_STATUSES = SHIPPING_TRACKING_STATUSES;
export type GhnTrackingStatus = ShippingTrackingStatus;
export type GhnOrderDetailInput = ShippingOrderDetailInput;
export type GhnOrderDetailResult = ShippingOrderDetailResult;
export { parseRetryAfterSeconds, type ShippingCarrierAdapter };

const GHN_STATUS_MAP: Readonly<Record<string, GhnTrackingStatus>> = Object.freeze({
  ready_to_pick: 'picking',
  picking: 'picking',
  money_collect_picking: 'picking',
  picked: 'in_transit',
  storing: 'in_transit',
  transporting: 'in_transit',
  sorting: 'in_transit',
  delivering: 'delivering',
  money_collect_delivering: 'delivering',
  delivery_fail: 'delivery_failed',
  waiting_to_return: 'delivery_failed',
  delivered: 'delivered',
  return: 'returning',
  return_transporting: 'returning',
  return_sorting: 'returning',
  returning: 'returning',
  return_fail: 'returning',
  returned: 'returned',
  cancel: 'cancelled',
  cancelled: 'cancelled',
  lost: 'lost',
  damage: 'lost',
  exception: 'lost',
});

// Strict mapping from GHN raw order status string to Ludy's closed tracking enum (#8176).
export function mapGhnTrackingStatus(raw: unknown): GhnTrackingStatus | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return Object.hasOwn(GHN_STATUS_MAP, key) ? (GHN_STATUS_MAP[key] ?? null) : null;
}

export class GhnShippingAdapter implements ShippingCarrierAdapter {
  readonly carrier = 'ghn' as const;
  private readonly fetchFn: Fetch;

  constructor(fetchImpl?: Fetch) {
    this.fetchFn = allowlistedFetch(GHN_HOSTS, fetchImpl);
  }

  async quoteFee(input: GhnQuoteFeeInput): Promise<GhnQuoteFeeResult> {
    if (!input.token.trim()) return { kind: 'failed', code: 'GHN_TOKEN_MISSING' };
    if (!SHOP_ID_RE.test(input.shopId.trim())) return { kind: 'failed', code: 'GHN_SHOP_ID_INVALID' };
    const insuranceInt = strictVndIntegerOf(input.insuranceValueVnd);
    if (!insuranceInt.ok) return { kind: 'failed', code: 'GHN_AMOUNT_INVALID' };
    const body: Record<string, unknown> = {
      service_type_id: input.serviceTypeId,
      to_district_id: input.toDistrictId,
      to_ward_code: input.toWardCode,
      weight: input.weightGrams,
      insurance_value: insuranceInt.value,
      ...(input.fromDistrictId ? { from_district_id: input.fromDistrictId } : {}),
      ...(input.fromWardCode ? { from_ward_code: input.fromWardCode } : {}),
    };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHN_BASE_URL}/shipping-order/fee`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: input.token.trim(),
          ShopId: input.shopId.trim(),
        },
        body: JSON.stringify(body),
      });
    } catch {
      return { kind: 'failed', code: 'GHN_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHN_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHN_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'GHN_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'failed', code: `GHN_HTTP_${response.status}` };
    const parsed = await readBoundedJson(response, 'GHN');
    if (!parsed.ok) return { kind: 'failed', code: parsed.code };
    const apiCode = parsed.data.code;
    if (response.status >= 400 || (apiCode !== undefined && apiCode !== 200)) {
      return { kind: 'failed', code: typeof apiCode === 'number' ? `GHN_API_${apiCode}` : `GHN_HTTP_${response.status}` };
    }
    const data = parsed.data.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'failed', code: 'GHN_BAD_RESPONSE' };
    const d = data as Record<string, unknown>;
    const fee = vndDecimalOf(d.total);
    if (fee === null) return { kind: 'failed', code: 'GHN_FEE_MISSING' };
    return {
      kind: 'quoted',
      quotedFeeVnd: fee,
      expectedDeliveryAt: isoDateOf(d.expected_delivery_time),
    };
  }

  async createShipment(input: GhnCreateShipmentInput): Promise<GhnCreateShipmentResult> {
    if (!input.token.trim()) return { kind: 'failed', code: 'GHN_TOKEN_MISSING' };
    if (!SHOP_ID_RE.test(input.shopId.trim())) return { kind: 'failed', code: 'GHN_SHOP_ID_INVALID' };
    const codInt = strictVndIntegerOf(input.codAmountVnd);
    const insuranceInt = strictVndIntegerOf(input.insuranceValueVnd);
    if (!codInt.ok || !insuranceInt.ok) return { kind: 'failed', code: 'GHN_AMOUNT_INVALID' };
    const body: Record<string, unknown> = {
      payment_type_id: 1,
      required_note: 'CHOXEMHANGKHONGTHU',
      client_order_code: input.clientOrderCode.slice(0, 50),
      service_type_id: input.serviceTypeId,
      to_name: input.toName.slice(0, 120),
      to_phone: input.toPhone.slice(0, 32),
      to_address: input.toAddress.slice(0, 300),
      to_district_id: input.toDistrictId,
      to_ward_code: input.toWardCode,
      weight: input.weightGrams,
      cod_amount: codInt.value,
      insurance_value: insuranceInt.value,
      ...(input.fromName ? { from_name: input.fromName.slice(0, 120) } : {}),
      ...(input.fromPhone ? { from_phone: input.fromPhone.slice(0, 32) } : {}),
      ...(input.fromAddress ? { from_address: input.fromAddress.slice(0, 300) } : {}),
      ...(input.fromDistrictId ? { from_district_id: input.fromDistrictId } : {}),
      ...(input.fromWardCode ? { from_ward_code: input.fromWardCode } : {}),
      ...(input.note ? { note: input.note.slice(0, 200) } : {}),
      items: input.items.slice(0, 50).map((it) => ({
        name: it.name.slice(0, 120),
        quantity: Math.max(1, Math.trunc(it.quantity)),
        weight: Math.max(1, Math.trunc(it.weight)),
      })),
    };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHN_BASE_URL}/shipping-order/create`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: input.token.trim(),
          ShopId: input.shopId.trim(),
        },
        body: JSON.stringify(body),
      });
    } catch {
      return { kind: 'unknown', code: 'GHN_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHN_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHN_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'GHN_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'unknown', code: `GHN_HTTP_${response.status}` };
    const parsed = await readBoundedJson(response, 'GHN');
    if (!parsed.ok) return { kind: 'unknown', code: parsed.code };
    const apiCode = parsed.data.code;
    if (response.status >= 400 || (apiCode !== undefined && apiCode !== 200)) {
      return { kind: 'failed', code: typeof apiCode === 'number' ? `GHN_API_${apiCode}` : `GHN_HTTP_${response.status}` };
    }
    const data = parsed.data.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'unknown', code: 'GHN_BAD_RESPONSE' };
    const d = data as Record<string, unknown>;
    const orderCode = typeof d.order_code === 'string' ? d.order_code.trim() : '';
    if (!orderCode) return { kind: 'unknown', code: 'GHN_NO_TRACKING_CODE' };
    const actualFeeVnd = vndDecimalOf(d.total_fee);
    return {
      kind: 'created',
      trackingCode: orderCode.slice(0, 120),
      carrierOrderId: orderCode.slice(0, 120),
      actualFeeVnd,
      expectedDeliveryAt: isoDateOf(d.expected_delivery_time),
    };
  }

  // Bounded order-detail tracking fetch (POST /shiip/public-api/v2/shipping-order/detail, #8176).
  // Handles HTTP 429 with Retry-After and normalizes status strictly to the closed enum.
  async getOrderDetail(input: GhnOrderDetailInput): Promise<GhnOrderDetailResult> {
    if (!input.token.trim()) return { kind: 'failed', code: 'GHN_TOKEN_MISSING' };
    if (!SHOP_ID_RE.test(input.shopId.trim())) return { kind: 'failed', code: 'GHN_SHOP_ID_INVALID' };
    const orderCode = input.orderCode.trim();
    if (!isSafeTrackingCode(orderCode)) return { kind: 'failed', code: 'GHN_ORDER_CODE_INVALID' };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHN_BASE_URL}/shipping-order/detail`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: input.token.trim(),
          ShopId: input.shopId.trim(),
        },
        body: JSON.stringify({ order_code: orderCode }),
      });
    } catch {
      return { kind: 'failed', code: 'GHN_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHN_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHN_AUTH_INVALID' };
    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        retryAfterSeconds: parseRetryAfterSeconds(response.headers.get('retry-after')),
        code: 'GHN_RATE_LIMITED',
      };
    }
    if (response.status >= 500) return { kind: 'failed', code: `GHN_HTTP_${response.status}` };
    const parsed = await readBoundedJson(response, 'GHN');
    if (!parsed.ok) return { kind: 'failed', code: parsed.code };
    const apiCode = parsed.data.code;
    if (response.status >= 400 || (apiCode !== undefined && apiCode !== 200)) {
      return { kind: 'failed', code: typeof apiCode === 'number' ? `GHN_API_${apiCode}` : `GHN_HTTP_${response.status}` };
    }
    const data = parsed.data.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'failed', code: 'GHN_BAD_RESPONSE' };
    const d = data as Record<string, unknown>;
    const rawStatus = typeof d.status === 'string' ? d.status.trim() : '';
    const mapped = mapGhnTrackingStatus(rawStatus);
    if (!mapped) return { kind: 'unmapped', code: 'GHN_STATUS_UNMAPPED' };
    const updatedAt = isoDateOf(d.updated_date) ?? isoDateOf(d.finish_date) ?? isoDateOf(d.pickup_time) ?? new Date().toISOString();
    const actualFeeVnd = vndDecimalOf(d.total_fee) ?? vndDecimalOf(d.service_fee);
    const codCollectedVnd =
      vndDecimalOf(d.cod_collected_amount) ??
      (mapped === 'delivered' ? vndDecimalOf(d.cod_amount) : null);
    return {
      kind: 'ok',
      status: mapped,
      updatedAt,
      actualFeeVnd,
      codCollectedVnd,
    };
  }

  async cancelShipment(input: ShippingCancelShipmentInput): Promise<ShippingCancelShipmentResult> {
    if (!input.token.trim()) return { kind: 'failed', code: 'GHN_TOKEN_MISSING' };
    if (!SHOP_ID_RE.test(input.shopId.trim())) return { kind: 'failed', code: 'GHN_SHOP_ID_INVALID' };
    const trackingCode = input.trackingCode.trim();
    if (!isSafeTrackingCode(trackingCode)) return { kind: 'failed', code: 'GHN_ORDER_CODE_INVALID' };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHN_BASE_URL}/switch-status/cancel`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: input.token.trim(),
          ShopId: input.shopId.trim(),
        },
        body: JSON.stringify({ order_codes: [trackingCode] }),
      });
    } catch {
      return { kind: 'unknown', code: 'GHN_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'GHN_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'GHN_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'GHN_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'unknown', code: `GHN_HTTP_${response.status}` };
    const parsed = await readBoundedJson(response, 'GHN');
    if (!parsed.ok) return { kind: 'unknown', code: parsed.code };
    const apiCode = parsed.data.code;
    if (response.status >= 400 || (apiCode !== undefined && apiCode !== 200)) {
      return { kind: 'failed', code: typeof apiCode === 'number' ? `GHN_API_${apiCode}` : `GHN_HTTP_${response.status}` };
    }
    const entries = parsed.data.data;
    if (!Array.isArray(entries) || entries.length === 0) {
      return { kind: 'unknown', code: 'GHN_CANCEL_UNCONFIRMED' };
    }
    const matched = entries.find(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).order_code === 'string' &&
        (item as Record<string, unknown>).order_code === trackingCode,
    );
    if (!matched) return { kind: 'unknown', code: 'GHN_CANCEL_UNCONFIRMED' };
    if (matched.result === false) return { kind: 'failed', code: 'GHN_CANCEL_REFUSED' };
    if (matched.result !== true) return { kind: 'unknown', code: 'GHN_CANCEL_UNCONFIRMED' };
    return { kind: 'cancelled' };
  }

  async testConnection(input: ShippingTestConnectionInput): Promise<ShippingTestConnectionResult> {
    if (!input.token.trim()) return { status: 'auth_error', code: 'GHN_TOKEN_MISSING' };
    if (!SHOP_ID_RE.test(input.shopId.trim())) return { status: 'failed', code: 'GHN_SHOP_ID_INVALID' };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHN_BASE_URL}/shop/all`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: input.token.trim(),
          ShopId: input.shopId.trim(),
        },
        body: JSON.stringify({ offset: 0, limit: 50, client_phone: '' }),
      });
    } catch {
      return { status: 'unreachable', code: 'GHN_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { status: 'failed', code: 'GHN_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { status: 'auth_error', code: 'GHN_AUTH_INVALID' };
    if (response.status === 429) return { status: 'rate_limited', code: 'GHN_RATE_LIMITED' };
    if (response.status >= 500) return { status: 'unreachable', code: `GHN_HTTP_${response.status}` };
    const parsed = await readBoundedJson(response, 'GHN');
    if (!parsed.ok) return { status: 'failed', code: parsed.code };
    const apiCode = parsed.data.code;
    if (response.status >= 400 || (apiCode !== undefined && apiCode !== 200)) {
      return { status: 'auth_error', code: typeof apiCode === 'number' ? `GHN_API_${apiCode}` : 'GHN_AUTH_INVALID' };
    }
    return { status: 'ok' };
  }
}

export function createGhnShippingAdapter(fetchImpl?: Fetch): GhnShippingAdapter {
  return new GhnShippingAdapter(fetchImpl);
}
