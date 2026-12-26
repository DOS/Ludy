// SPDX-License-Identifier: AGPL-3.0-only
// Worker-only Tingee payment collection dispatch & webhook notice verification (Wave 25-1, #12908, ADR-0025).
// Strictly opens sealed bank_tingee credentials inside the worker via broker.open, calls allowlisted
// collection-only endpoints (createLink, createVirtualAccount, closeVirtualAccount), verifies inbound
// HMAC-SHA512 webhook notices, and writes results back via Runtime.execute with actor: { type: 'system' }.
// Never logs secrets, signatures, or raw webhook bodies.
import { createHash } from 'node:crypto';
import {
  PaymentCollectionError,
  type PaymentCollectionProvider,
} from '@ludy/payment-collection';
import type {
  PaymentCollectionDispatchErrorKey,
  PaymentCollectionIntentView,
  VirtualAccountAssignmentView,
} from '@ludy/kernel-contract';
import { DomainError, moduleOffOf, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import type { PaymentCollectionHookNoticeRow } from './payment-collection-webhook.ts';

const SYSTEM = { type: 'system' as const, component: 'finance.payment_collection' };

interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

interface DispatchTargetResult {
  connectionId: string | null;
  intent: PaymentCollectionIntentView | null;
  va: VirtualAccountAssignmentView | null;
}

export interface PaymentCollectionDispatchJob {
  orgId: string;
  kind: 'create_link' | 'create_va' | 'close_va';
  intentId?: string;
  vaAssignmentId?: string;
}

export interface PaymentCollectionWorkerDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  providers: Readonly<Record<string, PaymentCollectionProvider>>;
}

export function classifyPaymentCollectionFailure(error: unknown): PaymentCollectionDispatchErrorKey {
  if (error instanceof PaymentCollectionError) {
    return error.kind;
  }
  return 'upstream';
}

