// SPDX-License-Identifier: AGPL-3.0-only
// GHN (Giao Hang Nhanh) shipping from a confirmed sales order (#6823, owner decision 2026-12-06):
// - Shop's own GHN API token is sealed in ludy_kernel.credential via kernel.channel.connect (provider = 'shipping_ghn').
// - Owner configures GHN ShopId and pickup defaults with fresh MFA (crm.shipping.ghn_config_set); owner or admin may disable it.
// - AI off: a person requests a GHN fee quote (crm.order.shipment_quote_request) and creates the shipment (crm.order.shipment_create)
//   from the confirmed order screen.
// - AI on: Dy proposes crm.order.shipment_create_approved with the quoted fee shown on the Inbox approval card; a person approves
//   before GHN is called. Dy reads tracking codes via crm.mcp.order_shipments (no tokens, no recipient PII) to draft the customer message.
// - COD accounting posting is NOT done by this module (accountant, #61).
// - Every money value uses @ludy/l10n-vn `money()` (decimal.js) and PostgreSQL NUMERIC.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SHIPMENT_POLLABLE_STATUSES,
  zGhnConfigSet,
  zId,
  zOrderShipmentCreate,
  zOrderShipmentQuoteRequest,
  zShipmentStatusHistoryEntry,
  zShipmentTrackingStatus,
  type GhnConfigView,
  type McpOrderShipment,
  type OrderShipmentQuoteRequestInput,
  type OrderShipmentView,
  type SalesOrderShipmentStatus,
  type ShipmentStatusHistoryEntry,
  type ZnsNoticeConsent,
} from '@ludy/kernel-contract';
import { resolvePartyZnsConsents } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type CommandContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { ORDER_ZNS_AUTO_TRIGGER_EVENT } from './order-zns.ts';

export const ORDER_SHIPMENT_QUOTE_REQUESTED_EVENT = 'crm.order.shipment_quote_requested';
export const ORDER_SHIPMENT_QUEUED_EVENT = 'crm.order.shipment_queued';
export const SHIPMENT_QUOTE_MAX_AGE_MINUTES = 30;
export const SHIPMENT_QUOTE_RETENTION_HOURS = 24;
// How long a GHN shipment may stay 'quoting' or claimed 'queued' before the stale sweep settles it (#8428, twin of ZNS_QUEUED_TIMEOUT_MINUTES).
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

const POLLABLE_STATUS_SET = new Set<string>(SHIPMENT_POLLABLE_STATUSES);
const SHIPMENT_HISTORY_MAX = 100;
const TRACK_BACKOFF_BASE_SECONDS = 1800;
const TRACK_BACKOFF_MAX_SECONDS = 86_400;
const TRACK_RETRY_DEFAULT_SECONDS = 7_200;

