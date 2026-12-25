// SPDX-License-Identifier: AGPL-3.0-only
// Offline sandbox inbound HTTP webhook handler for payment collection (dev/tests only; Issue #9532).
// Live ADR-0025 Tingee webhook parking lives in protected-path apps/kernel/src/payment-collection-webhook.ts.
import { createHash } from 'node:crypto';
import type { PaymentCollectionProvider } from '@ludy/payment-collection';
import type { RecordWebhookPaymentResult } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import {
  MAX_PAYMENT_COLLECTION_HOOK_BYTES,
  PAYMENT_COLLECTION_HOOKS_PER_MINUTE,
} from './payment-collection-webhook.ts';

export { MAX_PAYMENT_COLLECTION_HOOK_BYTES, PAYMENT_COLLECTION_HOOKS_PER_MINUTE };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hasControlCharacter = (text: string): boolean => [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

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