export async function runPaymentCollectionDispatch(
  deps: PaymentCollectionWorkerDeps,
  job: PaymentCollectionDispatchJob,
  optionsArg: { isFinalAttempt?: boolean } = {},
): Promise<{ ok: boolean; errorKind?: PaymentCollectionDispatchErrorKey }> {
  const isFinalAttempt = optionsArg.isFinalAttempt ?? true;
  const provider = Object.hasOwn(deps.providers, 'tingee') ? deps.providers.tingee : undefined;
  if (!provider) return { ok: false, errorKind: 'config' };

  const options = { actor: SYSTEM, orgId: job.orgId };
  let target: DispatchTargetResult;
  try {
    target = await deps.runtime.query<DispatchTargetResult>(
      'finance.payment_collection.dispatch_target',
      {
        kind: job.kind,
        ...(job.intentId ? { intentId: job.intentId } : {}),
        ...(job.vaAssignmentId ? { vaAssignmentId: job.vaAssignmentId } : {}),
      },
      options,
    );
  } catch (error) {
    if (moduleOffOf(error) !== null) return { ok: false, errorKind: 'config' };
    throw error;
  }

  const recordLinkFailure = async (intentId: string, errorKind: PaymentCollectionDispatchErrorKey): Promise<void> => {
    try {
      await deps.runtime.execute(
        'finance.payment_collection.record_dispatch_link_result',
        { intentId, outcome: 'failed', errorKind },
        options,
      );
    } catch {
      // Best-effort status recording; never mask the worker error.
    }
  };

  const recordVaFailure = async (vaAssignmentId: string, errorKind: PaymentCollectionDispatchErrorKey): Promise<void> => {
    try {
      await deps.runtime.execute(
        'finance.payment_collection.record_dispatch_va_result',
        { vaAssignmentId, outcome: 'failed', errorKind },
        options,
      );
    } catch {
      // Best-effort status recording; never mask the worker error.
    }
  };

  if (job.kind === 'create_link') {
    const intent = target.intent;
    if (!intent || intent.provider !== 'tingee' || intent.dispatchStatus !== 'queued' || intent.status !== 'pending') {
      return { ok: true };
    }
    if (!target.connectionId) {
      await recordLinkFailure(intent.id, 'no_connection');
      return { ok: false, errorKind: 'no_connection' };
    }
    let sealed: SealedChannelCredential;
    try {
      sealed = await deps.runtime.query<SealedChannelCredential>(
        'kernel.channel.credential',
        { connectionId: target.connectionId },
        options,
      );
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE')) {
        await recordLinkFailure(intent.id, 'no_connection');
        return { ok: false, errorKind: 'no_connection' };
      }
      if (error instanceof DomainError && error.status >= 400 && error.status < 500) {
        await recordLinkFailure(intent.id, 'config');
        return { ok: false, errorKind: 'config' };
      }
      if (isFinalAttempt) {
        await recordLinkFailure(intent.id, 'upstream');
      }
      throw error;
    }
    let secret: string;
    try {
      secret = deps.broker.open(
        { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
        { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
      );
    } catch {
      await recordLinkFailure(intent.id, 'config');
      return { ok: false, errorKind: 'config' };
    }

    try {
      const created = await provider.createLink(secret, {
        orderCode: intent.referenceId,
        amount: intent.amount.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1'),
        currency: intent.currency,
        description: intent.description || `Thanh toan ${intent.referenceId}`,
        ...(intent.bankCode ? { bankCode: intent.bankCode } : {}),
        ...(intent.expiresAt ? { expiresAt: new Date(intent.expiresAt) } : {}),
      });
      await deps.runtime.execute(
        'finance.payment_collection.record_dispatch_link_result',
        {
          intentId: intent.id,
          outcome: 'ready',
          providerIntentId: created.providerIntentId,
          paymentUrl: created.paymentUrl,
          qrData: created.qrData,
          virtualAccountNumber: created.virtualAccountNumber,
          bankCode: created.bankCode,
          expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
        },
        options,
      );
      return { ok: true };
    } catch (error) {
      const errorKind = classifyPaymentCollectionFailure(error);
      const retryable = errorKind === 'rate_limited' || errorKind === 'upstream';
      if (!retryable || isFinalAttempt) {
        await recordLinkFailure(intent.id, errorKind);
      }
      if (retryable) throw error;
      return { ok: false, errorKind };
    }
  }

  if (job.kind === 'create_va') {
    const va = target.va;
    if (!va || va.provider !== 'tingee' || va.dispatchStatus !== 'queued' || va.status !== 'active') {
      return { ok: true };
    }
    if (!target.connectionId) {
      await recordVaFailure(va.id, 'no_connection');
      return { ok: false, errorKind: 'no_connection' };
    }
    let sealed: SealedChannelCredential;
    try {
      sealed = await deps.runtime.query<SealedChannelCredential>(
        'kernel.channel.credential',
        { connectionId: target.connectionId },
        options,
      );
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE')) {
        await recordVaFailure(va.id, 'no_connection');
        return { ok: false, errorKind: 'no_connection' };
      }
      if (error instanceof DomainError && error.status >= 400 && error.status < 500) {
        await recordVaFailure(va.id, 'config');
        return { ok: false, errorKind: 'config' };
      }
      if (isFinalAttempt) {
        await recordVaFailure(va.id, 'upstream');
      }
      throw error;
    }
    let secret: string;
    try {
      secret = deps.broker.open(
        { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
        { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
      );
    } catch {
      await recordVaFailure(va.id, 'config');
      return { ok: false, errorKind: 'config' };
    }

    try {
      const created = await provider.createVirtualAccount(secret, {
        scopeKind: va.scopeKind,
        referenceId: va.referenceId,
        accountName: va.accountName,
        bankCode: va.bankCode,
        ...(va.expectedAmount
          ? { expectedAmount: va.expectedAmount.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1') }
          : {}),
        currency: va.currency,
      });
      await deps.runtime.execute(
        'finance.payment_collection.record_dispatch_va_result',
        {
          vaAssignmentId: va.id,
          outcome: 'ready',
          providerVaId: created.providerVaId,
          accountNumber: created.accountNumber,
          accountName: created.accountName,
          bankCode: created.bankCode,
        },
        options,
      );
      return { ok: true };
    } catch (error) {
      const errorKind = classifyPaymentCollectionFailure(error);
      const retryable = errorKind === 'rate_limited' || errorKind === 'upstream';
      if (!retryable || isFinalAttempt) {
        await recordVaFailure(va.id, errorKind);
      }
      if (retryable) throw error;
      return { ok: false, errorKind };
    }
  }

  // kind === 'close_va'
  const va = target.va;
  if (!va || va.provider !== 'tingee' || !va.providerVaId) {
    return { ok: true };
  }
  if (!target.connectionId) {
    return { ok: false, errorKind: 'no_connection' };
  }
  let sealed: SealedChannelCredential;
  try {
    sealed = await deps.runtime.query<SealedChannelCredential>(
      'kernel.channel.credential',
      { connectionId: target.connectionId },
      options,
    );
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE')) {
      return { ok: false, errorKind: 'no_connection' };
    }
    if (error instanceof DomainError && error.status >= 400 && error.status < 500) {
      return { ok: false, errorKind: 'config' };
    }
    throw error;
  }
  let secret: string;
  try {
    secret = deps.broker.open(
      { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
      { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
    );
  } catch {
    return { ok: false, errorKind: 'config' };
  }

  await provider.closeVirtualAccount(secret, {
    providerVaId: va.providerVaId,
    accountNumber: va.accountNumber,
    bankCode: va.bankCode,
  });
  return { ok: true };
}

export type PaymentCollectionHookNoticeVerdict = 'ok' | 'refused' | 'dropped';

export interface VerifyPaymentCollectionHookDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  providers: Readonly<Record<string, PaymentCollectionProvider>>;
  reject: (hookId: string, generation: number) => Promise<unknown>;
}

export async function verifyAndRecordPaymentCollectionHookNotices(
  deps: VerifyPaymentCollectionHookDeps,
  rows: readonly PaymentCollectionHookNoticeRow[],
): Promise<PaymentCollectionHookNoticeVerdict[]> {
  const secrets = new Map<string, string | null>();
  const secretOf = async (row: PaymentCollectionHookNoticeRow): Promise<string | null> => {
    const key = `${row.orgId}:${row.connectionId}`;
    if (secrets.has(key)) return secrets.get(key) as string | null;
    let secret: string | null = null;
    let sealed: SealedChannelCredential;
    try {
      sealed = await deps.runtime.query<SealedChannelCredential>(
        'kernel.channel.credential',
        { connectionId: row.connectionId },
        { actor: SYSTEM, orgId: row.orgId },
      );
    } catch (error) {
      if (moduleOffOf(error) !== null || (error instanceof DomainError && error.status >= 400 && error.status < 500)) {
        secrets.set(key, null);
        return null;
      }
      // Transient DB error: rethrow so the outer claim transaction rolls back and preserves the parked notice for retry.
      throw error;
    }
    try {
      secret = deps.broker.open(
        { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
        { orgId: row.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
      );
    } catch {
      // Corrupt/revoked envelope drops only this org's notices; never blocks other orgs in the batch.
    }
    secrets.set(key, secret);
    return secret;
  };

  const verdicts: PaymentCollectionHookNoticeVerdict[] = [];
  for (const row of rows) {
    const provider = Object.hasOwn(deps.providers, row.provider) ? deps.providers[row.provider] : undefined;
    if (!provider) {
      verdicts.push('dropped');
      continue;
    }
    const secret = await secretOf(row);
    if (secret === null) {
      verdicts.push('dropped');
      continue;
    }
    let verdict: ReturnType<PaymentCollectionProvider['verifyWebhook']>;
    try {
      verdict = provider.verifyWebhook(
        secret,
        {
          timestamp: row.timestamp,
          signature: row.signature,
          body: new TextEncoder().encode(row.body),
        },
        row.receivedAt ? row.receivedAt.getTime() : undefined,
      );
    } catch {
      verdicts.push('dropped');
      continue;
    }
    if (!verdict.ok) {
      if (verdict.reason === 'invalid_signature' || verdict.reason === 'client_mismatch') {
        await deps.reject(row.hookId, row.generation);
        verdicts.push('refused');
      } else {
        verdicts.push('dropped');
      }
      continue;
    }

    const signatureSha512 = createHash('sha512').update(row.signature, 'utf8').digest('hex');
    try {
      await deps.runtime.execute(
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
        { orgId: row.orgId, actor: SYSTEM },
      );
      verdicts.push('ok');
    } catch (error) {
      // Only drop permanent domain/module refusals; rethrow transient DB errors so the claim
      // transaction rolls back and the notice remains parked for retry on the next tick.
      if (moduleOffOf(error) !== null || (error instanceof DomainError && error.status >= 400 && error.status < 500)) {
        verdicts.push('dropped');
      } else {
        throw error;
      }
    }
  }
  return verdicts;
}