// Owner-only (with fresh MFA) configuration of the org's GHN shipping carrier connection and pickup defaults.
export const shippingGhnConfigSet = defineCommand({
  name: 'crm.shipping.ghn_config_set',
  input: zGhnConfigSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<{ id: string; enabled: boolean }> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để cấu hình đơn vị vận chuyển GHN');
    }
    const userId = ctx.actor.userId;
    const connId = input.channelConnectionId.toLowerCase();
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', connId)
      .executeTakeFirst();
    if (!conn || conn.provider !== 'shipping_ghn' || conn.status !== 'active') {
      throw new DomainError('SHIPPING_GHN_CHANNEL_INACTIVE', 422, 'Cần một kết nối GHN đang hoạt động của tổ chức');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('carrier', '=', 'ghn')
      .executeTakeFirst();
    const serviceTypeId = input.defaultServiceTypeId ?? 2;
    let id: string;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.shipping_carrier_config')
        .set({
          channel_connection_id: connId,
          shop_id: input.shopId,
          enabled: input.enabled,
          from_name: input.fromName ?? null,
          from_phone: input.fromPhone ?? null,
          from_address: input.fromAddress ?? null,
          from_district_id: input.fromDistrictId ?? null,
          from_ward_code: input.fromWardCode ?? null,
          default_service_type_id: serviceTypeId,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      id = existing.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.shipping_carrier_config')
        .values({
          org_id: ctx.orgId,
          carrier: 'ghn',
          channel_connection_id: connId,
          shop_id: input.shopId,
          enabled: input.enabled,
          from_name: input.fromName ?? null,
          from_phone: input.fromPhone ?? null,
          from_address: input.fromAddress ?? null,
          from_district_id: input.fromDistrictId ?? null,
          from_ward_code: input.fromWardCode ?? null,
          default_service_type_id: serviceTypeId,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      id = inserted.id;
    }
    ctx.audit({ carrier: 'ghn', enabled: input.enabled, channel_connection_id: connId });
    return { id, enabled: input.enabled };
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
        'tracking_code',
        'carrier_order_id',
        'expected_delivery_at',
        'error_code',
        'created_at',
        'quoted_at',
        'settled_at',
        'pii_redacted_at',
        'last_polled_at',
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
      trackingCode: r.tracking_code,
      carrierOrderId: r.carrier_order_id,
      expectedDeliveryAt: isoOrNull(r.expected_delivery_at),
      errorCode: r.error_code,
      createdAt: r.created_at.toISOString(),
      quotedAt: isoOrNull(r.quoted_at),
      settledAt: isoOrNull(r.settled_at),
      piiRedactedAt: isoOrNull(r.pii_redacted_at),
      lastPolledAt: isoOrNull(r.last_polled_at),
    }));
  },
});

// Read-only MCP query for Dy (#6823, #8195, #8178): returns shipment status, quoted/actual fee decimal strings, quote timestamp,
// tracking code, and the order customer's proven ZNS notice consent flag (at most last 3 phone digits). Never returns tokens or full recipient PII.
export const mcpOrderShipmentsList = defineQuery({
  name: 'crm.mcp.order_shipments',
  input: z.strictObject({ orderId: zId }),
  access: ['owner', 'admin', 'member', 'viewer'],
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<{ shipments: McpOrderShipment[]; znsNoticeConsent: ZnsNoticeConsent }> => {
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
      ])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', orderId)
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute();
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
    return {
      shipments: rows.map((r) => ({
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
      })),
      znsNoticeConsent: {
        proven: consent?.proven ?? false,
        validPhone: consent?.validPhone ?? false,
        phoneLast3: consent?.phoneLast3 ?? null,
      },
    };
  },
});

