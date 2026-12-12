// SPDX-License-Identifier: AGPL-3.0-only
// GHN (Giao Hang Nhanh) shipping carrier adapter (#6823, owner decision 2026-12-06).
// Strictly bound to https://online-gateway.ghn.vn via allowlistedFetch (https only, redirect: 'manual',
// 15s timeout, bounded response body). Uses the shop's own sealed API token (opened only in the worker)
// and never returns or logs the token.
import { allowlistedFetch, type Fetch } from './oauth.ts';

export const GHN_HOSTS = ['online-gateway.ghn.vn'] as const;
const GHN_BASE_URL = 'https://online-gateway.ghn.vn/shiip/public-api/v2';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 128 * 1024;
const SHOP_ID_RE = /^[0-9]{1,32}$/;

export interface GhnQuoteFeeInput {
  token: string;
  shopId: string;
  fromDistrictId?: number | null;
  fromWardCode?: string | null;
  toDistrictId: number;
  toWardCode: string;
  weightGrams: number;
  serviceTypeId: number;
  insuranceValueVnd?: string;
}

export type GhnQuoteFeeResult =
  | { kind: 'quoted'; quotedFeeVnd: string; expectedDeliveryAt: string | null }
  | { kind: 'failed'; code: string };

export interface GhnCreateShipmentItem {
  name: string;
  quantity: number;
  weight: number;
}

export interface GhnCreateShipmentInput {
  token: string;
  shopId: string;
  clientOrderCode: string;
  fromName?: string | null;
  fromPhone?: string | null;
  fromAddress?: string | null;
  fromDistrictId?: number | null;
  fromWardCode?: string | null;
  toName: string;
  toPhone: string;
  toAddress: string;
  toDistrictId: number;
  toWardCode: string;
  weightGrams: number;
  serviceTypeId: number;
  codAmountVnd: string;
  insuranceValueVnd?: string;
  note?: string | null;
  items: readonly GhnCreateShipmentItem[];
}

export type GhnCreateShipmentResult =
  | { kind: 'created'; trackingCode: string; carrierOrderId: string; actualFeeVnd: string | null; expectedDeliveryAt: string | null }
  | { kind: 'failed'; code: string }
  | { kind: 'unknown'; code: string };

export const GHN_TRACKING_STATUSES = [
  'picking',
  'in_transit',
  'delivering',
  'delivery_failed',
  'delivered',
  'returning',
  'returned',
  'cancelled',
  'lost',
] as const;
export type GhnTrackingStatus = (typeof GHN_TRACKING_STATUSES)[number];

export interface GhnOrderDetailInput {
  token: string;
  shopId: string;
  orderCode: string;
}

export type GhnOrderDetailResult =
  | { kind: 'ok'; status: GhnTrackingStatus; updatedAt: string; actualFeeVnd: string | null; codCollectedVnd: string | null }
  | { kind: 'unmapped'; code: string }
  | { kind: 'rate_limited'; retryAfterSeconds: number | null; code: string }
  | { kind: 'failed'; code: string };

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

export function parseRetryAfterSeconds(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    if (Number.isFinite(secs) && secs > 0) return Math.min(Math.max(secs, 60), 86_400);
  }
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) {
    const diff = Math.ceil((at - Date.now()) / 1000);
    if (diff > 0) return Math.min(Math.max(diff, 60), 86_400);
  }
  return null;
}

export interface ShippingCarrierAdapter {
  readonly carrier: 'ghn';
  quoteFee(input: GhnQuoteFeeInput): Promise<GhnQuoteFeeResult>;
  createShipment(input: GhnCreateShipmentInput): Promise<GhnCreateShipmentResult>;
  getOrderDetail(input: GhnOrderDetailInput): Promise<GhnOrderDetailResult>;
}

// Parse a non-negative VND decimal string into an integer VND amount for GHN's JSON fields.
function vndIntegerOf(value: string | undefined): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(trimmed)) return 0;
  const [whole = '0'] = trimmed.split('.');
  const parsed = Number.parseInt(whole, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return 0;
  return parsed;
}

// Format a non-negative integer/decimal VND response from GHN as a 2-decimal string without float arithmetic.
function vndDecimalOf(value: unknown): string | null {
  const raw = typeof value === 'number' ? (Number.isFinite(value) && value >= 0 ? String(value) : null) : typeof value === 'string' ? value.trim() : null;
  if (raw === null || !/^\d+(?:\.\d{1,4})?$/.test(raw)) return null;
  const [whole = '0', frac = ''] = raw.split('.');
  return `${whole}.${frac.slice(0, 2).padEnd(2, '0')}`;
}

function isoDateOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

async function readBoundedJson(response: Response): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; code: string }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return { ok: false, code: 'GHN_BODY_TOO_LARGE' };
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? { ok: true, data: parsed as Record<string, unknown> }
        : { ok: false, code: 'GHN_BAD_JSON' };
    } catch {
      return { ok: false, code: 'GHN_BAD_JSON' };
    }
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, code: 'GHN_BODY_TOO_LARGE' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, code: 'GHN_NETWORK_ERROR' };
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? { ok: true, data: parsed as Record<string, unknown> }
      : { ok: false, code: 'GHN_BAD_JSON' };
  } catch {
    return { ok: false, code: 'GHN_BAD_JSON' };
  }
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
    const body: Record<string, unknown> = {
      service_type_id: input.serviceTypeId,
      to_district_id: input.toDistrictId,
      to_ward_code: input.toWardCode,
      weight: input.weightGrams,
      insurance_value: vndIntegerOf(input.insuranceValueVnd),
      ...(input.fromDistrictId ? { from_district_id: input.fromDistrictId } : {}),
      ...(input.fromWardCode ? { from_ward_code: input.fromWardCode } : {}),
    };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHN_BASE_URL}/shipping-order/fee`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
    const parsed = await readBoundedJson(response);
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
      cod_amount: vndIntegerOf(input.codAmountVnd),
      insurance_value: vndIntegerOf(input.insuranceValueVnd),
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
    const parsed = await readBoundedJson(response);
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
    if (!orderCode || orderCode.length > 120) return { kind: 'failed', code: 'GHN_ORDER_CODE_INVALID' };
    let response: Response;
    try {
      response = await this.fetchFn(`${GHN_BASE_URL}/shipping-order/detail`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
    const parsed = await readBoundedJson(response);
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
}

export function createGhnShippingAdapter(fetchImpl?: Fetch): ShippingCarrierAdapter {
  return new GhnShippingAdapter(fetchImpl);
}
