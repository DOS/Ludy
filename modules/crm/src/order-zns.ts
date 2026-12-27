// SPDX-License-Identifier: AGPL-3.0-only
// Zalo ZNS order notices within the shared monthly VND cap (#8178, extends #6829; owner decision 2026-12-12):
// - Three fixed notice types: order_confirmed, order_shipped (with tracking code), order_delivered.
// - Owner approves each fixed Zalo-approved template and server-field parameter map once in Ludy (step-up MFA);
//   AI never writes ZNS text. All notice types default OFF.
// - Shares the exact monthly VND cap and per-phone monthly ceiling ledger (ludy_crm.booking_zns_send) with booking
//   reminders under the org advisory lock, using PostgreSQL NUMERIC and @ludy/l10n-vn `money()` (decimal.js).
// - Enforces the exact #8197 proven-consent rule: only sends when the customer's phone is a valid Vietnamese mobile
//   AND has proven PDPL consent (verified Zalo OA shared phone or explicit member confirmation with audit trail).
// - Automatic triggers flow through an internal event -> zero-egress queue -> R2 external system command -> shared
//   ZNS delivery queue so R1 internal order/shipment commands never feed an egress queue directly.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { resolvePartyZnsConsents } from '@ludy/kernel';
import {
  BOOKING_ZNS_PER_PHONE_MONTHLY_MAX,
  ORDER_ZNS_CONSENT_VERSION,
  ORDER_ZNS_NOTICE_TYPES,
  shippingCarrierLabel,
  zId,
  zOrderZnsNotify,
  zOrderZnsParamMap,
  zOrderZnsTemplateDisable,
  zOrderZnsTemplateSet,
  zPartyZnsConsentAction,
  zSalesOrderRef,
  zZnsSharedCapSet,
  type McpZnsStatus,
  type OrderZnsNoticeType,
  type OrderZnsPanelView,
  type OrderZnsParamMap,
  type OrderZnsParamSource,
  type OrderZnsTemplatesConfigView,
  type OrderZnsTemplateView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import {
  BOOKING_ZNS_REMIND_QUEUED_EVENT,
  formatMoney2,
  formatOrderAmountDisplay,
  lockOrgZnsCap,
  monthPhoneSendCount,
  monthSpentVnd,
  notifyZnsCapReached,
  znsMonthKey,
  znsPhoneHash,
} from './booking-zns.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];

export const ORDER_ZNS_AUTO_TRIGGER_EVENT = 'crm.order.zns_auto_trigger';
const ZNS_CAP_REACHED_CHECK_EVENT = 'crm.zns.cap_reached_check';

const DEFAULT_PARAM_MAPS: Record<OrderZnsNoticeType, OrderZnsParamMap> = {
  order_confirmed: {
    order_code: 'order_number',
    customer_name: 'customer_name',
    order_total: 'order_total',
    order_date: 'order_date',
  },
  order_shipped: {
    order_code: 'order_number',
    customer_name: 'customer_name',
    tracking_code: 'tracking_code',
    carrier_name: 'carrier_name',
  },
  order_delivered: {
    order_code: 'order_number',
    customer_name: 'customer_name',
    business_name: 'business_name',
  },
};

function parseParamMap(raw: unknown): OrderZnsParamMap {
  const parsed = zOrderZnsParamMap.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export function buildOrderZnsTemplateData(input: {
  paramMap: unknown;
  orderNumber: string;
  customerName: string;
  orderTotal: string;
  orderCurrency?: string | null;
  orderDate: string;
  trackingCode?: string;
  carrierName?: string;
  businessName: string;
}): Record<string, string> {
  const fieldValues: Record<OrderZnsParamSource, string> = {
    order_number: input.orderNumber,
    customer_name: input.customerName,
    order_total: formatOrderAmountDisplay(input.orderTotal, input.orderCurrency),
    order_date: input.orderDate,
    tracking_code: input.trackingCode ?? '',
    carrier_name: input.carrierName ?? '',
    business_name: input.businessName,
  };
  const paramMap = parseParamMap(input.paramMap);
  const templateData: Record<string, string> = {};
  for (const [paramKey, sourceField] of Object.entries(paramMap)) {
    const val = fieldValues[sourceField];
    if (val !== '') templateData[paramKey] = val.slice(0, 120);
  }
  return templateData;
}

async function resolveCanonicalParty(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  partyId: string,
): Promise<{ id: string; phone: string | null; erased_at: Date | string | null } | null> {
  const { rows } = await sql<{ id: string; phone: string | null; erased_at: Date | string | null }>`
    SELECT p.id, p.phone, p.erased_at
    FROM ludy_kernel.party p0
    INNER JOIN ludy_kernel.party p
      ON p.org_id = p0.org_id
     AND p.id = COALESCE(p0.duplicate_of, p0.id)
    WHERE p0.org_id = ${ctx.orgId}::uuid
      AND p0.id = ${partyId}::uuid
    LIMIT 1`.execute(ctx.trx);
  return rows[0] ?? null;
}

async function loadSharedCapConfig(ctx: Pick<QueryContext, 'trx' | 'orgId'>) {
  return ctx.trx
    .selectFrom('ludy_crm.booking_zns_config as cfg')
    .leftJoin('ludy_kernel.channel_connection as cc', (join) => join.onRef('cc.org_id', '=', 'cfg.org_id').onRef('cc.id', '=', 'cfg.channel_connection_id'))
    .select([
      'cfg.id',
      'cfg.enabled',
      'cfg.channel_connection_id',
      'cfg.template_id',
      'cfg.template_name',
      'cfg.template_preview',
      'cfg.unit_cost_vnd',
      'cfg.monthly_cap_vnd',
      'cfg.approved_at',
      'cfg.updated_at',
      'cc.display_name as channel_name',
      'cc.status as channel_status',
      'cc.provider as channel_provider',
    ])
    .where('cfg.org_id', '=', ctx.orgId)
    .executeTakeFirst();
}

async function loadTemplateRows(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<OrderZnsTemplateView[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.order_zns_template')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .execute();
  const byType = new Map(rows.map((r) => [r.notice_type, r]));
  return ORDER_ZNS_NOTICE_TYPES.map((noticeType): OrderZnsTemplateView => {
    const row = byType.get(noticeType);
    if (!row) {
      return {
        noticeType,
        configured: false,
        enabled: false,
        templateId: null,
        templateName: null,
        templatePreview: null,
        paramMap: { ...DEFAULT_PARAM_MAPS[noticeType] },
        unitCostVnd: null,
        approvedAt: null,
        updatedAt: null,
      };
    }
    return {
      noticeType,
      configured: true,
      enabled: row.enabled,
      templateId: row.template_id,
      templateName: row.template_name,
      templatePreview: row.template_preview,
      paramMap: parseParamMap(row.param_map),
      unitCostVnd: formatMoney2(money(row.unit_cost_vnd)),
      approvedAt: new Date(row.approved_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  });
}

// Owner-only (fresh MFA) setup of the shared Zalo OA channel and monthly VND cap without forcing booking reminders on.
export const znsSharedCapSet = defineCommand({
  name: 'crm.zns.cap_set',
  input: zZnsSharedCapSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<{ id: string; monthlyCapVnd: string }> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thiết lập hạn mức Zalo ZNS');
    }
    const userId = ctx.actor.userId;
    const unit = money(input.unitCostVnd);
    const cap = money(input.monthlyCapVnd);
    if (unit.lessThanOrEqualTo(0)) throw new DomainError('VALIDATION', 422, 'Chi phí mỗi tin ZNS phải lớn hơn 0');
    if (cap.lessThan(unit)) {
      throw new DomainError('BOOKING_ZNS_CAP_BELOW_UNIT', 422, 'Hạn mức tháng phải lớn hơn hoặc bằng chi phí của một tin ZNS');
    }
    const connId = input.channelConnectionId.toLowerCase();
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', connId)
      .executeTakeFirst();
    if (!conn || conn.provider !== 'zalo_oa' || conn.status !== 'active') {
      throw new DomainError('BOOKING_ZNS_CHANNEL_INACTIVE', 422, 'Cần chọn một kết nối Zalo OA đang hoạt động của tổ chức');
    }
    await lockOrgZnsCap(ctx);
    const unitStr = formatMoney2(unit);
    const capStr = formatMoney2(cap);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_config')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    let id: string;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.booking_zns_config')
        .set({
          channel_connection_id: connId,
          unit_cost_vnd: unitStr,
          monthly_cap_vnd: capStr,
          approved_by: userId,
          approved_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      id = existing.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.booking_zns_config')
        .values({
          org_id: ctx.orgId,
          enabled: false,
          channel_connection_id: connId,
          template_id: null,
          template_name: null,
          template_preview: null,
          unit_cost_vnd: unitStr,
          monthly_cap_vnd: capStr,
          approved_by: userId,
          approved_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      id = inserted.id;
    }
    ctx.audit({ configId: id, unitCostVnd: unitStr, monthlyCapVnd: capStr });
    return { id, monthlyCapVnd: capStr };
  },
});

// Owner-only (fresh MFA) approval of one fixed Zalo-approved order notice template and its allowlisted field map.
export const orderZnsTemplateSet = defineCommand({
  name: 'crm.order.zns_template_set',
  input: zOrderZnsTemplateSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<{ id: string; noticeType: OrderZnsNoticeType; enabled: boolean }> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để phê duyệt mẫu thông báo đơn hàng Zalo ZNS');
    }
    const userId = ctx.actor.userId;
    const unit = money(input.unitCostVnd);
    if (unit.lessThanOrEqualTo(0)) {
      throw new DomainError('VALIDATION', 422, 'Chi phí mỗi tin ZNS phải lớn hơn 0');
    }
    await lockOrgZnsCap(ctx);
    const sharedCap = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_config')
      .select(['id', 'monthly_cap_vnd', 'channel_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (input.enabled && !sharedCap) {
      throw new DomainError('ORDER_ZNS_CAP_NOT_CONFIGURED', 422, 'Cần thiết lập kết nối Zalo OA và hạn mức chi tiêu ZNS tháng trước khi bật thông báo đơn hàng');
    }
    if (sharedCap && money(sharedCap.monthly_cap_vnd).lessThan(unit)) {
      throw new DomainError('BOOKING_ZNS_CAP_BELOW_UNIT', 422, 'Hạn mức tháng phải lớn hơn hoặc bằng chi phí của một tin ZNS');
    }
    const unitStr = formatMoney2(unit);
    const paramMapJson = JSON.stringify(input.paramMap);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.order_zns_template')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('notice_type', '=', input.noticeType)
      .executeTakeFirst();
    let id: string;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.order_zns_template')
        .set({
          enabled: input.enabled,
          template_id: input.templateId,
          template_name: input.templateName,
          template_preview: input.templatePreview,
          param_map: paramMapJson,
          unit_cost_vnd: unitStr,
          approved_by: userId,
          approved_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      id = existing.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.order_zns_template')
        .values({
          org_id: ctx.orgId,
          notice_type: input.noticeType,
          enabled: input.enabled,
          template_id: input.templateId,
          template_name: input.templateName,
          template_preview: input.templatePreview,
          param_map: paramMapJson,
          unit_cost_vnd: unitStr,
          approved_by: userId,
          approved_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      id = inserted.id;
    }
    ctx.audit({ templateRowId: id, noticeType: input.noticeType, enabled: input.enabled, templateId: input.templateId, unitCostVnd: unitStr });
    return { id, noticeType: input.noticeType, enabled: input.enabled };
  },
});

export const orderZnsTemplateDisable = defineCommand({
  name: 'crm.order.zns_template_disable',
  input: zOrderZnsTemplateDisable,
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  handler: async (ctx, input): Promise<{ noticeType: OrderZnsNoticeType; enabled: false }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được tắt thông báo đơn hàng Zalo ZNS');
    await lockOrgZnsCap(ctx);
    await ctx.trx
      .updateTable('ludy_crm.order_zns_template')
      .set({ enabled: false, updated_by: ctx.actor.userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('notice_type', '=', input.noticeType)
      .execute();
    ctx.audit({ noticeType: input.noticeType, enabled: false });
    return { noticeType: input.noticeType, enabled: false };
  },
});

export const orderZnsTemplatesGet = defineQuery({
  name: 'crm.order.zns_templates',
  input: z.strictObject({}),
  access: GRANTORS,
  handler: async (ctx): Promise<OrderZnsTemplatesConfigView> => {
    const monthKey = znsMonthKey(new Date());
    const config = await loadSharedCapConfig(ctx);
    const usage = await monthSpentVnd(ctx, monthKey);
    const templates = await loadTemplateRows(ctx);
    const cap = config ? money(config.monthly_cap_vnd) : null;
    const remaining = cap ? cap.minus(money(usage.spent)) : null;
    return {
      sharedCap: config
        ? {
            configured: true,
            enabled: config.enabled,
            channelConnectionId: config.channel_connection_id,
            channelName: config.channel_name ?? null,
            channelActive: config.channel_provider === 'zalo_oa' && config.channel_status === 'active',
            templateId: config.template_id,
            templateName: config.template_name,
            templatePreview: config.template_preview,
            unitCostVnd: formatMoney2(money(config.unit_cost_vnd)),
            monthlyCapVnd: formatMoney2(cap!),
            monthKey,
            spentVnd: usage.spent,
            remainingVnd: formatMoney2(remaining!.lessThan(0) ? money('0') : remaining!),
            sentCount: usage.sent,
            queuedCount: usage.queued,
            failedCount: usage.failed,
            unknownCount: usage.unknown,
            approvedAt: new Date(config.approved_at).toISOString(),
            updatedAt: new Date(config.updated_at).toISOString(),
          }
        : {
            configured: false,
            enabled: false,
            channelConnectionId: null,
            channelName: null,
            channelActive: false,
            templateId: null,
            templateName: null,
            templatePreview: null,
            unitCostVnd: null,
            monthlyCapVnd: null,
            monthKey,
            spentVnd: usage.spent,
            remainingVnd: '0.00',
            sentCount: usage.sent,
            queuedCount: usage.queued,
            failedCount: usage.failed,
            unknownCount: usage.unknown,
            approvedAt: null,
            updatedAt: null,
          },
      templates,
    };
  },
});

// Explicit member confirmation of customer Decree 13/2023 Zalo notice consent (#8178, #8197).
// Bound to the canonical party's current normalized VN mobile phone_hash with full audit trail of who confirmed.
export const partyConfirmZnsConsent = defineCommand({
  name: 'crm.party.confirm_zns_consent',
  input: zPartyZnsConsentAction,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<{ partyId: string; consentProven: true; consentSource: 'manual' }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const userId = ctx.actor.userId;
    const party = await resolveCanonicalParty(ctx, input.partyId.toLowerCase());
    if (!party || party.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
    }
    const consents = await resolvePartyZnsConsents(ctx, [party]);
    const current = consents.get(party.id);
    if (!current || !current.validPhone || !current.normalizedPhone || !current.phoneHash) {
      throw new DomainError('ORDER_ZNS_INVALID_PHONE', 422, 'Khách hàng chưa có số điện thoại di động Việt Nam hợp lệ để nhận thông báo Zalo ZNS');
    }
    await ctx.trx
      .insertInto('ludy_crm.party_zns_consent')
      .values({
        org_id: ctx.orgId,
        party_id: party.id,
        phone_hash: current.phoneHash,
        consent_version: ORDER_ZNS_CONSENT_VERSION,
        consent_source: 'manual',
        consented_at: ctx.now,
        confirmed_by: userId,
        confirmed_at: ctx.now,
        revoked_at: null,
        revoked_by: null,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'party_id']).doUpdateSet({
          phone_hash: current.phoneHash!,
          consent_version: ORDER_ZNS_CONSENT_VERSION,
          consent_source: 'manual',
          consented_at: ctx.now,
          confirmed_by: userId,
          confirmed_at: ctx.now,
          revoked_at: null,
          revoked_by: null,
        }),
      )
      .execute();
    ctx.audit({
      partyId: party.id,
      confirmedBy: userId,
      consentSource: 'manual',
      consentVersion: ORDER_ZNS_CONSENT_VERSION,
    });
    return { partyId: party.id, consentProven: true, consentSource: 'manual' };
  },
});

export const partyRevokeZnsConsent = defineCommand({
  name: 'crm.party.revoke_zns_consent',
  input: zPartyZnsConsentAction,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<{ partyId: string; revoked: true }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const userId = ctx.actor.userId;
    const party = await resolveCanonicalParty(ctx, input.partyId.toLowerCase());
    if (!party) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_crm.party_zns_consent')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', party.id)
      .executeTakeFirst();
    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.party_zns_consent')
        .set({ revoked_at: ctx.now, revoked_by: userId })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      const consents = await resolvePartyZnsConsents(ctx, [party]);
      const current = consents.get(party.id);
      const hash = current?.phoneHash ?? (await znsPhoneHash(ctx, `revoked:${party.id}`));
      await ctx.trx
        .insertInto('ludy_crm.party_zns_consent')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          phone_hash: hash,
          consent_version: ORDER_ZNS_CONSENT_VERSION,
          consent_source: 'manual',
          consented_at: ctx.now,
          confirmed_by: userId,
          confirmed_at: ctx.now,
          revoked_at: ctx.now,
          revoked_by: userId,
        })
        .execute();
    }
    ctx.audit({ partyId: party.id, revokedBy: userId });
    return { partyId: party.id, revoked: true };
  },
});

const INACTIVE_SHIPMENT_STATUSES = ['quoting', 'quoted', 'failed', 'cancelled'] as const;

async function resolveOrderShipmentForZns(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  orderId: string,
  shipmentId?: string | null,
): Promise<{ id: string; tracking_code: string; carrier: string } | null> {
  let query = ctx.trx
    .selectFrom('ludy_crm.sales_order_shipment')
    .select(['id', 'tracking_code', 'carrier'])
    .where('org_id', '=', ctx.orgId)
    .where('order_id', '=', orderId)
    .where('tracking_code', 'is not', null)
    .where('status', 'not in', [...INACTIVE_SHIPMENT_STATUSES]);
  if (shipmentId) {
    query = query.where('id', '=', shipmentId.toLowerCase());
  } else {
    query = query.orderBy('created_at', 'desc');
  }
  const row = await query.limit(1).executeTakeFirst();
  if (!row || !row.tracking_code || row.tracking_code.trim() === '') return null;
  return { id: row.id, tracking_code: row.tracking_code, carrier: row.carrier };
}

// Verifies an order is actually delivered before queueing or sending an `order_delivered` ZNS notice:
// either a matching shipment reached `delivered` OR every deliverable item line has an unreversed delivery record.
async function isOrderDeliveredForZns(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  orderId: string,
  shipmentId?: string | null,
): Promise<boolean> {
  let shipQuery = ctx.trx
    .selectFrom('ludy_crm.sales_order_shipment')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('order_id', '=', orderId)
    .where('status', '=', 'delivered');
  if (shipmentId) shipQuery = shipQuery.where('id', '=', shipmentId.toLowerCase());
  const deliveredShipment = await shipQuery.limit(1).executeTakeFirst();
  if (deliveredShipment) return true;

  const { rows } = await sql<{ deliverable: number; delivered: number }>`
    SELECT
      pg_catalog.count(*) FILTER (WHERE l.kind = 'item')::int AS deliverable,
      pg_catalog.count(*) FILTER (
        WHERE l.kind = 'item'
          AND l.quantity IS NOT NULL
          AND (
            SELECT COALESCE(pg_catalog.sum(d.quantity), 0)
            FROM ludy_crm.sales_order_delivery d
            WHERE d.org_id = l.org_id
              AND d.order_id = l.order_id
              AND d.line_no = l.line_no
              AND d.kind = 'delivery'
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_crm.sales_order_delivery rev
                WHERE rev.org_id = d.org_id
                  AND rev.reverses_id = d.id
                  AND rev.kind = 'reversal'
              )
          ) >= l.quantity
      )::int AS delivered
    FROM ludy_crm.sales_order_line l
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.order_id = ${orderId}::uuid`.execute(ctx.trx);
  const counts = rows[0];
  return Boolean(counts && counts.deliverable > 0 && counts.delivered >= counts.deliverable);
}

// Per-order ZNS status panel for the order screen UI (shows consent state, why blocked, enabled templates, send history).
export const orderZnsPanelGet = defineQuery({
  name: 'crm.order.zns_panel',
  input: zSalesOrderRef,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<OrderZnsPanelView> => {
    const orderId = input.orderId.toLowerCase();
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'party_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', orderId)
      .executeTakeFirst();
    if (!order) throw new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');

    const monthKey = znsMonthKey(new Date());
    const config = await loadSharedCapConfig(ctx);
    const usage = await monthSpentVnd(ctx, monthKey);
    const templates = await loadTemplateRows(ctx);
    const party = await resolveCanonicalParty(ctx, order.party_id);
    const sends = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_send')
      .select(['id', 'notice_type', 'lead', 'status', 'cost_vnd', 'month_key', 'error_code', 'created_at', 'settled_at'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute();

    const consents = party ? await resolvePartyZnsConsents(ctx, [party]) : new Map();
    const resolved = party ? consents.get(party.id) : undefined;
    const validPhone = resolved?.validPhone ?? false;
    const proven = resolved?.proven ?? false;
    const phoneLast3 = resolved?.phoneLast3 ?? null;
    const consentSource = resolved?.consentSource ?? null;

    const channelActive = Boolean(config && config.channel_provider === 'zalo_oa' && config.channel_status === 'active');
    const configured = Boolean(config);
    const hasRawPhone = Boolean(party && party.erased_at === null && party.phone && party.phone.trim() !== '');

    let blockedReason: OrderZnsPanelView['blockedReason'] = null;
    if (order.status !== 'confirmed') blockedReason = 'order_cancelled';
    else if (!hasRawPhone) blockedReason = 'no_phone';
    else if (!validPhone) blockedReason = 'invalid_phone';
    else if (!proven) blockedReason = 'no_consent';
    else if (!configured) blockedReason = 'not_configured';
    else if (!channelActive) blockedReason = 'channel_inactive';

    const cap = config ? money(config.monthly_cap_vnd) : null;
    const remaining = cap ? cap.minus(money(usage.spent)) : null;

    return {
      configured,
      channelActive,
      canSend: ctx.role === 'owner' || ctx.role === 'admin',
      monthKey,
      monthlyCapVnd: cap ? formatMoney2(cap) : null,
      spentVnd: usage.spent,
      remainingVnd: remaining ? formatMoney2(remaining.lessThan(0) ? money('0') : remaining) : '0.00',
      partyId: party?.id ?? order.party_id,
      consent: { proven, validPhone, phoneLast3 },
      consentSource,
      blockedReason,
      templates,
      sends: sends
        .filter((s): s is typeof s & { notice_type: OrderZnsNoticeType; lead: 'auto' | 'one_off' } => s.notice_type !== null && (s.lead === 'auto' || s.lead === 'one_off'))
        .map((s) => ({
          id: s.id,
          noticeType: s.notice_type,
          lead: s.lead,
          status: s.status as 'queued' | 'sent' | 'failed' | 'unknown',
          costVnd: formatMoney2(money(s.cost_vnd)),
          monthKey: s.month_key,
          errorCode: s.error_code,
          createdAt: new Date(s.created_at).toISOString(),
          settledAt: s.settled_at ? new Date(s.settled_at).toISOString() : null,
        })),
    };
  },
});

// One-off Zalo ZNS order notice run by an owner/admin from the order screen ("Gửi thông báo Zalo")
// or via Dy's approved proposal twin crm.order.zns_notify_approved.
export const orderZnsNotify = defineCommand({
  name: 'crm.order.zns_notify',
  input: zOrderZnsNotify,
  risk: 'R2',
  sideEffect: 'external',
  access: GRANTORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<{ sendId: string; status: 'queued'; costVnd: string; monthKey: string }> => {
    await lockOrgZnsCap(ctx);
    const config = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_config')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!config) {
      throw new DomainError('ORDER_ZNS_CAP_NOT_CONFIGURED', 409, 'Hạn mức Zalo ZNS tháng chưa được thiết lập cho tổ chức');
    }
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', config.channel_connection_id)
      .executeTakeFirst();
    if (!conn || conn.provider !== 'zalo_oa' || conn.status !== 'active') {
      throw new DomainError('BOOKING_ZNS_CHANNEL_INACTIVE', 409, 'Kết nối Zalo OA của thông báo ZNS không còn hoạt động');
    }
    const template = await ctx.trx
      .selectFrom('ludy_crm.order_zns_template')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('notice_type', '=', input.noticeType)
      .executeTakeFirst();
    if (!template || !template.enabled) {
      throw new DomainError('ORDER_ZNS_DISABLED', 409, 'Loại thông báo đơn hàng Zalo ZNS này chưa được bật cho tổ chức');
    }

    const orderId = input.orderId.toLowerCase();
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'party_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
    if (order.status !== 'confirmed') {
      throw new DomainError('ORDER_ZNS_NOT_CONFIRMED', 409, 'Chỉ gửi thông báo Zalo ZNS cho đơn hàng đang xác nhận');
    }

    let shipmentId: string | null = null;
    if (input.noticeType === 'order_shipped') {
      const shipment = await resolveOrderShipmentForZns(ctx, order.id, input.shipmentId);
      if (!shipment) {
        throw new DomainError('ORDER_ZNS_NO_TRACKING', 422, 'Đơn hàng chưa có mã vận đơn để gửi thông báo đã giao cho vận chuyển');
      }
      shipmentId = shipment.id;
    } else if (input.noticeType === 'order_delivered') {
      if (input.shipmentId) {
        const shipment = await resolveOrderShipmentForZns(ctx, order.id, input.shipmentId);
        shipmentId = shipment?.id ?? null;
      }
      if (!(await isOrderDeliveredForZns(ctx, order.id, shipmentId))) {
        throw new DomainError('ORDER_ZNS_NOT_DELIVERED', 422, 'Đơn hàng chưa được giao nên chưa thể gửi thông báo đã giao hàng qua Zalo ZNS');
      }
    } else if (input.shipmentId) {
      const shipment = await resolveOrderShipmentForZns(ctx, order.id, input.shipmentId);
      shipmentId = shipment?.id ?? null;
    }

    const party = await resolveCanonicalParty(ctx, order.party_id);
    if (!party || party.erased_at !== null) {
      throw new DomainError('ORDER_ZNS_INVALID_PHONE', 422, 'Khách hàng không có số điện thoại di động Việt Nam hợp lệ để gửi Zalo ZNS');
    }
    const consents = await resolvePartyZnsConsents(ctx, [party]);
    const consent = consents.get(party.id);
    if (!consent || !consent.validPhone || !consent.phoneHash) {
      throw new DomainError('ORDER_ZNS_INVALID_PHONE', 422, 'Khách hàng không có số điện thoại di động Việt Nam hợp lệ để gửi Zalo ZNS');
    }
    if (!consent.proven) {
      throw new DomainError(
        'ORDER_ZNS_CONSENT_UNPROVEN',
        422,
        'Khách hàng chưa có xác nhận đồng ý nhận thông báo Zalo ZNS hợp lệ (Nghị định 13/2023); hãy để nhân viên xác nhận đồng ý trên đơn hàng hoặc đợi khách chia sẻ số trên Zalo OA',
      );
    }

    const monthKey = znsMonthKey(ctx.now);
    const phoneCount = await monthPhoneSendCount(ctx, monthKey, consent.phoneHash);
    if (phoneCount >= BOOKING_ZNS_PER_PHONE_MONTHLY_MAX) {
      throw new DomainError(
        'BOOKING_ZNS_PHONE_CAP_REACHED',
        409,
        'Số điện thoại này đã nhận đủ số tin Zalo ZNS tối đa trong tháng',
        { monthKey, limit: BOOKING_ZNS_PER_PHONE_MONTHLY_MAX },
      );
    }
    const usage = await monthSpentVnd(ctx, monthKey);
    const unit = money(template.unit_cost_vnd);
    const cap = money(config.monthly_cap_vnd);
    if (money(usage.spent).plus(unit).greaterThan(cap)) {
      throw new DomainError(
        'BOOKING_ZNS_CAP_REACHED',
        409,
        'Đã đạt hạn mức chi tiêu Zalo ZNS trong tháng; việc gửi tạm dừng cho đến kỳ sau hoặc khi chủ sở hữu tăng hạn mức',
        {
          monthKey,
          spentVnd: usage.spent,
          monthlyCapVnd: formatMoney2(cap),
          unitCostVnd: formatMoney2(unit),
        },
      );
    }

    const costVnd = formatMoney2(unit);
    const requesterId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const inserted = await ctx.trx
      .insertInto('ludy_crm.booking_zns_send')
      .values({
        org_id: ctx.orgId,
        booking_id: null,
        order_id: order.id,
        shipment_id: shipmentId,
        notice_type: input.noticeType,
        channel_connection_id: config.channel_connection_id,
        template_id: template.template_id,
        month_key: monthKey,
        lead: 'one_off',
        cost_vnd: costVnd,
        status: 'queued',
        requested_by: requesterId,
        phone_hash: consent.phoneHash,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.emit(BOOKING_ZNS_REMIND_QUEUED_EVENT, { sendId: inserted.id, orderId: order.id, noticeType: input.noticeType });
    ctx.audit({ orderId: order.id, sendId: inserted.id, noticeType: input.noticeType, lead: 'one_off', costVnd, monthKey });
    return { sendId: inserted.id, status: 'queued', costVnd, monthKey };
  },
});

// Automatic order notice evaluator invoked by zero-egress worker queue `crm-order-zns-auto` (#8178).
// Runs even when AI is off; silently skips without error when disabled, unproven consent, duplicate, or at cap,
// and notifies org owners once per month when the shared monthly VND cap is reached.
export const orderZnsAutoQueue = defineCommand({
  name: 'crm.order.zns_auto_queue',
  input: z.strictObject({
    orderId: zId,
    noticeType: z.enum(ORDER_ZNS_NOTICE_TYPES),
    shipmentId: zId.nullable().optional(),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (
    ctx,
    input,
  ): Promise<{
    outcome:
      | 'queued'
      | 'skipped_disabled'
      | 'skipped_channel_inactive'
      | 'skipped_order_not_confirmed'
      | 'skipped_no_tracking'
      | 'skipped_not_delivered'
      | 'skipped_invalid_phone'
      | 'skipped_unproven_consent'
      | 'skipped_duplicate'
      | 'skipped_phone_cap'
      | 'skipped_cap';
    sendId?: string;
  }> => {
    await lockOrgZnsCap(ctx);
    const config = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_config')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!config) return { outcome: 'skipped_disabled' };

    const template = await ctx.trx
      .selectFrom('ludy_crm.order_zns_template')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('notice_type', '=', input.noticeType)
      .executeTakeFirst();
    if (!template || !template.enabled) return { outcome: 'skipped_disabled' };

    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', config.channel_connection_id)
      .executeTakeFirst();
    if (!conn || conn.provider !== 'zalo_oa' || conn.status !== 'active') return { outcome: 'skipped_channel_inactive' };

    const orderId = input.orderId.toLowerCase();
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'party_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', orderId)
      .executeTakeFirst();
    if (!order || order.status !== 'confirmed') return { outcome: 'skipped_order_not_confirmed' };

    let shipmentId: string | null = null;
    if (input.noticeType === 'order_shipped') {
      const shipment = await resolveOrderShipmentForZns(ctx, order.id, input.shipmentId);
      if (!shipment) return { outcome: 'skipped_no_tracking' };
      shipmentId = shipment.id;
    } else if (input.noticeType === 'order_delivered') {
      if (input.shipmentId) {
        const shipment = await resolveOrderShipmentForZns(ctx, order.id, input.shipmentId);
        shipmentId = shipment?.id ?? null;
      }
      if (!(await isOrderDeliveredForZns(ctx, order.id, shipmentId))) return { outcome: 'skipped_not_delivered' };
    } else if (input.shipmentId) {
      const shipment = await resolveOrderShipmentForZns(ctx, order.id, input.shipmentId);
      shipmentId = shipment?.id ?? null;
    }

    const party = await resolveCanonicalParty(ctx, order.party_id);
    if (!party || party.erased_at !== null) return { outcome: 'skipped_invalid_phone' };
    const consents = await resolvePartyZnsConsents(ctx, [party]);
    const consent = consents.get(party.id);
    if (!consent || !consent.validPhone || !consent.phoneHash) return { outcome: 'skipped_invalid_phone' };
    if (!consent.proven) return { outcome: 'skipped_unproven_consent' };

    const prior = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_send')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .where('notice_type', '=', input.noticeType)
      .where('lead', '=', 'auto')
      .where('status', 'in', ['queued', 'sent', 'unknown'])
      .executeTakeFirst();
    if (prior) return { outcome: 'skipped_duplicate' };

    const monthKey = znsMonthKey(ctx.now);
    if ((await monthPhoneSendCount(ctx, monthKey, consent.phoneHash)) >= BOOKING_ZNS_PER_PHONE_MONTHLY_MAX) {
      return { outcome: 'skipped_phone_cap' };
    }

    const usage = await monthSpentVnd(ctx, monthKey);
    const unit = money(template.unit_cost_vnd);
    const cap = money(config.monthly_cap_vnd);
    if (money(usage.spent).plus(unit).greaterThan(cap)) {
      await notifyZnsCapReached(ctx, monthKey, usage.spent, formatMoney2(cap));
      ctx.audit({ orderId: order.id, noticeType: input.noticeType, outcome: 'skipped_cap', monthKey });
      return { outcome: 'skipped_cap' };
    }

    const costVnd = formatMoney2(unit);
    try {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.booking_zns_send')
        .values({
          org_id: ctx.orgId,
          booking_id: null,
          order_id: order.id,
          shipment_id: shipmentId,
          notice_type: input.noticeType,
          channel_connection_id: config.channel_connection_id,
          template_id: template.template_id,
          month_key: monthKey,
          lead: 'auto',
          cost_vnd: costVnd,
          status: 'queued',
          requested_by: null,
          phone_hash: consent.phoneHash,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await ctx.emit(BOOKING_ZNS_REMIND_QUEUED_EVENT, { sendId: inserted.id, orderId: order.id, noticeType: input.noticeType });
      ctx.audit({ orderId: order.id, sendId: inserted.id, noticeType: input.noticeType, lead: 'auto', costVnd, monthKey });
      return { outcome: 'queued', sendId: inserted.id };
    } catch (error) {
      const pgErr = error as { code?: string; constraint?: string };
      if (pgErr?.code === '23505' && pgErr?.constraint === 'booking_zns_send_order_auto_uq') {
        return { outcome: 'skipped_duplicate' };
      }
      throw error;
    }
  },
});

async function checkOrgZnsCapReached(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
): Promise<{ monthKey: string; spentVnd: string; monthlyCapVnd: string } | null> {
  const config = await ctx.trx
    .selectFrom('ludy_crm.booking_zns_config')
    .select(['monthly_cap_vnd', 'unit_cost_vnd', 'enabled'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!config) return null;

  const monthKey = znsMonthKey(now);
  const usage = await monthSpentVnd(ctx, monthKey);
  const cap = money(config.monthly_cap_vnd);
  const spent = money(usage.spent);
  const templates = await ctx.trx
    .selectFrom('ludy_crm.order_zns_template')
    .select('unit_cost_vnd')
    .where('org_id', '=', ctx.orgId)
    .where('enabled', '=', true)
    .execute();

  const candidateUnits = [
    ...(config.enabled ? [money(config.unit_cost_vnd)] : []),
    ...templates.map((t) => money(t.unit_cost_vnd)),
  ];
  const atCap =
    spent.greaterThanOrEqualTo(cap) ||
    candidateUnits.some((unit) => spent.plus(unit).greaterThan(cap));
  if (!atCap) return null;
  return { monthKey, spentVnd: usage.spent, monthlyCapVnd: formatMoney2(cap) };
}

// Owner/admin command invoked after a manual or approved ZNS send hits BOOKING_ZNS_CAP_REACHED:
// verifies the cap is reached in DB and emits a zero-egress outbox signal so the worker runs crm.zns.cap_reached_notify in system context.
export const znsCapReachedReport = defineCommand({
  name: 'crm.zns.cap_reached_report',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  handler: async (ctx): Promise<{ reported: boolean; monthKey: string | null }> => {
    await lockOrgZnsCap(ctx);
    const reached = await checkOrgZnsCapReached(ctx, ctx.now);
    if (!reached) return { reported: false, monthKey: null };
    await ctx.emit(ZNS_CAP_REACHED_CHECK_EVENT, { monthKey: reached.monthKey });
    ctx.audit({ monthKey: reached.monthKey, reported: true });
    return { reported: true, monthKey: reached.monthKey };
  },
});

// System helper executed by the zero-egress CRM ZNS worker to write the once-per-month owner notification when the cap is reached.
// Re-reads real cap & spend from DB under the org cap lock (zero client-trusted figures) so notifyMembers runs in system context.
export const znsCapReachedNotify = defineCommand({
  name: 'crm.zns.cap_reached_notify',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ notified: number }> => {
    await lockOrgZnsCap(ctx);
    const reached = await checkOrgZnsCapReached(ctx, ctx.now);
    if (!reached) return { notified: 0 };

    const notified = await notifyZnsCapReached(ctx, reached.monthKey, reached.spentVnd, reached.monthlyCapVnd);
    ctx.audit({ monthKey: reached.monthKey, notified });
    return { notified };
  },
});

export interface OrderZnsSendPayload {
  sendId: string;
  channelConnectionId: string;
  templateId: string;
  phone: string;
  templateData: Record<string, string>;
}

// System read used only by the ZNS delivery worker to re-verify all guards and render the fixed template map right before calling Zalo.
// Re-verifies: send still queued, template still enabled, channel active, order still confirmed, proven consent still valid,
// and shared monthly VND cap not exceeded (handles late owner cap reduction, consent revocation, erasure, or disable).
export const orderZnsSendRead = defineQuery({
  name: 'crm.order.zns_send_read',
  input: z.strictObject({ sendId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<OrderZnsSendPayload | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_send as s')
      .innerJoin('ludy_crm.booking_zns_config as cfg', 'cfg.org_id', 's.org_id')
      .innerJoin('ludy_kernel.channel_connection as cc', (join) => join.onRef('cc.org_id', '=', 's.org_id').onRef('cc.id', '=', 's.channel_connection_id'))
      .innerJoin('ludy_crm.order_zns_template as tmpl', (join) => join.onRef('tmpl.org_id', '=', 's.org_id').onRef('tmpl.notice_type', '=', 's.notice_type'))
      .innerJoin('ludy_crm.sales_order as o', (join) => join.onRef('o.org_id', '=', 's.org_id').onRef('o.id', '=', 's.order_id'))
      .innerJoin('ludy_kernel.tenant as t', 't.org_id', 's.org_id')
      .leftJoin('ludy_crm.sales_order_shipment as sh', (join) => join.onRef('sh.org_id', '=', 's.org_id').onRef('sh.id', '=', 's.shipment_id'))
      .select([
        's.id as send_id',
        's.status as send_status',
        's.claimed_at as send_claimed_at',
        's.month_key',
        's.created_at as send_created_at',
        's.phone_hash as send_phone_hash',
        's.shipment_id',
        's.channel_connection_id',
        's.template_id',
        's.notice_type',
        'cfg.monthly_cap_vnd',
        'cc.provider as channel_provider',
        'cc.status as channel_status',
        'tmpl.enabled as template_enabled',
        'tmpl.template_id as current_template_id',
        'tmpl.updated_at as template_updated_at',
        'tmpl.param_map',
        'o.id as order_id',
        'o.party_id',
        'o.status as order_status',
        'o.number as order_number',
        'o.buyer_name',
        'o.total as order_total',
        'o.currency as order_currency',
        'o.order_date',
        'sh.tracking_code',
        'sh.carrier',
        'sh.status as shipment_status',
        't.name as business_name',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.sendId.toLowerCase())
      .where('s.order_id', 'is not', null)
      .executeTakeFirst();

    if (!row || row.send_status !== 'queued' || row.send_claimed_at !== null || !row.template_enabled || !row.notice_type) return null;
    if (row.channel_provider !== 'zalo_oa' || row.channel_status !== 'active') return null;
    if (row.order_status !== 'confirmed') return null;
    // Refuse if the template or its param_map changed after this send was queued so template_id and param_map never mismatch.
    if (row.current_template_id !== row.template_id) return null;
    if (new Date(row.template_updated_at).getTime() > new Date(row.send_created_at).getTime()) return null;

    // Refuse stale cross-month queued sends so they never bypass the new month's shared cap or per-phone ceiling.
    const currentMonthKey = znsMonthKey(new Date());
    if (row.month_key !== currentMonthKey) return null;

    // Re-verify shared monthly VND cap (including this queued row) in case owner lowered the cap after queueing.
    const usage = await monthSpentVnd(ctx, currentMonthKey);
    if (money(usage.spent).greaterThan(money(row.monthly_cap_vnd))) return null;

    const party = await resolveCanonicalParty(ctx, row.party_id);
    if (!party || party.erased_at !== null) return null;
    const consents = await resolvePartyZnsConsents(ctx, [party]);
    const consent = consents.get(party.id);
    if (!consent || !consent.proven || !consent.normalizedPhone) return null;
    // Bind send to the exact phone_hash reserved at queue time so changing phone after queueing cannot bypass the new phone's ceiling.
    if (row.send_phone_hash && consent.phoneHash !== row.send_phone_hash) return null;

    let trackingCode = '';
    let carrierName = 'GHN';
    if (row.shipment_id) {
      const inactive = row.shipment_status === null || (INACTIVE_SHIPMENT_STATUSES as readonly string[]).includes(row.shipment_status);
      if (row.notice_type === 'order_shipped' && (inactive || !row.tracking_code || row.tracking_code.trim() === '')) {
        return null;
      }
      if (!inactive && row.tracking_code) {
        trackingCode = row.tracking_code;
        carrierName = row.carrier ? shippingCarrierLabel(row.carrier) : 'GHN';
      }
    }
    if (row.notice_type === 'order_shipped' && !trackingCode) {
      const latest = await resolveOrderShipmentForZns(ctx, row.order_id);
      if (!latest) return null;
      trackingCode = latest.tracking_code;
      carrierName = shippingCarrierLabel(latest.carrier);
    }
    if (row.notice_type === 'order_delivered') {
      if (!(await isOrderDeliveredForZns(ctx, row.order_id, row.shipment_id))) return null;
    }

    const templateData = buildOrderZnsTemplateData({
      paramMap: row.param_map,
      orderNumber: row.order_number,
      customerName: (row.buyer_name ?? 'Quý khách').trim() || 'Quý khách',
      orderTotal: row.order_total,
      orderCurrency: row.order_currency,
      orderDate: typeof row.order_date === 'string' ? row.order_date.slice(0, 10) : new Date(row.order_date).toISOString().slice(0, 10),
      trackingCode,
      carrierName,
      businessName: row.business_name,
    });
    if (Object.keys(templateData).length === 0) return null;

    return {
      sendId: row.send_id,
      channelConnectionId: row.channel_connection_id,
      templateId: row.template_id,
      phone: consent.normalizedPhone,
      templateData,
    };
  },
});

// Read-only MCP query `crm.mcp.zns_status` (`ludy_zns_status`, R0, ludy.read):
// Returns the shared monthly VND cap, spend/remaining this month (decimal strings), counts, and enabled order notice types.
// Company grant of an owner or admin ONLY (refuses non-MCP callers and member-bound grants with 403).
// Never returns customer PII, phone numbers, template text, or channel tokens.
export const mcpZnsStatus = defineQuery({
  name: 'crm.mcp.zns_status',
  input: z.strictObject({}),
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<McpZnsStatus> => {
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được truy vấn này');
    }
    if (ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quyền kết nối cấp công ty mới xem được trạng thái Zalo ZNS');
    }
    const monthKey = znsMonthKey(new Date());
    const config = await loadSharedCapConfig(ctx);
    const usage = await monthSpentVnd(ctx, monthKey);
    const templates = await loadTemplateRows(ctx);
    const cap = config ? money(config.monthly_cap_vnd) : null;
    const remaining = cap ? cap.minus(money(usage.spent)) : null;
    const enabledOrderNoticeTypes = templates.filter((t) => t.configured && t.enabled).map((t) => t.noticeType);
    const costOf = (type: OrderZnsNoticeType): string | null => {
      const t = templates.find((item) => item.noticeType === type);
      return t?.configured && t.enabled ? t.unitCostVnd : null;
    };
    let channelActive = Boolean(config && config.channel_provider === 'zalo_oa' && config.channel_status === 'active');
    if (!config) {
      const activeZalo = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'zalo_oa')
        .where('status', '=', 'active')
        .limit(1)
        .executeTakeFirst();
      channelActive = Boolean(activeZalo);
    }
    return {
      configured: Boolean(config),
      channelActive,
      bookingRemindersEnabled: Boolean(config?.enabled),
      enabledOrderNoticeTypes,
      monthKey,
      monthlyCapVnd: cap ? formatMoney2(cap) : null,
      spentVnd: usage.spent,
      remainingVnd: remaining ? formatMoney2(remaining.lessThan(0) ? money('0') : remaining) : '0.00',
      sentCount: usage.sent,
      queuedCount: usage.queued,
      failedCount: usage.failed,
      unknownCount: usage.unknown,
      orderNoticeCostsVnd: {
        order_confirmed: costOf('order_confirmed'),
        order_shipped: costOf('order_shipped'),
        order_delivered: costOf('order_delivered'),
      },
    };
  },
});

export const orderZnsCommands = [
  znsSharedCapSet,
  orderZnsTemplateSet,
  orderZnsTemplateDisable,
  partyConfirmZnsConsent,
  partyRevokeZnsConsent,
  orderZnsNotify,
  orderZnsAutoQueue,
  znsCapReachedReport,
  znsCapReachedNotify,
];

export const orderZnsQueries = [
  orderZnsTemplatesGet,
  orderZnsPanelGet,
  orderZnsSendRead,
  mcpZnsStatus,
];
