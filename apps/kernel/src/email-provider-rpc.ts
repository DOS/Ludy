// SPDX-License-Identifier: AGPL-3.0-only
// RPC helpers for per-org BYO email provider accounts (#11940, Wave C5b).
// Validates owner inputs, seals secrets via CredentialBroker before passing ONLY envelopes to Runtime.execute(),
// and executes read-only provider connection tests via @ludy/mail (Resend, Amazon SES, Postmark).
import { randomBytes, randomUUID } from 'node:crypto';
import {
  EMAIL_PROVIDER_ACCOUNT_BINDING,
  zEmailProviderSealedSecretPayload,
  type EmailProviderAccountView,
  type EmailProviderConfigureCall,
  type EmailProviderGetResult,
  type EmailProviderSealedSecretPayload,
  type EmailProviderTestResult,
} from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  testPostmarkConnection,
  testResendConnection,
  testSesConnection,
  type EmailProviderHealthCheckResult,
} from '@ludy/mail';
import type { EmailProviderSealedGetResult } from '@ludy/mod-email';

const RESERVED_POSTMARK_WEBHOOK_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'transfer-encoding',
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPrintableAsciiToken(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function maskProviderKey(secret: string): string {
  const clean = secret.trim();
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

function clearPayload(payload: EmailProviderSealedSecretPayload | null): void {
  if (!payload) return;
  if (payload.provider === 'resend') {
    payload.apiKey = '';
    if (payload.webhookSecret) payload.webhookSecret = '';
  } else if (payload.provider === 'ses') {
    payload.accessKeyId = '';
    payload.secretAccessKey = '';
  } else {
    payload.serverToken = '';
    if (payload.webhookSecret) payload.webhookSecret = '';
    if (payload.webhookUsername) payload.webhookUsername = '';
    if (payload.webhookPassword) payload.webhookPassword = '';
  }
}

export function attachProviderWebhookUrl(
  account: EmailProviderAccountView,
  apiBaseUrl: string,
): EmailProviderAccountView {
  const base = apiBaseUrl.replace(/\/+$/, '');
  return {
    ...account,
    webhookUrl: base ? `${base}${account.webhookPath}` : null,
  };
}

export function attachProviderGetWebhookUrl(
  result: EmailProviderGetResult,
  apiBaseUrl: string,
): EmailProviderGetResult {
  return {
    ...result,
    account: result.account ? attachProviderWebhookUrl(result.account, apiBaseUrl) : null,
  };
}

function requireBroker(broker: CredentialBroker | undefined): CredentialBroker {
  if (!broker || broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY) trên máy chủ',
    );
  }
  return broker;
}

function openExistingPayload(
  broker: CredentialBroker,
  orgId: string,
  existing: EmailProviderSealedGetResult,
): EmailProviderSealedSecretPayload | null {
  if (!existing.sealedCredential) return null;
  const envelope = Buffer.from(existing.sealedCredential.envelope, 'base64');
  let raw: string | null = null;
  try {
    raw = broker.open(
      { keyId: existing.sealedCredential.keyId, envelope },
      { orgId, provider: EMAIL_PROVIDER_ACCOUNT_BINDING, externalAccountId: existing.account.id },
    );
    const parsed = zEmailProviderSealedSecretPayload.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    envelope.fill(0);
    raw = null;
  }
}

