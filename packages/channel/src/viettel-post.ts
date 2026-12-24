// SPDX-License-Identifier: AGPL-3.0-only
// Viettel Post shipping carrier adapter (#12305, Wave E3).
// Strictly bound to https://partner.viettelpost.vn via allowlistedFetch (https only, redirect: 'manual',
// 15s timeout, 128 KB bounded response body). Uses the shop's own sealed API token (opened only in the worker)
// and never returns or logs the token.
import { allowlistedFetch, type Fetch } from './oauth.ts';
import {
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

export const VIETTEL_POST_HOSTS = ['partner.viettelpost.vn'] as const;
const VTP_BASE_URL = 'https://partner.viettelpost.vn/v2';

// Official Viettel Post 63-province IDs verified against GET https://partner.viettelpost.vn/v2/categories/listProvinceById?provinceId=-1 (2026-12-24).
export const VTP_PROVINCE_IDS: Readonly<Record<string, number>> = Object.freeze({
  'ha noi': 1,
  'ho chi minh': 2,
  'tp ho chi minh': 2,
  'tp hcm': 2,
  hcm: 2,
  'sai gon': 2,
  'hai phong': 3,
  'da nang': 4,
  'can tho': 5,
  'tien giang': 6,
  'hau giang': 8,
  'dak nong': 9,
  'vinh phuc': 10,
  'bac ninh': 11,
  'hai duong': 12,
  'hung yen': 13,
  'ha nam': 14,
  'nam dinh': 15,
  'thai binh': 16,
  'ninh binh': 17,
  'ha giang': 18,
  'cao bang': 19,
  'lao cai': 20,
  'bac kan': 21,
  'lang son': 22,
  'tuyen quang': 23,
  'yen bai': 24,
  'thai nguyen': 25,
  'phu tho': 26,
  'bac giang': 27,
  'quang ninh': 28,
  'lai chau': 29,
  'son la': 30,
  'hoa binh': 31,
  'thanh hoa': 32,
  'nghe an': 33,
  'ha tinh': 34,
  'quang binh': 35,
  'quang tri': 36,
  'thua thien hue': 37,
  hue: 37,
  'quang nam': 38,
  'quang ngai': 39,
  'binh dinh': 40,
  'phu yen': 41,
  'khanh hoa': 42,
  'kon tum': 43,
  'gia lai': 44,
  'dak lak': 45,
  'lam dong': 46,
  'ninh thuan': 47,
  'binh phuoc': 48,
  'tay ninh': 49,
  'binh duong': 50,
  'dong nai': 51,
  'binh thuan': 52,
  'ba ria vung tau': 53,
  'vung tau': 53,
  'long an': 54,
  'dong thap': 55,
  'an giang': 56,
  'vinh long': 57,
  'ben tre': 58,
  'kien giang': 59,
  'tra vinh': 60,
  'soc trang': 61,
  'bac lieu': 62,
  'ca mau': 63,
  'dien bien': 64,
});

function normalizeProvinceKey(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (Object.hasOwn(VTP_PROVINCE_IDS, base)) return base;
  return base.replace(/^(?:tinh|thanh pho|tp)\s+/, '').trim();
}

export function resolveViettelPostProvinceId(provinceId?: number | null, provinceName?: string | null): number | null {
  if (typeof provinceId === 'number' && Number.isInteger(provinceId) && provinceId > 0) return provinceId;
  if (typeof provinceName !== 'string' || !provinceName.trim()) return null;
  const key = normalizeProvinceKey(provinceName);
  return Object.hasOwn(VTP_PROVINCE_IDS, key) ? (VTP_PROVINCE_IDS[key] ?? null) : null;
}

// Viettel Post numeric & string status mapping to Ludy's closed tracking enum (#12305).
// Per Viettel Post API docs: -100 = new/unapproved order, -108/-109/-110 = drop-off/handover to post office,
// 101 = cancelled by VTP, 107 = cancelled via API, 201 = waybill entry cancelled, 503 = cancelled by customer request.
const VTP_STATUS_MAP: Readonly<Record<string, ShippingTrackingStatus>> = Object.freeze({
  '-100': 'picking',
  '-108': 'picking',
  '-109': 'picking',
  '-110': 'picking',
  '100': 'picking',
  '101': 'cancelled',
  '102': 'picking',
  '103': 'picking',
  '104': 'picking',
  '105': 'picking',
  '107': 'cancelled',
  '200': 'in_transit',
  '201': 'cancelled',
  '202': 'in_transit',
  '300': 'in_transit',
  '301': 'in_transit',
  '302': 'in_transit',
  '303': 'in_transit',
  '320': 'in_transit',
  '400': 'in_transit',
  '401': 'in_transit',
  '402': 'in_transit',
  '403': 'in_transit',
  '500': 'delivering',
  '501': 'delivered',
  '502': 'returning',
  '503': 'cancelled',
  '504': 'returned',
  '505': 'delivery_failed',
  '506': 'delivery_failed',
  '507': 'delivery_failed',
  '508': 'delivering',
  '509': 'in_transit',
  '510': 'delivery_failed',
  '515': 'returning',
  '550': 'delivering',
  picking: 'picking',
  in_transit: 'in_transit',
  delivering: 'delivering',
  delivery_failed: 'delivery_failed',
  delivered: 'delivered',
  returning: 'returning',
  returned: 'returned',
  cancelled: 'cancelled',
  cancel: 'cancelled',
  lost: 'lost',
});

export function mapViettelPostTrackingStatus(raw: unknown): ShippingTrackingStatus | null {
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    return VTP_STATUS_MAP[String(raw)] ?? null;
  }
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    return Object.hasOwn(VTP_STATUS_MAP, key) ? (VTP_STATUS_MAP[key] ?? null) : null;
  }
  return null;
}

