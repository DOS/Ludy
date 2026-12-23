// SPDX-License-Identifier: AGPL-3.0-only
// RPC helpers for per-org BYO email provider accounts (#11940, Wave C5b).
// Validates owner inputs, seals secrets via CredentialBroker before passing ONLY envelopes to Runtime.execute(),
// and executes read-only provider connection tests via @ludy/mail (Resend, Amazon SES, Postmark).
import { randomBytes, randomUUID } from 'node:crypto';
import {
  EMAIL_PROVIDER_RESERVED_POSTMARK_WEBHOOK_HEADERS,
  emailProviderSecretBinding,
  zEmailProviderOutboundSecretPayload,
  zEmailProviderWebhookSecretPayload,
  type EmailProviderAccountView,
  type EmailProviderConfigureCall,
  type EmailProviderGetResult,
  type EmailProviderOutboundSecretPayload,
  type EmailProviderTestResult,
  type EmailProviderWebhookSecretPayload,
} from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  testPostmarkConnection,
  testResendConnection,
  testSesConnection,
  type EmailProviderHealthCheckResult,
} from '@ludy/mail';
import type { EmailProviderSealedGetResult } from '@ludy/mod-email';
import { CredentialError } from './credentials.ts';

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

// Resend Svix signing secrets are `whsec_<base64>` where the decoded HMAC key has >= 16 bytes of entropy.
function isValidResendWebhookSecret(secret: string): boolean {
  if (!secret.startsWith('whsec_')) return false;
  const b64 = secret.slice('whsec_'.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return false;
  const decoded = Buffer.from(b64, 'base64');
  return decoded.length >= 16;
}

function clearOutboundPayload(payload: EmailProviderOutboundSecretPayload | null): void {
  if (!payload) return;
  if (payload.provider === 'resend') {
    payload.apiKey = '';
  } else if (payload.provider === 'ses') {
    payload.accessKeyId = '';
    payload.secretAccessKey = '';
  } else {
    payload.serverToken = '';
  }
}

function clearWebhookPayload(payload: EmailProviderWebhookSecretPayload | null): void {
  if (!payload) return;
  if (payload.provider === 'resend') {
    payload.webhookSecret = '';
  } else {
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

type OpenedSecret<T> = { state: 'none' } | { state: 'ok'; payload: T } | { state: 'key_unknown' } | { state: 'unopenable' };

function isUnknownKeyError(error: unknown): boolean {
  return error instanceof CredentialError && /unknown key/i.test(error.message);
}

function openExistingOutboundPayload(
  broker: CredentialBroker,
  orgId: string,
  existing: EmailProviderSealedGetResult,
): OpenedSecret<EmailProviderOutboundSecretPayload> {
  if (!existing.outboundCredential) return { state: 'none' };
  const envelope = Buffer.from(existing.outboundCredential.envelope, 'base64');
  let raw: string | null = null;
  try {
    raw = broker.open(
      { keyId: existing.outboundCredential.keyId, envelope },
      emailProviderSecretBinding(orgId, existing.account.provider, existing.account.id, 'outbound'),
    );
    const parsed = zEmailProviderOutboundSecretPayload.safeParse(JSON.parse(raw));
    return parsed.success ? { state: 'ok', payload: parsed.data } : { state: 'unopenable' };
  } catch (error) {
    return isUnknownKeyError(error) ? { state: 'key_unknown' } : { state: 'unopenable' };
  } finally {
    envelope.fill(0);
    raw = null;
  }
}

function openExistingWebhookPayload(
  broker: CredentialBroker,
  orgId: string,
  existing: EmailProviderSealedGetResult,
): OpenedSecret<EmailProviderWebhookSecretPayload> {
  if (!existing.webhookCredential) return { state: 'none' };
  const envelope = Buffer.from(existing.webhookCredential.envelope, 'base64');
  let raw: string | null = null;
  try {
    raw = broker.open(
      { keyId: existing.webhookCredential.keyId, envelope },
      emailProviderSecretBinding(orgId, existing.account.provider, existing.account.id, 'webhook'),
    );
    const parsed = zEmailProviderWebhookSecretPayload.safeParse(JSON.parse(raw));
    return parsed.success ? { state: 'ok', payload: parsed.data } : { state: 'unopenable' };
  } catch (error) {
    return isUnknownKeyError(error) ? { state: 'key_unknown' } : { state: 'unopenable' };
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
  let existingOutbound: EmailProviderOutboundSecretPayload | null = null;
  let existingWebhook: EmailProviderWebhookSecretPayload | null = null;
  let nextOutbound: EmailProviderOutboundSecretPayload | null = null;
  let nextWebhook: EmailProviderWebhookSecretPayload | null = null;
  let serializedOutbound: string | null = null;
  let serializedWebhook: string | null = null;

  try {
    let webhookAction: 'keep' | 'set' | 'clear' = 'clear';
    let webhookConfigured = false;
    let maskedKeyHint = '••••';
    let sesRegion: EmailProviderAccountView['sesRegion'] = null;
    let sesConfigurationSet: string | null = null;
    let sesSnsTopicArn: string | null = null;
    let postmarkMessageStream: string | null = null;
    let postmarkBroadcastStream: string | null = null;
    let postmarkWebhookSecretHeader: string | null = null;

    if (args.input.provider === 'resend') {
      const incomingApiKey = args.input.apiKey?.trim() ?? '';
      if (incomingApiKey) {
        if (!isPrintableAsciiToken(incomingApiKey)) {
          throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Vui lòng nhập Resend API key hợp lệ');
        }
        nextOutbound = { provider: 'resend', apiKey: incomingApiKey };
        maskedKeyHint = maskProviderKey(incomingApiKey);
      } else if (sameProvider && existing.outboundCredential) {
        // Keep existing outbound secret atomically in DB without decrypt/re-seal or overwriting concurrent reseals.
        nextOutbound = null;
        maskedKeyHint = existing.account.maskedKeyHint;
      } else {
        throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Vui lòng nhập Resend API key hợp lệ');
      }

      const incomingWebhookSecret = args.input.webhookSecret?.trim() ?? '';
      if (args.input.clearWebhookSecret) {
        webhookAction = 'clear';
        nextWebhook = null;
        webhookConfigured = false;
      } else if (incomingWebhookSecret) {
        if (!isValidResendWebhookSecret(incomingWebhookSecret)) {
          throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Webhook signing secret của Resend phải bắt đầu bằng whsec_ và chứa khóa base64 hợp lệ');
        }
        webhookAction = 'set';
        nextWebhook = { provider: 'resend', webhookSecret: incomingWebhookSecret };
        webhookConfigured = true;
      } else if (sameProvider && existing.webhookCredential) {
        webhookAction = 'keep';
        nextWebhook = null;
        webhookConfigured = true;
      } else {
        webhookAction = 'clear';
        nextWebhook = null;
        webhookConfigured = false;
      }
    } else if (args.input.provider === 'ses') {
      const incomingAccessKey = args.input.accessKeyId?.trim() ?? '';
      const incomingSecretKey = args.input.secretAccessKey?.trim() ?? '';
      if (!incomingAccessKey && !incomingSecretKey) {
        if (sameProvider && existing.outboundCredential) {
          nextOutbound = null;
          maskedKeyHint = existing.account.maskedKeyHint;
        } else {
          throw new DomainError(
            'EMAIL_PROVIDER_INVALID',
            422,
            'Vui lòng nhập đầy đủ AWS Access Key ID và Secret Access Key hợp lệ cho Amazon SES',
          );
        }
      } else {
        let accessKeyId = incomingAccessKey;
        let secretAccessKey = incomingSecretKey;
        if ((!accessKeyId || !secretAccessKey) && sameProvider) {
          const openedOut = openExistingOutboundPayload(broker, args.orgId, existing);
          if (openedOut.state === 'key_unknown') {
            throw new DomainError(
              'SERVICE_UNAVAILABLE',
              503,
              'Máy chủ tạm thời chưa có khóa giải mã thông tin kết nối email; vui lòng thử lại sau khi hoàn tất luân chuyển khóa',
            );
          }
          if (openedOut.state === 'unopenable') {
            throw new DomainError(
              'EMAIL_PROVIDER_SECRET_UNREADABLE',
              409,
              'Không thể đọc khóa Amazon SES đã lưu để cập nhật một phần; vui lòng nhập lại cả Access Key ID và Secret Access Key',
            );
          }
          if (openedOut.state === 'ok' && openedOut.payload.provider === 'ses') {
            existingOutbound = openedOut.payload;
            accessKeyId = accessKeyId || openedOut.payload.accessKeyId;
            secretAccessKey = secretAccessKey || openedOut.payload.secretAccessKey;
          }
        }
        if (!accessKeyId || !secretAccessKey || !isPrintableAsciiToken(accessKeyId) || !isPrintableAsciiToken(secretAccessKey)) {
          throw new DomainError(
            'EMAIL_PROVIDER_INVALID',
            422,
            'Vui lòng nhập đầy đủ AWS Access Key ID và Secret Access Key hợp lệ cho Amazon SES',
          );
        }
        nextOutbound = { provider: 'ses', accessKeyId, secretAccessKey };
        maskedKeyHint = maskProviderKey(accessKeyId);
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
      // SES webhooks verify SNS X.509 signature + topic ARN; no shared webhook secret envelope is stored.
      webhookAction = 'clear';
      nextWebhook = null;
      webhookConfigured = Boolean(sesSnsTopicArn);
    } else {
      const incomingToken = args.input.serverToken?.trim() ?? '';
      if (incomingToken) {
        if (!isPrintableAsciiToken(incomingToken)) {
          throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Vui lòng nhập Postmark Server Token hợp lệ');
        }
        nextOutbound = { provider: 'postmark', serverToken: incomingToken };
        maskedKeyHint = maskProviderKey(incomingToken);
      } else if (sameProvider && existing.outboundCredential) {
        nextOutbound = null;
        maskedKeyHint = existing.account.maskedKeyHint;
      } else {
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
      if (postmarkWebhookSecretHeader && EMAIL_PROVIDER_RESERVED_POSTMARK_WEBHOOK_HEADERS.has(postmarkWebhookSecretHeader)) {
        throw new DomainError(
          'EMAIL_PROVIDER_INVALID',
          422,
          'Tên header bảo mật webhook của Postmark không được trùng các header hệ thống',
        );
      }

      const incomingWhSecret = args.input.webhookSecret?.trim() ?? '';
      const incomingWhUser = args.input.webhookUsername?.trim() ?? '';
      const incomingWhPass = args.input.webhookPassword?.trim() ?? '';
      const touchWebhook =
        Boolean(incomingWhSecret) ||
        Boolean(incomingWhUser) ||
        Boolean(incomingWhPass) ||
        Boolean(args.input.clearWebhookSecret) ||
        Boolean(args.input.clearWebhookBasicAuth);

      if (!touchWebhook && sameProvider && existing.webhookCredential) {
        webhookAction = 'keep';
        nextWebhook = null;
        webhookConfigured = existing.account.webhookConfigured;
      } else {
        let prevWh: Extract<EmailProviderWebhookSecretPayload, { provider: 'postmark' }> | null = null;
        const needsExistingWh =
          sameProvider &&
          existing.webhookCredential !== null &&
          !(args.input.clearWebhookSecret && args.input.clearWebhookBasicAuth) &&
          !(Boolean(incomingWhSecret) && Boolean(incomingWhUser) && Boolean(incomingWhPass));
        if (needsExistingWh) {
          const openedWh = openExistingWebhookPayload(broker, args.orgId, existing);
          if (openedWh.state === 'key_unknown') {
            throw new DomainError(
              'SERVICE_UNAVAILABLE',
              503,
              'Máy chủ tạm thời chưa có khóa giải mã thông tin kết nối email; vui lòng thử lại sau khi hoàn tất luân chuyển khóa',
            );
          }
          if (openedWh.state === 'unopenable') {
            throw new DomainError(
              'EMAIL_PROVIDER_SECRET_UNREADABLE',
              409,
              'Không thể đọc khóa webhook Postmark đã lưu để cập nhật một phần; vui lòng nhập lại đầy đủ hoặc chọn xóa khóa cũ',
            );
          }
          if (openedWh.state === 'ok' && openedWh.payload.provider === 'postmark') {
            existingWebhook = openedWh.payload;
            prevWh = openedWh.payload;
          }
        }
        const webhookSecret = args.input.clearWebhookSecret
          ? undefined
          : incomingWhSecret || prevWh?.webhookSecret;
        if (webhookSecret !== undefined && hasControlChar(webhookSecret)) {
          throw new DomainError('EMAIL_PROVIDER_INVALID', 422, 'Webhook secret của Postmark không hợp lệ');
        }
        const webhookUsername = args.input.clearWebhookBasicAuth
          ? undefined
          : incomingWhUser || prevWh?.webhookUsername;
        const webhookPassword = args.input.clearWebhookBasicAuth
          ? undefined
          : incomingWhPass || prevWh?.webhookPassword;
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
        if (webhookSecret || (webhookUsername && webhookPassword)) {
          webhookAction = 'set';
          nextWebhook = {
            provider: 'postmark',
            ...(webhookSecret ? { webhookSecret } : {}),
            ...(webhookUsername && webhookPassword ? { webhookUsername, webhookPassword } : {}),
          };
          webhookConfigured = true;
        } else {
          webhookAction = 'clear';
          nextWebhook = null;
          webhookConfigured = false;
        }
      }
    }

    let sealedOutbound: { keyId: string; envelope: string } | null = null;
    if (nextOutbound) {
      serializedOutbound = JSON.stringify(nextOutbound);
      const sealed = broker.seal(
        serializedOutbound,
        emailProviderSecretBinding(args.orgId, args.input.provider, accountId, 'outbound'),
      );
      sealedOutbound = {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
      };
    }
    let sealedWebhook: { keyId: string; envelope: string } | null = null;
    if (webhookAction === 'set' && nextWebhook) {
      serializedWebhook = JSON.stringify(nextWebhook);
      const sealed = broker.seal(
        serializedWebhook,
        emailProviderSecretBinding(args.orgId, args.input.provider, accountId, 'webhook'),
      );
      sealedWebhook = {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
      };
    }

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
        credential: sealedOutbound,
        webhookAction,
        webhookCredential: sealedWebhook,
      },
      { actor: args.actor, orgId: args.orgId, idempotencyKey: args.input.idempotencyKey },
    );

    return attachProviderWebhookUrl(saved, args.apiBaseUrl);
  } finally {
    clearOutboundPayload(existingOutbound);
    existingOutbound = null;
    clearWebhookPayload(existingWebhook);
    existingWebhook = null;
    clearOutboundPayload(nextOutbound);
    nextOutbound = null;
    clearWebhookPayload(nextWebhook);
    nextWebhook = null;
    serializedOutbound = null;
    serializedWebhook = null;
  }
}

export async function testEmailProviderAccount(args: {
  runtime: Runtime;
  broker: CredentialBroker | undefined;
  orgId: string;
  actor: UserActor;
  idempotencyKey: string;
  apiBaseUrl: string;
  beforeOutbound?: () => void;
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
  // Apply outbound rate limits strictly after owner + fresh MFA + active account checks succeed so unauthorized
  // callers or stale-MFA retries cannot exhaust the org or process-wide test budget.
  args.beforeOutbound?.();

  let payload: EmailProviderOutboundSecretPayload | null = null;
  let check: EmailProviderHealthCheckResult;
  try {
    if (!existing.outboundCredential) {
      check = { ok: false, status: 'auth_error', code: 'BYO_SECRET_MISSING' };
    } else {
      const opened = openExistingOutboundPayload(broker, args.orgId, existing);
      if (opened.state === 'key_unknown') {
        // Key-rotation skew between API and worker nodes is a temporary server fault, not bad tenant credentials:
        // return 503 without flipping provider_account.status to auth_error or pausing a worker that holds the key.
        throw new DomainError(
          'SERVICE_UNAVAILABLE',
          503,
          'Máy chủ tạm thời chưa có khóa giải mã thông tin kết nối email; vui lòng thử lại sau khi hoàn tất luân chuyển khóa',
        );
      }
      payload = opened.state === 'ok' ? opened.payload : null;
      if (!payload || payload.provider !== existing.account.provider) {
        check = { ok: false, status: 'auth_error', code: 'BYO_SECRET_UNSEAL_FAILED' };
      } else if (payload.provider === 'resend') {
        const domainList = await args.runtime.query<{
          domains: Array<{ domain: string; status: string; isDefault: boolean; verifiedAt: string | null; createdAt: string }>;
        }>('email.sender_domain.list', {}, { actor: args.actor, orgId: args.orgId });
        const verifiedDomains = domainList.domains
          .filter((d) => d.status === 'verified')
          .sort((a, b) => {
            if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
            const aVer = a.verifiedAt ? Date.parse(a.verifiedAt) : -Infinity;
            const bVer = b.verifiedAt ? Date.parse(b.verifiedAt) : -Infinity;
            if (aVer !== bVer) return bVer - aVer;
            const aCre = Date.parse(a.createdAt);
            const bCre = Date.parse(b.createdAt);
            if (aCre !== bCre) return aCre - bCre;
            return a.domain.localeCompare(b.domain);
          });
        const expectedDomain = verifiedDomains[0]?.domain ?? null;
        check = await testResendConnection({
          apiKey: payload.apiKey,
          expectedDomain,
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
    clearOutboundPayload(payload);
    payload = null;
  }

  // Each live connection check produces a fresh check result and updated_at precondition, so derive a
  // distinct idempotency key per check rather than reusing the RPC caller's key across retries.
  const updated = await args.runtime.execute<EmailProviderAccountView>(
    'email.provider.record_health',
    {
      accountId: existing.account.id,
      ok: check.ok,
      status: check.status,
      code: check.code,
      expectedAccountUpdatedAt: existing.account.updatedAt,
    },
    { actor: args.actor, orgId: args.orgId, idempotencyKey: randomUUID() },
  );

  const stillPausedAfterOk = updated.status === 'auth_error' && check.ok;
  const stillPausedCode =
    check.code === 'SES_SEND_ONLY_OK'
      ? 'SES_SEND_ONLY_RESAVE_REQUIRED'
      : check.code === 'RESEND_SEND_ONLY_OK'
        ? 'RESEND_SEND_ONLY_RESAVE_REQUIRED'
        : 'UNVERIFIED_SENDER_RESAVE_REQUIRED';
  return {
    ok: stillPausedAfterOk ? false : check.ok,
    status: stillPausedAfterOk ? 'auth_error' : check.status,
    code: stillPausedAfterOk ? stillPausedCode : check.code,
    checkedAt: updated.lastHealthCheckAt ?? new Date().toISOString(),
    account: attachProviderWebhookUrl(updated, args.apiBaseUrl),
  };
}
