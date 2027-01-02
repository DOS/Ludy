// SPDX-License-Identifier: AGPL-3.0-only
// Multi-carrier shipping from a confirmed sales order (#6823, #8176, #8195, #12305, Wave E3):
// - Supports GHN, GHTK, and Viettel Post independently; each carrier's API token is sealed in ludy_kernel.credential
//   via kernel.channel.connect (providers: 'shipping_ghn', 'shipping_ghtk', 'shipping_viettel_post').
// - Owner configures each carrier with fresh MFA (crm.shipping.carrier_config_set / crm.shipping.ghn_config_set);
//   owner or admin may test connection (via worker) or disable any carrier independently.
// - AI off: a person requests a single-carrier quote (crm.order.shipment_quote_request) or compares all enabled
//   carriers side-by-side (crm.order.shipment_compare_request), creates the shipment (crm.order.shipment_create),
//   and cancels an unshipped or cancellable live shipment (crm.order.shipment_cancel).
// - AI on: Dy quotes enabled carriers via crm.mcp.order_shipment_quote, reads comparison & deterministic recommendation
//   via crm.mcp.order_shipments (no tokens, no recipient PII), and proposes crm.order.shipment_create_approved with the
//   DB-backed carrier and quoted fee on the Inbox approval card; a person approves before the carrier is called.
// - COD accounting posting is NOT done by this module (accountant, #61).
// - Every money value uses @ludy/l10n-vn `money()` (decimal.js) and PostgreSQL NUMERIC.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SHIPMENT_POLLABLE_STATUSES,
  SHIPPING_CARRIER_IDS,
  resolveViettelPostProvinceId,
  shippingCarrierLabel,
  shippingCarrierProvider,
  zGhnConfigSet,
  zId,
  zOrderShipmentCancel,
  zOrderShipmentCompareRequest,
  zOrderShipmentCreate,
  zOrderShipmentQuoteRequest,
  zShipmentStatusHistoryEntry,
  zShipmentTrackingStatus,
  zShippingCarrier,
  zShippingCarrierConfigSet,
  zShippingCarrierDisable,
  zShippingCarrierTestRequest,
  zShippingCarrierTestStatus,
  type GhnConfigView,
  type McpOrderShipment,
  type OrderShipmentCancelResult,
  type OrderShipmentCompareResult,
  type OrderShipmentQuoteRequestInput,
  type OrderShipmentRecommendationView,
  type OrderShipmentView,
  type SalesOrderShipmentStatus,
  type ShipmentStatusHistoryEntry,
  type ShippingCarrierConfigView,
  type ShippingCarrierId,
  type ShippingCarrierTestStatus,
  type ZnsNoticeConsent,
} from '@ludy/kernel-contract';
import { resolvePartyZnsConsents } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type CommandContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { ORDER_ZNS_AUTO_TRIGGER_EVENT } from './order-zns.ts';

export const ORDER_SHIPMENT_QUOTE_REQUESTED_EVENT = 'crm.order.shipment_quote_requested';
export const ORDER_SHIPMENT_QUEUED_EVENT = 'crm.order.shipment_queued';
export const ORDER_SHIPMENT_CANCEL_REQUESTED_EVENT = 'crm.order.shipment_cancel_requested';
export const SHIPPING_CARRIER_TEST_REQUESTED_EVENT = 'crm.shipping.carrier_test_requested';
export const SHIPMENT_QUOTE_MAX_AGE_MINUTES = 30;
export const SHIPMENT_QUOTE_RETENTION_HOURS = 24;
// How long a shipment may stay 'quoting' or claimed 'queued' before the stale sweep settles it (#8428, twin of ZNS_QUEUED_TIMEOUT_MINUTES).
export const SHIPMENT_STALE_TIMEOUT_MINUTES = 30;
// Single source of truth for the org batch size passed to ludy_crm.shipment_stale_orgs (matches SQL DEFAULT 200).
export const SHIPMENT_STALE_ORGS_BATCH = 200;
const SHIPMENT_STALE_BATCH = 500;
// Statuses that do NOT count as an active/live shipment (matches sales_order_shipment_one_live_uq and stays forward-compatible with #8176 tracking statuses).
export const SHIPMENT_NON_LIVE_STATUSES = ['quoting', 'quoted', 'delivered', 'returned', 'cancelled', 'failed', 'lost'] as const;
const LIVE_SHIPMENT_PREDICATE = sql<boolean>`status NOT IN ('quoting', 'quoted', 'delivered', 'returned', 'cancelled', 'failed', 'lost')`;

function pgErrorCode(error: unknown): { code?: string | undefined; constraint?: string | undefined } {
  if (typeof error !== 'object' || error === null) return {};
  const record = error as { code?: unknown; constraint?: unknown };
  return {
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
    ...(typeof record.constraint === 'string' ? { constraint: record.constraint } : {}),
  };
}

function formatMoney2(value: ReturnType<typeof money>): string {
  return value.toDecimalPlaces(2).toFixed(2);
}

