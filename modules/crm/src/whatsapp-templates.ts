// SPDX-License-Identifier: AGPL-3.0-only
// WhatsApp Business outbound templates under a strict monthly VND spend cap with proven PDPL consent (#9795):
// - Four fixed server-owned notice types: booking_confirmation, booking_reminder, order_confirmation, payment_receipt.
//   Never arbitrary free-form customer blasting; parameter values come strictly from server-owned DB fields.
// - Per-org master switch (default OFF) and monthly VND cap (default 0.00 VND) managed by owner/admin with fresh MFA.
// - Atomic monthly VND spend reservation under org advisory lock inside Runtime.execute() using PostgreSQL NUMERIC(18,2)
//   and @ludy/l10n-vn money() (decimal.js) - zero JS floating-point arithmetic.
// - Permanent provider refusals settle as 'failed' (refunding the monthly VND cap); ambiguous/5xx/network/stale outcomes
//   settle as 'unknown' (continuing to count toward the monthly VND cap).
// - Explicit PDPL opt-in consent required + opt-out revocation suppression + erased party (erased_at IS NULL) refusal.
// - Works 100% with AI off and in local docker compose up (stub transport when no WhatsApp Cloud API credentials are present).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { mailAddressHash, resolvePartyWhatsAppConsents, whatsappPhoneHashInput } from '@ludy/kernel';
import {
  WHATSAPP_TEMPLATE_CONSENT_VERSION,
  WHATSAPP_TEMPLATE_NOTICE_TYPES,
  WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX,
  normalizeWhatsAppPhone,
  zId,
  zPartyWhatsAppConsentAction,
  zWhatsAppTemplateConfigSet,
  zWhatsAppTemplateDisable,
  zWhatsAppTemplateParamMap,
  zWhatsAppTemplateSend,
  zWhatsAppTemplateSet,
  type McpWhatsAppTemplateStatus,
  type SalesOrderSettlement,
  type WhatsAppTemplateConfigView,
  type WhatsAppTemplateNoticeType,
  type WhatsAppTemplateParamMap,
  type WhatsAppTemplateParamSource,
  type WhatsAppTemplateSendView,
  type WhatsAppTemplateView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { formatMoney2, formatOrderAmountDisplay, znsMonthKey } from './booking-zns.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];

export const WHATSAPP_TEMPLATE_SEND_QUEUED_EVENT = 'crm.whatsapp.template_send_queued';
const WHATSAPP_STALE_BATCH = 100;
const WHATSAPP_UNCLAIMED_TIMEOUT_HOURS = 6;

// Local/dev/test stub transport is strictly opt-in and unconditionally refused in production.
export function isWhatsAppTemplateStubAllowed(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.LUDY_WHATSAPP_TEMPLATE_STUB === '1'
    || process.env.WHATSAPP_TEMPLATE_STUB === '1'
    || process.env.NODE_ENV === 'test'
    || Boolean(process.env.VITEST)
  );
}
export const WHATSAPP_TEMPLATE_QUEUED_TIMEOUT_MINUTES = 30;
export const WHATSAPP_TEMPLATE_STALE_ORGS_BATCH = 200;

const DEFAULT_UNIT_COST_VND = '350.00';

const DEFAULT_TEMPLATES: Record<
  WhatsAppTemplateNoticeType,
  {
    templateName: string;
    languageCode: string;
    displayName: string;
    templatePreview: string;
    paramMap: WhatsAppTemplateParamMap;
  }
> = {
  booking_confirmation: {
    templateName: 'ludy_booking_confirm_v1',
    languageCode: 'vi',
    displayName: 'Xác nhận lịch hẹn',
    templatePreview: 'Xin chào {{1}}, lịch hẹn {{2}} vào lúc {{3}} tại {{4}} đã được xác nhận.',
    paramMap: {
      '1': 'customer_name',
      '2': 'booking_title',
      '3': 'booking_time',
      '4': 'business_name',
    },
  },
  booking_reminder: {
    templateName: 'ludy_booking_remind_v1',
    languageCode: 'vi',
    displayName: 'Nhắc lịch hẹn',
    templatePreview: 'Xin chào {{1}}, nhắc lịch hẹn {{2}} sắp diễn ra vào lúc {{3}} tại {{4}}.',
    paramMap: {
      '1': 'customer_name',
      '2': 'booking_title',
      '3': 'booking_time',
      '4': 'business_name',
    },
  },
  order_confirmation: {
    templateName: 'ludy_order_confirm_v1',
    languageCode: 'vi',
    displayName: 'Xác nhận đơn hàng',
    templatePreview: 'Xin chào {{1}}, đơn hàng {{2}} trị giá {{3}} ngày {{4}} đã được xác nhận.',
    paramMap: {
      '1': 'customer_name',
      '2': 'order_number',
      '3': 'order_total',
      '4': 'order_date',
    },
  },
  payment_receipt: {
    templateName: 'ludy_payment_receipt_v1',
    languageCode: 'vi',
    displayName: 'Biên nhận thanh toán',
    templatePreview: 'Xin chào {{1}}, {{2}} đã nhận thanh toán {{3}} cho đơn hàng {{4}}.',
    paramMap: {
      '1': 'customer_name',
      '2': 'business_name',
      '3': 'payment_amount',
      '4': 'receipt_reference',
    },
  },
};

const ALLOWED_SOURCES_BY_NOTICE: Record<WhatsAppTemplateNoticeType, readonly WhatsAppTemplateParamSource[]> = {
  booking_confirmation: ['customer_name', 'business_name', 'booking_time', 'booking_title'],
  booking_reminder: ['customer_name', 'business_name', 'booking_time', 'booking_title'],
  order_confirmation: ['customer_name', 'business_name', 'order_number', 'order_total', 'order_date'],
  // payment_date is intentionally excluded until Accounting settlement exposes an authoritative payment date.
  payment_receipt: ['customer_name', 'business_name', 'order_number', 'order_total', 'order_date', 'payment_amount', 'receipt_reference'],
};

function parseParamMap(raw: unknown, noticeType: WhatsAppTemplateNoticeType): WhatsAppTemplateParamMap {
  const parsed = zWhatsAppTemplateParamMap.safeParse(raw);
  return parsed.success ? parsed.data : { ...DEFAULT_TEMPLATES[noticeType].paramMap };
}