export async function configureEmailProviderAccount(args: {
  runtime: Runtime;
  broker: CredentialBroker | undefined;
  orgId: string;
  actor: UserActor;
  input: EmailProviderConfigureCall;
  apiBaseUrl: string;
}): Promise<EmailProviderAccountView> {
  const broker = requireBroker(args.broker);
  // Runs owner-only + fresh MFA step-up check first and loads existing sealed credentials for same-provider updates.
  const existing = await args.runtime.query<EmailProviderSealedGetResult | null>(
    'email.provider.sealed_get',
    {},
    { actor: args.actor, orgId: args.orgId },
  );

  const sameProvider = existing !== null && existing.account.provider === args.input.provider;
  const accountId = sameProvider ? existing.account.id : randomUUID();
  const webhookKey = sameProvider ? existing.webhookKey : randomBytes(16).toString('hex');
  let existingPayload = sameProvider ? openExistingPayload(broker, args.orgId, existing) : null;
  let nextPayload: EmailProviderSealedSecretPayload | null = null;
  let serialized: string | null = null;

  try {
    let webhookConfigured = false;
    let maskedKeyHint = '••••';
    let sesRegion: EmailProviderAccountView['sesRegion'] = null;
    let sesConfigurationSet: string | null = null;
    let sesSnsTopicArn: string | null = null;
    let postmarkMessageStream: string | null = null;
    let postmarkBroadcastStream: string | null = null;
    let postmarkWebhookSecretHeader: string | null = null;

    if (args.input.provider === 'resend') {
      const prev = existingPayload?.provider === 'resend' ? existingPayload : null;
      const apiKey = (args.input.apiKey?.trim() ?? '') || (prev?.apiKey ?? '');
      if (!apiKey || hasControlChar(apiKey)) {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Vui lòng nhập Resend API key hợp lệ');
      }
      const webhookSecret = args.input.clearWebhookSecret
        ? undefined
        : (args.input.webhookSecret?.trim() ?? '') || prev?.webhookSecret;
      if (webhookSecret !== undefined && hasControlChar(webhookSecret)) {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Webhook signing secret của Resend không hợp lệ');
      }
      nextPayload = {
        provider: 'resend',
        apiKey,
        ...(webhookSecret ? { webhookSecret } : {}),
      };
      webhookConfigured = Boolean(webhookSecret);
      maskedKeyHint = maskProviderKey(apiKey);
    } else if (args.input.provider === 'ses') {
      const prev = existingPayload?.provider === 'ses' ? existingPayload : null;
      const accessKeyId = (args.input.accessKeyId?.trim() ?? '') || (prev?.accessKeyId ?? '');
      const secretAccessKey = (args.input.secretAccessKey?.trim() ?? '') || (prev?.secretAccessKey ?? '');
      if (!accessKeyId || !secretAccessKey || hasControlChar(accessKeyId) || hasControlChar(secretAccessKey)) {
        throw new DomainError(
          'EMAIL_PROVIDER_INVALID',
          422,
          'Vui lòng nhập đầy đủ AWS Access Key ID và Secret Access Key hợp lệ cho Amazon SES',
        );
      }
      sesRegion = args.input.sesRegion;
      sesConfigurationSet =
        args.input.sesConfigurationSet === undefined
          ? (sameProvider ? existing.account.sesConfigurationSet : null)
          : args.input.sesConfigurationSet;
      sesSnsTopicArn =
        args.input.sesSnsTopicArn === undefined
          ? (sameProvider ? existing.account.sesSnsTopicArn : null)
          : args.input.sesSnsTopicArn;
      if (sesSnsTopicArn && sesSnsTopicArn.split(':')[3] !== sesRegion) {
        throw new DomainError(
          'EMAIL_PROVIDER_INVALID',
          422,
          'Khu vực trong SNS Topic ARN phải trùng khớp với khu vực Amazon SES đã chọn',
        );
      }
      nextPayload = {
        provider: 'ses',
        accessKeyId,
        secretAccessKey,
      };
      webhookConfigured = Boolean(sesSnsTopicArn);
      maskedKeyHint = maskProviderKey(accessKeyId);
    } else {
      const prev = existingPayload?.provider === 'postmark' ? existingPayload : null;
      const serverToken = (args.input.serverToken?.trim() ?? '') || (prev?.serverToken ?? '');
      if (!serverToken || !isPrintableAsciiToken(serverToken)) {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Vui lòng nhập Postmark Server Token hợp lệ');
      }
      postmarkMessageStream =
        args.input.postmarkMessageStream === undefined
          ? (sameProvider ? existing.account.postmarkMessageStream : null)
          : args.input.postmarkMessageStream;
      postmarkBroadcastStream =
        args.input.postmarkBroadcastStream === undefined
          ? (sameProvider ? existing.account.postmarkBroadcastStream : null)
          : args.input.postmarkBroadcastStream;
      postmarkWebhookSecretHeader =
        args.input.postmarkWebhookSecretHeader === undefined
          ? (sameProvider ? existing.account.postmarkWebhookSecretHeader : null)
          : args.input.postmarkWebhookSecretHeader;
      if (postmarkWebhookSecretHeader && RESERVED_POSTMARK_WEBHOOK_HEADERS.has(postmarkWebhookSecretHeader)) {
        throw new DomainError(
          'EMAIL_PROVIDER_INVALID',
          422,
          'Tên header bảo mật webhook của Postmark không được trùng các header hệ thống',
        );
      }
      const webhookSecret = args.input.clearWebhookSecret
        ? undefined
        : (args.input.webhookSecret?.trim() ?? '') || prev?.webhookSecret;
      if (webhookSecret !== undefined && hasControlChar(webhookSecret)) {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Webhook secret của Postmark không hợp lệ');
      }
      const webhookUsername = args.input.clearWebhookBasicAuth
        ? undefined
        : (args.input.webhookUsername?.trim() ?? '') || prev?.webhookUsername;
      const webhookPassword = args.input.clearWebhookBasicAuth
        ? undefined
        : (args.input.webhookPassword?.trim() ?? '') || prev?.webhookPassword;
      if (Boolean(webhookUsername) !== Boolean(webhookPassword)) {
        throw new DomainError(
          'EMAIL_PROVIDER_INVALID',
          422,
          'Postmark webhook Basic Auth cần nhập đồng thời cả tên đăng nhập và mật khẩu',
        );
      }
      if (webhookUsername && (hasControlChar(webhookUsername) || webhookUsername.includes(':'))) {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Tên đăng nhập Basic Auth của Postmark không hợp lệ');
      }
      if (webhookPassword && hasControlChar(webhookPassword)) {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Mật khẩu Basic Auth của Postmark không hợp lệ');
      }
      nextPayload = {
        provider: 'postmark',
        serverToken,
        ...(webhookSecret ? { webhookSecret } : {}),
        ...(webhookUsername && webhookPassword ? { webhookUsername, webhookPassword } : {}),
      };
      webhookConfigured = Boolean(webhookSecret || (webhookUsername && webhookPassword));
      maskedKeyHint = maskProviderKey(serverToken);
    }

    serialized = JSON.stringify(nextPayload);
    const sealed = broker.seal(serialized, {
      orgId: args.orgId,
      provider: EMAIL_PROVIDER_ACCOUNT_BINDING,
      externalAccountId: accountId,
    });

    const saved = await args.runtime.execute<EmailProviderAccountView>(
      'email.provider.configure',
      {
        accountId,
        provider: args.input.provider,
        webhookKey,
        webhookConfigured,
        maskedKeyHint,
        sesRegion,
        sesConfigurationSet,
        sesSnsTopicArn,
        postmarkMessageStream,
        postmarkBroadcastStream,
        postmarkWebhookSecretHeader,
        credential: {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
        },
      },
      { actor: args.actor, orgId: args.orgId, idempotencyKey: args.input.idempotencyKey },
    );

    return attachProviderWebhookUrl(saved, args.apiBaseUrl);
  } finally {
    clearPayload(existingPayload);
    existingPayload = null;
    clearPayload(nextPayload);
    nextPayload = null;
    serialized = null;
  }
}

