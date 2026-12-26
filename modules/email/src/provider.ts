// SPDX-License-Identifier: AGPL-3.0-only
// Wave C5b (#11940): Per-org opt-in BYO email provider accounts (Resend, Amazon SES, Postmark).
// - All writes go through Runtime.execute() with owner-only access + R3 fresh MFA step-up (zero agent/MCP/extension access).
// - Secrets live exclusively in definer-only MACHINERY table ludy_email.provider_account_secret as CredentialBroker envelopes.
// - No network I/O runs inside module handlers (job-egress invariant): provider connection tests run in rpc.ts via @ludy/mail.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  EMAIL_PROVIDER_WEBHOOK_PATH_PREFIX,
  tableWrite,
  zEmailProviderConfigureInput,
  zEmailProviderRecordAuthFailureInput,
  zEmailProviderRecordHealthInput,
  type EmailByoProvider,
  type EmailProviderAccountStatus,
  type EmailProviderAccountView,
  type EmailProviderByoSummary,
  type EmailProviderDisconnectResult,
  type EmailProviderGetResult,
  type EmailProviderHealthCheckStatus,
  type EmailProviderSesRegion,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { ensureMarketingSettingForWrite } from './campaigns.ts';
import { emailManifest } from './manifest.ts';
import { configuredMailProvider } from './settings.ts';