async function insertShipmentQuoteRow(ctx: CommandContext, input: OrderShipmentQuoteRequestInput): Promise<{ shipmentId: string; orderId: string }> {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu tính phí vận chuyển được');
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
    throw new DomainError('SHIPPING_CURRENCY_UNSUPPORTED', 422, 'GHN chỉ hỗ trợ đơn hàng bằng VND');
  }
  const cfg = await ctx.trx
    .selectFrom('ludy_crm.shipping_carrier_config')
    .select(['channel_connection_id', 'enabled', 'default_service_type_id'])
    .where('org_id', '=', ctx.orgId)
    .where('carrier', '=', 'ghn')
    .executeTakeFirst();
  if (!cfg || !cfg.enabled) throw new DomainError('SHIPPING_GHN_NOT_ENABLED', 409, 'Chưa bật kết nối GHN cho tổ chức này');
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
  const serviceTypeId = input.serviceTypeId ?? cfg.default_service_type_id;
  const inserted = await ctx.trx
    .insertInto('ludy_crm.sales_order_shipment')
    .values({
      org_id: ctx.orgId,
      order_id: orderId,
      channel_connection_id: cfg.channel_connection_id,
      carrier: 'ghn',
      status: 'quoting',
      quoted_fee_vnd: '0.00',
      actual_fee_vnd: null,
      cod_amount_vnd: codStr,
      weight_grams: input.weightGrams,
      service_type_id: serviceTypeId,
      recipient_name: input.recipientName,
      recipient_phone: input.recipientPhone,
      recipient_address: input.recipientAddress,
      to_district_id: input.toDistrictId,
      to_ward_code: input.toWardCode,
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
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { shipmentId: inserted.id, orderId };
}

// Requests a live GHN fee quote via the worker (never calls HTTP inside a command or DB transaction).
export const orderShipmentQuoteRequest = defineCommand({
  name: 'crm.order.shipment_quote_request',
  input: zOrderShipmentQuoteRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<{ shipmentId: string; status: 'quoting' }> => {
    const { shipmentId, orderId } = await insertShipmentQuoteRow(ctx, input);
    await ctx.emit(ORDER_SHIPMENT_QUOTE_REQUESTED_EVENT, { shipmentId, orderId });
    ctx.audit({ order_id: orderId, shipment_id: shipmentId, carrier: 'ghn', phase: 'quote' });
    return { shipmentId, status: 'quoting' };
  },
});

// Proposal-free MCP write twin (#8195, S3): lets Dy insert a `status = 'quoting'` row inside the sealed `mcp_engage_write` context
// (no outbox emit, no carrier create). The worker relay sweeps pending 'quoting' rows onto crm-order-shipment-quote, and Dy reads
// the server-owned GHN fee via crm.mcp.order_shipments before proposing crm.order.shipment_create_approved.
export const mcpOrderShipmentQuote = defineCommand({
  name: 'crm.mcp.order_shipment_quote',
  input: zOrderShipmentQuoteRequest,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  mcp: { scope: 'ludy.engage.write' },
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<{ shipmentId: string; status: 'quoting' }> => {
    const { shipmentId, orderId } = await insertShipmentQuoteRow(ctx, input);
    ctx.audit({ order_id: orderId, shipment_id: shipmentId, carrier: 'ghn', phase: 'quote_mcp' });
    return { shipmentId, status: 'quoting' };
  },
});

// Queues a GHN shipment creation from a confirmed sales order (#6823, #8195):
// - Requires a fresh (<= 30 min) server-quoted shipment row of the same org and order; fee is strictly server-owned from GHN's quote.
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
    const cfg = await ctx.trx
      .selectFrom('ludy_crm.shipping_carrier_config')
      .select(['channel_connection_id', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('carrier', '=', 'ghn')
      .executeTakeFirst();
    if (!cfg || !cfg.enabled) throw new DomainError('SHIPPING_GHN_NOT_ENABLED', 409, 'Chưa bật kết nối GHN cho tổ chức này');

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
      throw new DomainError('SHIPMENT_QUOTE_EXPIRED', 409, 'Báo phí GHN đã hết hạn; hãy tính lại phí vận chuyển');
    }
    const quoteAgeMs = ctx.now.getTime() - new Date(existing.quoted_at).getTime();
    if (quoteAgeMs > SHIPMENT_QUOTE_MAX_AGE_MINUTES * 60_000 || quoteAgeMs < -60_000) {
      throw new DomainError('SHIPMENT_QUOTE_EXPIRED', 409, 'Báo phí GHN đã hết hạn quá 30 phút; hãy tính lại phí vận chuyển');
    }
    if (existing.channel_connection_id !== cfg.channel_connection_id) {
      throw new DomainError('SHIPMENT_QUOTE_MISMATCH', 409, 'Kết nối GHN đã thay đổi sau khi báo phí; hãy tính lại phí vận chuyển');
    }
    const mismatched =
      (input.weightGrams !== undefined && input.weightGrams !== existing.weight_grams) ||
      (input.serviceTypeId !== undefined && input.serviceTypeId !== existing.service_type_id) ||
      (input.codAmountVnd !== undefined && !money(input.codAmountVnd).equals(money(existing.cod_amount_vnd))) ||
      (input.recipientName !== undefined && input.recipientName !== existing.recipient_name) ||
      (input.recipientPhone !== undefined && input.recipientPhone !== existing.recipient_phone) ||
      (input.recipientAddress !== undefined && input.recipientAddress !== existing.recipient_address) ||
      (input.toDistrictId !== undefined && input.toDistrictId !== existing.to_district_id) ||
      (input.toWardCode !== undefined && input.toWardCode !== existing.to_ward_code);
    if (mismatched) {
      throw new DomainError('SHIPMENT_QUOTE_MISMATCH', 409, 'Thông tin vận đơn khác với báo phí GHN; hãy tính lại phí vận chuyển');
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

    await ctx.emit(ORDER_SHIPMENT_QUEUED_EVENT, { shipmentId: existing.id, orderId });
    ctx.audit({ order_id: orderId, shipment_id: existing.id, carrier: 'ghn', quoted_fee_vnd: quotedFeeStr });
    return { shipmentId: existing.id, status: 'queued', quotedFeeVnd: quotedFeeStr };
  },
});

