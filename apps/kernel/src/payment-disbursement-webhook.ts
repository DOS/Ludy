// SPDX-License-Identifier: AGPL-3.0-only
// Per-connection signed disbursement webhook intake at POST /api/payment-disbursement/:provider/webhook/:hookKey (Wave 26-1, Refs #12946).
// Protected path (*-webhook.ts): API edge holds zero secrets, enforces rate limit + 16 KB body cap + replay window,
// looks up SHA-256(hookKey) via definer checking org_app_on('finance') -> opaque 404, and parks raw notices for worker verification.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Runtime } from '@ludy/kernel-runtime';
import type { PaymentDisbursementProvider } from '@ludy/payment-disbursement';
import type { RateLimiter } from './rate-limit.ts';

export const MAX_DISBURSEMENT_HOOK_BYTES = 16 * 1024;
export const DISBURSEMENT_WEBHOOKS_PER_MINUTE = 120;
export const DISBURSEMENT_HOOKS_PER_MINUTE = 120;
export const DISBURSEMENT_HOOK_CLAIM_LIMIT = 120;

const HOOK_KEY_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const hasControl = (text: string): boolean =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

export interface DisbursementHookRequest {
  readonly key: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
}

export type DisbursementHookOutcome =
  | { readonly status: 200; readonly kind: 'accepted' | 'duplicate' | 'validation' }
  | { readonly status: 400; readonly code: string }
  | { readonly status: 404 }
  | { readonly status: 429; readonly retryAfterSeconds: number }
  | { readonly status: 503; readonly code: string };

export interface DisbursementHookClaimedNotice {
  readonly org_id: string;
  readonly hook_id: string;
  readonly generation: number;
  readonly connection_id: string;
  readonly provider: string;
  readonly request_id: string;
  readonly notice_timestamp: string;
  readonly signature: string;
  readonly body: string;
  readonly received_at: Date | string;
}

export async function acceptDisbursementHook(
  runtime: Runtime,
  provider: PaymentDisbursementProvider,
  req: DisbursementHookRequest,
  hookBudget: RateLimiter,
): Promise<DisbursementHookOutcome> {
  if (!HOOK_KEY_PATTERN.test(req.key)) {
    return { status: 404 };
  }
  const keyHash = createHash('sha256').update(req.key, 'utf8').digest('hex');

  const lookup = await runtime.orgless(async (trx) => {
    const { rows } = await sql<{ hook_id: string; standing: string }>`
      SELECT hook_id, standing FROM ludy_finance.disbursement_hook_lookup(${provider.id}, ${keyHash})
    `.execute(trx);
    return rows[0] ?? null;
  });

  if (!lookup) {
    return { status: 404 };
  }

  // URL validation handshake (matching Tingee portal webhook verification).
  if ((req.headers['webhook-type'] ?? '').trim().toLowerCase() === 'url-validation') {
    return { status: 200, kind: 'validation' };
  }

  if (lookup.standing !== 'ok') {
    return { status: 404 };
  }

  const requestId = (req.headers['x-request-id'] ?? '').trim();
  const timestamp = (req.headers['x-request-timestamp'] ?? '').trim();
  const signature = (req.headers['x-signature'] ?? '').trim();

  if (
    !requestId ||
    requestId.length > 100 ||
    hasControl(requestId) ||
    !timestamp ||
    timestamp.length > 40 ||
    hasControl(timestamp) ||
    !signature ||
    signature.length > 256 ||
    hasControl(signature)
  ) {
    return { status: 400, code: 'INVALID_WEBHOOK_HEADERS' };
  }

  if (!provider.isTimestampFresh(timestamp)) {
    return { status: 400, code: 'STALE_WEBHOOK_TIMESTAMP' };
  }

  if (req.body.byteLength < 1 || req.body.byteLength > MAX_DISBURSEMENT_HOOK_BYTES) {
    return { status: 400, code: 'INVALID_WEBHOOK_BODY' };
  }

  let bodyText: string;
  try {
    bodyText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(req.body);
  } catch {
    return { status: 400, code: 'INVALID_WEBHOOK_BODY' };
  }
  if (bodyText.includes('\u0000')) {
    return { status: 400, code: 'INVALID_WEBHOOK_BODY' };
  }

  const budgetDecision = hookBudget.take(lookup.hook_id);
  if (!budgetDecision.allowed) {
    return { status: 429, retryAfterSeconds: budgetDecision.retryAfterSeconds };
  }

  const parked = await runtime.orgless(async (trx) => {
    const { rows } = await sql<{ status: string }>`
      SELECT ludy_finance.disbursement_hook_put_notice(
        ${lookup.hook_id}::uuid,
        ${keyHash},
        ${requestId},
        ${timestamp},
        ${signature},
        ${bodyText}
      ) AS status
    `.execute(trx);
    return rows[0]?.status ?? 'gone';
  });

  if (parked === 'gone') return { status: 404 };
  if (parked === 'busy') return { status: 503, code: 'WEBHOOK_BACKLOG_FULL' };
  if (parked === 'duplicate') return { status: 200, kind: 'duplicate' };
  return { status: 200, kind: 'accepted' };
}
