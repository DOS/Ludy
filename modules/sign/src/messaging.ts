// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in BYO Zalo ZNS & SMS OTP / signer push delivery with monthly caps (Wave 35B Slice 102, #10247, Gap A10).
// - Strictly disabled by default ($0 self-host parity).
// - Human owner/admin + fresh MFA step-up required when enabling channels, changing webhook URL/secret, or raising caps.
// - Strict exclusion of confidential hr_contract and meeting_minutes envelopes.
// - Atomic monthly VND spend cap (decimal.js + NUMERIC(20,4)) and SMS count cap under org advisory lock.
// - Zero plaintext OTPs or webhook secrets stored in Postgres; worker mints OTPs via ludy_sign.public_otp_issue at claim time.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_MESSAGING_TEMPLATE_ID_PATTERN,
  normalizeVietnamZnsPhone,
  tableWrite,
  zId,
  zSignEnvelopePushNoticeInput,
  type SignEnvelopePushNoticeResult,
  type SignMessagingChannel,
  type SignMessagingKind,
  type SignMessagingSettingsView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import type { SignCommandList, SignQueryList } from './shared.ts';

export const SIGN_MESSAGING_ZNS_QUEUED_EVENT = 'sign.messaging.zns_queued';
export const SIGN_MESSAGING_SMS_QUEUED_EVENT = 'sign.messaging.sms_queued';
export const SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS = new Set(['hr_contract', 'meeting_minutes']);

const MESSAGING_VN_TIMEZONE = 'Asia/Ho_Chi_Minh';
const OTP_TTL_MS = 10 * 60_000;

export function signMessagingMonthKey(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: MESSAGING_VN_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? now.toISOString().slice(0, 4);
  const month = parts.find((p) => p.type === 'month')?.value ?? now.toISOString().slice(5, 7);
  return `${year}-${month}`;
}

function formatVnd4(raw: string | number | null | undefined): string {
  return money(raw ?? '0').toDecimalPlaces(4).toFixed(4);
}

function assertHumanUser(ctx: Pick<CommandContext, 'actor'>): asserts ctx is { actor: Extract<CommandContext['actor'], { type: 'user' }> } {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên con người mới thao tác được cấu hình nhắn tin ký kết');
  }
}

function assertSystem(ctx: Pick<CommandContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only system workers can run this action');
  }
}

async function assertHumanOwnerOrAdmin(ctx: CommandContext): Promise<string> {
  assertHumanUser(ctx);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['role'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ctx.actor.userId)
    .executeTakeFirst();
  if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thay đổi được cấu hình Zalo ZNS / SMS');
  }
  return ctx.actor.userId;
}

async function assertHumanMemberWriter(ctx: CommandContext): Promise<{ userId: string; role: 'owner' | 'admin' | 'member' }> {
  assertHumanUser(ctx);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['role'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ctx.actor.userId)
    .executeTakeFirst();
  if (!member || (member.role !== 'owner' && member.role !== 'admin' && member.role !== 'member')) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có quyền chỉnh sửa mới gửi được thông báo ký kết');
  }
  return { userId: ctx.actor.userId, role: member.role };
}