export interface OrderShipmentWorkerPayload {
  shipmentId: string;
  orderId: string;
  orderNumber: string;
  orderTotalVnd: string;
  channelConnectionId: string;
  shopId: string;
  fromName: string | null;
  fromPhone: string | null;
  fromAddress: string | null;
  fromDistrictId: number | null;
  fromWardCode: string | null;
  recipientName: string;
  recipientPhone: string;
  recipientAddress: string;
  toDistrictId: number;
  toWardCode: string;
  weightGrams: number;
  serviceTypeId: number;
  codAmountVnd: string;
  items: Array<{ name: string; quantity: number; weight: number }>;
}

// System-only worker read: re-checks cfg.enabled, active channel_connection, confirmed order, and expected shipment status.
export const orderShipmentSendRead = defineQuery({
  name: 'crm.order.shipment_send_read',
  input: z.strictObject({ shipmentId: zId, expectedStatus: z.enum(['quoting', 'queued']) }),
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
        's.channel_connection_id',
        's.status',
        's.claimed_at',
        's.cod_amount_vnd',
        's.weight_grams',
        's.service_type_id',
        's.recipient_name',
        's.recipient_phone',
        's.recipient_address',
        's.to_district_id',
        's.to_ward_code',
        'o.number as order_number',
        'o.status as order_status',
        'o.total as order_total',
        'cfg.enabled as cfg_enabled',
        'cfg.channel_connection_id as cfg_channel_connection_id',
        'cfg.shop_id',
        'cfg.from_name',
        'cfg.from_phone',
        'cfg.from_address',
        'cfg.from_district_id',
        'cfg.from_ward_code',
        'cc.status as conn_status',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.shipmentId.toLowerCase())
      .executeTakeFirst();
    if (!row) return null;
    if (
      row.status !== input.expectedStatus ||
      row.claimed_at !== null ||
      !row.cfg_enabled ||
      row.conn_status !== 'active' ||
      row.order_status !== 'confirmed' ||
      row.channel_connection_id !== row.cfg_channel_connection_id ||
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
      .orderBy('line_no')
      .limit(50)
      .execute();
    const perItemWeight = Math.max(1, Math.floor(row.weight_grams / Math.max(1, lines.length)));
    const items =
      lines.length > 0
        ? lines.map((l) => ({
            name: l.description.slice(0, 120),
            quantity: Math.max(1, Math.round(Number(l.quantity) || 1)),
            weight: perItemWeight,
          }))
        : [{ name: row.order_number, quantity: 1, weight: row.weight_grams }];
    return {
      shipmentId: row.id,
      orderId: row.order_id,
      orderNumber: row.order_number,
      orderTotalVnd: formatMoney2(money(row.order_total)),
      channelConnectionId: row.channel_connection_id,
      shopId: row.shop_id,
      fromName: row.from_name,
      fromPhone: row.from_phone,
      fromAddress: row.from_address,
      fromDistrictId: row.from_district_id,
      fromWardCode: row.from_ward_code,
      recipientName: row.recipient_name,
      recipientPhone: row.recipient_phone,
      recipientAddress: row.recipient_address,
      toDistrictId: row.to_district_id,
      toWardCode: row.to_ward_code,
      weightGrams: row.weight_grams,
      serviceTypeId: row.service_type_id,
      codAmountVnd: formatMoney2(money(row.cod_amount_vnd)),
      items,
    };
  },
});

