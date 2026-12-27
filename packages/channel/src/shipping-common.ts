// SPDX-License-Identifier: AGPL-3.0-only
// Shared contract and bounded HTTP/money helpers for Vietnamese shipping carrier adapters
// (GHN, GHTK, Viettel Post; #6823, #8176, #12305 Wave E3).
export const SHIPPING_CARRIER_IDS = ['ghn', 'ghtk', 'viettel_post'] as const;
export type ShippingCarrierId = (typeof SHIPPING_CARRIER_IDS)[number];

export const SHIPPING_REQUEST_TIMEOUT_MS = 15_000;
export const SHIPPING_MAX_BODY_BYTES = 128 * 1024;
export const SAFE_TRACKING_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export function isSafeTrackingCode(code: string): boolean {
  return SAFE_TRACKING_CODE_RE.test(code) && !code.includes('..');
}

export const SHIPPING_TRACKING_STATUSES = [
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
export type ShippingTrackingStatus = (typeof SHIPPING_TRACKING_STATUSES)[number];

export interface ShippingQuoteFeeInput {
  token: string;
  shopId: string;
  fromProvince?: string | null;
  fromDistrict?: string | null;
  fromProvinceId?: number | null;
  fromDistrictId?: number | null;
  fromWardCode?: string | null;
  toProvince?: string | null;
  toDistrict?: string | null;
  toProvinceId?: number | null;
  toDistrictId: number;
  toWardCode: string;
  weightGrams: number;
  serviceTypeId: number;
  insuranceValueVnd?: string;
  codAmountVnd?: string;
}

export type ShippingQuoteFeeResult =
  | { kind: 'quoted'; quotedFeeVnd: string; expectedDeliveryAt: string | null }
  | { kind: 'failed'; code: string };

export interface ShippingCreateShipmentItem {
  name: string;
  quantity: number;
  weight: number;
}

export interface ShippingCreateShipmentInput {
  token: string;
  shopId: string;
  clientOrderCode: string;
  fromName?: string | null;
  fromPhone?: string | null;
  fromAddress?: string | null;
  fromProvince?: string | null;
  fromDistrict?: string | null;
  fromProvinceId?: number | null;
  fromDistrictId?: number | null;
  fromWardCode?: string | null;
  toName: string;
  toPhone: string;
  toAddress: string;
  toProvince?: string | null;
  toDistrict?: string | null;
  toProvinceId?: number | null;
  toDistrictId: number;
  toWardCode: string;
  weightGrams: number;
  serviceTypeId: number;
  codAmountVnd: string;
  insuranceValueVnd?: string;
  note?: string | null;
  items: readonly ShippingCreateShipmentItem[];
}

export type ShippingCreateShipmentResult =
  | { kind: 'created'; trackingCode: string; carrierOrderId: string; actualFeeVnd: string | null; expectedDeliveryAt: string | null }
  | { kind: 'failed'; code: string }
  | { kind: 'unknown'; code: string };

export interface ShippingCancelShipmentInput {
  token: string;
  shopId: string;
  trackingCode: string;
  carrierOrderId?: string | null;
}

export type ShippingCancelShipmentResult =
  | { kind: 'cancelled' }
  | { kind: 'failed'; code: string }
  | { kind: 'unknown'; code: string };

export interface ShippingOrderDetailInput {
  token: string;
  shopId: string;
  orderCode: string;
}

export type ShippingOrderDetailResult =
  | { kind: 'ok'; status: ShippingTrackingStatus; updatedAt: string; actualFeeVnd: string | null; codCollectedVnd: string | null }
  | { kind: 'unmapped'; code: string }
  | { kind: 'rate_limited'; retryAfterSeconds: number | null; code: string }
  | { kind: 'failed'; code: string };

export interface ShippingTestConnectionInput {
  token: string;
  shopId: string;
}

export type ShippingTestConnectionResult =
  | { status: 'ok' }
  | { status: 'auth_error' | 'rate_limited' | 'unreachable' | 'failed'; code: string };

export interface ShippingCarrierAdapter {
  readonly carrier: ShippingCarrierId;
  quoteFee(input: ShippingQuoteFeeInput): Promise<ShippingQuoteFeeResult>;
  createShipment(input: ShippingCreateShipmentInput): Promise<ShippingCreateShipmentResult>;
  cancelShipment?(input: ShippingCancelShipmentInput): Promise<ShippingCancelShipmentResult>;
  getOrderDetail(input: ShippingOrderDetailInput): Promise<ShippingOrderDetailResult>;
  testConnection?(input: ShippingTestConnectionInput): Promise<ShippingTestConnectionResult>;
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

// Parse a non-negative integer VND decimal string strictly without truncation or float loss (#12305).
// Empty/undefined defaults to 0; non-zero decimals or values exceeding MAX_SAFE_INTEGER fail closed.
export function strictVndIntegerOf(value: string | undefined): { ok: true; value: number } | { ok: false } {
  if (value === undefined || value.trim() === '') return { ok: true, value: 0 };
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(trimmed)) return { ok: false };
  const [whole = '0', frac = ''] = trimmed.split('.');
  if (frac && !/^0+$/.test(frac)) return { ok: false };
  const big = BigInt(whole);
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false };
  return { ok: true, value: Number(big) };
}