function formatVndPlain(amount: string): string {
  return money(amount)
    .toFixed(0)
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

function parseStatusHistory(raw: unknown): ShipmentStatusHistoryEntry[] {
  const list = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!Array.isArray(list)) return [];
  const out: ShipmentStatusHistoryEntry[] = [];
  for (const item of list) {
    const parsed = zShipmentStatusHistoryEntry.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function carrierOrderRank(carrier: ShippingCarrierId): number {
  if (carrier === 'ghn') return 0;
  if (carrier === 'ghtk') return 1;
  return 2;
}

const QUOTE_BATCH_WINDOW_MS = 5 * 60_000;

export interface ShippingQuoteCandidateRow {
  id: string;
  carrier: ShippingCarrierId;
  status: SalesOrderShipmentStatus;
  quotedFeeVnd: string;
  expectedDeliveryAt: string | null;
  quotedAt: string | null;
  createdAt: string;
  piiRedactedAt?: string | null;
  errorCode?: string | null;
  weightGrams?: number;
  codAmountVnd?: string;
  recipientPhone?: string | null;
  recipientAddress?: string | null;
  toProvince?: string | null;
  toProvinceId?: number | null;
  toDistrict?: string | null;
}

function normalizedShippingProvinceKey(row: { toProvince?: string | null; toProvinceId?: number | null }): string | null {
  const resolved = resolveViettelPostProvinceId(row.toProvinceId, row.toProvince);
  if (resolved !== null) return `id:${resolved}`;
  if (typeof row.toProvince === 'string' && row.toProvince.trim()) {
    return `name:${row.toProvince
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()}`;
  }
  return null;
}

/** Selects the freshest coherent set of quote/quoting/failed candidates per enabled carrier (same shipment batch). */
export function selectFreshShippingQuoteCandidates<T extends ShippingQuoteCandidateRow>(
  rows: readonly T[],
  options: { now?: Date; enabledCarriers?: readonly ShippingCarrierId[] } = {},
): T[] {
  const now = options.now ?? new Date();
  const enabledSet = options.enabledCarriers ? new Set(options.enabledCarriers) : null;
  const anchor = rows.find((r) => (r.status === 'quoted' || r.status === 'quoting' || r.status === 'failed') && (!enabledSet || enabledSet.has(r.carrier)));
  const anchorCreatedMs = anchor ? Date.parse(anchor.createdAt) : Number.NaN;
  const anchorWeight = anchor?.weightGrams;
  const anchorCod = anchor?.codAmountVnd;
  // Prefer the newest row within the batch window that still carries unredacted destination details as address anchor.
  const addressAnchor =
    rows.find(
      (r) =>
        (r.status === 'quoted' || r.status === 'quoting') &&
        (!enabledSet || enabledSet.has(r.carrier)) &&
        (!Number.isFinite(anchorCreatedMs) || Math.abs(anchorCreatedMs - Date.parse(r.createdAt)) <= QUOTE_BATCH_WINDOW_MS) &&
        (r.recipientAddress !== undefined ||
          r.recipientPhone !== undefined ||
          r.toProvince !== undefined ||
          r.toProvinceId !== undefined ||
          r.toDistrict !== undefined),
    ) ?? anchor;
  const anchorPhone = addressAnchor?.recipientPhone ?? null;
  const anchorAddress = addressAnchor?.recipientAddress ?? null;
  const anchorProvinceKey = addressAnchor ? normalizedShippingProvinceKey(addressAnchor) : null;
  const anchorDistrict = addressAnchor?.toDistrict ?? null;

  const latestByCarrier = new Map<ShippingCarrierId, T>();
  for (const row of rows) {
    if (row.status !== 'quoted' && row.status !== 'quoting' && row.status !== 'failed') continue;
    if (enabledSet && !enabledSet.has(row.carrier)) continue;
    if (latestByCarrier.has(row.carrier)) continue;
    if (Number.isFinite(anchorCreatedMs)) {
      const rowCreatedMs = Date.parse(row.createdAt);
      if (Number.isFinite(rowCreatedMs) && Math.abs(anchorCreatedMs - rowCreatedMs) > QUOTE_BATCH_WINDOW_MS) continue;
    }
    if (anchorWeight !== undefined && row.weightGrams !== undefined && row.weightGrams !== anchorWeight) continue;
    if (anchorCod !== undefined && row.codAmountVnd !== undefined && !money(row.codAmountVnd).equals(money(anchorCod))) continue;
    if (anchorPhone && row.recipientPhone && row.recipientPhone !== anchorPhone) continue;
    if (anchorAddress && row.recipientAddress && row.recipientAddress !== anchorAddress) continue;
    const rowProvinceKey = normalizedShippingProvinceKey(row);
    if (anchorProvinceKey && rowProvinceKey && rowProvinceKey !== anchorProvinceKey) continue;
    if (anchorDistrict && row.toDistrict && row.toDistrict !== anchorDistrict) continue;
    if (row.status === 'quoted') {
      if (row.piiRedactedAt) continue;
      if (!row.quotedAt) continue;
      const ageMs = now.getTime() - new Date(row.quotedAt).getTime();
      if (ageMs > SHIPMENT_QUOTE_MAX_AGE_MINUTES * 60_000) continue;
    }
    latestByCarrier.set(row.carrier, row);
  }
  return [...latestByCarrier.values()];
}

// Carriers answer a bare date (stored as 00:00 Vietnam time) or a full time, so two answers compare only by Vietnam day.
const vietnamDayNumber = (ms: number): number => Math.floor((ms + 7 * 3_600_000) / 86_400_000);
const isEarlierVietnamDay = (a: number | null, b: number | null): boolean =>
  a !== null && b !== null && vietnamDayNumber(a) < vietnamDayNumber(b);

/** Deterministic recommendation across latest fresh quote rows per enabled carrier (100% AI-off safe, decimal.js math). */
export function buildOrderShipmentRecommendation(
  rows: readonly ShippingQuoteCandidateRow[],
  options: Date | { now?: Date; enabledCarriers?: readonly ShippingCarrierId[] } = {},
): OrderShipmentRecommendationView {
  const opts = options instanceof Date ? { now: options } : options;
  const candidates = selectFreshShippingQuoteCandidates(rows, opts);
  const quoted = candidates
    .filter((c) => c.status === 'quoted')
    .map((c) => ({
      ...c,
      feeDecimal: money(c.quotedFeeVnd),
      etaMs: c.expectedDeliveryAt ? Date.parse(c.expectedDeliveryAt) : Number.NaN,
    }))
    .map((c) => ({
      ...c,
      etaMs: Number.isFinite(c.etaMs) ? c.etaMs : null,
    }));

  const failedCarriers = candidates
    .filter((c) => c.status === 'failed')
    .map((c) => c.carrier)
    .sort((a, b) => carrierOrderRank(a) - carrierOrderRank(b));

  const pendingCarriers = candidates
    .filter((c) => c.status === 'quoting')
    .map((c) => c.carrier)
    .sort((a, b) => carrierOrderRank(a) - carrierOrderRank(b));

  if (quoted.length === 0) {
    return {
      recommendedCarrier: null,
      recommendedShipmentId: null,
      recommendedFeeVnd: null,
      recommendedEta: null,
      cheapestCarrier: null,
      cheapestFeeVnd: null,
      fastestCarrier: null,
      fastestEta: null,
      savingsVnd: '0.00',
      comparedCount: 0,
      failedCarriers,
      pendingCarriers,
      summaryVi:
        pendingCarriers.length > 0
          ? 'Đang lấy báo giá từ các hãng vận chuyển.'
          : 'Chưa có báo giá hợp lệ để so sánh.',
      summaryEn:
        pendingCarriers.length > 0
          ? 'Fetching shipping quotes from enabled carriers.'
          : 'No valid carrier quotes available to compare.',
    };
  }

  const byFee = [...quoted].sort((a, b) => {
    const cmp = a.feeDecimal.comparedTo(b.feeDecimal);
    if (cmp !== 0) return cmp;
    if (a.etaMs !== null && b.etaMs !== null && a.etaMs !== b.etaMs) return a.etaMs - b.etaMs;
    if (a.etaMs !== null && b.etaMs === null) return -1;
    if (a.etaMs === null && b.etaMs !== null) return 1;
    return carrierOrderRank(a.carrier) - carrierOrderRank(b.carrier);
  });

  const cheapest = byFee[0]!;
  const mostExpensive = byFee[byFee.length - 1]!;
  const savings = mostExpensive.feeDecimal.minus(cheapest.feeDecimal);
  const savingsVnd = savings.greaterThan(0) ? formatMoney2(savings) : '0.00';

  const withEta = quoted.filter((c) => c.etaMs !== null);
  const byEta = [...withEta].sort((a, b) => {
    if (a.etaMs! !== b.etaMs!) return a.etaMs! - b.etaMs!;
    const cmp = a.feeDecimal.comparedTo(b.feeDecimal);
    if (cmp !== 0) return cmp;
    return carrierOrderRank(a.carrier) - carrierOrderRank(b.carrier);
  });
  const earliest = byEta[0] ?? null;
  // Name a fastest carrier only when every quote has a delivery day and one is strictly earlier in Vietnam (#12424, #12622).
  const fastest =
    earliest !== null &&
    withEta.length === quoted.length &&
    byEta.slice(1).every((c) => isEarlierVietnamDay(earliest.etaMs, c.etaMs))
      ? earliest
      : null;

  const recommended = cheapest;
  // Only a strictly earlier delivery day than a known one is "faster" (#12424): a carrier without an ETA proves nothing.
  const fasterThanRecommended = earliest !== null && isEarlierVietnamDay(earliest.etaMs, recommended.etaMs) ? earliest : null;
  const recLabel = shippingCarrierLabel(recommended.carrier);
  const recFeePlain = formatVndPlain(formatMoney2(recommended.feeDecimal));
  const savingsPlain = formatVndPlain(savingsVnd);

  let summaryVi: string;
  let summaryEn: string;
  if (quoted.length === 1) {
    summaryVi = `Đề xuất ${recLabel} (${recFeePlain} đ). Cần người duyệt trước khi tạo vận đơn.`;
    summaryEn = `Recommended ${recLabel} (${recFeePlain} VND). Human approval required before creating shipment.`;
  } else if (savings.greaterThan(0)) {
    const fastVi = fasterThanRecommended ? ` ${shippingCarrierLabel(fasterThanRecommended.carrier)} giao nhanh hơn.` : '';
    const fastEn = fasterThanRecommended ? ` ${shippingCarrierLabel(fasterThanRecommended.carrier)} is faster.` : '';
    summaryVi = `Đề xuất ${recLabel} với phí thấp nhất ${recFeePlain} đ (tiết kiệm ${savingsPlain} đ so với mức cao nhất).${fastVi}`;
    summaryEn = `Recommended ${recLabel} with the lowest fee of ${recFeePlain} VND (saves ${savingsPlain} VND vs highest quote).${fastEn}`;
  } else {
    summaryVi = `Đề xuất ${recLabel} (${recFeePlain} đ, đồng giá với các hãng còn lại).`;
    summaryEn = `Recommended ${recLabel} (${recFeePlain} VND, tied on fee with other quoted carriers).`;
  }

  return {
    recommendedCarrier: recommended.carrier,
    recommendedShipmentId: recommended.id,
    recommendedFeeVnd: formatMoney2(recommended.feeDecimal),
    recommendedEta: recommended.expectedDeliveryAt,
    cheapestCarrier: cheapest.carrier,
    cheapestFeeVnd: formatMoney2(cheapest.feeDecimal),
    fastestCarrier: fastest?.carrier ?? null,
    fastestEta: fastest?.expectedDeliveryAt ?? null,
    savingsVnd,
    comparedCount: quoted.length,
    failedCarriers,
    pendingCarriers,
    summaryVi,
    summaryEn,
  };
}

const POLLABLE_STATUS_SET = new Set<string>(SHIPMENT_POLLABLE_STATUSES);
const SHIPMENT_HISTORY_MAX = 100;
const TRACK_BACKOFF_BASE_SECONDS = 1800;
const TRACK_BACKOFF_MAX_SECONDS = 86_400;
const TRACK_RETRY_DEFAULT_SECONDS = 7_200;

async function upsertCarrierConfig(
  ctx: CommandContext,
  input: {
    carrier: ShippingCarrierId;
    channelConnectionId: string;
    shopId: string;
    enabled: boolean;
    fromName?: string | null | undefined;
    fromPhone?: string | null | undefined;
    fromAddress?: string | null | undefined;
    fromProvince?: string | null | undefined;
    fromDistrict?: string | null | undefined;
    fromProvinceId?: number | null | undefined;
    fromDistrictId?: number | null | undefined;
    fromWardCode?: string | null | undefined;
    defaultServiceTypeId?: number | undefined;
    credentialRotated?: boolean | undefined;
  },
): Promise<{ id: string; carrier: ShippingCarrierId; enabled: boolean }> {
  if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      `Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để cấu hình đơn vị vận chuyển ${shippingCarrierLabel(input.carrier)}`,
    );
  }
  const userId = ctx.actor.userId;
  const connId = input.channelConnectionId.toLowerCase();
  const expectedProvider = shippingCarrierProvider(input.carrier);
  const conn = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'provider', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connId)
    .executeTakeFirst();
  if (!conn || conn.provider !== expectedProvider || conn.status !== 'active') {
    throw new DomainError(
      input.carrier === 'ghn' ? 'SHIPPING_GHN_CHANNEL_INACTIVE' : 'SHIPPING_CARRIER_CHANNEL_INACTIVE',
      422,
      `Cần một kết nối ${shippingCarrierLabel(input.carrier)} đang hoạt động của tổ chức`,
    );
  }
  const existing = await ctx.trx
    .selectFrom('ludy_crm.shipping_carrier_config')
    .select([
      'id',
      'channel_connection_id',
      'from_name',
      'from_phone',
      'from_address',
      'from_province',
      'from_district',
      'from_province_id',
      'from_district_id',
      'from_ward_code',
      'default_service_type_id',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('carrier', '=', input.carrier)
    .executeTakeFirst();
  if (input.fromProvince && input.fromProvinceId !== undefined && input.fromProvinceId !== null) {
    const resolvedFromId = resolveViettelPostProvinceId(null, input.fromProvince);
    if (resolvedFromId !== input.fromProvinceId) {
      throw new DomainError('VALIDATION', 422, 'Tên tỉnh/thành kho lấy hàng không khớp với mã tỉnh/thành Viettel Post');
    }
  }
  let id: string;
  if (existing) {
    const connChanged = existing.channel_connection_id !== connId || input.credentialRotated === true;
    const nextFromProvince = input.fromProvince !== undefined ? input.fromProvince : existing.from_province;
    const provinceNameChanged = input.fromProvince !== undefined && input.fromProvince !== existing.from_province;
    const nextFromProvinceId =
      input.fromProvinceId !== undefined ? input.fromProvinceId : provinceNameChanged ? null : existing.from_province_id;
    await ctx.trx
      .updateTable('ludy_crm.shipping_carrier_config')
      .set({
        channel_connection_id: connId,
        shop_id: input.shopId,
        enabled: input.enabled,
        from_name: input.fromName !== undefined ? input.fromName : existing.from_name,
        from_phone: input.fromPhone !== undefined ? input.fromPhone : existing.from_phone,
        from_address: input.fromAddress !== undefined ? input.fromAddress : existing.from_address,
        from_province: nextFromProvince,
        from_district: input.fromDistrict !== undefined ? input.fromDistrict : existing.from_district,
        from_province_id: nextFromProvinceId,
        from_district_id: input.fromDistrictId !== undefined ? input.fromDistrictId : existing.from_district_id,
        from_ward_code: input.fromWardCode !== undefined ? input.fromWardCode : existing.from_ward_code,
        default_service_type_id: input.defaultServiceTypeId ?? existing.default_service_type_id,
        ...(connChanged ? { last_test_status: null, last_tested_at: null, last_error_code: null } : {}),
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    id = existing.id;
  } else {
    const serviceTypeId = input.defaultServiceTypeId ?? 2;
    const inserted = await ctx.trx
      .insertInto('ludy_crm.shipping_carrier_config')
      .values({
        org_id: ctx.orgId,
        carrier: input.carrier,
        channel_connection_id: connId,
        shop_id: input.shopId,
        enabled: input.enabled,
        from_name: input.fromName ?? null,
        from_phone: input.fromPhone ?? null,
        from_address: input.fromAddress ?? null,
        from_province: input.fromProvince ?? null,
        from_district: input.fromDistrict ?? null,
        from_province_id: input.fromProvinceId ?? null,
        from_district_id: input.fromDistrictId ?? null,
        from_ward_code: input.fromWardCode ?? null,
        default_service_type_id: serviceTypeId,
        last_test_status: null,
        last_tested_at: null,
        last_error_code: null,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    id = inserted.id;
  }
  ctx.audit({ carrier: input.carrier, enabled: input.enabled, channel_connection_id: connId });
  return { id, carrier: input.carrier, enabled: input.enabled };
}

// Owner-only (with fresh MFA) configuration of the org's GHN shipping carrier connection and pickup defaults (legacy wrapper).
export const shippingGhnConfigSet = defineCommand({
  name: 'crm.shipping.ghn_config_set',
  input: zGhnConfigSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<{ id: string; enabled: boolean }> => {
    const res = await upsertCarrierConfig(ctx, { ...input, carrier: 'ghn' });
    return { id: res.id, enabled: res.enabled };
  },
});

// Owner-only (with fresh MFA) configuration for any supported shipping carrier (GHN, GHTK, Viettel Post).
export const shippingCarrierConfigSet = defineCommand({
  name: 'crm.shipping.carrier_config_set',
  input: zShippingCarrierConfigSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<{ id: string; carrier: ShippingCarrierId; enabled: boolean }> => {
    return upsertCarrierConfig(ctx, input);
  },
});

export const shippingGhnConfigDisable = defineCommand({
  name: 'crm.shipping.ghn_config_disable',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx): Promise<{ disabled: boolean }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tắt được cấu hình vận chuyển');
    const res = await ctx.trx
      .updateTable('ludy_crm.shipping_carrier_config')
      .set({ enabled: false, updated_by: ctx.actor.userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('carrier', '=', 'ghn')
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ carrier: 'ghn', disabled: Boolean(res) });
    return { disabled: Boolean(res) };
  },
});

export const shippingCarrierConfigDisable = defineCommand({
  name: 'crm.shipping.carrier_config_disable',
  input: zShippingCarrierDisable,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input): Promise<{ carrier: ShippingCarrierId; disabled: boolean }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tắt được cấu hình vận chuyển');
    const res = await ctx.trx
      .updateTable('ludy_crm.shipping_carrier_config')
      .set({ enabled: false, updated_by: ctx.actor.userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('carrier', '=', input.carrier)
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ carrier: input.carrier, disabled: Boolean(res) });
    return { carrier: input.carrier, disabled: Boolean(res) };
  },
});

// Requests a worker-executed carrier API connection test (credentials stay strictly in worker vault, never API).
export const shippingCarrierTestRequest = defineCommand({
  name: 'crm.shipping.carrier_test_request',
  input: zShippingCarrierTestRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  handler: async (ctx, input): Promise<{ carrier: ShippingCarrierId; queued: true }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới kiểm tra kết nối vận chuyển được');
    const cfg = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config as c')
      .innerJoin('ludy_kernel.channel_connection as cc', (join) =>
        join.onRef('cc.org_id', '=', 'c.org_id').onRef('cc.id', '=', 'c.channel_connection_id'),
      )
      .select(['c.channel_connection_id', 'cc.status as conn_status'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.carrier', '=', input.carrier)
      .executeTakeFirst();
    if (!cfg || cfg.conn_status !== 'active') {
      throw new DomainError(
        'SHIPPING_CARRIER_NOT_CONFIGURED',
        409,
        `Chưa cấu hình kết nối ${shippingCarrierLabel(input.carrier)} cho tổ chức này`,
      );
    }
    await ctx.emit(SHIPPING_CARRIER_TEST_REQUESTED_EVENT, {
      carrier: input.carrier,
      channelConnectionId: cfg.channel_connection_id,
    });
    ctx.audit({ carrier: input.carrier, channel_connection_id: cfg.channel_connection_id, phase: 'test_request' });
    return { carrier: input.carrier, queued: true };
  },
});

export interface ShippingCarrierTestPayload {
  carrier: ShippingCarrierId;
  channelConnectionId: string;
  shopId: string;
  // updated_at of the config row being tested; carrier_test_record drops the result when the config has moved on (#12424).
  configVersion: string;
}

export const shippingCarrierTestRead = defineQuery({
  name: 'crm.shipping.carrier_test_read',
  input: z.strictObject({ carrier: zShippingCarrier }),
  access: 'system',
  handler: async (ctx, input): Promise<ShippingCarrierTestPayload | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config as c')
      .innerJoin('ludy_kernel.channel_connection as cc', (join) =>
        join.onRef('cc.org_id', '=', 'c.org_id').onRef('cc.id', '=', 'c.channel_connection_id'),
      )
      .select(['c.carrier', 'c.channel_connection_id', 'c.shop_id', 'c.updated_at', 'cc.status as conn_status', 'cc.provider as conn_provider'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.carrier', '=', input.carrier)
      .executeTakeFirst();
    if (!row || row.conn_status !== 'active' || row.conn_provider !== shippingCarrierProvider(input.carrier)) return null;
    return {
      carrier: row.carrier as ShippingCarrierId,
      channelConnectionId: row.channel_connection_id,
      shopId: row.shop_id,
      configVersion: row.updated_at.toISOString(),
    };
  },
});

export const shippingCarrierTestRecord = defineCommand({
  name: 'crm.shipping.carrier_test_record',
  input: z.strictObject({
    carrier: zShippingCarrier,
    configVersion: z.iso.datetime({ offset: true }),
    status: zShippingCarrierTestStatus,
    errorCode: z.string().max(64).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ updated: boolean }> => {
    const updated = await ctx.trx
      .updateTable('ludy_crm.shipping_carrier_config')
      .set({
        last_test_status: input.status,
        last_tested_at: ctx.now,
        last_error_code: input.errorCode ?? null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('carrier', '=', input.carrier)
      // The version travels as a millisecond ISO string, so compare at that precision.
      .where(sql<boolean>`date_trunc('milliseconds', updated_at) = ${input.configVersion}::timestamptz`)
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ carrier: input.carrier, status: input.status, error_code: input.errorCode ?? null, updated: Boolean(updated) });
    return { updated: Boolean(updated) };
  },
});

export const shippingGhnConfigGet = defineQuery({
  name: 'crm.shipping.ghn_config',
  input: z.strictObject({}),
  access: ['owner', 'admin'],
  handler: async (ctx): Promise<GhnConfigView> => {
    const cfg = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config')
      .select([
        'enabled',
        'carrier',
        'channel_connection_id',
        'shop_id',
        'from_name',
        'from_phone',
        'from_address',
        'from_district_id',
        'from_ward_code',
        'default_service_type_id',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('carrier', '=', 'ghn')
      .executeTakeFirst();
    if (!cfg) {
      return {
        configured: false,
        enabled: false,
        carrier: 'ghn',
        channelConnectionId: null,
        shopId: null,
        fromName: null,
        fromPhone: null,
        fromAddress: null,
        fromDistrictId: null,
        fromWardCode: null,
        defaultServiceTypeId: 2,
        updatedAt: null,
      };
    }
    return {
      configured: true,
      enabled: cfg.enabled,
      carrier: cfg.carrier,
      channelConnectionId: cfg.channel_connection_id,
      shopId: cfg.shop_id,
      fromName: cfg.from_name,
      fromPhone: cfg.from_phone,
      fromAddress: cfg.from_address,
      fromDistrictId: cfg.from_district_id,
      fromWardCode: cfg.from_ward_code,
      defaultServiceTypeId: cfg.default_service_type_id,
      updatedAt: cfg.updated_at.toISOString(),
    };
  },
});

// Lists all supported shipping carriers (ghn, ghtk, viettel_post) with their independent config and last test status.
export const shippingCarrierConfigsList = defineQuery({
  name: 'crm.shipping.carrier_configs',
  input: z.strictObject({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx): Promise<ShippingCarrierConfigView[]> => {
    const isManager = ctx.actor.type === 'user' && (ctx.role === 'owner' || ctx.role === 'admin');
    const rows = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config')
      .select([
        'enabled',
        'carrier',
        'channel_connection_id',
        'shop_id',
        'from_name',
        'from_phone',
        'from_address',
        'from_province',
        'from_district',
        'from_province_id',
        'from_district_id',
        'from_ward_code',
        'default_service_type_id',
        'last_test_status',
        'last_tested_at',
        'last_error_code',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .execute();
    const byCarrier = new Map(rows.map((r) => [r.carrier, r]));
    return SHIPPING_CARRIER_IDS.map((carrier): ShippingCarrierConfigView => {
      const cfg = byCarrier.get(carrier);
      if (!cfg) {
        return {
          configured: false,
          enabled: false,
          carrier,
          channelConnectionId: null,
          shopId: null,
          fromName: null,
          fromPhone: null,
          fromAddress: null,
          fromProvince: null,
          fromDistrict: null,
          fromProvinceId: null,
          fromDistrictId: null,
          fromWardCode: null,
          defaultServiceTypeId: 2,
          lastTestStatus: null,
          lastTestedAt: null,
          lastErrorCode: null,
          updatedAt: null,
        };
      }
      return {
        configured: true,
        enabled: cfg.enabled,
        carrier,
        channelConnectionId: isManager ? cfg.channel_connection_id : null,
        shopId: isManager ? cfg.shop_id : null,
        fromName: isManager ? cfg.from_name : null,
        fromPhone: isManager ? cfg.from_phone : null,
        fromAddress: isManager ? cfg.from_address : null,
        fromProvince: cfg.from_province,
        fromDistrict: cfg.from_district,
        fromProvinceId: cfg.from_province_id,
        fromDistrictId: cfg.from_district_id,
        fromWardCode: cfg.from_ward_code,
        defaultServiceTypeId: cfg.default_service_type_id,
        lastTestStatus: (cfg.last_test_status as ShippingCarrierTestStatus | null) ?? null,
        lastTestedAt: isoOrNull(cfg.last_tested_at),
        lastErrorCode: cfg.last_error_code,
        updatedAt: cfg.updated_at.toISOString(),
      };
    });
  },
});

export const orderShipmentsList = defineQuery({
  name: 'crm.order.shipments',
  input: z.strictObject({ orderId: zId }),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input): Promise<OrderShipmentView[]> => {
    const rows = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment')
      .select([
        'id',
        'order_id',
        'carrier',
        'status',
        'status_at',
        'status_history',
        'quoted_fee_vnd',
        'actual_fee_vnd',
        'cod_amount_vnd',
        'cod_collected_vnd',
        'weight_grams',
        'service_type_id',
        'recipient_name',
        'recipient_phone',
        'recipient_address',
        'to_district_id',
        'to_ward_code',
        'to_province',
        'to_district',
        'to_province_id',
        'tracking_code',
        'carrier_order_id',
        'expected_delivery_at',
        'error_code',
        'created_at',
        'quoted_at',
        'settled_at',
        'pii_redacted_at',
        'last_polled_at',
        'cancel_requested_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', input.orderId.toLowerCase())
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      orderId: r.order_id,
      carrier: r.carrier,
      status: r.status as SalesOrderShipmentStatus,
      statusAt: isoOrNull(r.status_at),
      statusHistory: parseStatusHistory(r.status_history),
      quotedFeeVnd: formatMoney2(money(r.quoted_fee_vnd)),
      actualFeeVnd: r.actual_fee_vnd === null ? null : formatMoney2(money(r.actual_fee_vnd)),
      codAmountVnd: formatMoney2(money(r.cod_amount_vnd)),
      codCollectedVnd: r.cod_collected_vnd === null ? null : formatMoney2(money(r.cod_collected_vnd)),
      weightGrams: r.weight_grams,
      serviceTypeId: r.service_type_id,
      recipientName: r.recipient_name,
      recipientPhone: r.recipient_phone,
      recipientAddress: r.recipient_address,
      toDistrictId: r.to_district_id,
      toWardCode: r.to_ward_code,
      toProvince: r.to_province,
      toDistrict: r.to_district,
      toProvinceId: r.to_province_id,
      trackingCode: r.tracking_code,
      carrierOrderId: r.carrier_order_id,
      expectedDeliveryAt: isoOrNull(r.expected_delivery_at),
      errorCode: r.error_code,
      createdAt: r.created_at.toISOString(),
      quotedAt: isoOrNull(r.quoted_at),
      settledAt: isoOrNull(r.settled_at),
      piiRedactedAt: isoOrNull(r.pii_redacted_at),
      lastPolledAt: isoOrNull(r.last_polled_at),
      cancelRequestedAt: isoOrNull(r.cancel_requested_at),
    }));
  },
});

// Read-only MCP query for Dy (#6823, #8195, #8178, #12305): returns shipment status, quoted/actual fee decimal strings,
// quote timestamp, tracking code, enabled carriers, deterministic carrier recommendation, and proven ZNS notice consent flag.
// Never returns tokens or full recipient PII.
export const mcpOrderShipmentsList = defineQuery({
  name: 'crm.mcp.order_shipments',
  input: z.strictObject({ orderId: zId }),
  access: ['owner', 'admin', 'member', 'viewer'],
  mcp: { scope: 'ludy.read' },
  handler: async (
    ctx,
    input,
  ): Promise<{
    shipments: McpOrderShipment[];
    znsNoticeConsent: ZnsNoticeConsent;
    enabledCarriers: ShippingCarrierId[];
    recommendation: OrderShipmentRecommendationView;
  }> => {
    const orderId = input.orderId.toLowerCase();
    const rows = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment')
      .select([
        'id',
        'order_id',
        'carrier',
        'status',
        'status_at',
        'quoted_fee_vnd',
        'actual_fee_vnd',
        'cod_amount_vnd',
        'cod_collected_vnd',
        'weight_grams',
        'tracking_code',
        'expected_delivery_at',
        'error_code',
        'created_at',
        'quoted_at',
        'settled_at',
        'pii_redacted_at',
        'recipient_phone',
        'recipient_address',
        'to_province',
        'to_province_id',
        'to_district',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', orderId)
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute();
    const enabledCfgRows = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config')
      .select('carrier')
      .where('org_id', '=', ctx.orgId)
      .where('enabled', '=', true)
      .execute();
    const enabledCarriers = enabledCfgRows
      .map((r) => r.carrier as ShippingCarrierId)
      .sort((a, b) => carrierOrderRank(a) - carrierOrderRank(b));
    const orderPartyRows = await sql<{ id: string; phone: string | null; erased_at: Date | string | null }>`
        SELECT p.id, p.phone, p.erased_at
        FROM ludy_crm.sales_order o
        INNER JOIN ludy_kernel.party p0 ON p0.org_id = o.org_id AND p0.id = o.party_id
        INNER JOIN ludy_kernel.party p ON p.org_id = p0.org_id AND p.id = COALESCE(p0.duplicate_of, p0.id)
        WHERE o.org_id = ${ctx.orgId}::uuid AND o.id = ${orderId}::uuid
        LIMIT 1`.execute(ctx.trx);
    const party = orderPartyRows.rows[0];
    const consents = party ? await resolvePartyZnsConsents(ctx, [party]) : new Map();
    const consent = party ? consents.get(party.id) : undefined;
    const mapped = rows.map((r) => ({
      id: r.id,
      orderId: r.order_id,
      carrier: r.carrier,
      status: r.status as SalesOrderShipmentStatus,
      statusAt: isoOrNull(r.status_at),
      quotedFeeVnd: formatMoney2(money(r.quoted_fee_vnd)),
      actualFeeVnd: r.actual_fee_vnd === null ? null : formatMoney2(money(r.actual_fee_vnd)),
      codAmountVnd: formatMoney2(money(r.cod_amount_vnd)),
      codCollectedVnd: r.cod_collected_vnd === null ? null : formatMoney2(money(r.cod_collected_vnd)),
      weightGrams: r.weight_grams,
      trackingCode: r.tracking_code,
      expectedDeliveryAt: isoOrNull(r.expected_delivery_at),
      errorCode: r.error_code,
      createdAt: r.created_at.toISOString(),
      quotedAt: isoOrNull(r.quoted_at),
      settledAt: isoOrNull(r.settled_at),
    }));
    const recommendation = buildOrderShipmentRecommendation(
      rows.map((r) => ({
        id: r.id,
        carrier: r.carrier,
        status: r.status as SalesOrderShipmentStatus,
        quotedFeeVnd: formatMoney2(money(r.quoted_fee_vnd)),
        expectedDeliveryAt: isoOrNull(r.expected_delivery_at),
        quotedAt: isoOrNull(r.quoted_at),
        createdAt: r.created_at.toISOString(),
        piiRedactedAt: isoOrNull(r.pii_redacted_at),
        errorCode: r.error_code,
        weightGrams: r.weight_grams,
        codAmountVnd: formatMoney2(money(r.cod_amount_vnd)),
        recipientPhone: r.recipient_phone,
        recipientAddress: r.recipient_address,
        toProvince: r.to_province,
        toProvinceId: r.to_province_id,
        toDistrict: r.to_district,
      })),
      { enabledCarriers },
    );
    return {
      shipments: mapped,
      znsNoticeConsent: {
        proven: consent?.proven ?? false,
        validPhone: consent?.validPhone ?? false,
        phoneLast3: consent?.phoneLast3 ?? null,
      },
      enabledCarriers,
      recommendation,
    };
  },
});

async function insertShipmentQuoteRow(
  ctx: CommandContext,
  input: OrderShipmentQuoteRequestInput,
): Promise<{ shipmentId: string; orderId: string; carrier: ShippingCarrierId }> {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu tính phí vận chuyển được');
  const carrier: ShippingCarrierId = input.carrier ?? 'ghn';
  const orderId = input.orderId.toLowerCase();
  const order = await ctx.trx
    .selectFrom('ludy_crm.sales_order')
    .select(['id', 'status', 'currency'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', orderId)
    .executeTakeFirst();
  if (!order) throw new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
  if (order.status !== 'confirmed') throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Chỉ tính phí vận chuyển cho đơn hàng đã xác nhận');
  if ((order.currency ?? 'VND').trim().toUpperCase() !== 'VND') {
    throw new DomainError('SHIPPING_CURRENCY_UNSUPPORTED', 422, `${shippingCarrierLabel(carrier)} chỉ hỗ trợ đơn hàng bằng VND`);
  }
  const cfg = await ctx.trx
    .selectFrom('ludy_crm.shipping_carrier_config')
    .select(['channel_connection_id', 'enabled', 'default_service_type_id'])
    .where('org_id', '=', ctx.orgId)
    .where('carrier', '=', carrier)
    .executeTakeFirst();
  if (!cfg || !cfg.enabled) {
    throw new DomainError(
      carrier === 'ghn' ? 'SHIPPING_GHN_NOT_ENABLED' : 'SHIPPING_CARRIER_NOT_ENABLED',
      409,
      `Chưa bật kết nối ${shippingCarrierLabel(carrier)} cho tổ chức này`,
    );
  }
  const live = await ctx.trx
    .selectFrom('ludy_crm.sales_order_shipment')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('order_id', '=', orderId)
    .where(LIVE_SHIPMENT_PREDICATE)
    .executeTakeFirst();
  if (live) {
    throw new DomainError('SHIPMENT_ALREADY_LIVE', 409, 'Đơn hàng này đã có một vận đơn đang xử lý');
  }
  const codStr = formatMoney2(money(input.codAmountVnd ?? '0'));
  if (input.toProvince && input.toProvinceId !== undefined && input.toProvinceId !== null) {
    const resolvedId = resolveViettelPostProvinceId(null, input.toProvince);
    if (resolvedId !== input.toProvinceId) {
      throw new DomainError('VALIDATION', 422, 'Tên tỉnh/thành không khớp với mã tỉnh/thành Viettel Post');
    }
  }
  const serviceTypeId = input.serviceTypeId ?? cfg.default_service_type_id;
  let toDistrictId = 0;
  let toWardCode = '0';
  if (carrier === 'ghn') {
    if (!input.toDistrictId || !input.toWardCode) {
      throw new DomainError('VALIDATION', 422, 'GHN yêu cầu mã quận/huyện và mã phường/xã người nhận');
    }
    toDistrictId = input.toDistrictId;
    toWardCode = input.toWardCode;
  }
  const inserted = await ctx.trx
    .insertInto('ludy_crm.sales_order_shipment')
    .values({
      org_id: ctx.orgId,
      order_id: orderId,
      channel_connection_id: cfg.channel_connection_id,
      carrier,
      status: 'quoting',
      quoted_fee_vnd: '0.00',
      actual_fee_vnd: null,
      cod_amount_vnd: codStr,
      weight_grams: input.weightGrams,
      service_type_id: serviceTypeId,
      recipient_name: input.recipientName,
      recipient_phone: input.recipientPhone,
      recipient_address: input.recipientAddress,
      // to_district_id / to_ward_code store GHN numeric/string location codes; GHTK uses to_province+to_district strings,
      // and Viettel Post uses province-level pricing (to_province/to_province_id) plus to_district in RECEIVER_ADDRESS.
      to_district_id: toDistrictId,
      to_ward_code: toWardCode,
      to_province: input.toProvince ?? null,
      to_district: input.toDistrict ?? null,
      to_province_id: input.toProvinceId ?? null,
      tracking_code: null,
      carrier_order_id: null,
      expected_delivery_at: null,
      error_code: null,
      proposal_id: null,
      quoted_at: null,
      queued_at: null,
      claimed_at: null,
      pii_redacted_at: null,
      created_by: ctx.actor.userId,
      created_at: ctx.now,
      settled_at: null,
      status_at: null,
      cod_collected_vnd: null,
      last_polled_at: null,
      next_poll_after: null,
      cancel_requested_at: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { shipmentId: inserted.id, orderId, carrier };
}

// Requests a live carrier fee quote via the worker (never calls HTTP inside a command or DB transaction).
export const orderShipmentQuoteRequest = defineCommand({
  name: 'crm.order.shipment_quote_request',
  input: zOrderShipmentQuoteRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<{ shipmentId: string; status: 'quoting' }> => {
    const { shipmentId, orderId, carrier } = await insertShipmentQuoteRow(ctx, input);
    await ctx.emit(ORDER_SHIPMENT_QUOTE_REQUESTED_EVENT, { shipmentId, orderId, carrier });
    ctx.audit({ order_id: orderId, shipment_id: shipmentId, carrier, phase: 'quote' });
    return { shipmentId, status: 'quoting' };
  },
});

// Requests parallel live quotes across all enabled carriers (or requested subset) for side-by-side comparison (#12305).
export const orderShipmentCompareRequest = defineCommand({
  name: 'crm.order.shipment_compare_request',
  input: zOrderShipmentCompareRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<OrderShipmentCompareResult> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới so sánh phí vận chuyển được');
    const orderId = input.orderId.toLowerCase();
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'status', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', orderId)
      .executeTakeFirst();
    if (!order) throw new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
    if (order.status !== 'confirmed') throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Chỉ tính phí vận chuyển cho đơn hàng đã xác nhận');
    if ((order.currency ?? 'VND').trim().toUpperCase() !== 'VND') {
      throw new DomainError('SHIPPING_CURRENCY_UNSUPPORTED', 422, 'Đơn vị vận chuyển nội địa chỉ hỗ trợ đơn hàng bằng VND');
    }
    const live = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', orderId)
      .where(LIVE_SHIPMENT_PREDICATE)
      .executeTakeFirst();
    if (live) {
      throw new DomainError('SHIPMENT_ALREADY_LIVE', 409, 'Đơn hàng này đã có một vận đơn đang xử lý');
    }

    const enabledConfigs = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config')
      .select([
        'carrier',
        'channel_connection_id',
        'default_service_type_id',
        'from_province',
        'from_district',
        'from_province_id',
        'from_district_id',
        'from_ward_code',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('enabled', '=', true)
      .execute();

    const requestedSet = input.carriers ? new Set(input.carriers) : null;
    const candidates = enabledConfigs
      .filter((cfg) => !requestedSet || requestedSet.has(cfg.carrier))
      .sort((a, b) => carrierOrderRank(a.carrier) - carrierOrderRank(b.carrier));

    if (candidates.length === 0) {
      throw new DomainError('SHIPPING_NO_CARRIER_ENABLED', 409, 'Chưa bật đơn vị vận chuyển nào cho tổ chức này');
    }

    const codStr = formatMoney2(money(input.codAmountVnd ?? '0'));
    if (input.toProvince && input.toProvinceId !== undefined && input.toProvinceId !== null) {
      const resolvedId = resolveViettelPostProvinceId(null, input.toProvince);
      if (resolvedId !== input.toProvinceId) {
        throw new DomainError('VALIDATION', 422, 'Tên tỉnh/thành không khớp với mã tỉnh/thành Viettel Post');
      }
    }
    const quotes: OrderShipmentCompareResult['quotes'] = [];
    const skipped: OrderShipmentCompareResult['skipped'] = [];

    for (const cfg of candidates) {
      let toDistrictId = 0;
      let toWardCode = '0';
      if (cfg.carrier === 'ghn') {
        if (!input.toDistrictId || !input.toWardCode) {
          skipped.push({ carrier: 'ghn', reason: 'MISSING_GHN_ADDRESS' });
          continue;
        }
        toDistrictId = input.toDistrictId;
        toWardCode = input.toWardCode;
      } else if (cfg.carrier === 'ghtk') {
        if (!input.toProvince || !input.toDistrict) {
          skipped.push({ carrier: 'ghtk', reason: 'MISSING_GHTK_ADDRESS' });
          continue;
        }
        if (!cfg.from_province || !cfg.from_district) {
          skipped.push({ carrier: 'ghtk', reason: 'MISSING_GHTK_PICKUP' });
          continue;
        }
      } else if (cfg.carrier === 'viettel_post') {
        if ((!input.toProvinceId && !input.toProvince) || !input.toDistrict) {
          skipped.push({ carrier: 'viettel_post', reason: 'MISSING_VTP_ADDRESS' });
          continue;
        }
        if (!cfg.from_province_id && !cfg.from_province) {
          skipped.push({ carrier: 'viettel_post', reason: 'MISSING_VTP_PICKUP' });
          continue;
        }
      }

      const inserted = await ctx.trx
        .insertInto('ludy_crm.sales_order_shipment')
        .values({
          org_id: ctx.orgId,
          order_id: orderId,
          channel_connection_id: cfg.channel_connection_id,
          carrier: cfg.carrier,
          status: 'quoting',
          quoted_fee_vnd: '0.00',
          actual_fee_vnd: null,
          cod_amount_vnd: codStr,
          weight_grams: input.weightGrams,
          service_type_id: input.serviceTypeId ?? cfg.default_service_type_id,
          recipient_name: input.recipientName,
          recipient_phone: input.recipientPhone,
          recipient_address: input.recipientAddress,
          // GHN numeric district IDs are not portable to GHTK or Viettel Post; store 0 for non-GHN rows
          // (Viettel Post quotes at province level using to_province/to_province_id and includes to_district in RECEIVER_ADDRESS).
          to_district_id: toDistrictId,
          to_ward_code: toWardCode,
          to_province: input.toProvince ?? null,
          to_district: input.toDistrict ?? null,
          to_province_id: input.toProvinceId ?? null,
          tracking_code: null,
          carrier_order_id: null,
          expected_delivery_at: null,
          error_code: null,
          proposal_id: null,
          quoted_at: null,
          queued_at: null,
          claimed_at: null,
          pii_redacted_at: null,
          created_by: ctx.actor.userId,
          created_at: ctx.now,
          settled_at: null,
          status_at: null,
          cod_collected_vnd: null,
          last_polled_at: null,
          next_poll_after: null,
          cancel_requested_at: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      await ctx.emit(ORDER_SHIPMENT_QUOTE_REQUESTED_EVENT, {
        shipmentId: inserted.id,
        orderId,
        carrier: cfg.carrier,
      });
      quotes.push({ carrier: cfg.carrier, shipmentId: inserted.id, status: 'quoting' });
    }

    ctx.audit({
      order_id: orderId,
      carriers: quotes.map((q) => q.carrier),
      skipped_carriers: skipped.map((s) => s.carrier),
      phase: 'compare_quote',
    });
    return { quotes, skipped };
  },
});

// Proposal-free MCP write twin (#8195, S3; widened for multi-carrier in #12305): lets Dy insert a `status = 'quoting'` row
// inside the sealed `mcp_engage_write` context (no outbox emit, no carrier create). The worker relay sweeps pending
// 'quoting' rows onto crm-order-shipment-quote, and Dy reads server-owned fees via crm.mcp.order_shipments before proposing
// crm.order.shipment_create_approved.
export const mcpOrderShipmentQuote = defineCommand({
  name: 'crm.mcp.order_shipment_quote',
  input: zOrderShipmentQuoteRequest,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  mcp: { scope: 'ludy.engage.write' },
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<{ shipmentId: string; status: 'quoting' }> => {
    const { shipmentId, orderId, carrier } = await insertShipmentQuoteRow(ctx, input);
    ctx.audit({ order_id: orderId, shipment_id: shipmentId, carrier, phase: 'quote_mcp' });
    return { shipmentId, status: 'quoting' };
  },
});

// Queues a carrier shipment creation from a confirmed sales order (#6823, #8195, #12305):
// - Requires a fresh (<= 30 min) server-quoted shipment row of the same org and order; carrier & fee are strictly server-owned.
// - Refuses any optional input field that differs from the quoted row (SHIPMENT_QUOTE_MISMATCH) and never overwrites quoted fields.
// - Enforces at most one live shipment per order (SHIPMENT_ALREADY_LIVE + sales_order_shipment_one_live_uq).
// - COD accounting posting is NOT done here (accountant, #61).
export const orderShipmentCreate = defineCommand({
  name: 'crm.order.shipment_create',
  input: zOrderShipmentCreate,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<{ shipmentId: string; status: 'queued'; quotedFeeVnd: string }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tạo vận đơn được');
    const orderId = input.orderId.toLowerCase();
    const shipmentId = input.shipmentId.toLowerCase();
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
    if (order.status !== 'confirmed') throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Chỉ tạo vận đơn cho đơn hàng đã xác nhận');

    const live = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', orderId)
      .where(LIVE_SHIPMENT_PREDICATE)
      .executeTakeFirst();
    if (live) {
      throw new DomainError('SHIPMENT_ALREADY_LIVE', 409, 'Đơn hàng này đã có một vận đơn đang xử lý');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment')
      .select([
        'id',
        'order_id',
        'carrier',
        'channel_connection_id',
        'status',
        'quoted_fee_vnd',
        'cod_amount_vnd',
        'weight_grams',
        'service_type_id',
        'recipient_name',
        'recipient_phone',
        'recipient_address',
        'to_district_id',
        'to_ward_code',
        'to_province',
        'to_district',
        'to_province_id',
        'created_at',
        'quoted_at',
        'pii_redacted_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', shipmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || existing.order_id !== orderId) {
      throw new DomainError('SHIPMENT_NOT_FOUND', 404, 'Không tìm thấy báo phí vận đơn của đơn hàng này');
    }

    const carrierLabel = shippingCarrierLabel(existing.carrier);
    const cfg = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config as cfg')
      .innerJoin('ludy_kernel.channel_connection as cc', (join) =>
        join.onRef('cc.org_id', '=', 'cfg.org_id').onRef('cc.id', '=', 'cfg.channel_connection_id'),
      )
      .select(['cfg.channel_connection_id', 'cfg.enabled', 'cfg.updated_at', 'cc.status as conn_status', 'cc.provider as conn_provider', 'cc.updated_at as conn_updated_at'])
      .where('cfg.org_id', '=', ctx.orgId)
      .where('cfg.carrier', '=', existing.carrier)
      .executeTakeFirst();
    if (!cfg || !cfg.enabled || cfg.conn_status !== 'active' || cfg.conn_provider !== shippingCarrierProvider(existing.carrier)) {
      throw new DomainError(
        existing.carrier === 'ghn' ? 'SHIPPING_GHN_NOT_ENABLED' : 'SHIPPING_CARRIER_NOT_ENABLED',
        409,
        `Chưa bật kết nối ${carrierLabel} cho tổ chức này`,
      );
    }

    if (existing.status !== 'quoted') {
      throw new DomainError('SHIPMENT_NOT_QUOTED', 409, 'Vận đơn này không ở trạng thái đã báo phí');
    }
    if (
      existing.pii_redacted_at !== null ||
      existing.quoted_at === null ||
      existing.recipient_name === null ||
      existing.recipient_phone === null ||
      existing.recipient_address === null
    ) {
      throw new DomainError('SHIPMENT_QUOTE_EXPIRED', 409, `Báo phí ${carrierLabel} đã hết hạn; hãy tính lại phí vận chuyển`);
    }
    const quoteAgeMs = ctx.now.getTime() - new Date(existing.quoted_at).getTime();
    if (quoteAgeMs > SHIPMENT_QUOTE_MAX_AGE_MINUTES * 60_000 || quoteAgeMs < -60_000) {
      throw new DomainError('SHIPMENT_QUOTE_EXPIRED', 409, `Báo phí ${carrierLabel} đã hết hạn quá 30 phút; hãy tính lại phí vận chuyển`);
    }
    if (
      existing.channel_connection_id !== cfg.channel_connection_id ||
      new Date(cfg.updated_at).getTime() > new Date(existing.created_at).getTime() ||
      new Date(cfg.conn_updated_at).getTime() > new Date(existing.created_at).getTime()
    ) {
      throw new DomainError('SHIPMENT_QUOTE_MISMATCH', 409, `Cấu hình ${carrierLabel} đã thay đổi sau khi báo phí; hãy tính lại phí vận chuyển`);
    }
    const isGhn = existing.carrier === 'ghn';
    const isGhtk = existing.carrier === 'ghtk';
    const isVtp = existing.carrier === 'viettel_post';
    const mismatched =
      (input.weightGrams !== undefined && input.weightGrams !== existing.weight_grams) ||
      (input.serviceTypeId !== undefined && input.serviceTypeId !== existing.service_type_id) ||
      (input.codAmountVnd !== undefined && !money(input.codAmountVnd).equals(money(existing.cod_amount_vnd))) ||
      (input.recipientName !== undefined && input.recipientName !== existing.recipient_name) ||
      (input.recipientPhone !== undefined && input.recipientPhone !== existing.recipient_phone) ||
      (input.recipientAddress !== undefined && input.recipientAddress !== existing.recipient_address) ||
      (isGhn && input.toDistrictId !== undefined && input.toDistrictId !== existing.to_district_id) ||
      (isGhn && input.toWardCode !== undefined && input.toWardCode !== existing.to_ward_code) ||
      ((isGhtk || isVtp) && input.toProvince !== undefined && input.toProvince !== existing.to_province) ||
      ((isGhtk || isVtp) && input.toDistrict !== undefined && input.toDistrict !== existing.to_district) ||
      (isVtp && input.toProvinceId !== undefined && input.toProvinceId !== existing.to_province_id);
    if (mismatched) {
      throw new DomainError('SHIPMENT_QUOTE_MISMATCH', 409, `Thông tin vận đơn khác với báo phí ${carrierLabel}; hãy tính lại phí vận chuyển`);
    }

    const quotedFeeStr = formatMoney2(money(existing.quoted_fee_vnd));
    try {
      await ctx.trx
        .updateTable('ludy_crm.sales_order_shipment')
        .set({
          status: 'queued',
          queued_at: ctx.now,
          claimed_at: null,
          error_code: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      const pgErr = pgErrorCode(error);
      if (pgErr.code === '23505' && pgErr.constraint === 'sales_order_shipment_one_live_uq') {
        throw new DomainError('SHIPMENT_ALREADY_LIVE', 409, 'Đơn hàng này đã có một vận đơn đang xử lý');
      }
      throw error;
    }

    await ctx.emit(ORDER_SHIPMENT_QUEUED_EVENT, { shipmentId: existing.id, orderId, carrier: existing.carrier });
    ctx.audit({ order_id: orderId, shipment_id: existing.id, carrier: existing.carrier, quoted_fee_vnd: quotedFeeStr });
    return { shipmentId: existing.id, status: 'queued', quotedFeeVnd: quotedFeeStr };
  },
});

// Cancels an unshipped quote/queued shipment locally, or queues a live carrier cancel request for created/picking shipments (#12305).
export const orderShipmentCancel = defineCommand({
  name: 'crm.order.shipment_cancel',
  input: zOrderShipmentCancel,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<OrderShipmentCancelResult> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới hủy vận đơn được');
    const orderId = input.orderId.toLowerCase();
    const shipmentId = input.shipmentId.toLowerCase();
    const row = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment')
      .select([
        'id',
        'order_id',
        'carrier',
        'status',
        'status_history',
        'tracking_code',
        'claimed_at',
        'cancel_requested_at',
        'channel_connection_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', shipmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.order_id !== orderId) {
      throw new DomainError('SHIPMENT_NOT_FOUND', 404, 'Không tìm thấy vận đơn của đơn hàng này');
    }

    // Local cancellation for un-dispatched rows (quoting, quoted, or unclaimed queued).
    if (row.status === 'quoting' || row.status === 'quoted' || (row.status === 'queued' && row.claimed_at === null)) {
      const history = parseStatusHistory(row.status_history);
      history.push({ status: 'cancelled', at: ctx.now.toISOString() });
      await ctx.trx
        .updateTable('ludy_crm.sales_order_shipment')
        .set({
          status: 'cancelled',
          status_at: ctx.now,
          status_history: JSON.stringify(history.slice(-SHIPMENT_HISTORY_MAX)),
          settled_at: ctx.now,
          cancel_requested_at: ctx.now,
          recipient_name: null,
          recipient_phone: null,
          recipient_address: null,
          to_province: null,
          to_district: null,
          to_province_id: null,
          pii_redacted_at: ctx.now,
          error_code: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      ctx.audit({ order_id: orderId, shipment_id: row.id, carrier: row.carrier, mode: 'local_cancel' });
      return { shipmentId: row.id, status: 'cancelled' };
    }

    // Live carrier cancellation for created or picking shipments with a tracking code.
    if ((row.status === 'created' || row.status === 'picking') && row.tracking_code) {
      const cfg = await ctx.trx
        .selectFrom('ludy_crm.shipping_carrier_config')
        .select(['channel_connection_id', 'enabled'])
        .where('org_id', '=', ctx.orgId)
        .where('carrier', '=', row.carrier)
        .executeTakeFirst();
      if (!cfg || !cfg.enabled || cfg.channel_connection_id !== row.channel_connection_id) {
        throw new DomainError(
          'SHIPPING_CARRIER_NOT_ENABLED',
          409,
          `Kết nối ${shippingCarrierLabel(row.carrier)} không còn hoạt động để hủy vận đơn`,
        );
      }
      const cancelStale =
        row.cancel_requested_at !== null &&
        ctx.now.getTime() - new Date(row.cancel_requested_at).getTime() >= SHIPMENT_STALE_TIMEOUT_MINUTES * 60_000;
      if (row.cancel_requested_at === null || cancelStale) {
        await ctx.trx
          .updateTable('ludy_crm.sales_order_shipment')
          .set({ cancel_requested_at: ctx.now, error_code: null })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .execute();
        await ctx.emit(ORDER_SHIPMENT_CANCEL_REQUESTED_EVENT, {
          shipmentId: row.id,
          orderId,
          carrier: row.carrier,
        });
      }
      ctx.audit({ order_id: orderId, shipment_id: row.id, carrier: row.carrier, mode: 'carrier_cancel_requested' });
      return { shipmentId: row.id, status: 'cancel_requested' };
    }

    throw new DomainError('SHIPMENT_NOT_CANCELLABLE', 409, 'Không thể hủy vận đơn ở trạng thái hiện tại');
  },
});

export const orderShipmentCancelSettle = defineCommand({
  name: 'crm.order.shipment_cancel_settle',
  input: z.strictObject({
    shipmentId: zId,
    outcome: z.enum(['cancelled', 'failed']),
    errorCode: z.string().max(64).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    const shipmentId = input.shipmentId.toLowerCase();
    const row = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment as s')
      .innerJoin('ludy_crm.sales_order as o', (join) => join.onRef('o.org_id', '=', 's.org_id').onRef('o.id', '=', 's.order_id'))
      .select(['s.id', 's.carrier', 's.status', 's.status_history', 's.cancel_requested_at', 'o.party_id'])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', shipmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.cancel_requested_at === null) return { settled: false };
    if (row.status !== 'created' && row.status !== 'picking') return { settled: false };

    if (input.outcome === 'cancelled') {
      const history = parseStatusHistory(row.status_history);
      history.push({ status: 'cancelled', at: ctx.now.toISOString() });
      await ctx.trx
        .updateTable('ludy_crm.sales_order_shipment')
        .set({
          status: 'cancelled',
          status_at: ctx.now,
          status_history: JSON.stringify(history.slice(-SHIPMENT_HISTORY_MAX)),
          settled_at: ctx.now,
          error_code: null,
          recipient_name: null,
          recipient_phone: null,
          recipient_address: null,
          to_province: null,
          to_district: null,
          to_province_id: null,
          pii_redacted_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      await ctx.activity('kernel.party', row.party_id, 'shipment.cancelled', `Đã hủy vận đơn ${shippingCarrierLabel(row.carrier)}`);
      ctx.audit({ shipment_id: row.id, carrier: row.carrier, outcome: 'cancelled' });
      return { settled: true };
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({
        cancel_requested_at: null,
        error_code: input.errorCode ?? 'CARRIER_CANCEL_FAILED',
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    ctx.audit({ shipment_id: row.id, carrier: row.carrier, outcome: 'failed', error_code: input.errorCode ?? null });
    return { settled: true };
  },
});

export interface OrderShipmentWorkerPayload {
  shipmentId: string;
  orderId: string;
  orderNumber: string;
  orderTotalVnd: string;
  carrier: ShippingCarrierId;
  channelConnectionId: string;
  shopId: string;
  fromName: string | null;
  fromPhone: string | null;
  fromAddress: string | null;
  fromProvince: string | null;
  fromDistrict: string | null;
  fromProvinceId: number | null;
  fromDistrictId: number | null;
  fromWardCode: string | null;
  recipientName: string;
  recipientPhone: string;
  recipientAddress: string;
  toDistrictId: number;
  toWardCode: string;
  toProvince: string | null;
  toDistrict: string | null;
  toProvinceId: number | null;
  trackingCode: string | null;
  carrierOrderId: string | null;
  weightGrams: number;
  serviceTypeId: number;
  codAmountVnd: string;
  items: Array<{ name: string; quantity: number; weight: number }>;
}

// System-only worker read: re-checks cfg.enabled, active channel_connection, confirmed order, and expected shipment status.
export const orderShipmentSendRead = defineQuery({
  name: 'crm.order.shipment_send_read',
  input: z.strictObject({ shipmentId: zId, expectedStatus: z.enum(['quoting', 'queued', 'cancel']) }),
  access: 'system',
  handler: async (ctx, input): Promise<OrderShipmentWorkerPayload | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment as s')
      .innerJoin('ludy_crm.sales_order as o', (join) => join.onRef('o.org_id', '=', 's.org_id').onRef('o.id', '=', 's.order_id'))
      .innerJoin('ludy_crm.shipping_carrier_config as cfg', (join) => join.onRef('cfg.org_id', '=', 's.org_id').onRef('cfg.carrier', '=', 's.carrier'))
      .innerJoin('ludy_kernel.channel_connection as cc', (join) => join.onRef('cc.org_id', '=', 's.org_id').onRef('cc.id', '=', 's.channel_connection_id'))
      .select([
        's.id',
        's.order_id',
        's.carrier',
        's.channel_connection_id',
        's.status',
        's.claimed_at',
        's.cancel_requested_at',
        's.cod_amount_vnd',
        's.weight_grams',
        's.service_type_id',
        's.recipient_name',
        's.recipient_phone',
        's.recipient_address',
        's.to_district_id',
        's.to_ward_code',
        's.to_province',
        's.to_district',
        's.to_province_id',
        's.tracking_code',
        's.carrier_order_id',
        'o.number as order_number',
        'o.status as order_status',
        'o.total as order_total',
        'cfg.enabled as cfg_enabled',
        'cfg.channel_connection_id as cfg_channel_connection_id',
        'cfg.shop_id',
        'cfg.from_name',
        'cfg.from_phone',
        'cfg.from_address',
        'cc.provider as conn_provider',
        'cfg.from_province',
        'cfg.from_district',
        'cfg.from_province_id',
        'cfg.from_district_id',
        'cfg.from_ward_code',
        'cc.status as conn_status',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.shipmentId.toLowerCase())
      .executeTakeFirst();
    if (!row) return null;
    if (
      !row.cfg_enabled ||
      row.conn_status !== 'active' ||
      row.conn_provider !== shippingCarrierProvider(row.carrier) ||
      (input.expectedStatus !== 'cancel' && row.order_status !== 'confirmed') ||
      row.channel_connection_id !== row.cfg_channel_connection_id
    ) {
      return null;
    }

    if (input.expectedStatus === 'cancel') {
      if ((row.status !== 'created' && row.status !== 'picking') || row.cancel_requested_at === null || !row.tracking_code) {
        return null;
      }
      return {
        shipmentId: row.id,
        orderId: row.order_id,
        orderNumber: row.order_number,
        orderTotalVnd: formatMoney2(money(row.order_total)),
        carrier: row.carrier,
        channelConnectionId: row.channel_connection_id,
        shopId: row.shop_id,
        fromName: row.from_name,
        fromPhone: row.from_phone,
        fromAddress: row.from_address,
        fromProvince: row.from_province,
        fromDistrict: row.from_district,
        fromProvinceId: row.from_province_id,
        fromDistrictId: row.from_district_id,
        fromWardCode: row.from_ward_code,
        recipientName: row.recipient_name ?? '',
        recipientPhone: row.recipient_phone ?? '',
        recipientAddress: row.recipient_address ?? '',
        toDistrictId: row.to_district_id,
        toWardCode: row.to_ward_code,
        toProvince: row.to_province,
        toDistrict: row.to_district,
        toProvinceId: row.to_province_id,
        trackingCode: row.tracking_code,
        carrierOrderId: row.carrier_order_id,
        weightGrams: row.weight_grams,
        serviceTypeId: row.service_type_id,
        codAmountVnd: formatMoney2(money(row.cod_amount_vnd)),
        items: [],
      };
    }

    if (
      row.status !== input.expectedStatus ||
      row.claimed_at !== null ||
      row.recipient_name === null ||
      row.recipient_phone === null ||
      row.recipient_address === null
    ) {
      return null;
    }
    const lines = await ctx.trx
      .selectFrom('ludy_crm.sales_order_line')
      .select(['description', 'quantity'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', row.order_id)
      .where('kind', '=', 'item')
      .orderBy('line_no')
      .limit(50)
      .execute();
    const totalUnits = lines.reduce((sum, l) => sum + Math.max(1, Math.round(Number(l.quantity) || 1)), 0);
    const perUnitWeight = Math.max(1, Math.floor(row.weight_grams / Math.max(1, totalUnits)));
    const items =
      lines.length > 0
        ? lines.map((l) => ({
            name: l.description.slice(0, 120),
            quantity: Math.max(1, Math.round(Number(l.quantity) || 1)),
            weight: perUnitWeight,
          }))
        : [{ name: row.order_number, quantity: 1, weight: row.weight_grams }];
    return {
      shipmentId: row.id,
      orderId: row.order_id,
      orderNumber: row.order_number,
      orderTotalVnd: formatMoney2(money(row.order_total)),
      carrier: row.carrier,
      channelConnectionId: row.channel_connection_id,
      shopId: row.shop_id,
      fromName: row.from_name,
      fromPhone: row.from_phone,
      fromAddress: row.from_address,
      fromProvince: row.from_province,
      fromDistrict: row.from_district,
      fromProvinceId: row.from_province_id,
      fromDistrictId: row.from_district_id,
      fromWardCode: row.from_ward_code,
      recipientName: row.recipient_name,
      recipientPhone: row.recipient_phone,
      recipientAddress: row.recipient_address,
      toDistrictId: row.to_district_id,
      toWardCode: row.to_ward_code,
      toProvince: row.to_province,
      toDistrict: row.to_district,
      toProvinceId: row.to_province_id,
      trackingCode: row.tracking_code,
      carrierOrderId: row.carrier_order_id,
      weightGrams: row.weight_grams,
      serviceTypeId: row.service_type_id,
      codAmountVnd: formatMoney2(money(row.cod_amount_vnd)),
      items,
    };
  },
});

// Checks that the carrier config and its backing channel connection (including token rotations) have not moved past quote creation (#12424, #12622).
const CARRIER_CONFIG_CURRENT_SQL = sql<boolean>`EXISTS (
  SELECT 1 FROM ludy_crm.shipping_carrier_config cfg
  INNER JOIN ludy_kernel.channel_connection cc
    ON cc.org_id = cfg.org_id AND cc.id = cfg.channel_connection_id
  WHERE cfg.org_id = sales_order_shipment.org_id
    AND cfg.carrier = sales_order_shipment.carrier
    AND cfg.channel_connection_id = sales_order_shipment.channel_connection_id
    AND cfg.enabled
    AND cc.status = 'active'
    AND cc.provider = 'shipping_' || sales_order_shipment.carrier
    AND cfg.updated_at <= sales_order_shipment.created_at
    AND cc.updated_at <= sales_order_shipment.created_at
)`;

// Atomically stamps claimed_at right before the worker starts the outbound carrier HTTP call (#8428, twin of crm.booking.zns_send_claim).
// Prevents duplicate outbound carrier requests and anchors stale-'queued' settlement strictly to outbound dispatch time.
// A 'queued' claim also re-checks that the carrier config and channel connection are still the ones the approved fee was quoted
// with (#12424, #12622, same rule as crm.order.shipment_create). If changed, the same transaction refuses and settles the shipment
// as failed (with recipient PII redacted) so a worker crash between steps can never leave it stuck in 'queued'.
const orderShipmentClaim = defineCommand({
  name: 'crm.order.shipment_claim',
  input: z.strictObject({
    shipmentId: zId,
    expectedStatus: z.enum(['quoting', 'queued']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ claimed: boolean; configChanged?: true; settled?: true }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    const shipmentId = input.shipmentId.toLowerCase();
    let query = ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({ claimed_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', shipmentId)
      .where('status', '=', input.expectedStatus)
      .where('claimed_at', 'is', null);
    if (input.expectedStatus === 'queued') {
      query = query.where(CARRIER_CONFIG_CURRENT_SQL);
    }
    const updated = await query.returning('id').executeTakeFirst();
    let configChanged = false;
    if (!updated && input.expectedStatus === 'queued') {
      // Refuse and settle in the same transaction (#12622): a worker crash cannot leave the shipment queued.
      const failed = await ctx.trx
        .updateTable('ludy_crm.sales_order_shipment')
        .set({
          status: 'failed',
          error_code: 'CARRIER_CONFIG_CHANGED',
          expected_delivery_at: null,
          settled_at: ctx.now,
          recipient_name: null,
          recipient_phone: null,
          recipient_address: null,
          to_province: null,
          to_district: null,
          to_province_id: null,
          pii_redacted_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', shipmentId)
        .where('status', '=', 'queued')
        .where('claimed_at', 'is', null)
        .where(sql<boolean>`NOT ${CARRIER_CONFIG_CURRENT_SQL}`)
        .returning('id')
        .executeTakeFirst();
      configChanged = Boolean(failed);
    }
    ctx.audit({ shipment_id: shipmentId, expected_status: input.expectedStatus, claimed: Boolean(updated), config_changed: configChanged });
    return configChanged ? { claimed: false, configChanged: true, settled: true } : { claimed: Boolean(updated) };
  },
});

export const orderShipmentQuoteSettle = defineCommand({
  name: 'crm.order.shipment_quote_settle',
  input: z.strictObject({
    shipmentId: zId,
    status: z.enum(['quoted', 'failed']),
    quotedFeeVnd: z.string().regex(/^\d+(?:\.\d{1,2})?$/).nullable().optional(),
    expectedDeliveryAt: z.iso.datetime({ offset: true }).nullable().optional(),
    errorCode: z.string().max(64).nullable().optional(),
    // When true (pre-claim skip/config/credential failures), never overwrite a row already claimed for outbound HTTP.
    onlyUnclaimed: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    const isFailed = input.status === 'failed';
    if (!isFailed && !input.quotedFeeVnd) {
      throw new DomainError('VALIDATION', 422, 'Thiếu phí vận chuyển khi xác nhận báo phí');
    }
    let query = ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({
        status: input.status,
        ...(input.quotedFeeVnd ? { quoted_fee_vnd: formatMoney2(money(input.quotedFeeVnd)) } : {}),
        expected_delivery_at: input.expectedDeliveryAt ? new Date(input.expectedDeliveryAt) : null,
        error_code: input.errorCode ?? null,
        quoted_at: isFailed ? null : ctx.now,
        claimed_at: null,
        settled_at: isFailed ? ctx.now : null,
        ...(isFailed ? { recipient_name: null, recipient_phone: null, recipient_address: null, to_province: null, to_district: null, to_province_id: null, pii_redacted_at: ctx.now } : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.shipmentId.toLowerCase())
      .where('status', '=', 'quoting');
    if (input.onlyUnclaimed) {
      query = query.where('claimed_at', 'is', null);
    }
    const updated = await query.returning('id').executeTakeFirst();
    ctx.audit({ shipment_id: input.shipmentId.toLowerCase(), status: input.status, settled: Boolean(updated) });
    return { settled: Boolean(updated) };
  },
});

export const orderShipmentSettle = defineCommand({
  name: 'crm.order.shipment_settle',
  input: z.strictObject({
    shipmentId: zId,
    status: z.enum(['created', 'failed', 'unknown']),
    trackingCode: z.string().max(120).nullable().optional(),
    carrierOrderId: z.string().max(120).nullable().optional(),
    actualFeeVnd: z.string().regex(/^\d+(?:\.\d{1,2})?$/).nullable().optional(),
    expectedDeliveryAt: z.iso.datetime({ offset: true }).nullable().optional(),
    errorCode: z.string().max(64).nullable().optional(),
    // When true (pre-claim skip/config/credential failures), never overwrite a row already claimed for outbound HTTP.
    onlyUnclaimed: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    const isFailed = input.status === 'failed';
    let query = ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({
        status: input.status,
        tracking_code: input.trackingCode ?? null,
        carrier_order_id: input.carrierOrderId ?? null,
        actual_fee_vnd: input.actualFeeVnd ? formatMoney2(money(input.actualFeeVnd)) : null,
        expected_delivery_at: input.expectedDeliveryAt ? new Date(input.expectedDeliveryAt) : null,
        error_code: input.errorCode ?? null,
        settled_at: ctx.now,
        ...(isFailed ? { recipient_name: null, recipient_phone: null, recipient_address: null, to_province: null, to_district: null, to_province_id: null, pii_redacted_at: ctx.now } : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.shipmentId.toLowerCase())
      .where('status', '=', 'queued');
    if (input.onlyUnclaimed) {
      query = query.where('claimed_at', 'is', null);
    }
    const updated = await query.returning('id').executeTakeFirst();
    ctx.audit({ shipment_id: input.shipmentId.toLowerCase(), status: input.status, settled: Boolean(updated) });
    return { settled: Boolean(updated) };
  },
});

// Stale-settlement sweep twin of crm.booking.zns_stale_settle (#8428):
// - Claimed 'queued' shipments older than SHIPMENT_STALE_TIMEOUT_MINUTES settle as 'unknown' ('STALE_QUEUED') because
//   the carrier may have already created the order; unclaimed 'queued' rows waiting through a worker outage are left
//   untouched so they deliver cleanly once the worker recovers.
// - 'quoting' shipments older than SHIPMENT_STALE_TIMEOUT_MINUTES settle as 'failed' ('STALE_QUOTING') with immediate
//   recipient PII redaction (quoteFee is read-only and quotes expire after 30 minutes anyway).
// Bounded to SHIPMENT_STALE_BATCH rows per org per pass; writes an audit row only when rows are settled.
const orderShipmentStaleSettle = defineCommand({
  name: 'crm.order.shipment_stale_settle',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ settled: number; settledQueued: number; settledQuoting: number; settledCancel: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    const cutoff = new Date(ctx.now.getTime() - SHIPMENT_STALE_TIMEOUT_MINUTES * 60_000);
    const queuedBatch = ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'queued')
      .where('claimed_at', 'is not', null)
      .where('claimed_at', '<', cutoff)
      .orderBy('claimed_at')
      .orderBy('id')
      .limit(SHIPMENT_STALE_BATCH);
    const queuedRows = await ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({ status: 'unknown', error_code: 'STALE_QUEUED', settled_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'queued')
      .where('claimed_at', 'is not', null)
      .where('id', 'in', queuedBatch)
      .returning('id')
      .execute();

    const remainingAfterQueued = Math.max(0, SHIPMENT_STALE_BATCH - queuedRows.length);
    const quotingRows =
      remainingAfterQueued > 0
        ? await ctx.trx
            .updateTable('ludy_crm.sales_order_shipment')
            .set({
              status: 'failed',
              error_code: 'STALE_QUOTING',
              claimed_at: null,
              settled_at: ctx.now,
              recipient_name: null,
              recipient_phone: null,
              recipient_address: null,
              to_province: null,
              to_district: null,
              to_province_id: null,
              pii_redacted_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('status', '=', 'quoting')
            .where('created_at', '<', cutoff)
            .where(sql<boolean>`COALESCE(claimed_at, created_at) < ${cutoff}::timestamptz`)
            .where(
              'id',
              'in',
              ctx.trx
                .selectFrom('ludy_crm.sales_order_shipment')
                .select('id')
                .where('org_id', '=', ctx.orgId)
                .where('status', '=', 'quoting')
                .where('created_at', '<', cutoff)
                .where(sql<boolean>`COALESCE(claimed_at, created_at) < ${cutoff}::timestamptz`)
                .orderBy('created_at')
                .orderBy('id')
                .limit(remainingAfterQueued),
            )
            .returning('id')
            .execute()
        : [];

    const remainingAfterQuoting = Math.max(0, remainingAfterQueued - quotingRows.length);
    const cancelRows =
      remainingAfterQuoting > 0
        ? await ctx.trx
            .updateTable('ludy_crm.sales_order_shipment')
            .set({ cancel_requested_at: null, error_code: 'STALE_CANCEL' })
            .where('org_id', '=', ctx.orgId)
            .where('status', 'in', ['created', 'picking'])
            .where('cancel_requested_at', 'is not', null)
            .where('cancel_requested_at', '<', cutoff)
            .where(
              'id',
              'in',
              ctx.trx
                .selectFrom('ludy_crm.sales_order_shipment')
                .select('id')
                .where('org_id', '=', ctx.orgId)
                .where('status', 'in', ['created', 'picking'])
                .where('cancel_requested_at', 'is not', null)
                .where('cancel_requested_at', '<', cutoff)
                .orderBy('cancel_requested_at')
                .orderBy('id')
                .limit(remainingAfterQuoting),
            )
            .returning('id')
            .execute()
        : [];

    const settled = queuedRows.length + quotingRows.length + cancelRows.length;
    if (settled > 0) {
      ctx.audit({
        settled,
        settledQueued: queuedRows.length,
        settledQuoting: quotingRows.length,
        settledCancel: cancelRows.length,
        shipmentIds: [...queuedRows, ...quotingRows, ...cancelRows].slice(0, 50).map((r) => r.id),
      });
    }
    return { settled, settledQueued: queuedRows.length, settledQuoting: quotingRows.length, settledCancel: cancelRows.length };
  },
});

// S6 PDPL keeping duty (#8195): redacts recipient_name, recipient_phone, and recipient_address on failed, cancelled,
// or abandoned quoted shipments while keeping created/shipped fulfillment records intact. Runs even when CRM is off.
export const orderShipmentPiiRedact = defineCommand({
  name: 'crm.order.shipment_pii_redact',
  runsWhenOff: 'redacts recipient personal data on failed, cancelled, or abandoned quoted shipments while the app is off',
  input: z.strictObject({
    quoteRetentionHours: z.number().int().min(1).max(168).optional(),
  }),
  risk: 'R3',
  sideEffect: 'irreversible',
  access: 'system',
  handler: async (ctx, input): Promise<{ redacted: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    const retentionHours = input.quoteRetentionHours ?? SHIPMENT_QUOTE_RETENTION_HOURS;
    const quoteCutoff = new Date(ctx.now.getTime() - retentionHours * 3_600_000);
    const stuckQuoting = await ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({
        status: 'failed',
        error_code: 'QUOTE_EXPIRED',
        settled_at: ctx.now,
        recipient_name: null,
        recipient_phone: null,
        recipient_address: null,
        to_province: null,
        to_district: null,
        to_province_id: null,
        pii_redacted_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('pii_redacted_at', 'is', null)
      .where('status', '=', 'quoting')
      .where('created_at', '<', quoteCutoff)
      .returning('id')
      .execute();
    const rows = await ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({
        recipient_name: null,
        recipient_phone: null,
        recipient_address: null,
        to_province: null,
        to_district: null,
        to_province_id: null,
        pii_redacted_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('pii_redacted_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['failed', 'cancelled']),
          eb.and([eb('status', '=', 'quoted'), sql<boolean>`COALESCE(quoted_at, created_at) < ${quoteCutoff}`]),
        ]),
      )
      .returning('id')
      .execute();
    const redacted = stuckQuoting.length + rows.length;
    ctx.audit({ redacted });
    return { redacted };
  },
});

export interface OrderShipmentTrackTarget {
  shipmentId: string;
  orderId: string;
  carrier: ShippingCarrierId;
  channelConnectionId: string;
  shopId: string;
  trackingCode: string;
  status: SalesOrderShipmentStatus;
}

// System-only bounded read for the multi-carrier tracking cron worker (#8176, #12305): returns active non-final shipments due for polling.
export const shippingAiGate = defineQuery({
  name: 'crm.shipping.ai_gate',
  input: z.strictObject({}),
  access: ['owner', 'admin', 'member'],
  handler: async (ctx): Promise<{ aiBlocked: boolean }> => {
    const { rows } = await sql<{ blocked: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
        )
        OR NOT coalesce((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
      ) AS blocked`.execute(ctx.trx);
    return { aiBlocked: rows[0]?.blocked === true };
  },
});

export const orderShipmentsDueTrack = defineQuery({
  name: 'crm.order.shipments_due_track',
  input: z.strictObject({
    limit: z.number().int().min(1).max(50).optional(),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<OrderShipmentTrackTarget[]> => {
    const limit = input.limit ?? 25;
    const now = new Date();
    // Round-robin fairly across enabled carriers before applying the per-pass limit so a backlog or 429 rate-limit on
    // one carrier cannot starve healthy carriers out of the batch (#12305).
    const { rows } = await sql<{
      id: string;
      order_id: string;
      carrier: ShippingCarrierId;
      channel_connection_id: string;
      tracking_code: string;
      status: string;
      shop_id: string;
    }>`
      WITH due AS (
        SELECT
          s.id,
          s.order_id,
          s.carrier,
          s.channel_connection_id,
          s.tracking_code,
          s.status,
          cfg.shop_id,
          s.last_polled_at,
          s.created_at,
          row_number() OVER (
            PARTITION BY s.carrier
            ORDER BY s.last_polled_at ASC NULLS FIRST, s.created_at ASC, s.id ASC
          ) AS carrier_rank
        FROM ludy_crm.sales_order_shipment s
        INNER JOIN ludy_crm.sales_order o
          ON o.org_id = s.org_id AND o.id = s.order_id
        INNER JOIN ludy_crm.shipping_carrier_config cfg
          ON cfg.org_id = s.org_id AND cfg.carrier = s.carrier
        INNER JOIN ludy_kernel.channel_connection cc
          ON cc.org_id = s.org_id AND cc.id = s.channel_connection_id
        WHERE s.org_id = ${ctx.orgId}::uuid
          AND s.carrier = ANY(${[...SHIPPING_CARRIER_IDS]}::text[])
          AND s.status = ANY(${[...SHIPMENT_POLLABLE_STATUSES]}::text[])
          AND s.tracking_code IS NOT NULL
          AND (s.next_poll_after IS NULL OR s.next_poll_after <= ${now}::timestamptz)
          AND o.status = 'confirmed'
          AND cfg.enabled = true
          AND cc.status = 'active'
          AND s.channel_connection_id = cfg.channel_connection_id
      )
      SELECT id, order_id, carrier, channel_connection_id, tracking_code, status, shop_id
      FROM due
      ORDER BY carrier_rank ASC, last_polled_at ASC NULLS FIRST, created_at ASC, id ASC
      LIMIT ${limit}
    `.execute(ctx.trx);
    return rows
      .filter((r) => typeof r.tracking_code === 'string' && r.tracking_code.length > 0)
      .map((r) => ({
        shipmentId: r.id,
        orderId: r.order_id,
        carrier: r.carrier,
        channelConnectionId: r.channel_connection_id,
        shopId: r.shop_id,
        trackingCode: r.tracking_code,
        status: r.status as SalesOrderShipmentStatus,
      }));
  },
});

// System-only write for recording a carrier tracking poll result (#8176, #12305): updates status, status_at, timestamped
// status_history, actual_fee_vnd and cod_collected_vnd (NUMERIC), and 429 backoff. Never moves stock or posts COD accounting.
export const orderShipmentTrackRecord = defineCommand({
  name: 'crm.order.shipment_track_record',
  input: z.strictObject({
    shipmentId: zId,
    outcome: z.enum(['ok', 'rate_limited', 'unmapped', 'failed']),
    status: zShipmentTrackingStatus.optional(),
    statusAt: z.iso.datetime({ offset: true }).nullable().optional(),
    actualFeeVnd: z.string().regex(/^\d+(?:\.\d{1,2})?$/).nullable().optional(),
    codCollectedVnd: z.string().regex(/^\d+(?:\.\d{1,2})?$/).nullable().optional(),
    retryAfterSeconds: z.number().int().min(1).max(TRACK_BACKOFF_MAX_SECONDS).nullable().optional(),
    errorCode: z.string().max(64).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ updated: boolean; changed: boolean }> => {
    const shipmentId = input.shipmentId.toLowerCase();
    const row = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment as s')
      .innerJoin('ludy_crm.sales_order as o', (join) => join.onRef('o.org_id', '=', 's.org_id').onRef('o.id', '=', 's.order_id'))
      .select([
        's.id',
        's.order_id',
        's.carrier',
        's.tracking_code',
        's.status',
        's.status_at',
        's.status_history',
        's.actual_fee_vnd',
        's.cod_collected_vnd',
        's.poll_backoff_count',
        'o.party_id',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', shipmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || !POLLABLE_STATUS_SET.has(row.status)) {
      return { updated: false, changed: false };
    }

    const prefix = row.carrier === 'ghn' ? 'GHN' : row.carrier === 'ghtk' ? 'GHTK' : 'VTP';

    if (input.outcome === 'ok' && input.status) {
      const changed = row.status !== input.status;
      const atIso = input.statusAt ? new Date(input.statusAt).toISOString() : ctx.now.toISOString();
      const history = parseStatusHistory(row.status_history);
      if (changed) {
        history.push({ status: input.status, at: atIso });
        if (history.length > SHIPMENT_HISTORY_MAX) {
          history.splice(0, history.length - SHIPMENT_HISTORY_MAX);
        }
      }
      const nextStatusAt = changed ? new Date(atIso) : (row.status_at ?? new Date(atIso));
      const isCancelled = input.status === 'cancelled';
      await ctx.trx
        .updateTable('ludy_crm.sales_order_shipment')
        .set({
          status: input.status,
          status_at: nextStatusAt,
          status_history: JSON.stringify(history),
          actual_fee_vnd: input.actualFeeVnd ? formatMoney2(money(input.actualFeeVnd)) : row.actual_fee_vnd,
          cod_collected_vnd: input.codCollectedVnd ? formatMoney2(money(input.codCollectedVnd)) : row.cod_collected_vnd,
          last_polled_at: ctx.now,
          next_poll_after: null,
          poll_backoff_count: 0,
          error_code: null,
          ...(isCancelled ? { recipient_name: null, recipient_phone: null, recipient_address: null, to_province: null, to_district: null, to_province_id: null, pii_redacted_at: ctx.now } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      if (changed) {
        await ctx.activity('kernel.party', row.party_id, 'shipment.status_changed', `Cập nhật trạng thái vận đơn ${shippingCarrierLabel(row.carrier)}`);
        // Emit internal zero-egress trigger for automatic Zalo ZNS order notices (#8178): shipped (with tracking) or delivered.
        if ((input.status === 'picking' || input.status === 'in_transit' || input.status === 'delivering') && row.tracking_code) {
          await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId: row.order_id, noticeType: 'order_shipped', shipmentId: row.id });
        } else if (input.status === 'delivered') {
          await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId: row.order_id, noticeType: 'order_delivered', shipmentId: row.id });
        }
      }
      ctx.audit({ shipment_id: row.id, carrier: row.carrier, outcome: input.outcome, status: input.status, changed });
      return { updated: true, changed };
    }

    if (input.outcome === 'rate_limited') {
      const nextCount = Math.min(row.poll_backoff_count + 1, 8);
      const delaySeconds = input.retryAfterSeconds
        ? Math.min(Math.max(input.retryAfterSeconds, 60), TRACK_BACKOFF_MAX_SECONDS)
        : Math.min(TRACK_BACKOFF_BASE_SECONDS * 2 ** (nextCount - 1), TRACK_BACKOFF_MAX_SECONDS);
      await ctx.trx
        .updateTable('ludy_crm.sales_order_shipment')
        .set({
          last_polled_at: ctx.now,
          next_poll_after: new Date(ctx.now.getTime() + delaySeconds * 1000),
          poll_backoff_count: nextCount,
          error_code: input.errorCode ?? `${prefix}_RATE_LIMITED`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      ctx.audit({ shipment_id: row.id, carrier: row.carrier, outcome: input.outcome, backoff_count: nextCount, delay_seconds: delaySeconds });
      return { updated: true, changed: false };
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({
        last_polled_at: ctx.now,
        next_poll_after: new Date(ctx.now.getTime() + TRACK_RETRY_DEFAULT_SECONDS * 1000),
        error_code: input.errorCode ?? (input.outcome === 'unmapped' ? `${prefix}_STATUS_UNMAPPED` : `${prefix}_TRACK_FAILED`),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    ctx.audit({ shipment_id: row.id, carrier: row.carrier, outcome: input.outcome, error_code: input.errorCode ?? null });
    return { updated: true, changed: false };
  },
});

export const shippingCommands = [
  shippingGhnConfigSet,
  shippingGhnConfigDisable,
  shippingCarrierConfigSet,
  shippingCarrierConfigDisable,
  shippingCarrierTestRequest,
  shippingCarrierTestRecord,
  orderShipmentQuoteRequest,
  orderShipmentCompareRequest,
  mcpOrderShipmentQuote,
  orderShipmentClaim,
  orderShipmentQuoteSettle,
  orderShipmentCreate,
  orderShipmentCancel,
  orderShipmentCancelSettle,
  orderShipmentSettle,
  orderShipmentStaleSettle,
  orderShipmentPiiRedact,
  orderShipmentTrackRecord,
];

export const shippingQueries = [
  shippingGhnConfigGet,
  shippingCarrierConfigsList,
  shippingCarrierTestRead,
  shippingAiGate,
  orderShipmentsList,
  mcpOrderShipmentsList,
  orderShipmentSendRead,
  orderShipmentsDueTrack,
];