export function buildWhatsAppTemplateBodyParams(input: {
  noticeType: WhatsAppTemplateNoticeType;
  paramMap: unknown;
  customerName: string;
  businessName: string;
  bookingTime?: string;
  bookingTitle?: string;
  orderNumber?: string;
  orderTotal?: string | null;
  orderCurrency?: string | null;
  orderDate?: string;
  receiptAmountVnd?: string | null;
  receiptDate?: string | null;
}): string[] {
  const orderNumber = (input.orderNumber ?? '').trim();
  const fieldValues: Record<WhatsAppTemplateParamSource, string> = {
    customer_name: input.customerName,
    business_name: input.businessName,
    booking_time: input.bookingTime ?? '',
    booking_title: (input.bookingTitle ?? '').trim(),
    order_number: orderNumber,
    order_total: input.orderTotal ? formatOrderAmountDisplay(input.orderTotal, input.orderCurrency) : '',
    order_date: input.orderDate ?? '',
    payment_amount: input.receiptAmountVnd ? formatOrderAmountDisplay(input.receiptAmountVnd, 'VND') : '',
    payment_date: input.receiptDate ?? '',
    receipt_reference: orderNumber,
  };
  const paramMap = parseParamMap(input.paramMap, input.noticeType);
  const orderedKeys = Object.keys(paramMap).sort((a, b) => Number(a) - Number(b));
  return orderedKeys.map((k) => {
    const src = paramMap[k] as WhatsAppTemplateParamSource;
    const val = (fieldValues[src] ?? '').trim();
    return (val || '-').slice(0, 250);
  });
}

function formatVnDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(date);
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  return `${d}/${m}/${y}`;
}

async function lockPartyWhatsAppConsent(ctx: Pick<QueryContext, 'trx' | 'orgId'>, partyId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.whatsapp.consent:${ctx.orgId}:${partyId}`}, 0))`.execute(ctx.trx);
}

export async function lockOrgWhatsAppCap(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.whatsapp.template.cap:${ctx.orgId}`}, 0))`.execute(ctx.trx);
}

interface WhatsAppMonthUsage {
  spent: string;
  sent: number;
  queued: number;
  failed: number;
  unknown: number;
}

export async function whatsappMonthSpentVnd(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  monthKey: string,
): Promise<WhatsAppMonthUsage> {
  const { rows } = await sql<{
    spent: string;
    sent: number;
    queued: number;
    failed: number;
    unknown: number;
  }>`
    SELECT
      COALESCE(SUM(CASE WHEN status IN ('queued', 'sent', 'unknown') THEN cost_vnd ELSE 0 END), 0)::text AS spent,
      COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
      COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
      COUNT(*) FILTER (WHERE status = 'unknown')::int AS unknown
    FROM ludy_crm.whatsapp_template_send
    WHERE org_id = ${ctx.orgId}::uuid
      AND month_key = ${monthKey}`.execute(ctx.trx);
  const row = rows[0];
  return {
    spent: formatMoney2(money(row?.spent ?? '0')),
    sent: row?.sent ?? 0,
    queued: row?.queued ?? 0,
    failed: row?.failed ?? 0,
    unknown: row?.unknown ?? 0,
  };
}

async function whatsappMonthPhoneSendCount(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  monthKey: string,
  phoneHash: string,
): Promise<number> {
  const { rows } = await sql<{ count: number }>`
    SELECT COUNT(*)::int AS count
    FROM ludy_crm.whatsapp_template_send
    WHERE org_id = ${ctx.orgId}::uuid
      AND month_key = ${monthKey}
      AND phone_hash = ${phoneHash}
      AND status IN ('queued', 'sent', 'unknown')`.execute(ctx.trx);
  return rows[0]?.count ?? 0;
}

async function resolveCanonicalParty(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  partyId: string,
): Promise<{ id: string; name: string; phone: string | null; erased_at: Date | string | null } | null> {
  const { rows } = await sql<{ id: string; name: string; phone: string | null; erased_at: Date | string | null }>`
    SELECT p.id, p.name, p.phone, p.erased_at
    FROM ludy_kernel.party p0
    INNER JOIN ludy_kernel.party p
      ON p.org_id = p0.org_id
     AND p.id = COALESCE(p0.duplicate_of, p0.id)
    WHERE p0.org_id = ${ctx.orgId}::uuid
      AND p0.id = ${partyId}::uuid
    LIMIT 1`.execute(ctx.trx);
  return rows[0] ?? null;
}

async function loadConfigRow(ctx: Pick<QueryContext, 'trx' | 'orgId'>) {
  return ctx.trx
    .selectFrom('ludy_crm.whatsapp_template_config as cfg')
    .leftJoin('ludy_kernel.channel_connection as cc', (join) =>
      join.onRef('cc.org_id', '=', 'cfg.org_id').onRef('cc.id', '=', 'cfg.channel_connection_id'),
    )
    .select([
      'cfg.id',
      'cfg.enabled',
      'cfg.channel_connection_id',
      'cfg.monthly_cap_vnd',
      'cfg.default_unit_cost_vnd',
      'cfg.approved_at',
      'cfg.updated_at',
      'cc.display_name as channel_name',
      'cc.status as channel_status',
      'cc.provider as channel_provider',
    ])
    .where('cfg.org_id', '=', ctx.orgId)
    .executeTakeFirst();
}