const OWNERS: readonly MemberRole[] = ['owner'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const PROVIDER_COLUMNS = [
  'id',
  'provider',
  'is_active',
  'status',
  'webhook_key',
  'webhook_configured',
  'masked_key_hint',
  'credential_generation',
  'ses_region',
  'ses_configuration_set',
  'ses_sns_topic_arn',
  'postmark_message_stream',
  'postmark_broadcast_stream',
  'postmark_webhook_secret_header',
  'last_health_check_at',
  'last_health_check_status',
  'last_error_code',
  'last_error_at',
  'created_at',
  'updated_at',
] as const;

interface ProviderAccountRow {
  id: string;
  provider: EmailByoProvider;
  is_active: boolean;
  status: EmailProviderAccountStatus;
  webhook_key: string;
  webhook_configured: boolean;
  masked_key_hint: string;
  credential_generation: number;
  ses_region: EmailProviderSesRegion | null;
  ses_configuration_set: string | null;
  ses_sns_topic_arn: string | null;
  postmark_message_stream: string | null;
  postmark_broadcast_stream: string | null;
  postmark_webhook_secret_header: string | null;
  last_health_check_at: Date | null;
  last_health_check_status: EmailProviderHealthCheckStatus;
  last_error_code: string | null;
  last_error_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

export function providerAccountWebhookPath(provider: EmailByoProvider, webhookKey: string): string {
  return `${EMAIL_PROVIDER_WEBHOOK_PATH_PREFIX}/${provider}/${webhookKey}`;
}

export function providerAccountView(row: ProviderAccountRow, webhookUrl: string | null = null): EmailProviderAccountView {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    webhookPath: providerAccountWebhookPath(row.provider, row.webhook_key),
    webhookUrl,
    webhookConfigured: row.webhook_configured,
    maskedKeyHint: row.masked_key_hint,
    sesRegion: row.ses_region,
    sesConfigurationSet: row.ses_configuration_set,
    sesSnsTopicArn: row.ses_sns_topic_arn,
    postmarkMessageStream: row.postmark_message_stream,
    postmarkBroadcastStream: row.postmark_broadcast_stream,
    postmarkWebhookSecretHeader: row.postmark_webhook_secret_header,
    lastHealthCheckAt: iso(row.last_health_check_at),
    lastHealthCheckStatus: row.last_health_check_status,
    lastErrorCode: row.last_error_code,
    lastErrorAt: iso(row.last_error_at),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function providerAccountByoSummary(row: ProviderAccountRow | null): EmailProviderByoSummary | null {
  if (!row) return null;
  return {
    provider: row.provider,
    status: row.status,
    webhookConfigured: row.webhook_configured,
    lastHealthCheckStatus: row.last_health_check_status,
    lastHealthCheckAt: iso(row.last_health_check_at),
    lastErrorCode: row.last_error_code,
  };
}

export async function activeProviderAccountOf(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<ProviderAccountRow | null> {
  const row = await ctx.trx
    .selectFrom('ludy_email.provider_account')
    .select(PROVIDER_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  return (row as ProviderAccountRow | undefined) ?? null;
}

export interface EmailProviderSealedGetResult {
  account: EmailProviderAccountView;
  webhookKey: string;
  outboundCredential: {
    keyId: string;
    envelope: string;
  } | null;
  webhookCredential: {
    keyId: string;
    envelope: string;
  } | null;
}

export const emailProviderGet = defineQuery({
  name: 'email.provider.get',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<EmailProviderGetResult> => {
    if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được cấu hình nhà cung cấp email');
    }
    const row = await activeProviderAccountOf(ctx);
    let canManage = false;
    if (ctx.actor.type === 'user') {
      const membership = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', ctx.actor.userId)
        .executeTakeFirst();
      canManage = membership?.role === 'owner';
    }
    return {
      mode: row ? 'byo' : 'platform',
      platformProvider: configuredMailProvider(),
      canManage,
      account: row ? providerAccountView(row) : null,
    };
  },
});

// Owner-only fresh-MFA query used internally by rpc.ts for email.providerTest and secret-preserving updates.
// Marked sensitive + stepUp so MCP, Vy, extensions, and partners can never call it.
export const emailProviderSealedGet = defineQuery({
  name: 'email.provider.sealed_get',
  input: z.strictObject({}),
  access: OWNERS,
  stepUp: true,
  sensitive: true,
  handler: async (ctx): Promise<EmailProviderSealedGetResult | null> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu đang đăng nhập mới truy cập được cấu hình kết nối email');
    }
    const row = await activeProviderAccountOf(ctx);
    if (!row) return null;
    const { rows } = await sql<{ purpose: string; key_id: string; envelope: Buffer }>`
      SELECT purpose, key_id, envelope FROM ludy_email.provider_account_secret_get(${row.id}::uuid)`.execute(ctx.trx);
    const outbound = rows.find((r) => r.purpose === 'outbound');
    const webhook = rows.find((r) => r.purpose === 'webhook');
    return {
      account: providerAccountView(row),
      webhookKey: row.webhook_key,
      outboundCredential: outbound
        ? {
            keyId: outbound.key_id,
            envelope: Buffer.from(outbound.envelope).toString('base64'),
          }
        : null,
      webhookCredential: webhook
        ? {
            keyId: webhook.key_id,
            envelope: Buffer.from(webhook.envelope).toString('base64'),
          }
        : null,
    };
  },
});

export const emailProviderConfigure = defineCommand({
  name: 'email.provider.configure',
  input: zEmailProviderConfigureInput,
  // Mask sealed AEAD envelopes out of idempotency input hashes (fresh nonces replay cleanly) and error/audit logs.
  sealedInput: ['credential.envelope', 'webhookCredential.envelope'],
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'provider_account', [
      'id',
      'provider',
      'is_active',
      'status',
      'webhook_key',
      'webhook_configured',
      'masked_key_hint',
      'credential_generation',
      'ses_region',
      'ses_configuration_set',
      'ses_sns_topic_arn',
      'postmark_message_stream',
      'postmark_broadcast_stream',
      'postmark_webhook_secret_header',
      'last_health_check_at',
      'last_health_check_status',
      'last_error_code',
      'last_error_at',
      'created_by',
      'updated_by',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'provider_account_secret', ['provider_account_id', 'purpose', 'key_id', 'envelope', 'sealed_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', ['qc_label_enabled', 'byo_complaints_supported', 'byo_provider', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'sender_domain', ['next_check_at', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<EmailProviderAccountView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu đang đăng nhập mới cấu hình được nhà cung cấp email riêng');
    }
    if (input.provider === 'ses' && !input.sesRegion) {
      throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Amazon SES yêu cầu chọn khu vực AWS (region) hợp lệ');
    }
    if (input.provider === 'ses' && input.sesSnsTopicArn && input.sesRegion) {
      const arnRegion = input.sesSnsTopicArn.split(':')[3];
      if (arnRegion !== input.sesRegion) {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Khu vực trong SNS Topic ARN phải trùng khớp với khu vực Amazon SES đã chọn');
      }
    }
    const verifiedDomain = await ctx.trx
      .selectFrom('ludy_email.sender_domain')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'verified')
      .limit(1)
      .executeTakeFirst();
    if (!verifiedDomain) {
      throw new DomainError(
        'SENDER_DOMAIN_REQUIRED',
        422,
        'Cần xác minh ít nhất một tên miền gửi (Sender Domain) trước khi kết nối nhà cung cấp email riêng',
      );
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.provider_account:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_email.provider_account')
      .select(PROVIDER_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('is_active', '=', true)
      .forUpdate()
      .executeTakeFirst();

    const sesRegion = input.provider === 'ses' ? input.sesRegion : null;
    const sesConfigurationSet = input.provider === 'ses' ? input.sesConfigurationSet : null;
    const sesSnsTopicArn = input.provider === 'ses' ? input.sesSnsTopicArn : null;
    const postmarkMessageStream = input.provider === 'postmark' ? input.postmarkMessageStream : null;
    const postmarkBroadcastStream = input.provider === 'postmark' ? input.postmarkBroadcastStream : null;
    const postmarkWebhookSecretHeader = input.provider === 'postmark' ? input.postmarkWebhookSecretHeader : null;

    // Initialize marketing_setting (with localization-aware qc_label_enabled) before mutating
    // provider_account so the z_provider_account_sync_byo_provider trigger updates an existing row.
    await ensureMarketingSettingForWrite(ctx);

    let saved: ProviderAccountRow;
    const isSameAccountUpdate = existing !== undefined && existing.id === input.accountId && existing.provider === input.provider;
    if (!isSameAccountUpdate && !input.credential) {
      throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Vui lòng nhập thông tin xác thực nhà cung cấp email');
    }
    if (!isSameAccountUpdate && input.webhookAction === 'keep') {
      throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Không thể giữ khóa webhook cũ khi đổi nhà cung cấp email');
    }
    if (input.webhookAction === 'set' && !input.webhookCredential) {
      throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Thiếu khóa webhook đã niêm phong');
    }
    if (isSameAccountUpdate) {
      const outboundDeliveryChanged =
        Boolean(input.credential) ||
        sesRegion !== existing.ses_region ||
        sesConfigurationSet !== existing.ses_configuration_set ||
        postmarkMessageStream !== existing.postmark_message_stream ||
        postmarkBroadcastStream !== existing.postmark_broadcast_stream;
      const webhookChanged =
        input.webhookAction === 'set' ||
        input.webhookConfigured !== existing.webhook_configured ||
        sesSnsTopicArn !== existing.ses_sns_topic_arn ||
        postmarkWebhookSecretHeader !== existing.postmark_webhook_secret_header;
      // A webhook edit repairs nothing about sending, so it keeps an auth_error pause and its cause (#12233). Saving
      // again with nothing changed still resumes: the *_RESAVE_REQUIRED test results ask the owner for exactly that.
      const keepAuthPause = existing.status === 'auth_error' && webhookChanged && !outboundDeliveryChanged;
      saved = (await ctx.trx
        .updateTable('ludy_email.provider_account')
        .set({
          status: keepAuthPause ? existing.status : 'active',
          webhook_configured: input.webhookConfigured,
          masked_key_hint: input.maskedKeyHint,
          credential_generation: outboundDeliveryChanged ? existing.credential_generation + 1 : existing.credential_generation,
          ses_region: sesRegion,
          ses_configuration_set: sesConfigurationSet,
          ses_sns_topic_arn: sesSnsTopicArn,
          postmark_message_stream: postmarkMessageStream,
          postmark_broadcast_stream: postmarkBroadcastStream,
          postmark_webhook_secret_header: postmarkWebhookSecretHeader,
          last_health_check_at: keepAuthPause ? existing.last_health_check_at : null,
          last_health_check_status: keepAuthPause ? existing.last_health_check_status : 'untested',
          last_error_code: keepAuthPause ? existing.last_error_code : null,
          last_error_at: keepAuthPause ? existing.last_error_at : null,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(PROVIDER_COLUMNS)
        .executeTakeFirstOrThrow()) as ProviderAccountRow;
    } else {
      if (existing) {
        await sql`SELECT ludy_email.provider_account_secret_drop(${existing.id}::uuid)`.execute(ctx.trx);
        await ctx.trx
          .deleteFrom('ludy_email.provider_account')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
      }
      saved = (await ctx.trx
        .insertInto('ludy_email.provider_account')
        .values({
          org_id: ctx.orgId,
          id: input.accountId,
          provider: input.provider,
          is_active: true,
          status: 'active',
          webhook_key: input.webhookKey,
          webhook_configured: input.webhookConfigured,
          masked_key_hint: input.maskedKeyHint,
          ses_region: sesRegion,
          ses_configuration_set: sesConfigurationSet,
          ses_sns_topic_arn: sesSnsTopicArn,
          postmark_message_stream: postmarkMessageStream,
          postmark_broadcast_stream: postmarkBroadcastStream,
          postmark_webhook_secret_header: postmarkWebhookSecretHeader,
          last_health_check_at: null,
          last_health_check_status: 'untested',
          last_error_code: null,
          last_error_at: null,
          created_by: ctx.actor.userId,
          updated_by: ctx.actor.userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(PROVIDER_COLUMNS)
        .executeTakeFirstOrThrow()) as ProviderAccountRow;
    }

    if (input.credential) {
      const outboundBuf = Buffer.from(input.credential.envelope, 'base64');
      try {
        await sql`SELECT ludy_email.provider_account_secret_put(${saved.id}::uuid, ${`outbound:${input.credential.keyId}`}::text, ${outboundBuf}::bytea)`.execute(ctx.trx);
      } finally {
        outboundBuf.fill(0);
      }
    }
    if (input.webhookAction === 'set' && input.webhookCredential) {
      const webhookBuf = Buffer.from(input.webhookCredential.envelope, 'base64');
      try {
        await sql`SELECT ludy_email.provider_account_secret_put(${saved.id}::uuid, ${`webhook:${input.webhookCredential.keyId}`}::text, ${webhookBuf}::bytea)`.execute(ctx.trx);
      } finally {
        webhookBuf.fill(0);
      }
    } else if (input.webhookAction === 'clear') {
      await sql`SELECT ludy_email.provider_account_secret_put(${saved.id}::uuid, 'webhook:clear', NULL::bytea)`.execute(ctx.trx);
    }

    await ctx.trx
      .updateTable('ludy_email.marketing_setting')
      .set({
        byo_complaints_supported: saved.webhook_configured,
        byo_provider: saved.provider,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .execute();

    // Reschedule org sender domains immediately whenever connecting or switching BYO provider so the worker
    // re-evaluates SPF against the new provider's include (effectiveSpfOk treats prior spf_ok as pending meanwhile).
    if (!existing || existing.provider !== saved.provider) {
      await ctx.trx
        .updateTable('ludy_email.sender_domain')
        .set({ next_check_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .execute();
    }

    // Audit metadata only: never include raw API keys, tokens, webhook secrets, or ciphertext.
    ctx.audit({
      accountId: saved.id,
      provider: saved.provider,
      webhookConfigured: saved.webhook_configured,
      sesRegion: saved.ses_region,
      action: existing ? (existing.provider === saved.provider ? 'updated' : 'switched') : 'connected',
    });

    return providerAccountView(saved);
  },
});

export const emailProviderRecordHealth = defineCommand({
  name: 'email.provider.record_health',
  input: zEmailProviderRecordHealthInput,
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'provider_account', [
      'status',
      'last_health_check_at',
      'last_health_check_status',
      'last_error_code',
      'last_error_at',
      'updated_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailProviderAccountView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu đang đăng nhập mới kiểm tra được kết nối nhà cung cấp email');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.provider_account')
      .select(PROVIDER_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.accountId)
      .where('is_active', '=', true)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('EMAIL_PROVIDER_NOT_FOUND', 404, 'Chưa có nhà cung cấp email riêng nào được kết nối');
    }
    if (input.expectedAccountUpdatedAt) {
      const expectedMs = Date.parse(input.expectedAccountUpdatedAt);
      const currentMs = existing.updated_at instanceof Date ? existing.updated_at.getTime() : Date.parse(String(existing.updated_at));
      if (Number.isFinite(expectedMs) && Number.isFinite(currentMs) && currentMs > expectedMs) {
        return providerAccountView(existing as ProviderAccountRow);
      }
    }
    // Send-only probes (SES_SEND_ONLY_OK / RESEND_SEND_ONLY_OK) cannot verify send or domain permissions,
    // and SES/Postmark probes do not verify sender identities; keep an existing auth_error pause (along with
    // its original last_error_code/last_error_at) so a test click cannot blindly un-pause a broken account.
    const isUnverifiedSenderPause =
      existing.last_error_code === 'RESEND_DOMAIN_NOT_VERIFIED' ||
      existing.last_error_code === 'SES_DOMAIN_NOT_VERIFIED' ||
      existing.last_error_code === 'BYO_SENDER_DOMAIN_REQUIRED' ||
      (existing.last_error_code !== null &&
        /^SES_\d+_(?:MessageRejected|MailFromDomainNotVerifiedException)$/.test(existing.last_error_code));
    const keepAuthPause =
      existing.status === 'auth_error' &&
      input.status === 'ok' &&
      (input.code === 'SES_SEND_ONLY_OK' ||
        input.code === 'RESEND_SEND_ONLY_OK' ||
        (isUnverifiedSenderPause && input.code !== 'RESEND_OK'));
    // A transient probe failure (network/5xx) while already paused in auth_error must not overwrite
    // the original pause root cause (e.g. SES_400_MessageRejected), otherwise a subsequent SES_OK
    // probe would lose track of the unverified-sender pause and re-enable broken outbound sending.
    const preservePauseCause =
      keepAuthPause || (existing.status === 'auth_error' && input.status === 'error' && existing.last_error_code !== null);
    const nextStatus: EmailProviderAccountStatus =
      input.status === 'auth_error'
        ? 'auth_error'
        : input.status === 'ok' && !keepAuthPause
          ? 'active'
          : (existing.status as EmailProviderAccountStatus);
    const updated = (await ctx.trx
      .updateTable('ludy_email.provider_account')
      .set({
        status: nextStatus,
        last_health_check_at: ctx.now,
        last_health_check_status: keepAuthPause ? 'auth_error' : input.status,
        last_error_code: preservePauseCause ? existing.last_error_code : input.ok ? null : input.code,
        last_error_at: preservePauseCause ? existing.last_error_at : input.ok ? null : ctx.now,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(PROVIDER_COLUMNS)
      .executeTakeFirstOrThrow()) as ProviderAccountRow;

    ctx.audit({
      accountId: updated.id,
      provider: updated.provider,
      healthStatus: input.status,
      code: input.code,
    });
    return providerAccountView(updated);
  },
});

export const emailProviderDisconnect = defineCommand({
  name: 'email.provider.disconnect',
  input: z.strictObject({}),
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'provider_account', ['is_active']),
    tableWrite(emailManifest.tables, 'ludy_email', 'provider_account_secret', ['provider_account_id']),
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', ['byo_complaints_supported', 'byo_provider', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'sender_domain', ['next_check_at', 'updated_at']),
  ],
  handler: async (ctx): Promise<EmailProviderDisconnectResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu đang đăng nhập mới ngắt kết nối nhà cung cấp email riêng');
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.provider_account:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const existing = await ctx.trx
      .selectFrom('ludy_email.provider_account')
      .select(['id', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('is_active', '=', true)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('EMAIL_PROVIDER_NOT_FOUND', 404, 'Tổ chức hiện đang dùng máy chủ email mặc định của Ludy');
    }
    await sql`SELECT ludy_email.provider_account_secret_drop(${existing.id}::uuid)`.execute(ctx.trx);
    await ctx.trx
      .deleteFrom('ludy_email.provider_account')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    await ctx.trx
      .updateTable('ludy_email.marketing_setting')
      .set({ byo_complaints_supported: null, byo_provider: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .execute();
    await ctx.trx
      .updateTable('ludy_email.sender_domain')
      .set({ next_check_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .execute();

    ctx.audit({
      accountId: existing.id,
      provider: existing.provider,
      action: 'disconnected',
    });
    return { disconnected: true };
  },
});

export const emailProviderRecordAuthFailure = defineCommand({
  name: 'email.provider.record_auth_failure',
  input: zEmailProviderRecordAuthFailureInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'provider_account', [
      'status',
      'last_error_code',
      'last_error_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    const existing = await ctx.trx
      .selectFrom('ludy_email.provider_account')
      .select(['id', 'provider', 'credential_generation'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.accountId)
      .where('is_active', '=', true)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) return { recorded: false };
    // Ignore stale in-flight auth failures only if the owner rotated credentials or changed outbound delivery
    // settings (credential_generation bumped). Never reject on updated_at alone, because concurrent health checks
    // or sibling auth failures bump updated_at without repairing credentials.
    if (
      input.expectedCredentialGeneration !== undefined &&
      input.expectedCredentialGeneration !== null &&
      existing.credential_generation !== input.expectedCredentialGeneration
    ) {
      return { recorded: false };
    }
    await ctx.trx
      .updateTable('ludy_email.provider_account')
      .set({
        status: 'auth_error',
        last_error_code: input.code,
        last_error_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    ctx.audit({
      accountId: existing.id,
      provider: existing.provider,
      code: input.code,
    });
    return { recorded: true };
  },
});

export const providerCommands = [
  emailProviderConfigure,
  emailProviderRecordHealth,
  emailProviderDisconnect,
  emailProviderRecordAuthFailure,
];
export const providerQueries = [emailProviderGet, emailProviderSealedGet];
