// SPDX-License-Identifier: AGPL-3.0-only
// Zalo ZNS booking reminders within a monthly VND cap (#6829, owner decision 2026-12-06):
// - Owner approves one Zalo-approved booking reminder template once in Ludy and sets the monthly VND cap (step-up MFA).
// - Automatic reminders (24h and 1h before) queue a ZNS send inside crm.booking.remind even with AI off, only when the
//   booking carries recorded PDPL consent and a valid Vietnamese phone number, and only within the monthly cap.
// - One-off notices run through crm.booking.zns_remind (or Dy's proposal-only twin crm.booking.zns_remind_approved,
//   approved by an owner or admin in Ludy), always using the fixed approved template, never AI text.
// - Every money comparison uses @ludy/l10n-vn `money()` (decimal.js) and PostgreSQL NUMERIC under an org advisory lock.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  normalizeVietnamZnsPhone,
  zBookingZnsConfigSet,
  zBookingZnsRemind,
  zId,
  type BookingZnsConfigView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type CommandContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';

const ZNS_VN_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const BOOKING_ZNS_REMIND_QUEUED_EVENT = 'crm.booking.zns_remind_queued';

function formatMoney2(value: ReturnType<typeof money>): string {
  return value.toDecimalPlaces(2).toFixed(2);
}

export function znsMonthKey(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: ZNS_VN_TIMEZONE, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? now.toISOString().slice(0, 4);
  const month = parts.find((p) => p.type === 'month')?.value ?? now.toISOString().slice(5, 7);
  return `${year}-${month}`;
}

async function lockOrgZnsCap(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.booking.zns_cap:${ctx.orgId}`}, 0))`.execute(ctx.trx);
}

async function monthSpentVnd(ctx: Pick<CommandContext, 'trx' | 'orgId'>, monthKey: string): Promise<{ spent: string; sent: number; queued: number; failed: number }> {
  const { rows } = await sql<{ spent: string; sent: number; queued: number; failed: number }>`
    SELECT
      COALESCE(SUM(CASE WHEN status IN ('queued', 'sent', 'unknown') THEN cost_vnd ELSE 0 END), 0)::text AS spent,
      COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
      COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
    FROM ludy_crm.booking_zns_send
    WHERE org_id = ${ctx.orgId}::uuid AND month_key = ${monthKey}`.execute(ctx.trx);
  const r = rows[0];
  return {
    spent: formatMoney2(money(r?.spent ?? '0')),
    sent: r?.sent ?? 0,
    queued: r?.queued ?? 0,
    failed: r?.failed ?? 0,
  };
}

// Owner-only (with fresh MFA) approval of the Zalo ZNS booking reminder template and monthly VND cap.
export const bookingZnsConfigSet = defineCommand({
  name: 'crm.booking.zns_config_set',
  input: zBookingZnsConfigSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<{ id: string; enabled: boolean }> => {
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
          enabled: input.enabled,
          channel_connection_id: connId,
          template_id: input.templateId,
          template_name: input.templateName,
          template_preview: input.templatePreview,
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
          enabled: input.enabled,
          channel_connection_id: connId,
          template_id: input.templateId,
          template_name: input.templateName,
          template_preview: input.templatePreview,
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
    ctx.audit({ configId: id, enabled: input.enabled, templateId: input.templateId, unitCostVnd: unitStr, monthlyCapVnd: capStr });
    return { id, enabled: input.enabled };
  },
});