async function readMessagingSettingsView(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
  canViewSecretsMetadata = true,
): Promise<SignMessagingSettingsView> {
  const monthKey = signMessagingMonthKey(now);
  const [row, usageRows, zaloRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.messaging_settings')
      .select([
        'zns_enabled',
        'sms_enabled',
        'zns_channel_connection_id',
        'zns_otp_template_id',
        'zns_invite_template_id',
        'zns_reminder_template_id',
        'zns_unit_cost_vnd',
        'zns_monthly_cap_vnd',
        'sms_webhook_url',
        'sms_credential_key_id',
        'sms_credential_hint',
        'sms_monthly_cap',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    sql<{
      zns_spent_vnd: string;
      zns_sent: number;
      zns_queued: number;
      sms_count: number;
      sms_sent: number;
      sms_queued: number;
    }>`
      SELECT
        COALESCE(SUM(CASE WHEN channel = 'zns' AND status IN ('queued', 'claimed', 'sent', 'unknown') THEN cost_vnd ELSE 0 END), 0)::text AS zns_spent_vnd,
        COUNT(*) FILTER (WHERE channel = 'zns' AND status = 'sent')::int AS zns_sent,
        COUNT(*) FILTER (WHERE channel = 'zns' AND status IN ('queued', 'claimed'))::int AS zns_queued,
        COUNT(*) FILTER (WHERE channel = 'sms' AND status IN ('queued', 'claimed', 'sent', 'unknown'))::int AS sms_count,
        COUNT(*) FILTER (WHERE channel = 'sms' AND status = 'sent')::int AS sms_sent,
        COUNT(*) FILTER (WHERE channel = 'sms' AND status IN ('queued', 'claimed'))::int AS sms_queued
      FROM ludy_sign.messaging_delivery
      WHERE org_id = ${ctx.orgId}::uuid
        AND month_key = ${monthKey}
    `.execute(ctx.trx),
    sql<{ id: string; display_name: string | null; status: string }>`
      SELECT id::text AS id, display_name, status
      FROM ludy_kernel.channel_connection
      WHERE org_id = ${ctx.orgId}::uuid
        AND provider = 'zalo_oa'
      ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC
    `.execute(ctx.trx),
  ]);

  const usage = usageRows.rows[0];
  const zaloConnections = zaloRows.rows.map((c) => ({
    id: c.id,
    displayName: c.display_name ?? 'Zalo OA',
    status: c.status,
  }));
  const znsChannelConnectionId = row?.zns_channel_connection_id ?? null;
  const znsChannelActive = Boolean(
    znsChannelConnectionId &&
      zaloConnections.some((c) => c.id === znsChannelConnectionId && c.status === 'active'),
  );

  return {
    configured: Boolean(row),
    znsEnabled: row?.zns_enabled ?? false,
    smsEnabled: row?.sms_enabled ?? false,
    znsChannelConnectionId,
    znsChannelActive,
    znsOtpTemplateId: row?.zns_otp_template_id ?? null,
    znsInviteTemplateId: row?.zns_invite_template_id ?? null,
    znsReminderTemplateId: row?.zns_reminder_template_id ?? null,
    znsUnitCostVnd: formatVnd4(row?.zns_unit_cost_vnd ?? '0'),
    znsMonthlyCapVnd: formatVnd4(row?.zns_monthly_cap_vnd ?? '0'),
    smsWebhookUrl: canViewSecretsMetadata ? (row?.sms_webhook_url ?? null) : null,
    smsCredentialConfigured: Boolean(row?.sms_credential_key_id),
    smsCredentialHint: canViewSecretsMetadata ? (row?.sms_credential_hint ?? null) : null,
    smsMonthlyCap: row?.sms_monthly_cap ?? 0,
    monthKey,
    monthZnsSpentVnd: formatVnd4(usage?.zns_spent_vnd ?? '0'),
    monthZnsSent: usage?.zns_sent ?? 0,
    monthZnsQueued: usage?.zns_queued ?? 0,
    monthSmsCount: usage?.sms_count ?? 0,
    monthSmsSent: usage?.sms_sent ?? 0,
    monthSmsQueued: usage?.sms_queued ?? 0,
    zaloConnections: canViewSecretsMetadata ? zaloConnections : [],
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Queries & user commands
// ---------------------------------------------------------------------------

const signMessagingSettingsGet = defineQuery({
  name: 'sign.messaging_settings.get',
  input: z.strictObject({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx): Promise<SignMessagingSettingsView> => {
    assertHumanUser(ctx);
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['role'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.actor.userId)
      .executeTakeFirst();
    const isAdmin = member?.role === 'owner' || member?.role === 'admin';
    return readMessagingSettingsView(ctx, new Date(), isAdmin);
  },
});

const zSignMessagingSettingsSaveCommandInput = z.strictObject({
  znsEnabled: z.boolean(),
  smsEnabled: z.boolean(),
  znsChannelConnectionId: zId.nullable().optional(),
  znsOtpTemplateId: z.string().trim().regex(SIGN_MESSAGING_TEMPLATE_ID_PATTERN).nullable().optional(),
  znsInviteTemplateId: z.string().trim().regex(SIGN_MESSAGING_TEMPLATE_ID_PATTERN).nullable().optional(),
  znsReminderTemplateId: z.string().trim().regex(SIGN_MESSAGING_TEMPLATE_ID_PATTERN).nullable().optional(),
  znsUnitCostVnd: z.string().trim().regex(/^\d{1,11}(\.\d{1,4})?$/),
  znsMonthlyCapVnd: z.string().trim().regex(/^\d{1,11}(\.\d{1,4})?$/),
  smsWebhookUrl: z.string().trim().min(8).max(2048).nullable().optional(),
  smsCredentialKeyId: z.string().min(1).max(128).optional(),
  smsCredentialEnvelopeBase64: z.string().min(1).max(4096).optional(),
  smsCredentialHint: z.string().min(1).max(64).optional(),
  clearSmsWebhookSecret: z.boolean().optional(),
  smsMonthlyCap: z.number().int().min(0).max(1_000_000),
});

const SIGN_MESSAGING_SETTINGS_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'messaging_settings', [
  'org_id',
  'zns_enabled',
  'sms_enabled',
  'zns_channel_connection_id',
  'zns_otp_template_id',
  'zns_invite_template_id',
  'zns_reminder_template_id',
  'zns_unit_cost_vnd',
  'zns_monthly_cap_vnd',
  'sms_webhook_url',
  'sms_credential_key_id',
  'sms_credential_envelope',
  'sms_credential_hint',
  'sms_monthly_cap',
  'updated_by',
  'created_at',
  'updated_at',
]);

const signMessagingSettingsSave = defineCommand({
  name: 'sign.messaging_settings.save',
  input: zSignMessagingSettingsSaveCommandInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin'],
  writes: [SIGN_MESSAGING_SETTINGS_WRITE],
  handler: async (ctx, input): Promise<SignMessagingSettingsView> => {
    const userId = await assertHumanOwnerOrAdmin(ctx);

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_sign.messaging_settings:${ctx.orgId}`}, 0)
      )
    `.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_sign.messaging_settings')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const nextZnsUnitCost = money(input.znsUnitCostVnd);
    const nextZnsCap = money(input.znsMonthlyCapVnd);
    if (nextZnsUnitCost.lt(0) || nextZnsUnitCost.gt(1_000_000)) {
      throw new DomainError('SIGN_INVALID_ZNS_COST', 422, 'Đơn giá Zalo ZNS không hợp lệ');
    }
    if (nextZnsCap.lt(0) || nextZnsCap.gt(100_000_000_000)) {
      throw new DomainError('SIGN_INVALID_ZNS_CAP', 422, 'Hạn mức tháng Zalo ZNS không hợp lệ');
    }

    const nextSmsUrl = input.smsWebhookUrl !== undefined ? input.smsWebhookUrl : (existing?.sms_webhook_url ?? null);
    if (nextSmsUrl !== null && !nextSmsUrl.startsWith('https://')) {
      throw new DomainError('SIGN_SMS_URL_HTTPS_REQUIRED', 422, 'URL webhook SMS bắt buộc dùng HTTPS');
    }

    const hasNewSecret = Boolean(input.smsCredentialKeyId && input.smsCredentialEnvelopeBase64);
    const nextKeyId = input.clearSmsWebhookSecret
      ? null
      : hasNewSecret
        ? (input.smsCredentialKeyId ?? null)
        : (existing?.sms_credential_key_id ?? null);
    const nextEnvelope = input.clearSmsWebhookSecret
      ? null
      : hasNewSecret
        ? Buffer.from(input.smsCredentialEnvelopeBase64!, 'base64')
        : (existing?.sms_credential_envelope ?? null);
    const nextHint = input.clearSmsWebhookSecret
      ? null
      : hasNewSecret
        ? (input.smsCredentialHint ?? null)
        : (existing?.sms_credential_hint ?? null);

    const nextZnsConnectionId =
      input.znsChannelConnectionId !== undefined
        ? input.znsChannelConnectionId
        : (existing?.zns_channel_connection_id ?? null);
    const nextOtpTpl =
      input.znsOtpTemplateId !== undefined ? input.znsOtpTemplateId : (existing?.zns_otp_template_id ?? null);
    const nextInviteTpl =
      input.znsInviteTemplateId !== undefined ? input.znsInviteTemplateId : (existing?.zns_invite_template_id ?? null);
    const nextReminderTpl =
      input.znsReminderTemplateId !== undefined
        ? input.znsReminderTemplateId
        : (existing?.zns_reminder_template_id ?? null);

    const prevZnsUnitCost = money(existing?.zns_unit_cost_vnd ?? '0');
    const prevZnsCap = money(existing?.zns_monthly_cap_vnd ?? '0');
    const prevSmsCap = existing?.sms_monthly_cap ?? 0;
    const prevSmsUrl = existing?.sms_webhook_url ?? null;
    const sensitiveChange =
      (input.znsEnabled && !(existing?.zns_enabled ?? false)) ||
      (input.smsEnabled && !(existing?.sms_enabled ?? false)) ||
      hasNewSecret ||
      Boolean(input.clearSmsWebhookSecret) ||
      nextSmsUrl !== prevSmsUrl ||
      nextZnsConnectionId !== (existing?.zns_channel_connection_id ?? null) ||
      nextOtpTpl !== (existing?.zns_otp_template_id ?? null) ||
      nextInviteTpl !== (existing?.zns_invite_template_id ?? null) ||
      nextReminderTpl !== (existing?.zns_reminder_template_id ?? null) ||
      !nextZnsUnitCost.eq(prevZnsUnitCost) ||
      nextZnsCap.gt(prevZnsCap) ||
      input.smsMonthlyCap > prevSmsCap;

    if (sensitiveChange && (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor))) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực 2 bước (MFA) gần đây để bật Zalo ZNS/SMS, đổi khóa bí mật, đổi mẫu/đơn giá hoặc nâng hạn mức tháng',
      );
    }

    if (input.znsEnabled) {
      if (!nextZnsConnectionId) {
        throw new DomainError('SIGN_ZNS_CONNECTION_REQUIRED', 422, 'Cần chọn kết nối Zalo OA đang hoạt động trước khi bật Zalo ZNS');
      }
      const { rows: connRows } = await sql<{ provider: string; status: string }>`
        SELECT provider, status
        FROM ludy_kernel.channel_connection
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${nextZnsConnectionId}::uuid
      `.execute(ctx.trx);
      const conn = connRows[0];
      if (!conn || conn.provider !== 'zalo_oa' || conn.status !== 'active') {
        throw new DomainError('SIGN_ZNS_CONNECTION_INACTIVE', 422, 'Kết nối Zalo OA đã chọn chưa hoạt động');
      }
      if (!nextOtpTpl && !nextInviteTpl && !nextReminderTpl) {
        throw new DomainError('SIGN_ZNS_TEMPLATE_REQUIRED', 422, 'Cần nhập ít nhất một mã mẫu Zalo ZNS đã duyệt');
      }
      if (!nextZnsUnitCost.gt(0)) {
        throw new DomainError('SIGN_ZNS_UNIT_COST_REQUIRED', 422, 'Đơn giá Zalo ZNS phải lớn hơn 0 VND khi bật');
      }
      if (!nextZnsCap.gt(0)) {
        throw new DomainError('SIGN_ZNS_CAP_REQUIRED', 422, 'Hạn mức tháng Zalo ZNS phải lớn hơn 0 VND khi bật');
      }
    }

    if (input.smsEnabled) {
      if (!nextSmsUrl) {
        throw new DomainError('SIGN_SMS_URL_REQUIRED', 422, 'Cần nhập URL webhook HTTPS trước khi bật BYO SMS');
      }
      if (!nextKeyId || !nextEnvelope) {
        throw new DomainError('SIGN_SMS_SECRET_REQUIRED', 422, 'Cần cấu hình khóa bí mật webhook trước khi bật BYO SMS');
      }
      if (input.smsMonthlyCap <= 0) {
        throw new DomainError('SIGN_SMS_CAP_REQUIRED', 422, 'Hạn mức tin nhắn SMS tháng phải lớn hơn 0 khi bật');
      }
    }

    const znsUnitStr = formatVnd4(nextZnsUnitCost.toString());
    const znsCapStr = formatVnd4(nextZnsCap.toString());

    if (existing) {
      await ctx.trx
        .updateTable('ludy_sign.messaging_settings')
        .set({
          zns_enabled: input.znsEnabled,
          sms_enabled: input.smsEnabled,
          zns_channel_connection_id: nextZnsConnectionId,
          zns_otp_template_id: nextOtpTpl,
          zns_invite_template_id: nextInviteTpl,
          zns_reminder_template_id: nextReminderTpl,
          zns_unit_cost_vnd: znsUnitStr,
          zns_monthly_cap_vnd: znsCapStr,
          sms_webhook_url: nextSmsUrl,
          sms_credential_key_id: nextKeyId,
          sms_credential_envelope: nextEnvelope,
          sms_credential_hint: nextHint,
          sms_monthly_cap: input.smsMonthlyCap,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_sign.messaging_settings')
        .values({
          org_id: ctx.orgId,
          zns_enabled: input.znsEnabled,
          sms_enabled: input.smsEnabled,
          zns_channel_connection_id: nextZnsConnectionId,
          zns_otp_template_id: nextOtpTpl,
          zns_invite_template_id: nextInviteTpl,
          zns_reminder_template_id: nextReminderTpl,
          zns_unit_cost_vnd: znsUnitStr,
          zns_monthly_cap_vnd: znsCapStr,
          sms_webhook_url: nextSmsUrl,
          sms_credential_key_id: nextKeyId,
          sms_credential_envelope: nextEnvelope,
          sms_credential_hint: nextHint,
          sms_monthly_cap: input.smsMonthlyCap,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    }

    ctx.audit({
      znsEnabled: input.znsEnabled,
      smsEnabled: input.smsEnabled,
      znsMonthlyCapVnd: znsCapStr,
      smsMonthlyCap: input.smsMonthlyCap,
      smsSecretUpdated: hasNewSecret,
      smsSecretCleared: Boolean(input.clearSmsWebhookSecret),
    });

    return readMessagingSettingsView(ctx, ctx.now);
  },
});

const SIGN_MESSAGING_DELIVERY_INSERT_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'messaging_delivery', [
  'org_id',
  'envelope_id',
  'signer_id',
  'channel',
  'kind',
  'month_key',
  'cost_vnd',
  'status',
  'created_by',
  'created_at',
  'updated_at',
]);

const signEnvelopePushNotice = defineCommand({
  name: 'sign.envelope.push_notice',
  input: zSignEnvelopePushNoticeInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: ['owner', 'admin', 'member'],
  writes: [SIGN_MESSAGING_DELIVERY_INSERT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopePushNoticeResult> => {
    const { userId, role } = await assertHumanMemberWriter(ctx);

    const envelope = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'title', 'status', 'source_kind', 'created_by', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!envelope) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ ký');
    }
    assertCanAccessEnvelopeRow({ actor: ctx.actor, role }, envelope, 'Không tìm thấy hồ sơ ký');
    if (SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS.has(envelope.source_kind)) {
      throw new DomainError(
        'SIGN_MESSAGING_CONFIDENTIAL_EXCLUDED',
        403,
        'Không được gửi Zalo ZNS hoặc SMS cho hợp đồng lao động (HR) hoặc biên bản cuộc họp bảo mật',
      );
    }
    if (envelope.status !== 'sent' && envelope.status !== 'in_progress') {
      throw new DomainError('SIGN_ENVELOPE_NOT_ACTIVE', 409, 'Chỉ gửi thông báo được khi hồ sơ đang chờ ký');
    }
    if (envelope.expires_at && new Date(envelope.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Hồ sơ ký đã hết hạn');
    }

    const signer = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'signer_role', 'status', 'phone', 'consent_accepted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', input.envelopeId)
      .where('id', '=', input.signerId)
      .executeTakeFirst();
    if (!signer) {
      throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Không tìm thấy người ký');
    }
    if (signer.signer_role === 'cc' || (signer.status !== 'pending' && signer.status !== 'viewed')) {
      throw new DomainError('SIGN_SIGNER_NOT_ELIGIBLE', 409, 'Người ký này không ở trạng thái chờ ký');
    }

    const normalizedPhone = normalizeVietnamZnsPhone(signer.phone);
    if (!normalizedPhone) {
      throw new DomainError(
        'SIGN_SIGNER_PHONE_INVALID',
        422,
        'Người ký cần có số điện thoại di động Việt Nam hợp lệ để gửi Zalo ZNS hoặc SMS',
      );
    }
    if (!signer.consent_accepted_at && input.pdplConsentConfirmed !== true) {
      throw new DomainError(
        'SIGN_PDPL_CONSENT_REQUIRED',
        422,
        'Cần xác nhận đồng ý PDPL của người nhận trước khi gửi Zalo ZNS hoặc SMS',
      );
    }

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_sign.messaging_cap:${ctx.orgId}`}, 0)
      )
    `.execute(ctx.trx);

    const { rows: recentNoticeRows } = await sql<{ n: number }>`
      SELECT COUNT(*)::int AS n
      FROM ludy_sign.messaging_delivery
      WHERE org_id = ${ctx.orgId}::uuid
        AND signer_id = ${input.signerId}::uuid
        AND kind IN ('invite', 'reminder')
        AND status IN ('queued', 'claimed', 'sent', 'unknown')
        AND created_at > ${ctx.now}::timestamptz - interval '24 hours'
    `.execute(ctx.trx);
    if ((recentNoticeRows[0]?.n ?? 0) >= 3) {
      throw new DomainError(
        'SIGN_MESSAGING_SIGNER_COOLDOWN',
        429,
        'Đã gửi tối đa 3 thông báo Zalo ZNS / SMS cho người ký này trong 24 giờ qua',
      );
    }

    const settings = await ctx.trx
      .selectFrom('ludy_sign.messaging_settings')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const monthKey = signMessagingMonthKey(ctx.now);
    let costVnd = '0.0000';

    if (input.channel === 'zns') {
      const tplId = input.kind === 'invite' ? settings?.zns_invite_template_id : settings?.zns_reminder_template_id;
      if (!settings?.zns_enabled || !settings.zns_channel_connection_id || !tplId) {
        throw new DomainError('SIGN_ZNS_NOT_ENABLED', 403, 'Chưa bật hoặc chưa cấu hình mẫu Zalo ZNS cho loại thông báo này');
      }
      const { rows: connRows } = await sql<{ status: string }>`
        SELECT status
        FROM ludy_kernel.channel_connection
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${settings.zns_channel_connection_id}::uuid
          AND provider = 'zalo_oa'
      `.execute(ctx.trx);
      if (connRows[0]?.status !== 'active') {
        throw new DomainError('SIGN_ZNS_CONNECTION_INACTIVE', 403, 'Kết nối Zalo OA chưa hoạt động');
      }

      const cap = money(settings.zns_monthly_cap_vnd);
      const unitCost = money(settings.zns_unit_cost_vnd);
      const { rows: spentRows } = await sql<{ spent: string }>`
        SELECT COALESCE(SUM(cost_vnd), 0)::text AS spent
        FROM ludy_sign.messaging_delivery
        WHERE org_id = ${ctx.orgId}::uuid
          AND month_key = ${monthKey}
          AND channel = 'zns'
          AND status IN ('queued', 'claimed', 'sent', 'unknown')
      `.execute(ctx.trx);
      const spent = money(spentRows[0]?.spent ?? '0');
      if (!cap.gt(0) || !unitCost.gt(0) || spent.plus(unitCost).gt(cap)) {
        throw new DomainError('SIGN_ZNS_MONTHLY_CAP_REACHED', 429, 'Đã chạm hạn mức chi tiêu Zalo ZNS trong tháng');
      }
      costVnd = formatVnd4(unitCost.toString());
    } else {
      if (
        !settings?.sms_enabled ||
        !settings.sms_webhook_url ||
        !settings.sms_credential_key_id ||
        !settings.sms_credential_envelope ||
        settings.sms_monthly_cap <= 0
      ) {
        throw new DomainError('SIGN_SMS_NOT_ENABLED', 403, 'Chưa bật hoặc chưa cấu hình BYO SMS cho tổ chức');
      }
      const { rows: countRows } = await sql<{ n: number }>`
        SELECT COUNT(*)::int AS n
        FROM ludy_sign.messaging_delivery
        WHERE org_id = ${ctx.orgId}::uuid
          AND month_key = ${monthKey}
          AND channel = 'sms'
          AND status IN ('queued', 'claimed', 'sent', 'unknown')
      `.execute(ctx.trx);
      if ((countRows[0]?.n ?? 0) + 1 > settings.sms_monthly_cap) {
        throw new DomainError('SIGN_SMS_MONTHLY_CAP_REACHED', 429, 'Đã chạm hạn mức tin nhắn SMS trong tháng');
      }
      costVnd = '0.0000';
    }

    const inserted = await ctx.trx
      .insertInto('ludy_sign.messaging_delivery')
      .values({
        org_id: ctx.orgId,
        envelope_id: input.envelopeId,
        signer_id: input.signerId,
        channel: input.channel,
        kind: input.kind,
        month_key: monthKey,
        cost_vnd: costVnd,
        status: 'queued',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    if (input.channel === 'zns') {
      ctx.emit('sign.messaging.zns_queued', {
        deliveryId: inserted.id,
        channel: input.channel,
        kind: input.kind,
      });
    } else {
      ctx.emit('sign.messaging.sms_queued', {
        deliveryId: inserted.id,
        channel: input.channel,
        kind: input.kind,
      });
    }

    ctx.audit({
      deliveryId: inserted.id,
      envelopeId: input.envelopeId,
      signerId: input.signerId,
      channel: input.channel,
      kind: input.kind,
      monthKey,
      costVnd,
    });

    return {
      deliveryId: inserted.id,
      envelopeId: input.envelopeId,
      signerId: input.signerId,
      channel: input.channel,
      kind: input.kind,
      monthKey,
      costVnd,
      status: 'queued',
    };
  },
});

// ---------------------------------------------------------------------------
// System worker queries & commands (sign-zns-deliver / sign-sms-deliver)
// ---------------------------------------------------------------------------

export interface SignMessagingDeliveryReadResult {
  deliveryId: string;
  envelopeId: string;
  signerId: string;
  otpId: string | null;
  channel: SignMessagingChannel;
  kind: SignMessagingKind;
  phone: string;
  signerName: string;
  docTitle: string;
  orgName: string;
  znsChannelConnectionId: string | null;
  znsTemplateId: string | null;
  smsWebhookUrl: string | null;
  smsCredentialKeyId: string | null;
  smsCredentialEnvelopeBase64: string | null;
}

const signMessagingDeliveryRead = defineQuery({
  name: 'sign.messaging.delivery_read',
  input: z.strictObject({
    deliveryId: zId,
  }),
  access: 'system',
  handler: async (ctx, input): Promise<SignMessagingDeliveryReadResult | null> => {
    assertSystem(ctx);
    const { rows } = await sql<{
      id: string;
      envelope_id: string;
      signer_id: string;
      otp_id: string | null;
      channel: SignMessagingChannel;
      kind: SignMessagingKind;
      status: string;
      envelope_title: string;
      envelope_status: string;
      envelope_source_kind: string;
      envelope_expires_at: Date | null;
      signer_name: string;
      signer_phone: string | null;
      signer_role: string;
      signer_status: string;
      org_name: string;
      zns_enabled: boolean | null;
      sms_enabled: boolean | null;
      zns_channel_connection_id: string | null;
      zns_otp_template_id: string | null;
      zns_invite_template_id: string | null;
      zns_reminder_template_id: string | null;
      sms_webhook_url: string | null;
      sms_credential_key_id: string | null;
      sms_credential_envelope: Buffer | null;
    }>`
      SELECT
        d.id::text AS id,
        d.envelope_id::text AS envelope_id,
        d.signer_id::text AS signer_id,
        d.otp_id::text AS otp_id,
        d.channel,
        d.kind,
        d.status,
        e.title AS envelope_title,
        e.status AS envelope_status,
        e.source_kind AS envelope_source_kind,
        e.expires_at AS envelope_expires_at,
        s.name AS signer_name,
        s.phone AS signer_phone,
        s.signer_role,
        s.status AS signer_status,
        t.name AS org_name,
        ms.zns_enabled,
        ms.sms_enabled,
        ms.zns_channel_connection_id::text AS zns_channel_connection_id,
        ms.zns_otp_template_id,
        ms.zns_invite_template_id,
        ms.zns_reminder_template_id,
        ms.sms_webhook_url,
        ms.sms_credential_key_id,
        ms.sms_credential_envelope
      FROM ludy_sign.messaging_delivery d
      JOIN ludy_sign.envelope e
        ON e.org_id = d.org_id AND e.id = d.envelope_id
      JOIN ludy_sign.signer s
        ON s.org_id = d.org_id AND s.id = d.signer_id
      JOIN ludy_kernel.tenant t
        ON t.org_id = d.org_id
      LEFT JOIN ludy_sign.messaging_settings ms
        ON ms.org_id = d.org_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.id = ${input.deliveryId}::uuid
    `.execute(ctx.trx);

    const row = rows[0];
    if (!row || row.status !== 'queued') return null;
    if (SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS.has(row.envelope_source_kind)) return null;
    if (row.envelope_status !== 'sent' && row.envelope_status !== 'in_progress') return null;
    if (row.envelope_expires_at && new Date(row.envelope_expires_at).getTime() <= Date.now()) return null;
    if (row.signer_role === 'cc' || (row.signer_status !== 'pending' && row.signer_status !== 'viewed')) return null;

    const phone = normalizeVietnamZnsPhone(row.signer_phone);
    if (!phone) return null;

    if (row.channel === 'zns') {
      const znsTemplateId =
        row.kind === 'otp'
          ? row.zns_otp_template_id
          : row.kind === 'invite'
            ? row.zns_invite_template_id
            : row.zns_reminder_template_id;
      if (!row.zns_enabled || !row.zns_channel_connection_id || !znsTemplateId) return null;
      return {
        deliveryId: row.id,
        envelopeId: row.envelope_id,
        signerId: row.signer_id,
        otpId: row.otp_id,
        channel: 'zns',
        kind: row.kind,
        phone,
        signerName: row.signer_name,
        docTitle: row.envelope_title,
        orgName: row.org_name,
        znsChannelConnectionId: row.zns_channel_connection_id,
        znsTemplateId,
        smsWebhookUrl: null,
        smsCredentialKeyId: null,
        smsCredentialEnvelopeBase64: null,
      };
    }

    if (
      !row.sms_enabled ||
      !row.sms_webhook_url ||
      !row.sms_credential_key_id ||
      !row.sms_credential_envelope
    ) {
      return null;
    }

    return {
      deliveryId: row.id,
      envelopeId: row.envelope_id,
      signerId: row.signer_id,
      otpId: row.otp_id,
      channel: 'sms',
      kind: row.kind,
      phone,
      signerName: row.signer_name,
      docTitle: row.envelope_title,
      orgName: row.org_name,
      znsChannelConnectionId: null,
      znsTemplateId: null,
      smsWebhookUrl: row.sms_webhook_url,
      smsCredentialKeyId: row.sms_credential_key_id,
      smsCredentialEnvelopeBase64: Buffer.from(row.sms_credential_envelope).toString('base64'),
    };
  },
});

const signMessagingDeliveryClaim = defineCommand({
  name: 'sign.messaging.delivery_claim',
  input: z.strictObject({
    deliveryId: zId,
  }),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'system',
  // May return a transient 6-digit OTP code strictly in memory to the outbound worker; never cache in idempotency_key.
  noIdempotency: true,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'messaging_delivery', ['status', 'claimed_at', 'settled_at', 'error_code', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'signing_otp', ['otp_sha256', 'expires_at']),
  ],
  handler: async (
    ctx,
    input,
  ): Promise<{ claimed: boolean; otpCode: string | null; otpExpiresAt: string | null }> => {
    assertSystem(ctx);

    const claimed = await ctx.trx
      .updateTable('ludy_sign.messaging_delivery')
      .set({
        status: 'claimed',
        claimed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.deliveryId)
      .where('status', '=', 'queued')
      .returning(['id', 'kind', 'signer_id', 'otp_id'])
      .executeTakeFirst();

    if (!claimed) {
      return { claimed: false, otpCode: null, otpExpiresAt: null };
    }

    if (claimed.kind === 'otp') {
      if (!claimed.otp_id) {
        await ctx.trx
          .updateTable('ludy_sign.messaging_delivery')
          .set({ status: 'failed', error_code: 'OTP_ID_MISSING', settled_at: ctx.now, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', claimed.id)
          .execute();
        return { claimed: false, otpCode: null, otpExpiresAt: null };
      }
      const minExp = new Date(Math.max(ctx.now.getTime(), Date.now()) + OTP_TTL_MS);
      const { rows } = await sql<{
        data: { otpId: string; signerId: string; code: string; expiresAt: string } | null;
      }>`
        SELECT ludy_sign.public_otp_issue(
          ${claimed.otp_id}::uuid,
          ${minExp}::timestamptz,
          ${ctx.now}::timestamptz
        ) AS data
      `.execute(ctx.trx);
      const data = rows[0]?.data ?? null;
      if (!data || data.signerId !== claimed.signer_id) {
        await ctx.trx
          .updateTable('ludy_sign.messaging_delivery')
          .set({ status: 'failed', error_code: 'OTP_EXPIRED_BEFORE_SEND', settled_at: ctx.now, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', claimed.id)
          .execute();
        return { claimed: false, otpCode: null, otpExpiresAt: null };
      }
      ctx.audit({ deliveryId: claimed.id, kind: claimed.kind, claimed: true });
      return { claimed: true, otpCode: data.code, otpExpiresAt: data.expiresAt };
    }

    ctx.audit({ deliveryId: claimed.id, kind: claimed.kind, claimed: true });
    return { claimed: true, otpCode: null, otpExpiresAt: null };
  },
});

const signMessagingDeliverySettle = defineCommand({
  name: 'sign.messaging.delivery_settle',
  runsWhenOff:
    'records the final outcome of an eSign ZNS or SMS delivery so monthly cap accounting stays accurate when the app is switched off',
  input: z.strictObject({
    deliveryId: zId,
    status: z.enum(['sent', 'failed', 'unknown']),
    providerMsgId: z.string().max(256).nullable().optional(),
    errorCode: z.string().max(128).nullable().optional(),
    onlyUnclaimed: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'messaging_delivery', [
      'status',
      'provider_msg_id',
      'error_code',
      'settled_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    assertSystem(ctx);
    const allowedPrior = input.onlyUnclaimed ? (['queued'] as const) : (['queued', 'claimed'] as const);
    const updated = await ctx.trx
      .updateTable('ludy_sign.messaging_delivery')
      .set({
        status: input.status,
        provider_msg_id: input.providerMsgId ?? null,
        error_code: input.errorCode ?? null,
        settled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.deliveryId)
      .where('status', 'in', [...allowedPrior])
      .returning(['id'])
      .executeTakeFirst();

    ctx.audit({
      deliveryId: input.deliveryId,
      status: input.status,
      settled: Boolean(updated),
      errorCode: input.errorCode ?? null,
    });
    return { settled: Boolean(updated) };
  },
});

export const signMessagingCommands: SignCommandList = [
  signMessagingSettingsSave,
  signEnvelopePushNotice,
  signMessagingDeliveryClaim,
  signMessagingDeliverySettle,
];

export const signMessagingQueries: SignQueryList = [
  signMessagingSettingsGet,
  signMessagingDeliveryRead,
];