export async function testEmailProviderAccount(args: {
  runtime: Runtime;
  broker: CredentialBroker | undefined;
  orgId: string;
  actor: UserActor;
  idempotencyKey: string;
  apiBaseUrl: string;
  fetch?: typeof fetch;
}): Promise<EmailProviderTestResult> {
  const broker = requireBroker(args.broker);
  const existing = await args.runtime.query<EmailProviderSealedGetResult | null>(
    'email.provider.sealed_get',
    {},
    { actor: args.actor, orgId: args.orgId },
  );
  if (!existing) {
    throw new DomainError('EMAIL_PROVIDER_NOT_FOUND', 404, 'Chưa có nhà cung cấp email riêng nào được kết nối');
  }

  let payload: EmailProviderSealedSecretPayload | null = null;
  let check: EmailProviderHealthCheckResult;
  try {
    if (!existing.sealedCredential) {
      check = { ok: false, status: 'auth_error', code: 'BYO_SECRET_MISSING' };
    } else {
      payload = openExistingPayload(broker, args.orgId, existing);
      if (!payload || payload.provider !== existing.account.provider) {
        check = { ok: false, status: 'auth_error', code: 'BYO_SECRET_UNSEAL_FAILED' };
      } else if (payload.provider === 'resend') {
        check = await testResendConnection({
          apiKey: payload.apiKey,
          ...(args.fetch ? { fetch: args.fetch } : {}),
        });
      } else if (payload.provider === 'ses') {
        if (!existing.account.sesRegion) {
          check = { ok: false, status: 'error', code: 'SES_INVALID_REGION' };
        } else {
          check = await testSesConnection({
            region: existing.account.sesRegion,
            accessKeyId: payload.accessKeyId,
            secretAccessKey: payload.secretAccessKey,
            ...(args.fetch ? { fetch: args.fetch } : {}),
          });
        }
      } else {
        check = await testPostmarkConnection({
          serverToken: payload.serverToken,
          ...(args.fetch ? { fetch: args.fetch } : {}),
        });
      }
    }
  } finally {
    clearPayload(payload);
    payload = null;
  }

  const updated = await args.runtime.execute<EmailProviderAccountView>(
    'email.provider.record_health',
    {
      accountId: existing.account.id,
      ok: check.ok,
      status: check.status,
      code: check.code,
    },
    { actor: args.actor, orgId: args.orgId, idempotencyKey: args.idempotencyKey },
  );

  return {
    ok: check.ok,
    status: check.status,
    code: check.code,
    checkedAt: updated.lastHealthCheckAt ?? new Date().toISOString(),
    account: attachProviderWebhookUrl(updated, args.apiBaseUrl),
  };
}