export function vndIntegerOf(value: string | undefined): number {
  const parsed = strictVndIntegerOf(value);
  return parsed.ok ? parsed.value : 0;
}

// Format a non-negative integer/decimal VND response from a carrier as a 2-decimal string without float arithmetic.
export function vndDecimalOf(value: unknown): string | null {
  const raw = typeof value === 'number' ? (Number.isFinite(value) && value >= 0 ? String(value) : null) : typeof value === 'string' ? value.trim() : null;
  if (raw === null || !/^\d+(?:\.\d{1,4})?$/.test(raw)) return null;
  const [whole = '0', frac = ''] = raw.split('.');
  return `${whole}.${frac.slice(0, 2).padEnd(2, '0')}`;
}

// Add two non-negative 2-decimal VND strings using exact BigInt minor units (no JS float arithmetic).
export function addVndDecimals(a: string, b: string): string {
  const toMinor = (s: string): bigint => {
    const [w = '0', f = ''] = s.split('.');
    return BigInt(w) * 100n + BigInt(f.slice(0, 2).padEnd(2, '0'));
  };
  const sum = toMinor(a) + toMinor(b);
  const whole = sum / 100n;
  const frac = (sum % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${frac}`;
}

function validCalendarDate(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

export function isoDateOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  // 1. ISO 8601 date-time with explicit offset (Z or ±HH:mm / ±HHmm).
  const isoWithOffset = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(trimmed);
  if (isoWithOffset) {
    const [, yStr, mStr, dStr, hStr, minStr, sStr = '00', frac = '', tz] = isoWithOffset;
    if (!validCalendarDate(Number(yStr), Number(mStr), Number(dStr), Number(hStr), Number(minStr), Number(sStr))) return null;
    const normTz = tz && /^[+-]\d{4}$/.test(tz) ? `${tz.slice(0, 3)}:${tz.slice(3)}` : (tz?.toUpperCase() ?? 'Z');
    const parsed = Date.parse(`${yStr}-${mStr}-${dStr}T${hStr}:${minStr}:${sStr}${frac}${normTz}`);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }

  // 2. ISO date-time or date-only without offset: assume Vietnam time (+07:00) so UTC hosts are never shifted 7 hours.
  const isoLocal = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?)?$/.exec(trimmed);
  if (isoLocal) {
    const [, yStr, mStr, dStr, hStr = '00', minStr = '00', sStr = '00', frac = ''] = isoLocal;
    if (!validCalendarDate(Number(yStr), Number(mStr), Number(dStr), Number(hStr), Number(minStr), Number(sStr))) return null;
    const parsed = Date.parse(`${yStr}-${mStr}-${dStr}T${hStr}:${minStr}:${sStr}${frac}+07:00`);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }

  // 3. Vietnamese carrier DD/MM/YYYY or DD-MM-YYYY [HH:mm[:ss]] format (never swap day/month as US MM/DD/YYYY; assume +07:00).
  const vnDate = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  if (vnDate) {
    const [, dRaw, mRaw, yStr, hRaw = '00', minStr = '00', sStr = '00'] = vnDate;
    const dStr = dRaw!.padStart(2, '0');
    const mStr = mRaw!.padStart(2, '0');
    const hStr = hRaw.padStart(2, '0');
    if (!validCalendarDate(Number(yStr), Number(mStr), Number(dStr), Number(hStr), Number(minStr), Number(sStr))) return null;
    const parsed = Date.parse(`${yStr}-${mStr}-${dStr}T${hStr}:${minStr}:${sStr}+07:00`);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }

  return null;
}

export async function readBoundedJson(
  response: Response,
  prefix: string,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; code: string }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > SHIPPING_MAX_BODY_BYTES) return { ok: false, code: `${prefix}_BODY_TOO_LARGE` };
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? { ok: true, data: parsed as Record<string, unknown> }
        : { ok: false, code: `${prefix}_BAD_JSON` };
    } catch {
      return { ok: false, code: `${prefix}_BAD_JSON` };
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
      if (total > SHIPPING_MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, code: `${prefix}_BODY_TOO_LARGE` };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, code: `${prefix}_NETWORK_ERROR` };
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? { ok: true, data: parsed as Record<string, unknown> }
      : { ok: false, code: `${prefix}_BAD_JSON` };
  } catch {
    return { ok: false, code: `${prefix}_BAD_JSON` };
  }
}
