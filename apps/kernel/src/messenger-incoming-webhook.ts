// SPDX-License-Identifier: AGPL-3.0-only
// Public channel-scoped Incoming Webhook receiver and credential minting for Ludy Messenger Pillar 2 (#11757).
// - Credentials: mints 32-byte base64url hookKey (for URL path) + 32-byte `lmwh_<base64url>` secret token;
//   only SHA-256 hashes and a non-secret `lmwh_<8hex>` hint ever reach Runtime.execute() or Postgres.
// - Verification: pre-body hookKey & token format check, constant-time SHA-256 comparison with 24h rotation grace,
//   strict org_app_on('messenger') + billing entitlement gate, and Zod App Card validation (no raw HTML).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import {
  zMessengerIncomingWebhookPayload,
  type MessengerIncomingWebhookPayload,
} from '@ludy/kernel-contract';
import { entitledTo, type Runtime } from '@ludy/kernel-runtime';
import type { SignBilling } from './sign-link.ts';

export const MESSENGER_INCOMING_WEBHOOK_PATH = '/api/messenger/webhooks/:hookKey';
export const MESSENGER_WEBHOOK_TOKEN_HEADER = 'x-ludy-webhook-token';
export const MESSENGER_INCOMING_WEBHOOK_MAX_BYTES = 32 * 1024;
export const MESSENGER_INCOMING_WEBHOOK_IP_LIMIT_PER_MINUTE = 120;
export const MESSENGER_INCOMING_WEBHOOK_HOOK_LIMIT_PER_MINUTE = 60;

const HOOK_KEY_RE = /^[A-Za-z0-9_-]{32,64}$/;
const TOKEN_RE = /^lmwh_[A-Za-z0-9_-]{32,64}$/;

export function isValidMessengerHookKey(hookKey: string): boolean {
  return HOOK_KEY_RE.test(hookKey);
}

export function isValidMessengerWebhookToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

export function sha256HexUtf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function extractMessengerWebhookToken(headers: {
  readonly authorization?: string | undefined;
  readonly webhookToken?: string | undefined;
}): string | null {
  const explicit = headers.webhookToken?.trim();
  if (explicit && isValidMessengerWebhookToken(explicit)) return explicit;
  const auth = headers.authorization?.trim();
  if (auth && /^bearer\s+/i.test(auth)) {
    const bearer = auth.slice(auth.indexOf(' ') + 1).trim();
    if (isValidMessengerWebhookToken(bearer)) return bearer;
  }
  return null;
}

export interface MintedIncomingWebhookCredentials {
  hookKey: string;
  hookPath: string;
  hookKeySha256: string;
  token: string;
  tokenSha256: string;
  tokenHint: string;
}

export function makeMessengerIncomingWebhookCredentials(): MintedIncomingWebhookCredentials {
  const hookKey = randomBytes(32).toString('base64url');
  const token = `lmwh_${randomBytes(32).toString('base64url')}`;
  return {
    hookKey,
    hookPath: `/api/messenger/webhooks/${hookKey}`,
    hookKeySha256: sha256HexUtf8(hookKey),
    token,
    tokenSha256: sha256HexUtf8(token),
    tokenHint: `lmwh_${randomBytes(4).toString('hex')}`,
  };
}

