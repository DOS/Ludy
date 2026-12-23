// SPDX-License-Identifier: AGPL-3.0-only
// Per-org BYO email provider signed webhook receiver (#11940, Wave C5b).
//
// Route: POST /webhooks/mail/org/:provider/:webhookKey (public, outside /api, mounted before bodyLimit).
// Security invariants:
// - Pre-body checks in http.ts reject unknown provider names and malformed webhookKeys with 404 + Connection: close,
//   and enforce a per-IP RateLimiter before bodyLimit (512 KiB max, Cache-Control: no-store).
// - Resolves (provider, webhookKey) via orgless SECURITY DEFINER ludy_email.provider_account_webhook_lookup,
//   which verifies org_app_on(org_id, 'email'), active tenant, active provider_account, webhook_configured = true,
//   and joins ONLY purpose = 'webhook' verification material (outbound provider API keys never leave the DB here).
// - Enforces per-org billing entitlement (entitledTo(..., 'email')) and fresh app enablement (runtime.appOn(..., 'email', { fresh: true }))
//   before touching the secret; unentitled or disabled orgs return opaque 404.
// - Opens the purpose = 'webhook' CredentialBroker envelope (for Resend/Postmark; SES uses SNS X.509 + topic ARN with no shared secret)
//   bound to { orgId, provider: 'email_provider_account:<provider>:webhook', externalAccountId: accountId }
//   and verifies the provider signature / auth headers BEFORE JSON.parse (Resend Svix HMAC-SHA256, Amazon SES SNS X.509 + topic ARN,
//   Postmark constant-time custom secret header and/or Basic Auth). Fails closed with 401 when no webhook auth secret is configured.
// - Enqueues verified events via ludy_email.provider_event_enqueue(org_id, provider, events) strictly bound to the
//   authenticated account's org_id so Org A's webhook can never mutate Org B's messages or suppressions.
import type { X509Certificate } from 'node:crypto';
import { sql } from 'kysely';
import {
  EMAIL_PROVIDER_WEBHOOK_PATH_PREFIX,
  emailProviderSecretBinding,
  zEmailProviderWebhookSecretPayload,
  type EmailByoProvider,
  type EmailProviderWebhookSecretPayload,
} from '@ludy/kernel-contract';
import { entitledTo, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import {
  parsePostmarkWebhook,
  parseResendWebhook,
  parseSesWebhook,
  WebhookRejected,
  type MailEvent,
  type PostmarkWebhookOptions,
} from '@ludy/mail';
import { MAX_MAIL_WEBHOOK_BYTES } from './mail-events.ts';
import type { SignBilling } from './sign-link.ts';

export const EMAIL_PROVIDER_WEBHOOK_PATH = `${EMAIL_PROVIDER_WEBHOOK_PATH_PREFIX}/:provider/:webhookKey`;
export const EMAIL_PROVIDER_WEBHOOKS_PER_MINUTE = 120;
const CAPACITY_RETRY_AFTER_SECONDS = 5;
const WEBHOOK_KEY_PATTERN = /^[0-9a-f]{32}$/;

export function isValidEmailProviderName(value: string): value is EmailByoProvider {
  return value === 'resend' || value === 'ses' || value === 'postmark';
}

export function isValidEmailProviderWebhookKey(value: string): boolean {
  return WEBHOOK_KEY_PATTERN.test(value);
}

export interface EmailProviderWebhookRequest {
  provider: string;
  webhookKey: string;
  headers: Record<string, string | undefined>;
  rawBody: string;
  bodyBytes: number;
}

export type EmailProviderWebhookOutcome =
  | { status: 202; queued: number }
  | { status: 200; queued: 0 }
  | { status: 404 }
  | { status: 401; code: 'WEBHOOK_SIGNATURE'; knownAccount?: boolean }
  | { status: 400; code: 'WEBHOOK_MALFORMED'; knownAccount?: boolean }
  | { status: 503; code: 'WEBHOOK_CAPACITY' | 'WEBHOOK_UNAVAILABLE'; retryAfterSeconds: number };

export interface EmailProviderWebhookOptions {
  now?: number;
  sesCertCache?: Map<string, X509Certificate>;
  fetch?: typeof fetch;
}

interface LookupRow {
  org_id: string;
  account_id: string;
  provider: EmailByoProvider;
  ses_region: string | null;
  ses_sns_topic_arn: string | null;
  postmark_webhook_secret_header: string | null;
  key_id: string | null;
  envelope: Buffer | null;
}

function clearWebhookSecretPayload(payload: EmailProviderWebhookSecretPayload | null): void {
  if (!payload) return;
  if (payload.provider === 'resend') {
    payload.webhookSecret = '';
  } else {
    if (payload.webhookSecret) payload.webhookSecret = '';
    if (payload.webhookUsername) payload.webhookUsername = '';
    if (payload.webhookPassword) payload.webhookPassword = '';
  }
}

function pgErrorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

export async function acceptEmailProviderWebhook(
  runtime: Runtime,
  broker: CredentialBroker,
  request: EmailProviderWebhookRequest,
  billing: SignBilling = { entitlements: async () => ['full'] },
  options: EmailProviderWebhookOptions = {},
): Promise<EmailProviderWebhookOutcome> {
  if (!isValidEmailProviderName(request.provider) || !isValidEmailProviderWebhookKey(request.webhookKey)) {
    return { status: 404 };
  }
  if (request.bodyBytes <= 0 || request.bodyBytes > MAX_MAIL_WEBHOOK_BYTES) {
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }

  const found = await runtime.orgless(async (db) => {
    const { rows } = await sql<LookupRow>`
      SELECT org_id, account_id, provider, ses_region, ses_sns_topic_arn, postmark_webhook_secret_header, key_id, envelope
      FROM ludy_email.provider_account_webhook_lookup(${request.provider}, ${request.webhookKey})`.execute(db);
    return rows[0] ?? null;
  });
  if (!found) return { status: 404 };

  // Enforce per-org billing entitlement and fresh app enablement (ADR-0053): unentitled or disabled returns opaque 404.
  const entitlements = await billing.entitlements(found.org_id);
  if (!entitledTo(entitlements, 'email')) return { status: 404 };
  const appEnabled = await runtime.appOn(found.org_id, 'email', { fresh: true });
  if (!appEnabled) return { status: 404 };

  let webhookSecretPayload: EmailProviderWebhookSecretPayload | null = null;
  if (found.provider !== 'ses') {
    if (broker.id === 'none') {
      return { status: 503, code: 'WEBHOOK_UNAVAILABLE', retryAfterSeconds: CAPACITY_RETRY_AFTER_SECONDS };
    }
    if (!found.key_id || !found.envelope) {
      return { status: 401, code: 'WEBHOOK_SIGNATURE' };
    }
    const envelopeCopy = Buffer.from(found.envelope);
    let rawSecretJson: string | null = null;
    try {
      rawSecretJson = broker.open(
        { keyId: found.key_id, envelope: envelopeCopy },
        emailProviderSecretBinding(found.org_id, found.provider, found.account_id, 'webhook'),
      );
      const parsed = zEmailProviderWebhookSecretPayload.safeParse(JSON.parse(rawSecretJson));
      if (!parsed.success || parsed.data.provider !== found.provider) {
        return { status: 503, code: 'WEBHOOK_UNAVAILABLE', retryAfterSeconds: CAPACITY_RETRY_AFTER_SECONDS };
      }
      webhookSecretPayload = parsed.data;
    } catch (error) {
      console.error('[email-provider-webhook] secret open failed:', error instanceof Error ? error.name : 'error');
      return { status: 503, code: 'WEBHOOK_UNAVAILABLE', retryAfterSeconds: CAPACITY_RETRY_AFTER_SECONDS };
    } finally {
      envelopeCopy.fill(0);
      rawSecretJson = null;
    }
  }

  const now = options.now ?? Date.now();
  let events: MailEvent[];
  try {
    const webhookReq = { headers: request.headers, body: request.rawBody };
    if (found.provider === 'ses') {
      if (!found.ses_region || !found.ses_sns_topic_arn) {
        return { status: 401, code: 'WEBHOOK_SIGNATURE', knownAccount: true };
      }
      events = await parseSesWebhook(
        {
          region: found.ses_region,
          snsTopicArn: found.ses_sns_topic_arn,
          ...(options.sesCertCache ? { certCache: options.sesCertCache } : {}),
          ...(options.fetch ? { fetch: options.fetch } : {}),
        },
        webhookReq,
        now,
      );
    } else if (webhookSecretPayload?.provider === 'resend') {
      if (!webhookSecretPayload.webhookSecret) {
        return { status: 401, code: 'WEBHOOK_SIGNATURE', knownAccount: true };
      }
      events = parseResendWebhook(webhookSecretPayload.webhookSecret, webhookReq, now);
    } else if (webhookSecretPayload?.provider === 'postmark') {
      const hasSecret = Boolean(webhookSecretPayload.webhookSecret);
      const hasBasic = Boolean(webhookSecretPayload.webhookUsername && webhookSecretPayload.webhookPassword);
      if (!hasSecret && !hasBasic) {
        return { status: 401, code: 'WEBHOOK_SIGNATURE', knownAccount: true };
      }
      const postmarkOpts: PostmarkWebhookOptions = {
        ...(webhookSecretPayload.webhookSecret ? { webhookSecret: webhookSecretPayload.webhookSecret } : {}),
        ...(found.postmark_webhook_secret_header ? { webhookSecretHeader: found.postmark_webhook_secret_header } : {}),
        ...(webhookSecretPayload.webhookUsername && webhookSecretPayload.webhookPassword
          ? {
              webhookUsername: webhookSecretPayload.webhookUsername,
              webhookPassword: webhookSecretPayload.webhookPassword,
            }
          : {}),
      };
      events = parsePostmarkWebhook(postmarkOpts, webhookReq, now);
    } else {
      return { status: 401, code: 'WEBHOOK_SIGNATURE', knownAccount: true };
    }
  } catch (error) {
    if (!(error instanceof WebhookRejected)) throw error;
    if (error.reason === 'malformed') return { status: 400, code: 'WEBHOOK_MALFORMED', knownAccount: true };
    if (error.reason === 'capacity') {
      return { status: 503, code: 'WEBHOOK_CAPACITY', retryAfterSeconds: CAPACITY_RETRY_AFTER_SECONDS };
    }
    return { status: 401, code: 'WEBHOOK_SIGNATURE', knownAccount: true };
  } finally {
    clearWebhookSecretPayload(webhookSecretPayload);
    webhookSecretPayload = null;
  }

  // An event type Ludy does not record (e.g. opened/clicked): acknowledged so the provider stops retrying.
  if (events.length === 0) return { status: 200, queued: 0 };

  const enqueueOutcome = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ queued: number }>`
        SELECT ludy_email.provider_event_enqueue(${found.org_id}::uuid, ${found.provider}, ${JSON.stringify(events)}::jsonb) AS queued`.execute(db);
      return { ok: true as const, queued: Number(rows[0]?.queued ?? 0) };
    } catch (error) {
      // Catch PG 53000 inside runtime.orgless before Runtime wraps DB exceptions into DomainError('INTERNAL', 500).
      if (pgErrorCodeOf(error) === '53000') {
        return { ok: false as const, capacity: true as const };
      }
      throw error;
    }
  });
  if (!enqueueOutcome.ok) {
    return { status: 503, code: 'WEBHOOK_CAPACITY', retryAfterSeconds: CAPACITY_RETRY_AFTER_SECONDS };
  }
  return { status: 202, queued: enqueueOutcome.queued };
}