async function loadTemplateRows(ctx: Pick<QueryContext, 'trx' | 'orgId'>, defaultUnitCostVnd: string): Promise<WhatsAppTemplateView[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.whatsapp_template')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .execute();
  const byType = new Map(rows.map((r) => [r.notice_type, r]));
  return WHATSAPP_TEMPLATE_NOTICE_TYPES.map((noticeType): WhatsAppTemplateView => {
    const row = byType.get(noticeType);
    const def = DEFAULT_TEMPLATES[noticeType];
    if (!row) {
      return {
        noticeType,
        configured: false,
        enabled: false,
        templateName: def.templateName,
        languageCode: def.languageCode,
        displayName: def.displayName,
        templatePreview: def.templatePreview,
        paramMap: { ...def.paramMap },
        unitCostVnd: defaultUnitCostVnd,
        approvedAt: null,
        updatedAt: null,
      };
    }
    return {
      noticeType,
      configured: true,
      enabled: row.enabled,
      templateName: row.template_name,
      languageCode: row.language_code,
      displayName: row.display_name,
      templatePreview: row.template_preview,
      paramMap: parseParamMap(row.param_map, noticeType),
      unitCostVnd: formatMoney2(money(row.unit_cost_vnd)),
      approvedAt: new Date(row.approved_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  });
}

// Read WhatsApp outbound template config, monthly VND cap usage, fixed templates, and recent sends.
export const whatsappTemplateConfigGet = defineQuery({
  name: 'crm.whatsapp.config',
  input: z.strictObject({}),
  access: ALL_ROLES,
  handler: async (ctx): Promise<WhatsAppTemplateConfigView> => {
    const monthKey = znsMonthKey(new Date());
    const [cfg, usage, sendRows] = await Promise.all([
      loadConfigRow(ctx),
      whatsappMonthSpentVnd(ctx, monthKey),
      ctx.trx
        .selectFrom('ludy_crm.whatsapp_template_send')
        .select([
          'id',
          'notice_type',
          'party_id',
          'booking_id',
          'order_id',
          'template_name',
          'language_code',
          'cost_vnd',
          'month_key',
          'status',
          'transport_mode',
          'provider_msg_id',
          'error_code',
          'created_at',
          'settled_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .orderBy('created_at', 'desc')
        .limit(20)
        .execute(),
    ]);

    const cap = money(cfg?.monthly_cap_vnd ?? '0.00');
    const defaultUnit = formatMoney2(money(cfg?.default_unit_cost_vnd ?? DEFAULT_UNIT_COST_VND));
    const spent = money(usage.spent);
    const remaining = cap.minus(spent);
    const remainingStr = formatMoney2(remaining.isNegative() ? money('0') : remaining);
    const channelActive = Boolean(cfg?.channel_connection_id && cfg.channel_provider === 'whatsapp' && cfg.channel_status === 'active');
    const transportMode: 'live' | 'stub' = cfg?.channel_connection_id ? 'live' : 'stub';
    const templates = await loadTemplateRows(ctx, defaultUnit);

    const recentSends: WhatsAppTemplateSendView[] = sendRows.map((s) => ({
      id: s.id,
      noticeType: s.notice_type,
      partyId: s.party_id,
      bookingId: s.booking_id,
      orderId: s.order_id,
      templateName: s.template_name,
      languageCode: s.language_code,
      costVnd: formatMoney2(money(s.cost_vnd)),
      monthKey: s.month_key,
      status: s.status,
      transportMode: s.transport_mode,
      providerMsgId: s.provider_msg_id,
      errorCode: s.error_code,
      createdAt: new Date(s.created_at).toISOString(),
      settledAt: s.settled_at ? new Date(s.settled_at).toISOString() : null,
    }));

    return {
      configured: Boolean(cfg),
      enabled: cfg?.enabled ?? false,
      channelConnectionId: cfg?.channel_connection_id ?? null,
      channelName: cfg?.channel_name ?? null,
      channelActive,
      transportMode,
      monthKey,
      monthlyCapVnd: formatMoney2(cap),
      defaultUnitCostVnd: defaultUnit,
      spentVnd: usage.spent,
      remainingVnd: remainingStr,
      sentCount: usage.sent,
      queuedCount: usage.queued,
      failedCount: usage.failed,
      unknownCount: usage.unknown,
      perPhoneMonthlyMax: WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX,
      approvedAt: cfg ? new Date(cfg.approved_at).toISOString() : null,
      updatedAt: cfg ? new Date(cfg.updated_at).toISOString() : null,
      templates,
      recentSends,
    };
  },
});

// Owner/admin (fresh MFA) configuration of the WhatsApp outbound template master switch, monthly VND cap, and optional channel connection.
export const whatsappTemplateConfigSet = defineCommand({
  name: 'crm.whatsapp.config_set',
  input: zWhatsAppTemplateConfigSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: GRANTORS,
  handler: async (ctx, input): Promise<{ id: string; enabled: boolean; monthlyCapVnd: string }> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thiết lập hạn mức mẫu WhatsApp');
    }
    const userId = ctx.actor.userId;
    const unit = money(input.defaultUnitCostVnd);
    const cap = money(input.monthlyCapVnd);
    if (unit.lessThanOrEqualTo(0)) {
      throw new DomainError('VALIDATION', 422, 'Chi phí dự kiến mỗi tin WhatsApp phải lớn hơn 0');
    }
    if (cap.isNegative()) {
      throw new DomainError('VALIDATION', 422, 'Hạn mức tháng không được âm');
    }
    if (input.enabled && cap.lessThan(unit)) {
      throw new DomainError('WHATSAPP_CAP_BELOW_UNIT', 422, 'Hạn mức tháng phải lớn hơn hoặc bằng chi phí một tin khi bật gửi mẫu WhatsApp');
    }

    const connId = input.channelConnectionId ? input.channelConnectionId.toLowerCase() : null;
    if (connId) {
      const conn = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'provider', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', connId)
        .executeTakeFirst();
      if (!conn || conn.provider !== 'whatsapp' || conn.status !== 'active') {
        throw new DomainError('WHATSAPP_CHANNEL_INACTIVE', 422, 'Cần chọn một kết nối WhatsApp Business đang hoạt động của tổ chức');
      }
    } else if (input.enabled && !isWhatsAppTemplateStubAllowed()) {
      throw new DomainError(
        'WHATSAPP_CHANNEL_REQUIRED',
        422,
        'Cần chọn một kết nối WhatsApp Business đang hoạt động trước khi bật gửi mẫu tin',
      );
    }

    await lockOrgWhatsAppCap(ctx);
    const unitStr = formatMoney2(unit);
    const capStr = formatMoney2(cap);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.whatsapp_template_config')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    let id: string;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.whatsapp_template_config')
        .set({
          enabled: input.enabled,
          channel_connection_id: connId,
          monthly_cap_vnd: capStr,
          default_unit_cost_vnd: unitStr,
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
        .insertInto('ludy_crm.whatsapp_template_config')
        .values({
          org_id: ctx.orgId,
          enabled: input.enabled,
          channel_connection_id: connId,
          monthly_cap_vnd: capStr,
          default_unit_cost_vnd: unitStr,
          approved_by: userId,
          approved_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      id = inserted.id;
    }

    ctx.audit({ configId: id, enabled: input.enabled, monthlyCapVnd: capStr, defaultUnitCostVnd: unitStr, transportMode: connId ? 'live' : 'stub' });
    return { id, enabled: input.enabled, monthlyCapVnd: capStr };
  },
});

// Owner/admin (fresh MFA) approval of one fixed WhatsApp Business template and its server-owned parameter map.
export const whatsappTemplateSet = defineCommand({
  name: 'crm.whatsapp.template_set',
  input: zWhatsAppTemplateSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: GRANTORS,
  handler: async (ctx, input): Promise<{ id: string; noticeType: WhatsAppTemplateNoticeType; enabled: boolean }> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để phê duyệt mẫu WhatsApp Business');
    }
    const userId = ctx.actor.userId;
    const unit = money(input.unitCostVnd);
    if (unit.lessThanOrEqualTo(0)) {
      throw new DomainError('VALIDATION', 422, 'Chi phí mỗi tin mẫu WhatsApp phải lớn hơn 0');
    }
    const allowedSources = ALLOWED_SOURCES_BY_NOTICE[input.noticeType];
    for (const source of Object.values(input.paramMap)) {
      if (!allowedSources.includes(source)) {
        throw new DomainError('VALIDATION', 422, `Trường dữ liệu "${source}" không áp dụng cho loại thông báo ${input.noticeType}`);
      }
    }

    await lockOrgWhatsAppCap(ctx);
    const unitStr = formatMoney2(unit);
    const paramMapJson = JSON.stringify(input.paramMap);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.whatsapp_template')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('notice_type', '=', input.noticeType)
      .executeTakeFirst();

    let id: string;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.whatsapp_template')
        .set({
          enabled: input.enabled,
          template_name: input.templateName,
          language_code: input.languageCode,
          display_name: input.displayName,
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
        .insertInto('ludy_crm.whatsapp_template')
        .values({
          org_id: ctx.orgId,
          notice_type: input.noticeType,
          enabled: input.enabled,
          template_name: input.templateName,
          language_code: input.languageCode,
          display_name: input.displayName,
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

    ctx.audit({ templateId: id, noticeType: input.noticeType, enabled: input.enabled, unitCostVnd: unitStr });
    return { id, noticeType: input.noticeType, enabled: input.enabled };
  },
});

// Owner/admin quick kill-switch for one fixed WhatsApp template (reducing spend needs no step-up).
export const whatsappTemplateDisable = defineCommand({
  name: 'crm.whatsapp.template_disable',
  input: zWhatsAppTemplateDisable,
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  handler: async (ctx, input): Promise<{ noticeType: WhatsAppTemplateNoticeType; enabled: false }> => {
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    await lockOrgWhatsAppCap(ctx);
    await ctx.trx
      .updateTable('ludy_crm.whatsapp_template')
      .set({
        enabled: false,
        ...(userId ? { updated_by: userId } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('notice_type', '=', input.noticeType)
      .execute();
    ctx.audit({ noticeType: input.noticeType, enabled: false });
    return { noticeType: input.noticeType, enabled: false };
  },
});

// Explicit PDPL opt-in confirmation for a customer's WhatsApp template notices (bound to org-keyed phone_hash).
export const partyConfirmWhatsAppConsent = defineCommand({
  name: 'crm.party.confirm_whatsapp_consent',
  input: zPartyWhatsAppConsentAction,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<{ partyId: string; consentProven: true; consentSource: 'manual' }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xác nhận được đồng ý PDPL của khách');
    const party = await resolveCanonicalParty(ctx, input.partyId.toLowerCase());
    if (!party) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy khách hàng');
    if (party.erased_at !== null) throw new DomainError('PARTY_ERASED', 409, 'Dữ liệu cá nhân của khách hàng này đã được xóa theo PDPL');
    const normalized = normalizeWhatsAppPhone(party.phone);
    if (!normalized) {
      throw new DomainError('WHATSAPP_PHONE_INVALID', 422, 'Khách hàng chưa có số điện thoại WhatsApp hợp lệ');
    }
    const phoneHash = await mailAddressHash(ctx, whatsappPhoneHashInput(ctx.orgId, normalized));
    // User-submitted confirmations always record 'manual'; 'whatsapp_opt_in' is reserved for inbound WhatsApp opt-in webhooks.
    const source = 'manual' as const;
    const userId = ctx.actor.userId;

    await lockPartyWhatsAppConsent(ctx, party.id);

    const prior = await ctx.trx
      .selectFrom('ludy_crm.party_whatsapp_consent')
      .select(['revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', party.id)
      .executeTakeFirst();
    const canOverrideRevoked = (ctx.role === 'owner' || ctx.role === 'admin') && hasFreshMfa(ctx.actor);
    if (prior?.revoked_at !== null && prior?.revoked_at !== undefined && !canOverrideRevoked) {
      throw new DomainError(
        'WHATSAPP_CONSENT_REVOKED_REQUIRES_ADMIN_MFA',
        403,
        'Khách đã thu hồi đồng ý WhatsApp trước đó; cần chủ sở hữu hoặc quản trị viên xác thực 2FA gần nhất để ghi nhận đồng ý mới',
      );
    }

    if (canOverrideRevoked) {
      await ctx.trx
        .insertInto('ludy_crm.party_whatsapp_consent')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          phone_hash: phoneHash,
          consent_version: WHATSAPP_TEMPLATE_CONSENT_VERSION,
          consent_source: source,
          consented_at: ctx.now,
          confirmed_by: userId,
          confirmed_at: ctx.now,
          revoked_at: null,
          revoked_by: null,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'party_id']).doUpdateSet({
            phone_hash: phoneHash,
            consent_version: WHATSAPP_TEMPLATE_CONSENT_VERSION,
            consent_source: source,
            consented_at: ctx.now,
            confirmed_by: userId,
            confirmed_at: ctx.now,
            revoked_at: null,
            revoked_by: null,
          }),
        )
        .execute();
    } else {
      const { rows: upserted } = await sql<{ party_id: string }>`
        INSERT INTO ludy_crm.party_whatsapp_consent (
          org_id, party_id, phone_hash, consent_version, consent_source,
          consented_at, confirmed_by, confirmed_at, revoked_at, revoked_by
        )
        VALUES (
          ${ctx.orgId}::uuid, ${party.id}::uuid, ${phoneHash}, ${WHATSAPP_TEMPLATE_CONSENT_VERSION}, ${source},
          ${ctx.now}, ${userId}::uuid, ${ctx.now}, NULL, NULL
        )
        ON CONFLICT (org_id, party_id) DO UPDATE
        SET phone_hash = EXCLUDED.phone_hash,
            consent_version = EXCLUDED.consent_version,
            consent_source = EXCLUDED.consent_source,
            consented_at = EXCLUDED.consented_at,
            confirmed_by = EXCLUDED.confirmed_by,
            confirmed_at = EXCLUDED.confirmed_at
        WHERE ludy_crm.party_whatsapp_consent.revoked_at IS NULL
        RETURNING party_id`.execute(ctx.trx);
      if (upserted.length === 0) {
        throw new DomainError(
          'WHATSAPP_CONSENT_REVOKED_REQUIRES_ADMIN_MFA',
          403,
          'Khách đã thu hồi đồng ý WhatsApp trước đó; cần chủ sở hữu hoặc quản trị viên xác thực 2FA gần nhất để ghi nhận đồng ý mới',
        );
      }
    }

    ctx.audit({
      partyId: party.id,
      consentSource: source,
      consentVersion: WHATSAPP_TEMPLATE_CONSENT_VERSION,
      ...(prior?.revoked_at ? { previousRevokedAt: prior.revoked_at.toISOString() } : {}),
    });
    return { partyId: party.id, consentProven: true, consentSource: source };
  },
});

// Explicit PDPL opt-out / consent revocation for WhatsApp templates (always suppresses future sends).
export const partyRevokeWhatsAppConsent = defineCommand({
  name: 'crm.party.revoke_whatsapp_consent',
  input: z.strictObject({ partyId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<{ partyId: string; revoked: true }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thu hồi được đồng ý của khách');
    const party = await resolveCanonicalParty(ctx, input.partyId.toLowerCase());
    if (!party) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy khách hàng');
    if (party.erased_at !== null) throw new DomainError('PARTY_ERASED', 409, 'Dữ liệu cá nhân của khách hàng này đã được xóa theo PDPL');
    const userId = ctx.actor.userId;

    await lockPartyWhatsAppConsent(ctx, party.id);

    const normalized = normalizeWhatsAppPhone(party.phone);
    const hashInput = normalized ? whatsappPhoneHashInput(ctx.orgId, normalized) : `wa_tpl:revoked:${ctx.orgId}:${party.id}`;
    const phoneHash = await mailAddressHash(ctx, hashInput);
    await ctx.trx
      .insertInto('ludy_crm.party_whatsapp_consent')
      .values({
        org_id: ctx.orgId,
        party_id: party.id,
        phone_hash: phoneHash,
        consent_version: WHATSAPP_TEMPLATE_CONSENT_VERSION,
        consent_source: 'manual',
        consented_at: ctx.now,
        confirmed_by: userId,
        confirmed_at: ctx.now,
        revoked_at: ctx.now,
        revoked_by: userId,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'party_id']).doUpdateSet({
          revoked_at: ctx.now,
          revoked_by: userId,
        }),
      )
      .execute();

    ctx.audit({ partyId: party.id, revoked: true });
    return { partyId: party.id, revoked: true };
  },
});

// Reserve monthly VND cap atomically inside Runtime.execute() and queue ONE fixed WhatsApp Business template send.
// Runs directly for human staff (AI-off experience) OR via crm.whatsapp.template_send_approved once a human approves Dy's proposal.
export const whatsappTemplateSend = defineCommand({
  name: 'crm.whatsapp.template_send',
  input: zWhatsAppTemplateSend,
  risk: 'R2',
  sideEffect: 'external',
  access: GRANTORS,
  target: (input) =>
    input.bookingId
      ? { type: 'crm.booking', id: input.bookingId }
      : { type: 'crm.sales_order', id: input.orderId as string },
  handler: async (
    ctx,
    input,
  ): Promise<{
    sendId: string;
    status: 'queued' | 'sent' | 'simulated' | 'unknown';
    costVnd: string;
    monthKey: string;
    transportMode: 'live' | 'stub';
    deduplicated: boolean;
  }> => {
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    await lockOrgWhatsAppCap(ctx);

    const cfg = await loadConfigRow(ctx);
    if (!cfg || !cfg.enabled) {
      throw new DomainError('WHATSAPP_TEMPLATES_DISABLED', 409, 'Gửi mẫu WhatsApp Business đang tắt cho tổ chức');
    }

    const transportMode: 'live' | 'stub' = cfg.channel_connection_id ? 'live' : 'stub';
    if (!cfg.channel_connection_id && !isWhatsAppTemplateStubAllowed()) {
      throw new DomainError(
        'WHATSAPP_CHANNEL_REQUIRED',
        409,
        'Chưa chọn kết nối WhatsApp Business đang hoạt động cho tổ chức',
      );
    }
    if (cfg.channel_connection_id && (cfg.channel_provider !== 'whatsapp' || cfg.channel_status !== 'active')) {
      throw new DomainError('WHATSAPP_CHANNEL_INACTIVE', 409, 'Kết nối WhatsApp Business của tổ chức hiện không hoạt động');
    }

    const tmpl = await ctx.trx
      .selectFrom('ludy_crm.whatsapp_template')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('notice_type', '=', input.noticeType)
      .executeTakeFirst();
    if (!tmpl || !tmpl.enabled) {
      throw new DomainError('WHATSAPP_TEMPLATE_DISABLED', 409, 'Loại mẫu thông báo WhatsApp này chưa được bật');
    }

    let bookingId: string | null = null;
    let orderId: string | null = null;
    let rawPartyId: string | null = null;
    let receiptAmountVnd: string | null = null;
    let receiptDate: string | null = null;
    let defaultVersionSuffix: string | null = null;

    if (input.bookingId) {
      bookingId = input.bookingId.toLowerCase();
      const booking = await ctx.trx
        .selectFrom('ludy_crm.booking')
        .select(['id', 'status', 'party_id', 'starts_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', bookingId)
        .executeTakeFirst();
      if (!booking) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lịch hẹn');
      if (booking.status === 'cancelled') {
        throw new DomainError('WHATSAPP_TARGET_CANCELLED', 409, 'Không thể gửi thông báo WhatsApp cho lịch hẹn đã hủy');
      }
      if (new Date(booking.starts_at).getTime() <= ctx.now.getTime()) {
        throw new DomainError('WHATSAPP_BOOKING_PAST', 409, 'Không thể gửi thông báo lịch hẹn WhatsApp cho lịch đã bắt đầu hoặc đã qua');
      }
      defaultVersionSuffix = new Date(booking.starts_at).toISOString();
      rawPartyId = booking.party_id;
    } else if (input.orderId) {
      orderId = input.orderId.toLowerCase();
      const order = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['id', 'status', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', orderId)
        .executeTakeFirst();
      if (!order) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đơn hàng');
      if (order.status === 'cancelled') {
        throw new DomainError('WHATSAPP_TARGET_CANCELLED', 409, 'Không thể gửi thông báo WhatsApp cho đơn hàng đã hủy');
      }
      if (order.status !== 'confirmed') {
        throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Đơn hàng chưa được xác nhận nên chưa thể gửi thông báo WhatsApp');
      }
      if (input.noticeType === 'payment_receipt') {
        // Payment receipts require verified recorded payment in Accounting; never fabricate a receipt from an unpaid order.
        let settlement: SalesOrderSettlement | null = null;
        try {
          const res = await ctx.query<SalesOrderSettlement>('finance.sales_order.settlement', { orderIds: [orderId] });
          settlement = res.status === 'ok' ? res.value : null;
        } catch {
          settlement = null;
        }
        const item = settlement?.items.find((i) => i.orderId.toLowerCase() === orderId);
        if (!item || (item.state !== 'paid' && item.state !== 'partly_paid') || item.estimated) {
          throw new DomainError(
            'WHATSAPP_PAYMENT_NOT_RECORDED',
            409,
            'Chưa có khoản thanh toán xác nhận trong Kế toán cho đơn hàng này; không thể gửi biên nhận thanh toán',
          );
        }
        const paidAmount = money(item.issuedTotal).minus(money(item.openAmount));
        if (paidAmount.lessThanOrEqualTo(0)) {
          throw new DomainError(
            'WHATSAPP_PAYMENT_NOT_RECORDED',
            409,
            'Chưa có khoản thanh toán xác nhận trong Kế toán cho đơn hàng này; không thể gửi biên nhận thanh toán',
          );
        }
        receiptAmountVnd = formatMoney2(paidAmount);
        receiptDate = formatVnDate(ctx.now);
        defaultVersionSuffix = receiptAmountVnd;
      }
      rawPartyId = order.party_id;
    }

    if (!rawPartyId) {
      throw new DomainError('WHATSAPP_NO_PARTY', 422, 'Bản ghi chưa được liên kết với hồ sơ khách hàng');
    }

    const party = await resolveCanonicalParty(ctx, rawPartyId);
    if (!party) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy khách hàng');
    if (party.erased_at !== null) {
      throw new DomainError('PARTY_ERASED', 409, 'Khách hàng đã xóa dữ liệu cá nhân theo PDPL; không được gửi tin nhắn');
    }

    const consents = await resolvePartyWhatsAppConsents(ctx, [party]);
    const consent = consents.get(party.id);
    if (consent?.revoked) {
      throw new DomainError('WHATSAPP_CONSENT_REVOKED', 409, 'Khách hàng đã từ chối hoặc thu hồi đồng ý nhận thông báo WhatsApp');
    }
    if (!consent || !consent.validPhone) {
      throw new DomainError('WHATSAPP_PHONE_INVALID', 422, 'Khách hàng chưa có số điện thoại WhatsApp hợp lệ');
    }
    if (!consent.proven || !consent.phoneHash) {
      throw new DomainError('WHATSAPP_CONSENT_REQUIRED', 409, 'Cần xác nhận đồng ý PDPL của khách trước khi gửi mẫu WhatsApp');
    }

    const monthKey = znsMonthKey(ctx.now);
    const targetId = bookingId ?? (orderId as string);
    // Always scope caller-supplied idempotency keys to noticeType + targetId so reusing a key across different orders or bookings never suppresses a real send.
    // Default keys include target version (booking startsAt or verified receipt paid amount) so rescheduled bookings or new partial payments send cleanly.
    const idempotencyKey = input.idempotencyKey
      ? `${input.noticeType}:${targetId}:${input.idempotencyKey}`
      : `${input.noticeType}:${targetId}:${defaultVersionSuffix ?? monthKey}`;

    const existing = await ctx.trx
      .selectFrom('ludy_crm.whatsapp_template_send')
      .select(['id', 'status', 'cost_vnd', 'month_key', 'transport_mode', 'notice_type', 'booking_id', 'order_id'])
      .where('org_id', '=', ctx.orgId)
      .where('idempotency_key', '=', idempotencyKey)
      .where('status', 'in', ['queued', 'sent', 'simulated', 'unknown'])
      .executeTakeFirst();
    if (
      existing
      && (existing.status === 'queued' || existing.status === 'sent' || existing.status === 'simulated' || existing.status === 'unknown')
    ) {
      if (existing.notice_type !== input.noticeType || existing.booking_id !== bookingId || existing.order_id !== orderId) {
        throw new DomainError('CONFLICT', 409, 'Khóa chống trùng lặp đã được sử dụng cho một thông báo khác');
      }
      return {
        sendId: existing.id,
        status: existing.status,
        costVnd: formatMoney2(money(existing.cost_vnd)),
        monthKey: existing.month_key,
        transportMode: existing.transport_mode,
        deduplicated: true,
      };
    }

    const phoneCount = await whatsappMonthPhoneSendCount(ctx, monthKey, consent.phoneHash);
    if (phoneCount >= WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX) {
      throw new DomainError('WHATSAPP_PHONE_MONTHLY_LIMIT', 409, 'Số điện thoại này đã đạt giới hạn nhận tin mẫu WhatsApp trong tháng', {
        monthKey,
        limit: WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX,
      });
    }

    const unitCost = money(tmpl.unit_cost_vnd);
    const monthlyCap = money(cfg.monthly_cap_vnd);
    const usage = await whatsappMonthSpentVnd(ctx, monthKey);
    const projected = money(usage.spent).plus(unitCost);
    if (projected.greaterThan(monthlyCap)) {
      throw new DomainError(
        'WHATSAPP_MONTHLY_CAP_REACHED',
        409,
        'Đã đạt hạn mức chi tiêu mẫu WhatsApp trong tháng; việc gửi tạm dừng cho đến tháng sau hoặc khi quản trị viên tăng hạn mức',
        {
          monthKey,
          spentVnd: usage.spent,
          monthlyCapVnd: formatMoney2(monthlyCap),
          unitCostVnd: formatMoney2(unitCost),
        },
      );
    }

    const costStr = formatMoney2(unitCost);
    const inserted = await ctx.trx
      .insertInto('ludy_crm.whatsapp_template_send')
      .values({
        org_id: ctx.orgId,
        notice_type: input.noticeType,
        party_id: party.id,
        booking_id: bookingId,
        order_id: orderId,
        channel_connection_id: cfg.channel_connection_id,
        template_name: tmpl.template_name,
        language_code: tmpl.language_code,
        month_key: monthKey,
        idempotency_key: idempotencyKey,
        cost_vnd: costStr,
        receipt_amount_vnd: receiptAmountVnd,
        receipt_date: receiptDate,
        status: 'queued',
        transport_mode: transportMode,
        provider_msg_id: null,
        error_code: null,
        proposal_id: null,
        requested_by: userId,
        phone_hash: consent.phoneHash,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.emit(WHATSAPP_TEMPLATE_SEND_QUEUED_EVENT, {
      send_id: inserted.id,
      notice_type: input.noticeType,
      transport_mode: transportMode,
    });
    ctx.audit({
      sendId: inserted.id,
      noticeType: input.noticeType,
      costVnd: costStr,
      monthKey,
      transportMode,
    });

    return {
      sendId: inserted.id,
      status: 'queued',
      costVnd: costStr,
      monthKey,
      transportMode,
      deduplicated: false,
    };
  },
});

export interface WhatsAppTemplateWorkerPayload {
  sendId: string;
  transportMode: 'live' | 'stub';
  channelConnectionId: string | null;
  externalAccountId: string | null;
  phone: string;
  templateName: string;
  languageCode: string;
  bodyParams: string[];
}

// System read executed by the WhatsApp template delivery worker right before outbound egress.
// Re-verifies all guards (still queued/unclaimed, config & template still enabled & unchanged, same month,
// cap not exceeded, target not cancelled, party not erased, PDPL consent still proven & bound to same phone_hash).
export const whatsappTemplateSendRead = defineQuery({
  name: 'crm.whatsapp.template_send_read',
  input: z.strictObject({ sendId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<WhatsAppTemplateWorkerPayload | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.whatsapp_template_send as s')
      .innerJoin('ludy_crm.whatsapp_template_config as cfg', 'cfg.org_id', 's.org_id')
      .innerJoin('ludy_crm.whatsapp_template as tmpl', (join) =>
        join.onRef('tmpl.org_id', '=', 's.org_id').onRef('tmpl.notice_type', '=', 's.notice_type'),
      )
      .innerJoin('ludy_kernel.tenant as t', 't.org_id', 's.org_id')
      .leftJoin('ludy_kernel.channel_connection as cc', (join) =>
        join.onRef('cc.org_id', '=', 's.org_id').onRef('cc.id', '=', 's.channel_connection_id'),
      )
      .leftJoin('ludy_crm.booking as b', (join) =>
        join.onRef('b.org_id', '=', 's.org_id').onRef('b.id', '=', 's.booking_id'),
      )
      .leftJoin('ludy_crm.event_type as et', (join) =>
        join.onRef('et.org_id', '=', 'b.org_id').onRef('et.id', '=', 'b.event_type_id'),
      )
      .leftJoin('ludy_crm.sales_order as o', (join) =>
        join.onRef('o.org_id', '=', 's.org_id').onRef('o.id', '=', 's.order_id'),
      )
      .select([
        's.id as send_id',
        's.status as send_status',
        's.claimed_at as send_claimed_at',
        's.month_key',
        's.created_at as send_created_at',
        's.phone_hash as send_phone_hash',
        's.party_id',
        's.booking_id',
        's.order_id',
        's.notice_type',
        's.transport_mode',
        's.channel_connection_id',
        's.template_name',
        's.language_code',
        's.receipt_amount_vnd',
        's.receipt_date',
        'cfg.enabled as config_enabled',
        'cfg.channel_connection_id as config_channel_connection_id',
        'cfg.monthly_cap_vnd',
        'tmpl.enabled as template_enabled',
        'tmpl.template_name as current_template_name',
        'tmpl.language_code as current_language_code',
        'tmpl.updated_at as template_updated_at',
        'tmpl.param_map',
        'cc.provider as channel_provider',
        'cc.status as channel_status',
        'cc.external_account_id as channel_external_account_id',
        'b.status as booking_status',
        'b.visitor_name as booking_visitor_name',
        'b.starts_at as booking_starts_at',
        'b.time_zone as booking_time_zone',
        'et.title as booking_title',
        'o.status as order_status',
        'o.number as order_number',
        'o.buyer_name as order_buyer_name',
        'o.total as order_total',
        'o.currency as order_currency',
        'o.order_date',
        't.name as business_name',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.sendId.toLowerCase())
      .executeTakeFirst();

    if (!row || row.send_status !== 'queued' || row.send_claimed_at !== null) return null;
    if (!row.config_enabled || !row.template_enabled) return null;
    if (row.config_channel_connection_id !== row.channel_connection_id) return null;
    if (row.current_template_name !== row.template_name || row.current_language_code !== row.language_code) return null;
    if (new Date(row.template_updated_at).getTime() > new Date(row.send_created_at).getTime()) return null;

    if (row.transport_mode === 'live') {
      if (!row.channel_connection_id || row.channel_provider !== 'whatsapp' || row.channel_status !== 'active' || !row.channel_external_account_id) {
        return null;
      }
    }

    const currentMonthKey = znsMonthKey(new Date());
    if (row.month_key !== currentMonthKey) return null;

    const usage = await whatsappMonthSpentVnd(ctx, currentMonthKey);
    if (money(usage.spent).greaterThan(money(row.monthly_cap_vnd))) return null;

    if (row.booking_id) {
      if (!row.booking_status || row.booking_status === 'cancelled') return null;
      if (!row.booking_starts_at || new Date(row.booking_starts_at).getTime() <= Date.now()) return null;
    }
    if (row.order_id && row.order_status !== 'confirmed') return null;
    if (row.notice_type === 'payment_receipt' && (!row.receipt_amount_vnd || !row.receipt_date)) return null;

    const party = await resolveCanonicalParty(ctx, row.party_id);
    if (!party || party.erased_at !== null) return null;

    const consents = await resolvePartyWhatsAppConsents(ctx, [party]);
    const consent = consents.get(party.id);
    if (!consent || !consent.proven || consent.revoked || !consent.normalizedPhone) return null;
    if (consent.phoneHash !== row.send_phone_hash) return null;

    const bookingTime = row.booking_starts_at
      ? new Intl.DateTimeFormat('vi-VN', {
          timeZone: row.booking_time_zone || 'Asia/Ho_Chi_Minh',
          dateStyle: 'short',
          timeStyle: 'short',
        }).format(new Date(row.booking_starts_at))
      : '';
    const orderDate = row.order_date
      ? typeof row.order_date === 'string'
        ? row.order_date.slice(0, 10)
        : new Date(row.order_date).toISOString().slice(0, 10)
      : '';
    const customerName = (row.booking_visitor_name ?? row.order_buyer_name ?? party.name ?? 'Quý khách').trim() || 'Quý khách';
    const bodyParams = buildWhatsAppTemplateBodyParams({
      noticeType: row.notice_type,
      paramMap: row.param_map,
      customerName,
      businessName: row.business_name,
      bookingTime,
      bookingTitle: row.booking_title ?? '',
      orderNumber: row.order_number ?? '',
      orderTotal: row.order_total,
      orderCurrency: row.order_currency,
      orderDate,
      receiptAmountVnd: row.receipt_amount_vnd,
      receiptDate: row.receipt_date,
    });

    return {
      sendId: row.send_id,
      transportMode: row.transport_mode,
      channelConnectionId: row.channel_connection_id,
      externalAccountId: row.channel_external_account_id,
      phone: consent.normalizedPhone,
      templateName: row.template_name,
      languageCode: row.language_code,
      bodyParams,
    };
  },
});

// System claim executed immediately before outbound HTTP delivery (prevents duplicate dispatch and atomically
// re-verifies PDPL consent and non-erased party status inside the claim transaction).
export const whatsappTemplateSendClaim = defineCommand({
  name: 'crm.whatsapp.template_send_claim',
  input: z.strictObject({ sendId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ claimed: boolean }> => {
    const sendId = input.sendId.toLowerCase();
    const { rows: claimedRows } = await sql<{ id: string }>`
      UPDATE ludy_crm.whatsapp_template_send AS s
      SET claimed_at = ${ctx.now}
      FROM ludy_kernel.party AS p,
           ludy_crm.party_whatsapp_consent AS c
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND s.id = ${sendId}::uuid
        AND s.status = 'queued'
        AND s.claimed_at IS NULL
        AND p.org_id = s.org_id
        AND p.id = s.party_id
        AND p.erased_at IS NULL
        AND c.org_id = s.org_id
        AND c.party_id = s.party_id
        AND c.revoked_at IS NULL
        AND c.phone_hash = s.phone_hash
      RETURNING s.id`.execute(ctx.trx);
    if (claimedRows.length > 0) {
      return { claimed: true };
    }
    // If the row is still unclaimed and queued, consent was revoked or the party was erased between read and claim:
    // settle as failed immediately so the cap reservation is released and no outbound message is sent.
    const refused = await ctx.trx
      .updateTable('ludy_crm.whatsapp_template_send')
      .set({
        status: 'failed',
        error_code: 'CONSENT_OR_ERASURE_CHANGED',
        settled_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', sendId)
      .where('status', '=', 'queued')
      .where('claimed_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (refused) {
      ctx.audit({ sendId: refused.id, status: 'failed', errorCode: 'CONSENT_OR_ERASURE_CHANGED' });
    }
    return { claimed: false };
  },
});

// System settle after delivery attempt: 'failed' and 'simulated' release the reserved monthly VND cap; 'sent'/'unknown' keep it.
export const whatsappTemplateSendSettle = defineCommand({
  name: 'crm.whatsapp.template_send_settle',
  input: z.strictObject({
    sendId: zId,
    status: z.enum(['sent', 'simulated', 'failed', 'unknown']),
    providerMsgId: z.string().max(300).nullable().optional(),
    errorCode: z.string().max(80).nullable().optional(),
    onlyUnclaimed: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    const providerMsgId = input.status === 'sent' ? (input.providerMsgId ?? null) : null;
    let q = ctx.trx
      .updateTable('ludy_crm.whatsapp_template_send')
      .set({
        status: input.status,
        provider_msg_id: providerMsgId,
        error_code: input.errorCode ?? null,
        settled_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sendId.toLowerCase())
      .where('status', '=', 'queued');
    if (input.onlyUnclaimed) {
      q = q.where('claimed_at', 'is', null);
    }
    const updated = await q.returning('id').executeTakeFirst();
    if (updated) {
      ctx.audit({ sendId: updated.id, status: input.status, errorCode: input.errorCode ?? null });
    }
    return { settled: Boolean(updated) };
  },
});

// System stale sweep (batched, ordered):
// 1. Settles claimed-and-still-queued rows past WHATSAPP_TEMPLATE_QUEUED_TIMEOUT_MINUTES as 'unknown' (retains cap).
// 2. Settles long-unclaimed queued rows (past 6h or from a prior month) as 'failed' (releases cap and idempotency key).
export const whatsappTemplateStaleSettle = defineCommand({
  name: 'crm.whatsapp.template_stale_settle',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ settled: number }> => {
    const claimedCutoff = new Date(ctx.now.getTime() - WHATSAPP_TEMPLATE_QUEUED_TIMEOUT_MINUTES * 60_000);
    const unclaimedCutoff = new Date(ctx.now.getTime() - WHATSAPP_UNCLAIMED_TIMEOUT_HOURS * 3_600_000);
    const currentMonthKey = znsMonthKey(ctx.now);

    const { rows: claimedSettled } = await sql<{ id: string }>`
      WITH target AS (
        SELECT id
        FROM ludy_crm.whatsapp_template_send
        WHERE org_id = ${ctx.orgId}::uuid
          AND status = 'queued'
          AND claimed_at IS NOT NULL
          AND claimed_at < ${claimedCutoff}
        ORDER BY claimed_at ASC
        LIMIT ${WHATSAPP_STALE_BATCH}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ludy_crm.whatsapp_template_send AS s
      SET status = 'unknown',
          error_code = 'STALE_QUEUED',
          settled_at = ${ctx.now}
      FROM target
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND s.id = target.id
      RETURNING s.id`.execute(ctx.trx);

    const { rows: unclaimedSettled } = await sql<{ id: string }>`
      WITH target AS (
        SELECT id
        FROM ludy_crm.whatsapp_template_send
        WHERE org_id = ${ctx.orgId}::uuid
          AND status = 'queued'
          AND claimed_at IS NULL
          AND (created_at < ${unclaimedCutoff} OR month_key < ${currentMonthKey})
        ORDER BY created_at ASC
        LIMIT ${WHATSAPP_STALE_BATCH}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ludy_crm.whatsapp_template_send AS s
      SET status = 'failed',
          error_code = 'STALE_UNCLAIMED',
          settled_at = ${ctx.now}
      FROM target
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND s.id = target.id
      RETURNING s.id`.execute(ctx.trx);

    const total = claimedSettled.length + unclaimedSettled.length;
    if (total > 0) {
      ctx.audit({ settled: total, claimedUnknown: claimedSettled.length, unclaimedFailed: unclaimedSettled.length });
    }
    return { settled: total };
  },
});

// Read-only MCP query `crm.mcp.whatsapp_template_status` (`ludy_whatsapp_template_status`, R0, ludy.read):
// Returns monthly VND cap, spend/remaining (decimal strings), counts, and enabled notice types & unit costs.
// Owner/admin company grant ONLY (refuses browser sessions and member-bound grants with 403). Zero PII.
export const mcpWhatsAppTemplateStatus = defineQuery({
  name: 'crm.mcp.whatsapp_template_status',
  input: z.strictObject({}),
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<McpWhatsAppTemplateStatus> => {
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind !== 'company') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quyền truy cập MCP cấp tổ chức của chủ sở hữu hoặc quản trị viên mới đọc được hạn mức mẫu WhatsApp');
    }
    const monthKey = znsMonthKey(new Date());
    const [cfg, usage, tmplRows] = await Promise.all([
      loadConfigRow(ctx),
      whatsappMonthSpentVnd(ctx, monthKey),
      ctx.trx
        .selectFrom('ludy_crm.whatsapp_template')
        .select(['notice_type', 'enabled', 'unit_cost_vnd'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
    ]);

    const cap = money(cfg?.monthly_cap_vnd ?? '0.00');
    const spent = money(usage.spent);
    const remaining = cap.minus(spent);
    const remainingStr = formatMoney2(remaining.isNegative() ? money('0') : remaining);
    const channelActive = Boolean(cfg?.channel_connection_id && cfg.channel_provider === 'whatsapp' && cfg.channel_status === 'active');
    const transportMode: 'live' | 'stub' = cfg?.channel_connection_id ? 'live' : 'stub';

    const byType = new Map(tmplRows.map((r) => [r.notice_type, r]));
    const enabledNoticeTypes: WhatsAppTemplateNoticeType[] = [];
    const costOf = (t: WhatsAppTemplateNoticeType): string | null => {
      const row = byType.get(t);
      if (!row || !row.enabled) return null;
      enabledNoticeTypes.push(t);
      return formatMoney2(money(row.unit_cost_vnd));
    };

    const noticeCostsVnd = {
      booking_confirmation: costOf('booking_confirmation'),
      booking_reminder: costOf('booking_reminder'),
      order_confirmation: costOf('order_confirmation'),
      payment_receipt: costOf('payment_receipt'),
    };

    return {
      configured: Boolean(cfg),
      enabled: cfg?.enabled ?? false,
      channelActive,
      transportMode,
      monthKey,
      monthlyCapVnd: formatMoney2(cap),
      spentVnd: usage.spent,
      remainingVnd: remainingStr,
      sentCount: usage.sent,
      queuedCount: usage.queued,
      failedCount: usage.failed,
      unknownCount: usage.unknown,
      perPhoneMonthlyMax: WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX,
      enabledNoticeTypes,
      noticeCostsVnd,
    };
  },
});

export const whatsappTemplateCommands = [
  whatsappTemplateConfigSet,
  whatsappTemplateSet,
  whatsappTemplateDisable,
  partyConfirmWhatsAppConsent,
  partyRevokeWhatsAppConsent,
  whatsappTemplateSend,
  whatsappTemplateSendClaim,
  whatsappTemplateSendSettle,
  whatsappTemplateStaleSettle,
];

export const whatsappTemplateQueries = [
  whatsappTemplateConfigGet,
  whatsappTemplateSendRead,
  mcpWhatsAppTemplateStatus,
];