// Atomically stamps claimed_at right before the worker starts the outbound GHN HTTP call (#8428, twin of crm.booking.zns_send_claim).
// Prevents duplicate outbound GHN requests and anchors stale-'queued' settlement strictly to outbound dispatch time.
const orderShipmentClaim = defineCommand({
  name: 'crm.order.shipment_claim',
  input: z.strictObject({
    shipmentId: zId,
    expectedStatus: z.enum(['quoting', 'queued']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ claimed: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    const shipmentId = input.shipmentId.toLowerCase();
    const updated = await ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({ claimed_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', shipmentId)
      .where('status', '=', input.expectedStatus)
      .where('claimed_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ shipment_id: shipmentId, expected_status: input.expectedStatus, claimed: Boolean(updated) });
    return { claimed: Boolean(updated) };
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
      throw new DomainError('VALIDATION', 422, 'Thiếu phí vận chuyển GHN khi xác nhận báo phí');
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
        ...(isFailed ? { recipient_name: null, recipient_phone: null, recipient_address: null, pii_redacted_at: ctx.now } : {}),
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
        ...(isFailed ? { recipient_name: null, recipient_phone: null, recipient_address: null, pii_redacted_at: ctx.now } : {}),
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
//   GHN may have already created the carrier order; unclaimed 'queued' rows waiting through a worker outage are left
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
  handler: async (ctx): Promise<{ settled: number; settledQueued: number; settledQuoting: number }> => {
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

    const remaining = Math.max(0, SHIPMENT_STALE_BATCH - queuedRows.length);
    const quotingRows =
      remaining > 0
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
                .limit(remaining),
            )
            .returning('id')
            .execute()
        : [];

    const settled = queuedRows.length + quotingRows.length;
    if (settled > 0) {
      ctx.audit({
        settled,
        settledQueued: queuedRows.length,
        settledQuoting: quotingRows.length,
        shipmentIds: [...queuedRows, ...quotingRows].slice(0, 50).map((r) => r.id),
      });
    }
    return { settled, settledQueued: queuedRows.length, settledQuoting: quotingRows.length };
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
  channelConnectionId: string;
  shopId: string;
  trackingCode: string;
  status: SalesOrderShipmentStatus;
}

// System-only bounded read for the GHN tracking cron worker (#8176): returns active non-final GHN shipments due for polling.
export const orderShipmentsDueTrack = defineQuery({
  name: 'crm.order.shipments_due_track',
  input: z.strictObject({
    limit: z.number().int().min(1).max(50).optional(),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<OrderShipmentTrackTarget[]> => {
    const limit = input.limit ?? 25;
    const now = new Date();
    const rows = await ctx.trx
      .selectFrom('ludy_crm.sales_order_shipment as s')
      .innerJoin('ludy_crm.sales_order as o', (join) => join.onRef('o.org_id', '=', 's.org_id').onRef('o.id', '=', 's.order_id'))
      .innerJoin('ludy_crm.shipping_carrier_config as cfg', (join) => join.onRef('cfg.org_id', '=', 's.org_id').onRef('cfg.carrier', '=', 's.carrier'))
      .innerJoin('ludy_kernel.channel_connection as cc', (join) => join.onRef('cc.org_id', '=', 's.org_id').onRef('cc.id', '=', 's.channel_connection_id'))
      .select([
        's.id',
        's.order_id',
        's.channel_connection_id',
        's.tracking_code',
        's.status',
        'cfg.shop_id',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.carrier', '=', 'ghn')
      .where('s.status', 'in', [...SHIPMENT_POLLABLE_STATUSES])
      .where('s.tracking_code', 'is not', null)
      .where(sql<boolean>`(s.next_poll_after IS NULL OR s.next_poll_after <= ${now}::timestamptz)`)
      .where('o.status', '=', 'confirmed')
      .where('cfg.enabled', '=', true)
      .where('cc.status', '=', 'active')
      .whereRef('s.channel_connection_id', '=', 'cfg.channel_connection_id')
      .orderBy(sql`s.last_polled_at ASC NULLS FIRST`)
      .orderBy('s.created_at', 'asc')
      .orderBy('s.id', 'asc')
      .limit(limit)
      .execute();
    return rows
      .filter((r): r is typeof r & { tracking_code: string } => typeof r.tracking_code === 'string' && r.tracking_code.length > 0)
      .map((r) => ({
        shipmentId: r.id,
        orderId: r.order_id,
        channelConnectionId: r.channel_connection_id,
        shopId: r.shop_id,
        trackingCode: r.tracking_code,
        status: r.status as SalesOrderShipmentStatus,
      }));
  },
});

// System-only write for recording a GHN tracking poll result (#8176): updates status, status_at, timestamped status_history,
// actual_fee_vnd and cod_collected_vnd (NUMERIC), and 429 backoff. Never moves stock or posts COD accounting (ADR-0050 point 4).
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
          ...(isCancelled ? { recipient_name: null, recipient_phone: null, recipient_address: null, pii_redacted_at: ctx.now } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      if (changed) {
        await ctx.activity('kernel.party', row.party_id, 'shipment.status_changed', 'Cập nhật trạng thái vận đơn GHN');
        // Emit internal zero-egress trigger for automatic Zalo ZNS order notices (#8178): shipped (with tracking) or delivered.
        if ((input.status === 'picking' || input.status === 'in_transit' || input.status === 'delivering') && row.tracking_code) {
          await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId: row.order_id, noticeType: 'order_shipped', shipmentId: row.id });
        } else if (input.status === 'delivered') {
          await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId: row.order_id, noticeType: 'order_delivered', shipmentId: row.id });
        }
      }
      ctx.audit({ shipment_id: row.id, outcome: input.outcome, status: input.status, changed });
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
          error_code: input.errorCode ?? 'GHN_RATE_LIMITED',
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      ctx.audit({ shipment_id: row.id, outcome: input.outcome, backoff_count: nextCount, delay_seconds: delaySeconds });
      return { updated: true, changed: false };
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order_shipment')
      .set({
        last_polled_at: ctx.now,
        next_poll_after: new Date(ctx.now.getTime() + TRACK_RETRY_DEFAULT_SECONDS * 1000),
        error_code: input.errorCode ?? (input.outcome === 'unmapped' ? 'GHN_STATUS_UNMAPPED' : 'GHN_TRACK_FAILED'),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    ctx.audit({ shipment_id: row.id, outcome: input.outcome, error_code: input.errorCode ?? null });
    return { updated: true, changed: false };
  },
});

export const shippingCommands = [
  shippingGhnConfigSet,
  shippingGhnConfigDisable,
  orderShipmentQuoteRequest,
  mcpOrderShipmentQuote,
  orderShipmentClaim,
  orderShipmentQuoteSettle,
  orderShipmentCreate,
  orderShipmentSettle,
  orderShipmentStaleSettle,
  orderShipmentPiiRedact,
  orderShipmentTrackRecord,
];

export const shippingQueries = [
  shippingGhnConfigGet,
  orderShipmentsList,
  mcpOrderShipmentsList,
  orderShipmentSendRead,
  orderShipmentsDueTrack,
];
