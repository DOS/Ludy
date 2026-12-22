// SPDX-License-Identifier: AGPL-3.0-only
// Zalo ZNS booking reminders within a monthly VND cap (#6829, owner decision 2026-12-06):
// - Owner approves one Zalo-approved booking reminder template once in Ludy and sets the monthly VND cap (step-up MFA).
// - Automatic reminders (24h and 1h before) queue a ZNS send inside crm.booking.remind even with AI off, only when the
//   booking carries PROVEN PDPL consent (member confirmation or verified Zalo OA shared phone, #8197) and a valid
//   Vietnamese phone number, within both the per-phone monthly ceiling and the organization's monthly VND cap.
// - One-off notices run through crm.booking.zns_remind (or Dy's proposal-only twin crm.booking.zns_remind_approved,
//   approved by an owner or admin in Ludy), always using the fixed approved template, never AI text.
// - Every money comparison uses @ludy/l10n-vn `money()` (decimal.js) and PostgreSQL NUMERIC under an org advisory lock.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { mailAddressHash, notifyMembers, orgOwners } from '@ludy/kernel';
import {
  BOOKING_ZNS_CONSENT_VERSION,
  BOOKING_ZNS_PER_PHONE_MONTHLY_MAX,
  CURRENCY_MINOR_UNITS,
  isProvenZnsConsentSource,
  normalizeVietnamZnsPhone,
  zBookingConfirmZnsConsent,
  zBookingZnsConfigSet,
  zBookingZnsRemind,
  zId,
  type BookingZnsConfigView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';

const ZNS_VN_TIMEZONE = 'Asia/Ho_Chi_Minh';
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
export const BOOKING_ZNS_REMIND_QUEUED_EVENT = 'crm.booking.zns_remind_queued';

function znsPhoneCandidates(normalizedPhone: string): [string, string, string] {
  return [normalizedPhone, `0${normalizedPhone.slice(2)}`, `+${normalizedPhone}`];
}

// Batch-checks which normalized Vietnam ZNS phones (84xxxxxxxxx) match a live canonical party's verified phone
// contact_point linked to a live Zalo OA conversation identity (#8183 share-info card, #8197). Single query per page.
export async function verifiedZaloSharedPhones(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  rawPhones: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const normalized = [...new Set(rawPhones.map((p) => normalizeVietnamZnsPhone(p)).filter((p): p is string => p !== null))];
  if (normalized.length === 0) return new Set();
  const candidates = [...new Set(normalized.flatMap(znsPhoneCandidates))];
  const { rows } = await sql<{ value_norm: string }>`
    SELECT DISTINCT cp.value_norm
    FROM ludy_kernel.contact_point cp
    INNER JOIN ludy_kernel.party p
      ON p.org_id = cp.org_id
     AND p.id = cp.party_id
     AND p.duplicate_of IS NULL
     AND p.erased_at IS NULL
    WHERE cp.org_id = ${ctx.orgId}::uuid
      AND cp.kind = 'phone'
      AND cp.verified_at IS NOT NULL
      AND cp.erased_at IS NULL
      AND cp.value_norm = ANY(${candidates}::text[])
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.conversation_identity ci
        WHERE ci.org_id = p.org_id
          AND ci.party_id = p.id
          AND ci.provider = 'zalo_oa'
          AND ci.erased_at IS NULL
      )`.execute(ctx.trx);
  const proven = new Set<string>();
  for (const row of rows) {
    const zns = normalizeVietnamZnsPhone(row.value_norm);
    if (zns) proven.add(zns);
  }
  return proven;
}

export async function isBookingZnsConsentProven(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  booking: {
    phone: string | null;
    zns_consent_at: Date | string | null;
    zns_consent_version: string | null;
    zns_consent_source: string | null;
  },
): Promise<boolean> {
  if (!booking.zns_consent_at || !booking.zns_consent_version) return false;
  if (isProvenZnsConsentSource(booking.zns_consent_source)) return true;
  if (booking.zns_consent_source !== 'page_unverified') return false;
  const normalized = normalizeVietnamZnsPhone(booking.phone);
  if (!normalized) return false;
  return (await verifiedZaloSharedPhones(ctx, [normalized])).has(normalized);
}

export async function znsPhoneHash(ctx: Pick<CommandContext, 'trx' | 'orgId'>, normalizedPhone: string): Promise<string> {
  return mailAddressHash(ctx, `zns:${ctx.orgId}:${normalizedPhone}`);
}

export async function monthPhoneSendCount(ctx: Pick<CommandContext, 'trx' | 'orgId'>, monthKey: string, phoneHash: string): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    SELECT COUNT(*)::int AS n
    FROM ludy_crm.booking_zns_send
    WHERE org_id = ${ctx.orgId}::uuid
      AND month_key = ${monthKey}
      AND phone_hash = ${phoneHash}
      AND status IN ('queued', 'sent', 'unknown')`.execute(ctx.trx);
  return rows[0]?.n ?? 0;
}

export function formatMoney2(value: ReturnType<typeof money>): string {
  return value.toDecimalPlaces(2).toFixed(2);
}

// Formats an order amount for outbound WhatsApp/ZNS templates using ISO 4217 minor units from CURRENCY_MINOR_UNITS
// (0 for VND/JPY/KRW, 2 for USD/EUR, 3 for KWD/BHD, 4 for CLF), never truncating unlisted 3/4-decimal currencies.
export function formatOrderAmountDisplay(raw: string, currency: string | null | undefined): string {
  const code = (currency ?? 'VND').trim().toUpperCase() || 'VND';
  const amount = money(raw);
  const knownMinorUnits = Object.prototype.hasOwnProperty.call(CURRENCY_MINOR_UNITS, code)
    ? CURRENCY_MINOR_UNITS[code]
    : undefined;
  const minorUnits = knownMinorUnits ?? Math.min(4, Math.max(2, amount.decimalPlaces()));
  const rounded = amount.toDecimalPlaces(minorUnits);
  const normalized = rounded.isZero() ? money('0') : rounded;
  return `${normalized.toFixed(minorUnits)} ${code}`;
}

export function znsMonthKey(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: ZNS_VN_TIMEZONE, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? now.toISOString().slice(0, 4);
  const month = parts.find((p) => p.type === 'month')?.value ?? now.toISOString().slice(5, 7);
  return `${year}-${month}`;
}

export async function lockOrgZnsCap(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.booking.zns_cap:${ctx.orgId}`}, 0))`.execute(ctx.trx);
}

export async function monthSpentVnd(ctx: Pick<CommandContext, 'trx' | 'orgId'>, monthKey: string): Promise<{ spent: string; sent: number; queued: number; failed: number; unknown: number }> {
  const { rows } = await sql<{ spent: string; sent: number; queued: number; failed: number; unknown: number }>`
    SELECT
      COALESCE(SUM(CASE WHEN status IN ('queued', 'sent', 'unknown') THEN cost_vnd ELSE 0 END), 0)::text AS spent,
      COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
      COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
      COUNT(*) FILTER (WHERE status = 'unknown')::int AS unknown
    FROM ludy_crm.booking_zns_send
    WHERE org_id = ${ctx.orgId}::uuid AND month_key = ${monthKey}`.execute(ctx.trx);
  const r = rows[0];
  return {
    spent: formatMoney2(money(r?.spent ?? '0')),
    sent: r?.sent ?? 0,
    queued: r?.queued ?? 0,
    failed: r?.failed ?? 0,
    unknown: r?.unknown ?? 0,
  };
}

// Notifies org owners once per month (deduped by monthKey in ludy_kernel.notification) when the shared ZNS monthly VND cap is reached (#8178).
export async function notifyZnsCapReached(
  ctx: CommandContext,
  monthKey: string,
  spentVnd: string,
  monthlyCapVnd: string,
): Promise<number> {
  const owners = await orgOwners(ctx);
  if (owners.length === 0) return 0;
  return notifyMembers(ctx, {
    kind: 'crm.zns_cap_reached',
    users: owners,
    key: `crm.zns_cap_reached:${monthKey}`,
    detail: { monthKey, spentVnd, monthlyCapVnd },
    required: true,
  });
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
        unknownCount: usage.unknown,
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
      unknownCount: usage.unknown,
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
    if (!config || !config.enabled || !config.template_id) {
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
      .select(['id', 'status', 'starts_at', 'phone', 'zns_consent_at', 'zns_consent_version', 'zns_consent_source'])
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
    const normalizedPhone = normalizeVietnamZnsPhone(booking.phone);
    if (!normalizedPhone) {
      throw new DomainError('BOOKING_ZNS_INVALID_PHONE', 422, 'Lịch hẹn không có số điện thoại di động Việt Nam hợp lệ để gửi Zalo ZNS');
    }
    if (!(await isBookingZnsConsentProven(ctx, booking))) {
      throw new DomainError(
        'BOOKING_ZNS_CONSENT_UNPROVEN',
        422,
        'Số điện thoại đặt lịch chưa được xác minh đồng ý nhận nhắc lịch qua Zalo ZNS; hãy nhắn khách xác nhận trên Zalo (ludy_conversation_reply) hoặc để nhân viên xác nhận trên lịch hẹn',
      );
    }
    const monthKey = znsMonthKey(ctx.now);
    const phoneHash = await znsPhoneHash(ctx, normalizedPhone);
    const phoneCount = await monthPhoneSendCount(ctx, monthKey, phoneHash);
    if (phoneCount >= BOOKING_ZNS_PER_PHONE_MONTHLY_MAX) {
      throw new DomainError(
        'BOOKING_ZNS_PHONE_CAP_REACHED',
        409,
        'Số điện thoại này đã nhận đủ số tin nhắc lịch Zalo ZNS tối đa trong tháng',
        { monthKey, limit: BOOKING_ZNS_PER_PHONE_MONTHLY_MAX },
      );
    }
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
        phone_hash: phoneHash,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.emit(BOOKING_ZNS_REMIND_QUEUED_EVENT, { sendId: inserted.id, bookingId: booking.id });
    ctx.audit({ bookingId: booking.id, sendId: inserted.id, lead: 'one_off', costVnd, monthKey });
    return { sendId: inserted.id, status: 'queued', costVnd, monthKey };
  },
});

// Member confirmation of Zalo ZNS consent on a booking (#8197): promotes unproven public-page consent (or records direct
// customer agreement) to proven 'manual' consent and records who confirmed in audit_event.
export const bookingConfirmZnsConsent = defineCommand({
  name: 'crm.booking.confirm_zns_consent',
  input: zBookingConfirmZnsConsent,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<{ bookingId: string; consentProven: true; znsConsentSource: 'manual' }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const userId = ctx.actor.userId;
    const booking = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['id', 'event_type_id', 'status', 'calendar_event_id', 'hold_event_ids', 'phone', 'zns_consent_at', 'zns_consent_version', 'zns_consent_source'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bookingId.toLowerCase())
      .forUpdate()
      .executeTakeFirst();
    if (!booking || booking.status !== 'confirmed' || booking.calendar_event_id === null) {
      throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn này');
    }
    if (ctx.role !== 'owner' && ctx.role !== 'admin') {
      const eventType = await ctx.trx
        .selectFrom('ludy_crm.event_type')
        .select('host_user_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', booking.event_type_id)
        .executeTakeFirstOrThrow();
      const eventIds = [booking.calendar_event_id, ...booking.hold_event_ids];
      const heldEvents = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', eventIds)
        .execute();
      if (eventType.host_user_id !== userId && !heldEvents.some((e) => e.user_id === userId)) {
        throw new DomainError('BOOKING_HOST_FORBIDDEN', 403, 'Bạn chỉ xác nhận được lịch hẹn do chính mình chủ trì');
      }
    }
    if (!normalizeVietnamZnsPhone(booking.phone)) {
      throw new DomainError('BOOKING_ZNS_INVALID_PHONE', 422, 'Lịch hẹn không có số điện thoại di động Việt Nam hợp lệ để gửi Zalo ZNS');
    }
    const consentVersion = booking.zns_consent_version ?? BOOKING_ZNS_CONSENT_VERSION;
    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({
        zns_consent_at: booking.zns_consent_at ?? ctx.now,
        zns_consent_version: consentVersion,
        zns_consent_source: 'manual',
        zns_consent_confirmed_by: userId,
        zns_consent_confirmed_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();
    ctx.audit({
      bookingId: booking.id,
      confirmedBy: userId,
      previousSource: booking.zns_consent_source,
      znsConsentSource: 'manual',
      znsConsentVersion: consentVersion,
    });
    return { bookingId: booking.id, consentProven: true, znsConsentSource: 'manual' };
  },
});

// Automatic ZNS reminder called from crm.booking.remind (system command, runs even when AI is off).
// Silently skips without failing email delivery when ZNS is disabled, consent is missing or unproven, or caps are reached.
export async function maybeQueueAutoZnsReminder(
  ctx: CommandContext,
  booking: {
    id: string;
    phone: string | null;
    zns_consent_at: Date | string | null;
    zns_consent_version: string | null;
    zns_consent_source: string | null;
  },
  lead: '24h' | '1h',
): Promise<
  | 'queued'
  | 'skipped_disabled'
  | 'skipped_channel_inactive'
  | 'skipped_no_consent'
  | 'skipped_unproven_consent'
  | 'skipped_invalid_phone'
  | 'skipped_duplicate'
  | 'skipped_phone_cap'
  | 'skipped_cap'
> {
  if (!booking.zns_consent_at || !booking.zns_consent_version) return 'skipped_no_consent';
  const normalizedPhone = normalizeVietnamZnsPhone(booking.phone);
  if (!normalizedPhone) return 'skipped_invalid_phone';
  if (!(await isBookingZnsConsentProven(ctx, booking))) return 'skipped_unproven_consent';
  await lockOrgZnsCap(ctx);
  const config = await ctx.trx
    .selectFrom('ludy_crm.booking_zns_config')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!config || !config.enabled || !config.template_id) return 'skipped_disabled';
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
  const phoneHash = await znsPhoneHash(ctx, normalizedPhone);
  if ((await monthPhoneSendCount(ctx, monthKey, phoneHash)) >= BOOKING_ZNS_PER_PHONE_MONTHLY_MAX) return 'skipped_phone_cap';
  const usage = await monthSpentVnd(ctx, monthKey);
  const unit = money(config.unit_cost_vnd);
  const cap = money(config.monthly_cap_vnd);
  if (money(usage.spent).plus(unit).greaterThan(cap)) {
    await notifyZnsCapReached(ctx, monthKey, usage.spent, formatMoney2(cap));
    return 'skipped_cap';
  }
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
      phone_hash: phoneHash,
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
        's.claimed_at as send_claimed_at',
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
        'b.zns_consent_source',
        'et.title as booking_title',
        'et.location_value',
        't.name as business_name',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.sendId.toLowerCase())
      .executeTakeFirst();
    if (!row || row.send_status !== 'queued' || row.send_claimed_at !== null || !row.zns_enabled) return null;
    if (row.booking_status !== 'confirmed' || new Date(row.starts_at).getTime() <= Date.now()) return null;
    if (!row.zns_consent_at || !row.zns_consent_version) return null;
    const phone = normalizeVietnamZnsPhone(row.phone);
    if (!phone) return null;
    if (!(await isBookingZnsConsentProven(ctx, row))) return null;
    // Re-check shared monthly VND cap at send time in case the owner lowered the cap after queueing (#8178).
    const capRow = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_config')
      .select('monthly_cap_vnd')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const sendRow = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_send')
      .select('month_key')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.send_id)
      .executeTakeFirst();
    if (!capRow || !sendRow) return null;
    const currentMonthKey = znsMonthKey(new Date());
    if (sendRow.month_key !== currentMonthKey) return null;
    const usage = await monthSpentVnd(ctx, currentMonthKey);
    if (money(usage.spent).greaterThan(money(capRow.monthly_cap_vnd))) return null;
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

// Stamps claimed_at right before the worker starts the outbound Zalo ZNS HTTP call (#8366, #8428).
// Covers both booking reminders and order notices in the shared ludy_crm.booking_zns_send ledger.
// Atomically enforces single-attempt delivery (only moves a queued row whose claimed_at is NULL) and starts the
// staleness clock from actual outbound dispatch rather than queue creation time.
export const bookingZnsSendClaim = defineCommand({
  name: 'crm.booking.zns_send_claim',
  input: z.strictObject({
    sendId: zId,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ claimed: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    const sendId = input.sendId.toLowerCase();
    const updated = await ctx.trx
      .updateTable('ludy_crm.booking_zns_send')
      .set({ claimed_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', sendId)
      .where('status', '=', 'queued')
      .where('claimed_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ sendId, claimed: Boolean(updated) });
    return { claimed: Boolean(updated) };
  },
});

export const bookingZnsSendSettle = defineCommand({
  name: 'crm.booking.zns_send_settle',
  input: z.strictObject({
    sendId: zId,
    status: z.enum(['sent', 'failed', 'unknown']),
    providerMsgId: z.string().max(128).nullable().optional(),
    errorCode: z.string().max(64).nullable().optional(),
    // When true (used by pre-claim skip/config/credential failures), never overwrite a row already claimed for outbound HTTP.
    onlyUnclaimed: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    let query = ctx.trx
      .updateTable('ludy_crm.booking_zns_send')
      .set({
        status: input.status,
        provider_msg_id: input.providerMsgId ?? null,
        error_code: input.errorCode ?? null,
        settled_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sendId.toLowerCase())
      .where('status', '=', 'queued');
    if (input.onlyUnclaimed) {
      query = query.where('claimed_at', 'is', null);
    }
    const updated = await query.returning('id').executeTakeFirst();
    ctx.audit({ sendId: input.sendId.toLowerCase(), status: input.status, ...(input.errorCode ? { errorCode: input.errorCode } : {}) });
    return { settled: Boolean(updated) };
  },
});

// How long a claimed ZNS send (booking reminder or order notice) may stay `queued` after outbound delivery started
// (#8201 C3, #8366, #8428): staleness is measured from `claimed_at` (set right before calling Zalo), never `created_at`
// (queue time), so unclaimed rows waiting through a worker outage are never settled as `unknown` before delivery runs.
export const ZNS_QUEUED_TIMEOUT_MINUTES = 30;
// Single source of truth for the org batch size passed to ludy_crm.zns_stale_queued_orgs (matches SQL DEFAULT 200).
export const ZNS_STALE_ORGS_BATCH = 200;
const ZNS_STALE_BATCH = 500;

// Settles claimed ZNS sends (both booking reminders and order notices in ludy_crm.booking_zns_send) that stayed queued
// past the timeout as `unknown` (#8201 C3, #8366, #8428). Command name `crm.booking.zns_stale_settle` is kept for
// backward compatibility. Whether Zalo received the message is unknown, so the row keeps counting toward the shared
// monthly VND cap and per-phone ceiling, automatic booking reminders and order notices are not sent a second time,
// and Dy surfaces an `engage.zns_send_unknown` wake item for manual verification. Unclaimed rows (`claimed_at IS NULL`)
// are never touched so they deliver cleanly after a worker outage. Writes an audit row only when it settled some.
export const bookingZnsStaleSettle = defineCommand({
  name: 'crm.booking.zns_stale_settle',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ settled: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
    const cutoff = new Date(ctx.now.getTime() - ZNS_QUEUED_TIMEOUT_MINUTES * 60_000);
    // A bounded batch, oldest claimed first: an org that piled up many after an outage is settled over a few sweeps (it stays in the worker's list until none is left), never in one long transaction.
    const batch = ctx.trx
      .selectFrom('ludy_crm.booking_zns_send')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'queued')
      .where('claimed_at', 'is not', null)
      .where('claimed_at', '<', cutoff)
      .orderBy('claimed_at')
      .orderBy('id')
      .limit(ZNS_STALE_BATCH);
    const rows = await ctx.trx
      .updateTable('ludy_crm.booking_zns_send')
      .set({ status: 'unknown', error_code: 'STALE_QUEUED', settled_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'queued')
      .where('claimed_at', 'is not', null)
      .where('id', 'in', batch)
      .returning('id')
      .execute();
    if (rows.length > 0) ctx.audit({ settled: rows.length, status: 'unknown', errorCode: 'STALE_QUEUED', sendIds: rows.slice(0, 50).map((r) => r.id) });
    return { settled: rows.length };
  },
});

export const bookingZnsCommands = [bookingZnsConfigSet, bookingZnsConfigDisable, bookingZnsRemind, bookingConfirmZnsConsent, bookingZnsSendClaim, bookingZnsSendSettle, bookingZnsStaleSettle];
export const bookingZnsQueries = [bookingZnsConfigGet, bookingZnsSendRead];