function etaFromKpiHours(value: unknown, nowMs = Date.now()): string | null {
  const hours =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())
        ? Number(value.trim())
        : null;
  if (hours !== null) {
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 60) return null;
    return new Date(nowMs + Math.round(hours * 3_600_000)).toISOString();
  }
  return isoDateOf(value);
}

function normalizeAddressSegment(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function hasAddressSegment(segments: readonly string[], candidate: string): boolean {
  const target = normalizeAddressSegment(candidate);
  if (!target) return true;
  return segments.some((seg) => normalizeAddressSegment(seg) === target);
}

function formatViettelPostAddress(street?: string | null, district?: string | null, province?: string | null): string {
  const MAX_LEN = 300;
  const base = street?.trim() ?? '';
  const d = district?.trim() ?? '';
  const p = province?.trim() ?? '';
  const segments = base
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const tailParts: string[] = [];
  if (d && !hasAddressSegment(segments, d)) {
    tailParts.push(d);
    segments.push(d);
  }
  if (p && !hasAddressSegment(segments, p)) {
    tailParts.push(p);
  }
  if (tailParts.length === 0) return (base || 'Vietnam').slice(0, MAX_LEN);
  const tail = tailParts.join(', ');
  if (!base) return tail.slice(0, MAX_LEN);
  const suffix = `, ${tail}`;
  if (suffix.length >= MAX_LEN) return tail.slice(0, MAX_LEN);
  const streetBudget = MAX_LEN - suffix.length;
  return `${base.slice(0, streetBudget).trimEnd()}${suffix}`;
}

function vtpServiceCode(serviceTypeId: number): string {
  return serviceTypeId === 1 ? 'VCN' : 'VTK';
}

export class ViettelPostShippingAdapter implements ShippingCarrierAdapter {
  readonly carrier = 'viettel_post' as const;
  private readonly fetchFn: Fetch;

  constructor(fetchImpl?: Fetch) {
    this.fetchFn = allowlistedFetch(VIETTEL_POST_HOSTS, fetchImpl);
  }

  async quoteFee(input: ShippingQuoteFeeInput): Promise<ShippingQuoteFeeResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'VTP_TOKEN_MISSING' };
    const senderProvince = resolveViettelPostProvinceId(input.fromProvinceId, input.fromProvince);
    const receiverProvince = resolveViettelPostProvinceId(input.toProvinceId, input.toProvince);
    if (!senderProvince) return { kind: 'failed', code: 'VTP_SENDER_PROVINCE_REQUIRED' };
    if (!receiverProvince) return { kind: 'failed', code: 'VTP_RECEIVER_PROVINCE_REQUIRED' };

    const codInt = strictVndIntegerOf(input.codAmountVnd);
    const insuranceInt = strictVndIntegerOf(input.insuranceValueVnd);
    if (!codInt.ok || !insuranceInt.ok) return { kind: 'failed', code: 'VTP_AMOUNT_INVALID' };

    const body: Record<string, unknown> = {
      PRODUCT_WEIGHT: Math.max(1, Math.trunc(input.weightGrams)),
      PRODUCT_PRICE: insuranceInt.value,
      MONEY_COLLECTION: codInt.value,
      ORDER_SERVICE_ADD: '',
      ORDER_SERVICE: vtpServiceCode(input.serviceTypeId),
      SENDER_PROVINCE: senderProvince,
      ...(input.fromDistrictId && input.fromDistrictId > 0 ? { SENDER_DISTRICT: input.fromDistrictId } : {}),
      RECEIVER_PROVINCE: receiverProvince,
      ...(input.toDistrictId > 0 ? { RECEIVER_DISTRICT: input.toDistrictId } : {}),
      PRODUCT_TYPE: 'HH',
      NATIONAL_TYPE: 1,
    };

    let response: Response;
    try {
      response = await this.fetchFn(`${VTP_BASE_URL}/order/getPrice`, {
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
      return { kind: 'failed', code: 'VTP_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'VTP_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'VTP_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'VTP_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'failed', code: `VTP_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'VTP');
    if (!parsed.ok) return { kind: 'failed', code: parsed.code };
    const apiStatus = parsed.data.status;
    if (response.status >= 400 || parsed.data.error === true || (apiStatus !== undefined && apiStatus !== 200)) {
      return { kind: 'failed', code: typeof apiStatus === 'number' ? `VTP_API_${apiStatus}` : `VTP_HTTP_${response.status}` };
    }
    const data = parsed.data.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { kind: 'failed', code: 'VTP_BAD_RESPONSE' };
    }
    const d = data as Record<string, unknown>;
    const fee = vndDecimalOf(d.MONEY_TOTAL) ?? vndDecimalOf(d.MONEY_TOTAL_FEE);
    if (fee === null) return { kind: 'failed', code: 'VTP_FEE_MISSING' };
    return {
      kind: 'quoted',
      quotedFeeVnd: fee,
      expectedDeliveryAt: etaFromKpiHours(d.KPI_HT ?? d.EXPECTED_DELIVERY_TIME),
    };
  }

  async createShipment(input: ShippingCreateShipmentInput): Promise<ShippingCreateShipmentResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'VTP_TOKEN_MISSING' };
    const senderProvince = resolveViettelPostProvinceId(input.fromProvinceId, input.fromProvince);
    const receiverProvince = resolveViettelPostProvinceId(input.toProvinceId, input.toProvince);
    if (!senderProvince) return { kind: 'failed', code: 'VTP_SENDER_PROVINCE_REQUIRED' };
    if (!receiverProvince) return { kind: 'failed', code: 'VTP_RECEIVER_PROVINCE_REQUIRED' };

    const codInt = strictVndIntegerOf(input.codAmountVnd);
    const insuranceInt = strictVndIntegerOf(input.insuranceValueVnd);
    if (!codInt.ok || !insuranceInt.ok) return { kind: 'failed', code: 'VTP_AMOUNT_INVALID' };

    const groupAddressId = /^\d{1,15}$/.test(input.shopId.trim()) ? Number.parseInt(input.shopId.trim(), 10) : 0;
    const senderPhone = input.fromPhone?.trim() ?? '';
    if (groupAddressId === 0 && !senderPhone) {
      return { kind: 'failed', code: 'VTP_SENDER_PHONE_REQUIRED' };
    }
    const totalQty = input.items.reduce((sum, it) => sum + Math.max(1, Math.trunc(it.quantity)), 0) || 1;
    const productName =
      input.items
        .slice(0, 5)
        .map((it) => it.name.trim())
        .filter(Boolean)
        .join(', ')
        .slice(0, 200) || input.clientOrderCode.slice(0, 120);

    const body: Record<string, unknown> = {
      ORDER_NUMBER: input.clientOrderCode.slice(0, 50),
      ...(groupAddressId > 0 ? { GROUPADDRESS_ID: groupAddressId } : {}),
      SENDER_FULLNAME: (input.fromName?.trim() || 'Shop').slice(0, 120),
      SENDER_ADDRESS: formatViettelPostAddress(input.fromAddress, input.fromDistrict, input.fromProvince),
      ...(senderPhone ? { SENDER_PHONE: senderPhone.slice(0, 32) } : {}),
      SENDER_PROVINCE: senderProvince,
      ...(input.fromDistrictId && input.fromDistrictId > 0 ? { SENDER_DISTRICT: input.fromDistrictId } : {}),
      RECEIVER_FULLNAME: input.toName.slice(0, 120),
      RECEIVER_ADDRESS: formatViettelPostAddress(input.toAddress, input.toDistrict, input.toProvince),
      RECEIVER_PHONE: input.toPhone.slice(0, 32),
      RECEIVER_PROVINCE: receiverProvince,
      ...(input.toDistrictId > 0 ? { RECEIVER_DISTRICT: input.toDistrictId } : {}),
      PRODUCT_NAME: productName,
      PRODUCT_QUANTITY: totalQty,
      PRODUCT_PRICE: insuranceInt.value,
      PRODUCT_WEIGHT: Math.max(1, Math.trunc(input.weightGrams)),
      PRODUCT_TYPE: 'HH',
      ORDER_PAYMENT: codInt.value > 0 ? 3 : 1,
      ORDER_SERVICE: vtpServiceCode(input.serviceTypeId),
      ORDER_NOTE: (input.note ?? '').slice(0, 200),
      MONEY_COLLECTION: codInt.value,
    };

    let response: Response;
    try {
      response = await this.fetchFn(`${VTP_BASE_URL}/order/createOrder`, {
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
      return { kind: 'unknown', code: 'VTP_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'VTP_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'VTP_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'VTP_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'unknown', code: `VTP_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'VTP');
    if (!parsed.ok) return { kind: 'unknown', code: parsed.code };
    const apiStatus = parsed.data.status;
    if (response.status >= 400 || parsed.data.error === true || (apiStatus !== undefined && apiStatus !== 200)) {
      return { kind: 'failed', code: typeof apiStatus === 'number' ? `VTP_API_${apiStatus}` : `VTP_HTTP_${response.status}` };
    }
    const data = parsed.data.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { kind: 'unknown', code: 'VTP_BAD_RESPONSE' };
    }
    const d = data as Record<string, unknown>;
    const orderNumber = typeof d.ORDER_NUMBER === 'string' ? d.ORDER_NUMBER.trim() : '';
    if (!orderNumber) return { kind: 'unknown', code: 'VTP_NO_TRACKING_CODE' };
    return {
      kind: 'created',
      trackingCode: orderNumber.slice(0, 120),
      carrierOrderId: orderNumber.slice(0, 120),
      actualFeeVnd: vndDecimalOf(d.MONEY_TOTAL) ?? vndDecimalOf(d.MONEY_TOTAL_FEE),
      expectedDeliveryAt: etaFromKpiHours(d.KPI_HT ?? d.EXPECTED_DELIVERY_TIME),
    };
  }

  async cancelShipment(input: ShippingCancelShipmentInput): Promise<ShippingCancelShipmentResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'VTP_TOKEN_MISSING' };
    const trackingCode = input.trackingCode.trim();
    if (!isSafeTrackingCode(trackingCode)) return { kind: 'failed', code: 'VTP_ORDER_CODE_INVALID' };

    let response: Response;
    try {
      response = await this.fetchFn(`${VTP_BASE_URL}/order/UpdateOrder`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: token,
        },
        body: JSON.stringify({
          TYPE: 4,
          ORDER_NUMBER: trackingCode,
          NOTE: 'Cancelled by seller',
        }),
      });
    } catch {
      return { kind: 'unknown', code: 'VTP_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'VTP_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'VTP_AUTH_INVALID' };
    if (response.status === 429) return { kind: 'failed', code: 'VTP_RATE_LIMITED' };
    if (response.status >= 500) return { kind: 'unknown', code: `VTP_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'VTP');
    if (!parsed.ok) return { kind: 'unknown', code: parsed.code };
    const apiStatus = parsed.data.status;
    if (response.status >= 400 || parsed.data.error === true || (typeof apiStatus === 'number' && apiStatus !== 200)) {
      return { kind: 'failed', code: typeof apiStatus === 'number' ? `VTP_API_${apiStatus}` : 'VTP_CANCEL_REFUSED' };
    }
    if (apiStatus !== 200) {
      return { kind: 'unknown', code: 'VTP_CANCEL_UNCONFIRMED' };
    }
    return { kind: 'cancelled' };
  }

  async getOrderDetail(input: ShippingOrderDetailInput): Promise<ShippingOrderDetailResult> {
    const token = input.token.trim();
    if (!token) return { kind: 'failed', code: 'VTP_TOKEN_MISSING' };
    const orderCode = input.orderCode.trim();
    if (!isSafeTrackingCode(orderCode)) return { kind: 'failed', code: 'VTP_ORDER_CODE_INVALID' };

    let response: Response;
    try {
      response = await this.fetchFn(`${VTP_BASE_URL}/order/getOrderDetail`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          Token: token,
        },
        body: JSON.stringify({ ORDER_NUMBER: orderCode }),
      });
    } catch {
      return { kind: 'failed', code: 'VTP_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { kind: 'failed', code: 'VTP_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'VTP_AUTH_INVALID' };
    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        retryAfterSeconds: parseRetryAfterSeconds(response.headers.get('retry-after')),
        code: 'VTP_RATE_LIMITED',
      };
    }
    if (response.status >= 500) return { kind: 'failed', code: `VTP_HTTP_${response.status}` };

    const parsed = await readBoundedJson(response, 'VTP');
    if (!parsed.ok) return { kind: 'failed', code: parsed.code };
    const apiStatus = parsed.data.status;
    if (response.status >= 400 || parsed.data.error === true || (apiStatus !== undefined && apiStatus !== 200)) {
      return { kind: 'failed', code: typeof apiStatus === 'number' ? `VTP_API_${apiStatus}` : `VTP_HTTP_${response.status}` };
    }
    const data = parsed.data.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { kind: 'failed', code: 'VTP_BAD_RESPONSE' };
    }
    const d = data as Record<string, unknown>;
    const mapped = mapViettelPostTrackingStatus(d.ORDER_STATUS ?? d.STATUS);
    if (!mapped) return { kind: 'unmapped', code: 'VTP_STATUS_UNMAPPED' };
    const updatedAt = isoDateOf(d.ORDER_STATUSDATE) ?? isoDateOf(d.UPDATE_DATE) ?? new Date().toISOString();
    const actualFeeVnd = vndDecimalOf(d.MONEY_TOTAL) ?? vndDecimalOf(d.MONEY_TOTAL_FEE);
    const codCollectedVnd = mapped === 'delivered' ? vndDecimalOf(d.MONEY_COLLECTION) : null;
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
    if (!token) return { status: 'auth_error', code: 'VTP_TOKEN_MISSING' };
    let response: Response;
    try {
      response = await this.fetchFn(`${VTP_BASE_URL}/user/listInventory`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(SHIPPING_REQUEST_TIMEOUT_MS),
        headers: {
          Token: token,
        },
      });
    } catch {
      return { status: 'unreachable', code: 'VTP_NETWORK_ERROR' };
    }
    if (response.status >= 300 && response.status < 400) return { status: 'failed', code: 'VTP_REDIRECT_BLOCKED' };
    if (response.status === 401 || response.status === 403) return { status: 'auth_error', code: 'VTP_AUTH_INVALID' };
    if (response.status === 429) return { status: 'rate_limited', code: 'VTP_RATE_LIMITED' };
    if (response.status >= 500) return { status: 'unreachable', code: `VTP_HTTP_${response.status}` };
    const parsed = await readBoundedJson(response, 'VTP');
    if (!parsed.ok) return { status: 'failed', code: parsed.code };
    const apiStatus = parsed.data.status;
    if (response.status >= 400 || parsed.data.error === true || (apiStatus !== undefined && apiStatus !== 200)) {
      return { status: 'auth_error', code: typeof apiStatus === 'number' ? `VTP_API_${apiStatus}` : 'VTP_AUTH_INVALID' };
    }
    return { status: 'ok' };
  }
}

export function createViettelPostShippingAdapter(fetchImpl?: Fetch): ViettelPostShippingAdapter {
  return new ViettelPostShippingAdapter(fetchImpl);
}
