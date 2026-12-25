// SPDX-License-Identifier: AGPL-3.0-only
// Inbound HTTP webhook handlers for payment collection providers (Tingee live ADR-0025 hookKey parking
// and offline sandbox dev/test route; Issues #9532, #12908).
// Live path (acceptPaymentCollectionHook): ZERO broker.open in API edge; validates hookKey shape, headers,
// 16 KB UTF-8 body cap, and +/-5 minute timestamp window, looks up SHA-256(hookKey) via API-only definer,
// applies per-hook budget, and parks raw notice for the worker to verify HMAC-SHA512 and record a pending
// finance.voucher.record proposal.
import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { Database, Db } from '@ludy/db';
import type { PaymentCollectionProvider } from '@ludy/payment-collection';
import {
  PAYMENT_COLLECTION_HOOK_KEY_LENGTH,
  type RecordWebhookPaymentResult,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';

export const MAX_PAYMENT_COLLECTION_HOOK_BYTES = 16 * 1024;
export const PAYMENT_COLLECTION_HOOKS_PER_MINUTE = 60;
export const PAYMENT_COLLECTION_HOOK_CLAIM = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOOK_KEY_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${PAYMENT_COLLECTION_HOOK_KEY_LENGTH}}$`);
const hasControlCharacter = (text: string): boolean => [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

export const paymentCollectionHookKeyHash = (key: string): string => createHash('sha256').update(key, 'utf8').digest('hex');

export interface PaymentCollectionHookBudget {
  take(key: string): { allowed: boolean; retryAfterSeconds: number };
}

export interface PaymentCollectionHookRequest {
  key: string;
  headers: Readonly<Record<string, string | undefined>>;
  body: Uint8Array | string;
}

export type PaymentCollectionHookOutcome =
  | { status: 200 }
  | { status: 400; code: 'WEBHOOK_MALFORMED' | 'WEBHOOK_STALE' }
  | { status: 404 }
  | { status: 429; retryAfterSeconds: number }
  | { status: 503; code: 'PAYMENT_COLLECTION_HOOK_BUSY' };

export async function acceptPaymentCollectionHook(
  runtime: Runtime,
  provider: PaymentCollectionProvider,
  request: PaymentCollectionHookRequest,
  budget: PaymentCollectionHookBudget,
  nowMs: number = Date.now(),
): Promise<PaymentCollectionHookOutcome> {
  if (!HOOK_KEY_PATTERN.test(request.key)) return { status: 404 };
  const hash = paymentCollectionHookKeyHash(request.key);
  const lookup = async (): Promise<{ hookId: string; standing: string } | null> =>
    runtime.orgless(async (db) => {
      const { rows } = await sql<{ hook_id: string; standing: string }>`
        SELECT hook_id, standing FROM ludy_finance.payment_collection_hook_lookup(${provider.id}, ${hash})`.execute(db);
      const row = rows[0];
      return row ? { hookId: row.hook_id, standing: row.standing } : null;
    });

  // URL validation challenge from provider portal: 200 for known active hook, 404 otherwise, nothing stored.
  if ((request.headers['webhook-type'] ?? '').toLowerCase() === 'url-validation') {
    return (await lookup()) ? { status: 200 } : { status: 404 };
  }

  const timestamp = request.headers['x-request-timestamp'];
  const signature = request.headers['x-signature'];
  const fine = (v: string | undefined, max: number): v is string =>
    typeof v === 'string' && v.length >= 1 && v.length <= max && !hasControlCharacter(v);
  if (!fine(timestamp, 40) || !fine(signature, 256)) {
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }
  const rawRequestId = request.headers['x-request-id'];
  const requestId = fine(rawRequestId, 100)
    ? rawRequestId
    : createHash('sha256').update(`${timestamp}:${signature}`, 'utf8').digest('hex');

  let bodyText: string;
  if (typeof request.body === 'string') {
    if (
      request.body.length === 0 ||
      request.body.includes('\u0000') ||
      !request.body.isWellFormed() ||
      Buffer.byteLength(request.body, 'utf8') > MAX_PAYMENT_COLLECTION_HOOK_BYTES
    ) {
      return { status: 400, code: 'WEBHOOK_MALFORMED' };
    }
    bodyText = request.body;
  } else {
    if (request.body.byteLength === 0 || request.body.byteLength > MAX_PAYMENT_COLLECTION_HOOK_BYTES || request.body.includes(0)) {
      return { status: 400, code: 'WEBHOOK_MALFORMED' };
    }
    try {
      // Preserve any leading UTF-8 BOM (ignoreBOM: true) so the worker verifies HMAC over the exact wire bytes.
      bodyText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(request.body);
    } catch {
      return { status: 400, code: 'WEBHOOK_MALFORMED' };
    }
  }

  if (!provider.isTimestampFresh(timestamp, nowMs)) {
    return { status: 400, code: 'WEBHOOK_STALE' };
  }

  const hook = await lookup();
  if (!hook) return { status: 404 };
  if (hook.standing !== 'ok') return { status: 200 };

  const turn = budget.take(hook.hookId);
  if (!turn.allowed) return { status: 429, retryAfterSeconds: turn.retryAfterSeconds };

  const put = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ put: string }>`
      SELECT ludy_finance.payment_collection_hook_put_notice(${hook.hookId}::uuid, ${hash}, ${requestId}, ${timestamp}, ${signature}, ${bodyText}) AS put`.execute(db);
    return rows[0]?.put ?? 'gone';
  });

  if (put === 'accepted' || put === 'duplicate') return { status: 200 };
  if (put === 'busy') return { status: 503, code: 'PAYMENT_COLLECTION_HOOK_BUSY' };
  return { status: 404 };
}

export interface PaymentCollectionHookNoticeRow {
  orgId: string;
  hookId: string;
  generation: number;
  connectionId: string;
  provider: string;
  requestId: string;
  timestamp: string;
  signature: string;
  body: string;
}

export interface PaymentCollectionHookClaimBatch {
  rows: PaymentCollectionHookNoticeRow[];
  claimed: number;
}

export async function claimPaymentCollectionHookBatch(
  trx: Transaction<Database>,
): Promise<PaymentCollectionHookClaimBatch> {
  const { rows } = await sql<{
    org_id: string | null;
    hook_id: string | null;
    generation: number | null;
    connection_id: string | null;
    provider: string | null;
    request_id: string | null;
    notice_timestamp: string | null;
    signature: string | null;
    body: string | null;
  }>`
    SELECT org_id, hook_id, generation, connection_id, provider, request_id, notice_timestamp, signature, body
    FROM ludy_finance.payment_collection_hook_claim(${PAYMENT_COLLECTION_HOOK_CLAIM}::int)`.execute(trx);

  const active: PaymentCollectionHookNoticeRow[] = [];
  for (const r of rows) {
    if (
      r.org_id === null ||
      r.hook_id === null ||
      r.generation === null ||
      r.connection_id === null ||
      r.provider === null ||
      r.request_id === null ||
      r.notice_timestamp === null ||
      r.signature === null ||
      r.body === null
    ) {
      continue;
    }
    active.push({
      orgId: r.org_id,
      hookId: r.hook_id,
      generation: Number(r.generation),
      connectionId: r.connection_id,
      provider: r.provider,
      requestId: r.request_id,
      timestamp: r.notice_timestamp,
      signature: r.signature,
      body: r.body,
    });
  }
  return { rows: active, claimed: rows.length };
}

export async function sweepPaymentCollectionHookNotices(workerDb: Db): Promise<number> {
  const { rows } = await sql<{ swept: number }>`SELECT ludy_finance.payment_collection_hook_sweep() AS swept`.execute(workerDb);
  return Number(rows[0]?.swept ?? 0);
}

export async function rejectPaymentCollectionHook(
  db: Db | Transaction<Database>,
  hookId: string,
  generation: number,
): Promise<boolean> {
  const { rows } = await sql<{ stopped: boolean }>`
    SELECT ludy_finance.payment_collection_hook_reject(${hookId}::uuid, ${generation}::int) AS stopped`.execute(db);
  return rows[0]?.stopped === true;
}

// ---------------------------------------------------------------------------
// Offline sandbox webhook handler (dev/tests only, never opens live org secrets)
// ---------------------------------------------------------------------------
export interface PaymentCollectionWebhookRequest {
  orgId: string;
  headers: Readonly<Record<string, string | undefined>>;
  body: Uint8Array;
}

export type PaymentCollectionWebhookOutcome =
  | { status: 200; result: RecordWebhookPaymentResult }
  | { status: 400; code: 'WEBHOOK_MALFORMED' | 'WEBHOOK_STALE' }
  | { status: 401; code: 'WEBHOOK_UNAUTHORIZED' }
  | { status: 404; code: 'NOT_FOUND' };

export async function acceptPaymentCollectionWebhook(
  runtime: Runtime,
  provider: PaymentCollectionProvider,
  secret: string,
  request: PaymentCollectionWebhookRequest,
  nowMs: number = Date.now(),
): Promise<PaymentCollectionWebhookOutcome> {
  if (!UUID_PATTERN.test(request.orgId)) {
    return { status: 404, code: 'NOT_FOUND' };
  }
  if (request.body.byteLength === 0 || request.body.byteLength > MAX_PAYMENT_COLLECTION_HOOK_BYTES || request.body.includes(0)) {
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }
  const timestamp = request.headers['x-request-timestamp'];
  const signature = request.headers['x-signature'];
  const fine = (v: string | undefined, max: number): v is string =>
    typeof v === 'string' && v.length >= 1 && v.length <= max && !hasControlCharacter(v);
  if (!fine(timestamp, 40) || !fine(signature, 256)) {
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }
  if (!provider.isTimestampFresh(timestamp, nowMs)) {
    return { status: 400, code: 'WEBHOOK_STALE' };
  }
  const verdict = provider.verifyWebhook(secret, { timestamp, signature, body: request.body }, nowMs);
  if (!verdict.ok) {
    if (verdict.reason === 'stale_timestamp') return { status: 400, code: 'WEBHOOK_STALE' };
    if (verdict.reason === 'invalid_signature' || verdict.reason === 'client_mismatch') {
      return { status: 401, code: 'WEBHOOK_UNAUTHORIZED' };
    }
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }

  // Store only the SHA-512 hash of the verified signature, never the raw provider signature.
  const signatureSha512 = createHash('sha512').update(signature, 'utf8').digest('hex');

  const result = (await runtime.execute(
    'finance.payment_collection.record_webhook_payment',
    {
      provider: provider.id,
      externalTxId: verdict.event.externalTxId,
      amount: verdict.event.amount,
      currency: verdict.event.currency,
      paidAt: verdict.event.paidAt.toISOString(),
      signatureSha512,
      referenceId: verdict.event.referenceId,
      accountNumber: verdict.event.accountNumber,
      rawPayload: verdict.event.rawPayload,
    },
    { orgId: request.orgId, actor: { type: 'system', component: 'payment-collection-hook' } },
  )) as RecordWebhookPaymentResult;

  return { status: 200, result };
}
