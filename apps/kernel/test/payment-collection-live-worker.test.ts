// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 25-1 (#12908) worker-only Tingee payment collection dispatch and
// HMAC-SHA512 webhook notice verification (ADR-0025).
import { describe, expect, it, vi } from 'vitest';
import {
  PaymentCollectionError,
  signTingeeCollectionPayload,
  tingeePaymentCollection,
  vietnamTimestamp,
  type PaymentCollectionProvider,
} from '@ludy/payment-collection';
import type { CredentialBroker, Runtime } from '@ludy/kernel-runtime';
import {
  classifyPaymentCollectionFailure,
  runPaymentCollectionDispatch,
  verifyAndRecordPaymentCollectionHookNotices,
} from '../src/payment-collection-worker.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000001';
const CONN_ID = '01900000-0000-7000-8000-000000000002';
const INTENT_ID = '01900000-0000-7000-8000-000000000003';
const VA_ID = '01900000-0000-7000-8000-000000000004';
const HOOK_ID = '01900000-0000-7000-8000-000000000005';
const CREDENTIAL_SECRET = JSON.stringify({ clientId: 'tingee-client-1', secretToken: 'tingee-secret-token-123456' });

function makeBroker(secret = CREDENTIAL_SECRET): CredentialBroker {
  return {
    id: 'test-broker',
    seal: vi.fn(),
    open: vi.fn(() => secret),
  } as unknown as CredentialBroker;
}