export function makeMessengerIncomingWebhookToken(): {
  token: string;
  tokenSha256: string;
  tokenHint: string;
} {
  const token = `lmwh_${randomBytes(32).toString('base64url')}`;
  return {
    token,
    tokenSha256: sha256HexUtf8(token),
    tokenHint: `lmwh_${randomBytes(4).toString('hex')}`,
  };
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyMessengerWebhookToken(
  providedToken: string,
  expected: {
    tokenSha256: string;
    previousTokenSha256: string | null;
    previousExpiresAt: Date | null;
  },
  nowMs: number = Date.now(),
): boolean {
  if (!isValidMessengerWebhookToken(providedToken)) return false;
  const providedHash = sha256HexUtf8(providedToken);
  if (constantTimeHexEqual(providedHash, expected.tokenSha256)) return true;
  if (
    expected.previousTokenSha256 !== null &&
    expected.previousExpiresAt !== null &&
    expected.previousExpiresAt.getTime() > nowMs &&
    constantTimeHexEqual(providedHash, expected.previousTokenSha256)
  ) {
    return true;
  }
  return false;
}

export interface MessengerIncomingWebhookDeps {
  runtime: Runtime;
  billing?: SignBilling | undefined;
  now?: (() => number) | undefined;
}

export interface MessengerIncomingWebhookResult {
  status: 200 | 400 | 401;
  body: Record<string, unknown>;
}

interface ResolvedIncomingWebhookRow {
  org_id: string;
  id: string;
  channel_id: string;
  name: string;
  token_sha256: string;
  previous_token_sha256: string | null;
  previous_expires_at: Date | null;
}

export async function handleMessengerIncomingWebhook(
  deps: MessengerIncomingWebhookDeps,
  request: {
    hookKey: string;
    token: string;
    rawBody: string;
    idempotencyKeyHeader?: string | undefined;
  },
): Promise<MessengerIncomingWebhookResult> {
  if (!isValidMessengerHookKey(request.hookKey) || !isValidMessengerWebhookToken(request.token)) {
    return { status: 401, body: { code: 'UNAUTHORIZED' } };
  }

  let jsonBody: unknown;
  try {
    jsonBody = JSON.parse(request.rawBody);
  } catch {
    return { status: 400, body: { code: 'INVALID_PAYLOAD', message: 'Request body must be valid JSON' } };
  }

  const parsed = zMessengerIncomingWebhookPayload.safeParse(jsonBody);
  if (!parsed.success) {
    return {
      status: 400,
      body: {
        code: 'INVALID_PAYLOAD',
        message: parsed.error.issues[0]?.message ?? 'Invalid webhook payload',
      },
    };
  }
  const payload: MessengerIncomingWebhookPayload = parsed.data;

  const hookKeyHash = sha256HexUtf8(request.hookKey);
  const resolved = await deps.runtime.orgless(async (trx) => {
    const { rows } = await sql<ResolvedIncomingWebhookRow>`
      SELECT org_id, id, channel_id, name, token_sha256, previous_token_sha256, previous_expires_at
      FROM ludy_messenger.incoming_webhook_resolve(${hookKeyHash})
    `.execute(trx);
    return rows[0] ?? null;
  });

  if (!resolved) {
    return { status: 401, body: { code: 'UNAUTHORIZED' } };
  }

  const appOn = await deps.runtime.appOn(resolved.org_id, 'messenger', { fresh: true });
  if (!appOn) {
    return { status: 401, body: { code: 'UNAUTHORIZED' } };
  }
  if (deps.billing) {
    const entitlements = await deps.billing.entitlements(resolved.org_id);
    if (!entitledTo(entitlements, 'messenger')) {
      return { status: 401, body: { code: 'UNAUTHORIZED' } };
    }
  }

  const nowMs = (deps.now ?? Date.now)();
  const tokenOk = verifyMessengerWebhookToken(
    request.token,
    {
      tokenSha256: resolved.token_sha256,
      previousTokenSha256: resolved.previous_token_sha256,
      previousExpiresAt: resolved.previous_expires_at ? new Date(resolved.previous_expires_at) : null,
    },
    nowMs,
  );
  if (!tokenOk) {
    return { status: 401, body: { code: 'UNAUTHORIZED' } };
  }

  const headerKey = request.idempotencyKeyHeader?.trim();
  const rawIdempotencyKey =
    (headerKey && headerKey.length <= 128 ? headerKey : undefined) ?? payload.idempotencyKey ?? null;
  // Namespace idempotency key per webhook ID so two integrations in one channel never collide.
  const idempotencyKey = rawIdempotencyKey ? sha256HexUtf8(`${resolved.id}:${rawIdempotencyKey}`) : null;
  const bodyText = payload.text ?? payload.card?.title ?? resolved.name;
  const cardJson = payload.card ? JSON.stringify(payload.card) : null;
  if (cardJson !== null && Buffer.byteLength(cardJson, 'utf8') > 16_384) {
    return { status: 400, body: { code: 'INVALID_PAYLOAD', message: 'App card exceeds maximum size (16 KB)' } };
  }

  const posted = await deps.runtime.orgless(async (trx) => {
    const { rows } = await sql<{ id: string; channel_id: string; deduplicated: boolean }>`
      SELECT id, channel_id, deduplicated
      FROM ludy_messenger.incoming_webhook_post(
        ${resolved.org_id}::uuid,
        ${resolved.id}::uuid,
        ${resolved.channel_id}::uuid,
        ${resolved.name},
        ${bodyText},
        ${cardJson}::jsonb,
        ${idempotencyKey}
      )
    `.execute(trx);
    return rows[0] ?? null;
  });

  if (!posted) {
    return { status: 401, body: { code: 'UNAUTHORIZED' } };
  }

  return {
    status: 200,
    body: {
      ok: true,
      messageId: posted.id,
      channelId: posted.channel_id,
      deduplicated: posted.deduplicated,
    },
  };
}