export const bookingZnsConfigDisable = defineCommand({
  name: 'crm.booking.zns_config_disable',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx): Promise<{ enabled: false }> => {
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    if (!userId) throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được tắt nhắc lịch Zalo ZNS');
    await lockOrgZnsCap(ctx);
    await ctx.trx
      .updateTable('ludy_crm.booking_zns_config')
      .set({ enabled: false, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .execute();
    ctx.audit({ enabled: false });
    return { enabled: false };
  },
});

export const bookingZnsConfigGet = defineQuery({
  name: 'crm.booking.zns_config',
  input: z.strictObject({}),
  access: ['owner', 'admin'],
  handler: async (ctx): Promise<BookingZnsConfigView> => {
    const monthKey = znsMonthKey(new Date());
    const [config, usage] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_crm.booking_zns_config as cfg')
        .leftJoin('ludy_kernel.channel_connection as cc', (join) => join.onRef('cc.org_id', '=', 'cfg.org_id').onRef('cc.id', '=', 'cfg.channel_connection_id'))
        .select([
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
        .executeTakeFirst(),
      monthSpentVnd(ctx, monthKey),
    ]);
    if (!config) {
      return {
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
        approvedAt: null,
        updatedAt: null,
      };
    }
    const cap = money(config.monthly_cap_vnd);
    const spent = money(usage.spent);
    const remaining = cap.minus(spent);
    return {
      configured: true,
      enabled: config.enabled,
      channelConnectionId: config.channel_connection_id,
      channelName: config.channel_name ?? null,
      channelActive: config.channel_provider === 'zalo_oa' && config.channel_status === 'active',
      templateId: config.template_id,
      templateName: config.template_name,
      templatePreview: config.template_preview,
      unitCostVnd: formatMoney2(money(config.unit_cost_vnd)),
      monthlyCapVnd: formatMoney2(cap),
      monthKey,
      spentVnd: usage.spent,
      remainingVnd: formatMoney2(remaining.lessThan(0) ? money('0') : remaining),
      sentCount: usage.sent,
      queuedCount: usage.queued,
      failedCount: usage.failed,
      approvedAt: new Date(config.approved_at).toISOString(),
      updatedAt: new Date(config.updated_at).toISOString(),
    };
  },
});

// One-off ZNS booking reminder run by an owner/admin (or via Dy's approved proposal twin crm.booking.zns_remind_approved).
// Always uses the org's owner-approved fixed template and checks PDPL consent + monthly VND cap under the org lock.
export const bookingZnsRemind = defineCommand({
  name: 'crm.booking.zns_remind',
  input: zBookingZnsRemind,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<{ sendId: string; status: 'queued'; costVnd: string; monthKey: string }> => {
    await lockOrgZnsCap(ctx);
    const config = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_config')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!config || !config.enabled) {
      throw new DomainError('BOOKING_ZNS_DISABLED', 409, 'Nhắc lịch hẹn qua Zalo ZNS chưa được bật cho tổ chức');
    }
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', config.channel_connection_id)
      .executeTakeFirst();
    if (!conn || conn.provider !== 'zalo_oa' || conn.status !== 'active') {
      throw new DomainError('BOOKING_ZNS_CHANNEL_INACTIVE', 409, 'Kết nối Zalo OA của nhắc lịch ZNS không còn hoạt động');
    }
    const booking = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['id', 'status', 'starts_at', 'phone', 'zns_consent_at', 'zns_consent_version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bookingId.toLowerCase())
      .forUpdate()
      .executeTakeFirst();
    if (!booking) throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn này');
    if (booking.status !== 'confirmed' || new Date(booking.starts_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('BOOKING_NOT_REMINDABLE', 409, 'Chỉ gửi nhắc lịch ZNS cho lịch hẹn đã xác nhận và chưa diễn ra');
    }
    if (!booking.zns_consent_at || !booking.zns_consent_version) {
      throw new DomainError('BOOKING_ZNS_NO_CONSENT', 422, 'Khách chưa ghi nhận đồng ý nhận tin nhắc lịch qua Zalo ZNS (PDPL)');
    }
    if (!normalizeVietnamZnsPhone(booking.phone)) {
      throw new DomainError('BOOKING_ZNS_INVALID_PHONE', 422, 'Lịch hẹn không có số điện thoại di động Việt Nam hợp lệ để gửi Zalo ZNS');
    }
    const monthKey = znsMonthKey(ctx.now);
    const usage = await monthSpentVnd(ctx, monthKey);
    const unit = money(config.unit_cost_vnd);
    const cap = money(config.monthly_cap_vnd);
    if (money(usage.spent).plus(unit).greaterThan(cap)) {
      throw new DomainError('BOOKING_ZNS_CAP_REACHED', 409, 'Đã đạt hạn mức chi tiêu Zalo ZNS trong tháng; việc gửi tạm dừng cho đến kỳ sau hoặc khi chủ sở hữu tăng hạn mức', {
        monthKey,
        spentVnd: usage.spent,
        monthlyCapVnd: formatMoney2(cap),
        unitCostVnd: formatMoney2(unit),
      });
    }
    const costVnd = formatMoney2(unit);
    const requesterId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const inserted = await ctx.trx
      .insertInto('ludy_crm.booking_zns_send')
      .values({
        org_id: ctx.orgId,
        booking_id: booking.id,
        channel_connection_id: config.channel_connection_id,
        template_id: config.template_id,
        month_key: monthKey,
        lead: 'one_off',
        cost_vnd: costVnd,
        status: 'queued',
        requested_by: requesterId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.emit(BOOKING_ZNS_REMIND_QUEUED_EVENT, { sendId: inserted.id, bookingId: booking.id });
    ctx.audit({ bookingId: booking.id, sendId: inserted.id, lead: 'one_off', costVnd, monthKey });
    return { sendId: inserted.id, status: 'queued', costVnd, monthKey };
  },
});

// Automatic ZNS reminder called from crm.booking.remind (system command, runs even when AI is off).
// Silently skips without failing email delivery when ZNS is disabled, consent is missing, or monthly cap is reached.
export async function maybeQueueAutoZnsReminder(
  ctx: CommandContext,
  booking: { id: string; phone: string | null; zns_consent_at: Date | string | null; zns_consent_version: string | null },
  lead: '24h' | '1h',
): Promise<'queued' | 'skipped_disabled' | 'skipped_channel_inactive' | 'skipped_no_consent' | 'skipped_invalid_phone' | 'skipped_duplicate' | 'skipped_cap'> {
  if (!booking.zns_consent_at || !booking.zns_consent_version) return 'skipped_no_consent';
  if (!normalizeVietnamZnsPhone(booking.phone)) return 'skipped_invalid_phone';
  await lockOrgZnsCap(ctx);
  const config = await ctx.trx
    .selectFrom('ludy_crm.booking_zns_config')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!config || !config.enabled) return 'skipped_disabled';
  const conn = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'provider', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', config.channel_connection_id)
    .executeTakeFirst();
  if (!conn || conn.provider !== 'zalo_oa' || conn.status !== 'active') return 'skipped_channel_inactive';
  const prior = await ctx.trx
    .selectFrom('ludy_crm.booking_zns_send')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('booking_id', '=', booking.id)
    .where('lead', '=', lead)
    .where('status', 'in', ['queued', 'sent', 'unknown'])
    .executeTakeFirst();
  if (prior) return 'skipped_duplicate';
  const monthKey = znsMonthKey(ctx.now);
  const usage = await monthSpentVnd(ctx, monthKey);
  const unit = money(config.unit_cost_vnd);
  const cap = money(config.monthly_cap_vnd);
  if (money(usage.spent).plus(unit).greaterThan(cap)) return 'skipped_cap';
  const costVnd = formatMoney2(unit);
  const inserted = await ctx.trx
    .insertInto('ludy_crm.booking_zns_send')
    .values({
      org_id: ctx.orgId,
      booking_id: booking.id,
      channel_connection_id: config.channel_connection_id,
      template_id: config.template_id,
      month_key: monthKey,
      lead,
      cost_vnd: costVnd,
      status: 'queued',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ctx.emit(BOOKING_ZNS_REMIND_QUEUED_EVENT, { sendId: inserted.id, bookingId: booking.id });
  return 'queued';
}

export interface BookingZnsSendPayload {
  sendId: string;
  channelConnectionId: string;
  templateId: string;
  phone: string;
  customerName: string;
  bookingTitle: string;
  startsAt: string;
  timeZone: string;
  businessName: string;
  location: string | null;
}

// System read used only by the ZNS delivery worker to fetch the queued send and normalized phone right before calling Zalo.
// Re-verifies kill-switch (`cfg.enabled`), booking status/future start time, PDPL consent, and valid Vietnamese phone so a
// late disable, cancel, or erasure never sends to Zalo.
export const bookingZnsSendRead = defineQuery({
  name: 'crm.booking.zns_send_read',
  input: z.strictObject({ sendId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<BookingZnsSendPayload | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_send as s')
      .innerJoin('ludy_crm.booking_zns_config as cfg', 'cfg.org_id', 's.org_id')
      .innerJoin('ludy_crm.booking as b', (join) => join.onRef('b.org_id', '=', 's.org_id').onRef('b.id', '=', 's.booking_id'))
      .innerJoin('ludy_crm.event_type as et', (join) => join.onRef('et.org_id', '=', 'b.org_id').onRef('et.id', '=', 'b.event_type_id'))
      .innerJoin('ludy_kernel.tenant as t', 't.org_id', 's.org_id')
      .select([
        's.id as send_id',
        's.status as send_status',
        's.channel_connection_id',
        's.template_id',
        'cfg.enabled as zns_enabled',
        'b.status as booking_status',
        'b.phone',
        'b.visitor_name',
        'b.starts_at',
        'b.time_zone',
        'b.zns_consent_at',
        'b.zns_consent_version',
        'et.title as booking_title',
        'et.location_value',
        't.name as business_name',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.sendId.toLowerCase())
      .executeTakeFirst();
    if (!row || row.send_status !== 'queued' || !row.zns_enabled) return null;
    if (row.booking_status !== 'confirmed' || new Date(row.starts_at).getTime() <= Date.now()) return null;
    if (!row.zns_consent_at || !row.zns_consent_version) return null;
    const phone = normalizeVietnamZnsPhone(row.phone);
    if (!phone) return null;
    return {
      sendId: row.send_id,
      channelConnectionId: row.channel_connection_id,
      templateId: row.template_id,
      phone,
      customerName: (row.visitor_name ?? 'Quý khách').trim() || 'Quý khách',
      bookingTitle: row.booking_title,
      startsAt: new Date(row.starts_at).toISOString(),
      timeZone: row.time_zone,
      businessName: row.business_name,
      location: row.location_value ?? null,
    };
  },
});

export const bookingZnsSendSettle = defineCommand({
  name: 'crm.booking.zns_send_settle',
  input: z.strictObject({
    sendId: zId,
    status: z.enum(['sent', 'failed', 'unknown']),
    providerMsgId: z.string().max(128).nullable().optional(),
    errorCode: z.string().max(64).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    const updated = await ctx.trx
      .updateTable('ludy_crm.booking_zns_send')
      .set({
        status: input.status,
        provider_msg_id: input.providerMsgId ?? null,
        error_code: input.errorCode ?? null,
        settled_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sendId.toLowerCase())
      .where('status', '=', 'queued')
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ sendId: input.sendId.toLowerCase(), status: input.status, ...(input.errorCode ? { errorCode: input.errorCode } : {}) });
    return { settled: Boolean(updated) };
  },
});

export const bookingZnsCommands = [bookingZnsConfigSet, bookingZnsConfigDisable, bookingZnsRemind, bookingZnsSendSettle];
export const bookingZnsQueries = [bookingZnsConfigGet, bookingZnsSendRead];