describe('payment-collection-worker (Wave 25-1, #12908)', () => {
  it('classifies typed PaymentCollectionError kinds without leaking raw messages', () => {
    expect(classifyPaymentCollectionFailure(new PaymentCollectionError('credentials', 'bad token'))).toBe('credentials');
    expect(classifyPaymentCollectionFailure(new PaymentCollectionError('clock', 'skew'))).toBe('clock');
    expect(classifyPaymentCollectionFailure(new PaymentCollectionError('rate_limited', '1001'))).toBe('rate_limited');
    expect(classifyPaymentCollectionFailure(new PaymentCollectionError('config', 'bad json'))).toBe('config');
    expect(classifyPaymentCollectionFailure(new Error('network reset'))).toBe('upstream');
  });

  it('opens sealed bank_tingee credential in worker and records ready payment link via system actor', async () => {
    const broker = makeBroker();
    const execute = vi.fn(async () => ({}));
    const query = vi.fn(async (name: string) => {
      if (name === 'finance.payment_collection.dispatch_target') {
        return {
          connectionId: CONN_ID,
          intent: {
            id: INTENT_ID,
            provider: 'tingee',
            referenceKind: 'invoice',
            referenceId: 'INV-2026-001',
            partyId: null,
            amount: '500000.0000',
            currency: 'VND',
            status: 'pending',
            dispatchStatus: 'queued',
            dispatchError: null,
            providerIntentId: null,
            paymentUrl: null,
            qrData: null,
            virtualAccountNumber: null,
            bankCode: 'MB',
            description: 'Thanh toan INV-2026-001',
            expiresAt: null,
            paidAt: null,
            cancelledAt: null,
            createdAt: '2026-12-25T00:00:00.000Z',
          },
          va: null,
        };
      }
      return {
        provider: 'bank_tingee',
        externalAccountId: 'tingee-client-1',
        keyId: 'k1',
        envelope: Buffer.from('sealed').toString('base64'),
      };
    });
    const provider: PaymentCollectionProvider = {
      id: 'tingee',
      hosts: ['open-api.tingee.vn'],
      createLink: vi.fn(async () => ({
        providerIntentId: 'tg_link_1',
        paymentUrl: 'https://pay.tingee.vn/tg_link_1',
        qrData: 'VIETQR|MB|99887766|500000|VND|INV-2026-001',
        virtualAccountNumber: '99887766',
        bankCode: 'MB',
        expiresAt: new Date('2026-12-26T00:00:00.000Z'),
      })),
      createVirtualAccount: vi.fn(),
      closeVirtualAccount: vi.fn(),
      isTimestampFresh: () => true,
      verifyWebhook: () => ({ ok: false, reason: 'malformed' }),
    };

    const result = await runPaymentCollectionDispatch(
      { runtime: { query, execute } as unknown as Runtime, broker, providers: { tingee: provider } },
      { orgId: ORG_ID, kind: 'create_link', intentId: INTENT_ID },
    );

    expect(result).toEqual({ ok: true });
    expect(broker.open).toHaveBeenCalledTimes(1);
    expect(provider.createLink).toHaveBeenCalledWith(
      CREDENTIAL_SECRET,
      expect.objectContaining({ orderCode: 'INV-2026-001', amount: '500000', currency: 'VND', bankCode: 'MB' }),
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.payment_collection.record_dispatch_link_result',
      expect.objectContaining({
        intentId: INTENT_ID,
        outcome: 'ready',
        providerIntentId: 'tg_link_1',
        paymentUrl: 'https://pay.tingee.vn/tg_link_1',
        virtualAccountNumber: '99887766',
      }),
      { actor: { type: 'system', component: 'finance.payment_collection' }, orgId: ORG_ID },
    );
  });

  it('dispatches live create_va and close_va strictly inside worker', async () => {
    const broker = makeBroker();
    const execute = vi.fn(async () => ({}));
    const query = vi.fn(async (name: string, input: { kind?: string }) => {
      if (name === 'finance.payment_collection.dispatch_target') {
        return {
          connectionId: CONN_ID,
          intent: null,
          va: {
            id: VA_ID,
            provider: 'tingee',
            scopeKind: 'partner',
            referenceId: 'PARTY-1',
            partyId: 'PARTY-1',
            accountNumber: input.kind === 'close_va' ? '8800112233' : `PENDING-${VA_ID}`,
            accountName: 'CONG TY ABC',
            bankCode: 'MB',
            providerVaId: input.kind === 'close_va' ? 'tg_va_1' : null,
            expectedAmount: null,
            currency: 'VND',
            status: input.kind === 'close_va' ? 'closed' : 'active',
            dispatchStatus: input.kind === 'close_va' ? 'ready' : 'queued',
            dispatchError: null,
            closedAt: null,
            createdAt: '2026-12-25T00:00:00.000Z',
          },
        };
      }
      return {
        provider: 'bank_tingee',
        externalAccountId: 'tingee-client-1',
        keyId: 'k1',
        envelope: Buffer.from('sealed').toString('base64'),
      };
    });
    const provider: PaymentCollectionProvider = {
      id: 'tingee',
      hosts: ['open-api.tingee.vn'],
      createLink: vi.fn(),
      createVirtualAccount: vi.fn(async () => ({
        providerVaId: 'tg_va_1',
        accountNumber: '8800112233',
        accountName: 'CONG TY ABC',
        bankCode: 'MB',
      })),
      closeVirtualAccount: vi.fn(async () => undefined),
      isTimestampFresh: () => true,
      verifyWebhook: () => ({ ok: false, reason: 'malformed' }),
    };

    const created = await runPaymentCollectionDispatch(
      { runtime: { query, execute } as unknown as Runtime, broker, providers: { tingee: provider } },
      { orgId: ORG_ID, kind: 'create_va', vaAssignmentId: VA_ID },
    );
    expect(created).toEqual({ ok: true });
    expect(execute).toHaveBeenCalledWith(
      'finance.payment_collection.record_dispatch_va_result',
      expect.objectContaining({ vaAssignmentId: VA_ID, outcome: 'ready', providerVaId: 'tg_va_1', accountNumber: '8800112233' }),
      { actor: { type: 'system', component: 'finance.payment_collection' }, orgId: ORG_ID },
    );

    const closed = await runPaymentCollectionDispatch(
      { runtime: { query, execute } as unknown as Runtime, broker, providers: { tingee: provider } },
      { orgId: ORG_ID, kind: 'close_va', vaAssignmentId: VA_ID },
    );
    expect(closed).toEqual({ ok: true });
    expect(provider.closeVirtualAccount).toHaveBeenCalledWith(CREDENTIAL_SECRET, {
      providerVaId: 'tg_va_1',
      accountNumber: '8800112233',
      bankCode: 'MB',
    });
  });

  it('verifies HMAC-SHA512 webhook notice, records pending proposal, and refuses forged signatures', async () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    const ts = vietnamTimestamp(now, true);
    const provider = tingeePaymentCollection({
      fetch: vi.fn() as never,
      now: () => now,
    });
    const validBody = JSON.stringify({
      clientId: 'tingee-client-1',
      transactionId: 'TX-LIVE-001',
      amount: '250000',
      currency: 'VND',
      transactionDate: ts,
      orderCode: 'INV-2026-001',
      accountNumber: '8800112233',
    });
    const validSig = signTingeeCollectionPayload('tingee-secret-token-123456', ts, validBody);
    const forgedSig = '0'.repeat(128);

    const broker = makeBroker();
    const execute = vi.fn(async () => ({ eventId: 'e1', duplicate: false, matched: true, proposalId: 'p1' }));
    const query = vi.fn(async () => ({
      provider: 'bank_tingee',
      externalAccountId: 'tingee-client-1',
      keyId: 'k1',
      envelope: Buffer.from('sealed').toString('base64'),
    }));
    const reject = vi.fn(async () => false);

    const verdicts = await verifyAndRecordPaymentCollectionHookNotices(
      { runtime: { query, execute } as unknown as Runtime, broker, providers: { tingee: provider }, reject },
      [
        {
          orgId: ORG_ID,
          hookId: HOOK_ID,
          generation: 1,
          connectionId: CONN_ID,
          provider: 'tingee',
          requestId: 'req-1',
          timestamp: ts,
          signature: validSig,
          body: validBody,
        },
        {
          orgId: ORG_ID,
          hookId: HOOK_ID,
          generation: 1,
          connectionId: CONN_ID,
          provider: 'tingee',
          requestId: 'req-2',
          timestamp: ts,
          signature: forgedSig,
          body: validBody,
        },
      ],
    );

    expect(verdicts).toEqual(['ok', 'refused']);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      'finance.payment_collection.record_webhook_payment',
      expect.objectContaining({
        provider: 'tingee',
        externalTxId: 'TX-LIVE-001',
        amount: '250000',
        referenceId: 'INV-2026-001',
        accountNumber: '8800112233',
      }),
      { orgId: ORG_ID, actor: { type: 'system', component: 'finance.payment_collection' } },
    );
    expect(reject).toHaveBeenCalledTimes(1);
    expect(reject).toHaveBeenCalledWith(HOOK_ID, 1);
  });

  it('keeps queued status on transient upstream failure before final retry attempt, and marks failed on final attempt', async () => {
    const broker = makeBroker();
    const execute = vi.fn(async () => ({}));
    const query = vi.fn(async (name: string) => {
      if (name === 'finance.payment_collection.dispatch_target') {
        return {
          connectionId: CONN_ID,
          intent: {
            id: INTENT_ID,
            provider: 'tingee',
            referenceKind: 'invoice',
            referenceId: 'INV-2026-002',
            partyId: null,
            amount: '100000.0000',
            currency: 'VND',
            status: 'pending',
            dispatchStatus: 'queued',
            dispatchError: null,
            providerIntentId: null,
            paymentUrl: null,
            qrData: null,
            virtualAccountNumber: null,
            bankCode: 'MB',
            description: 'Retry test',
            expiresAt: null,
            paidAt: null,
            cancelledAt: null,
            createdAt: '2026-12-25T00:00:00.000Z',
          },
          va: null,
        };
      }
      return {
        provider: 'bank_tingee',
        externalAccountId: 'tingee-client-1',
        keyId: 'k1',
        envelope: Buffer.from('sealed').toString('base64'),
      };
    });
    const provider: PaymentCollectionProvider = {
      id: 'tingee',
      hosts: ['open-api.tingee.vn'],
      createLink: vi.fn(async () => {
        throw new PaymentCollectionError('upstream', 'temporary 503');
      }),
      createVirtualAccount: vi.fn(),
      closeVirtualAccount: vi.fn(),
      isTimestampFresh: () => true,
      verifyWebhook: () => ({ ok: false, reason: 'malformed' }),
    };

    await expect(
      runPaymentCollectionDispatch(
        { runtime: { query, execute } as unknown as Runtime, broker, providers: { tingee: provider } },
        { orgId: ORG_ID, kind: 'create_link', intentId: INTENT_ID },
        { isFinalAttempt: false },
      ),
    ).rejects.toThrow(PaymentCollectionError);
    expect(execute).not.toHaveBeenCalled();

    await expect(
      runPaymentCollectionDispatch(
        { runtime: { query, execute } as unknown as Runtime, broker, providers: { tingee: provider } },
        { orgId: ORG_ID, kind: 'create_link', intentId: INTENT_ID },
        { isFinalAttempt: true },
      ),
    ).rejects.toThrow(PaymentCollectionError);
    expect(execute).toHaveBeenCalledWith(
      'finance.payment_collection.record_dispatch_link_result',
      { intentId: INTENT_ID, outcome: 'failed', errorKind: 'upstream' },
      { actor: { type: 'system', component: 'finance.payment_collection' }, orgId: ORG_ID },
    );
  });
});
