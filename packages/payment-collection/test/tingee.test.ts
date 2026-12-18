// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PaymentCollectionError,
  SANDBOX_COLLECTION_SECRET,
  TINGEE_COLLECTION_PRODUCTION_HOST,
  TINGEE_COLLECTION_UAT_HOST,
  sandboxPaymentCollection,
  signSandboxCollectionWebhook,
  signTingeeCollectionPayload,
  tingeePaymentCollection,
  vietnamTimestamp,
  type Fetch,
} from '../src/index.ts';

const TEST_SECRET = JSON.stringify({ clientId: 'cid-tingee-01', secretToken: 'test-only-token' });
const FIXED_NOW = new Date('2026-12-17T03:00:00.000Z');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('tingeePaymentCollection', () => {
  it('calls POST /v1/payment-gateway/create-link with HMAC-SHA512 headers and returns link + QR data', async () => {
    let seenUrl = '';
    let seenMethod = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody = '';

    const mockFetch: Fetch = async (url, init) => {
      seenUrl = url;
      seenMethod = init?.method ?? '';
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          code: '00',
          message: 'Success',
          data: {
            paymentLinkId: 'plink_001',
            paymentUrl: 'https://pay.tingee.vn/plink_001',
            qrCode: '00020101021238570010A000000727',
            accountNumber: '990012345678',
            bankCode: 'MB',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const provider = tingeePaymentCollection({ fetch: mockFetch, now: () => FIXED_NOW });
    const result = await provider.createLink(TEST_SECRET, {
      orderCode: 'INV-2026-001',
      amount: '1500000.00',
      currency: 'VND',
      description: 'Payment for INV-2026-001',
      bankCode: 'MB',
    });

    expect(seenUrl).toBe(`https://${TINGEE_COLLECTION_PRODUCTION_HOST}/v1/payment-gateway/create-link`);
    expect(seenMethod).toBe('POST');
    expect(seenHeaders['x-client-id']).toBe('cid-tingee-01');
    const ts = seenHeaders['x-request-timestamp']!;
    expect(seenHeaders['x-signature']).toBe(signTingeeCollectionPayload('test-only-token', ts, seenBody));
    expect(result).toEqual({
      providerIntentId: 'plink_001',
      paymentUrl: 'https://pay.tingee.vn/plink_001',
      qrData: '00020101021238570010A000000727',
      virtualAccountNumber: '990012345678',
      bankCode: 'MB',
      expiresAt: null,
    });
  });

  it('creates and closes Virtual Accounts on UAT host when explicitly configured', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: Fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.endsWith('/v1/va/create')) {
        return new Response(
          JSON.stringify({
            code: '00',
            data: { vaId: 'va_9532', accountNumber: '88800112233', accountName: 'CONG TY ABC', bankCode: 'MB' },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ code: '00', data: { closed: true } }), { status: 200 });
    };

    const provider = tingeePaymentCollection({ fetch: mockFetch, host: TINGEE_COLLECTION_UAT_HOST, now: () => FIXED_NOW });
    const va = await provider.createVirtualAccount(TEST_SECRET, {
      scopeKind: 'partner',
      referenceId: 'PARTNER-01',
      accountName: 'CONG TY ABC',
      bankCode: 'MB',
      expectedAmount: '2500000',
      currency: 'VND',
    });
    expect(va).toEqual({
      providerVaId: 'va_9532',
      accountNumber: '88800112233',
      accountName: 'CONG TY ABC',
      bankCode: 'MB',
    });

    await provider.closeVirtualAccount(TEST_SECRET, {
      providerVaId: 'va_9532',
      accountNumber: '88800112233',
      bankCode: 'MB',
    });

    expect(calls.map((c) => c.url)).toEqual([
      `https://${TINGEE_COLLECTION_UAT_HOST}/v1/va/create`,
      `https://${TINGEE_COLLECTION_UAT_HOST}/v1/va/close`,
    ]);
  });

  it('rejects non-allowlisted hosts at construction time', () => {
    const noopFetch: Fetch = async () => new Response('', { status: 200 });
    expect(() =>
      tingeePaymentCollection({
        fetch: noopFetch,
        host: 'evil.example.com' as typeof TINGEE_COLLECTION_PRODUCTION_HOST,
      }),
    ).toThrow(PaymentCollectionError);
  });

  it('verifies valid HMAC-SHA512 webhook and rejects invalid, non-hex 128-char, and stale-timestamp notices without throwing RangeError', () => {
    const noopFetch: Fetch = async () => new Response('', { status: 200 });
    const provider = tingeePaymentCollection({ fetch: noopFetch, now: () => FIXED_NOW });
    const ts = vietnamTimestamp(FIXED_NOW, true);
    const bodyText = JSON.stringify({
      clientId: 'cid-tingee-01',
      transactionId: 'TX-9532-001',
      amount: '500000.50',
      currency: 'VND',
      orderCode: 'INV-2026-001',
      accountNumber: '990012345678',
      transactionDate: vietnamTimestamp(FIXED_NOW, false),
    });
    const bodyBytes = new TextEncoder().encode(bodyText);
    const validSig = signTingeeCollectionPayload('test-only-token', ts, bodyBytes);

    const ok = provider.verifyWebhook(TEST_SECRET, { timestamp: ts, signature: validSig, body: bodyBytes }, FIXED_NOW.getTime());
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.event.externalTxId).toBe('TX-9532-001');
      expect(ok.event.amount).toBe('500000.50');
      expect(ok.event.referenceId).toBe('INV-2026-001');
      expect(ok.event.accountNumber).toBe('990012345678');
    }

    // Non-hex 128-char signature must return invalid_signature cleanly (NEVER RangeError).
    const nonHex128 = 'z'.repeat(128);
    expect(provider.verifyWebhook(TEST_SECRET, { timestamp: ts, signature: nonHex128, body: bodyBytes }, FIXED_NOW.getTime())).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Wrong valid-hex 128-char signature must return invalid_signature.
    const wrongHex = '0'.repeat(128);
    expect(provider.verifyWebhook(TEST_SECRET, { timestamp: ts, signature: wrongHex, body: bodyBytes }, FIXED_NOW.getTime())).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Timestamp older than 5 minutes must return stale_timestamp.
    const expiredTs = vietnamTimestamp(new Date(FIXED_NOW.getTime() - 6 * 60_000), true);
    const expiredSig = signTingeeCollectionPayload('test-only-token', expiredTs, bodyBytes);
    expect(provider.verifyWebhook(TEST_SECRET, { timestamp: expiredTs, signature: expiredSig, body: bodyBytes }, FIXED_NOW.getTime())).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    });

    // Timestamp more than 5 minutes in the future must return stale_timestamp.
    const futureTs = vietnamTimestamp(new Date(FIXED_NOW.getTime() + 6 * 60_000), true);
    const futureSig = signTingeeCollectionPayload('test-only-token', futureTs, bodyBytes);
    expect(provider.verifyWebhook(TEST_SECRET, { timestamp: futureTs, signature: futureSig, body: bodyBytes }, FIXED_NOW.getTime())).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    });
  });
});

describe('sandboxPaymentCollection', () => {
  it('works offline end-to-end with zero external credentials', async () => {
    const provider = sandboxPaymentCollection({ now: () => FIXED_NOW });
    const link = await provider.createLink(SANDBOX_COLLECTION_SECRET, {
      orderCode: 'INV-SBX-1',
      amount: '250000',
      currency: 'VND',
      description: 'Offline sandbox invoice',
    });
    expect(link.providerIntentId).toMatch(/^sbx_link_/);
    expect(link.paymentUrl).toContain('/sandbox/pay/');
    expect(link.qrData).toContain('INV-SBX-1');

    const va = await provider.createVirtualAccount(SANDBOX_COLLECTION_SECRET, {
      scopeKind: 'invoice',
      referenceId: 'INV-SBX-1',
      accountName: 'SANDBOX CUST',
      bankCode: 'MB',
      currency: 'VND',
    });
    expect(va.accountNumber).toMatch(/^8888\d{10}$/);
    await provider.closeVirtualAccount(SANDBOX_COLLECTION_SECRET, {
      providerVaId: va.providerVaId,
      accountNumber: va.accountNumber,
      bankCode: va.bankCode,
    });

    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };
    const ts = vietnamTimestamp(FIXED_NOW, true);
    const body = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'SBX-TX-01',
        amount: '250000',
        referenceId: 'INV-SBX-1',
        accountNumber: va.accountNumber,
        paidAt: FIXED_NOW.toISOString(),
      }),
    );
    const sig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, body);
    const verdict = provider.verifyWebhook(SANDBOX_COLLECTION_SECRET, { timestamp: ts, signature: sig, body }, FIXED_NOW.getTime());
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.event.externalTxId).toBe('SBX-TX-01');
      expect(verdict.event.amount).toBe('250000');
    }
  });
});

describe('collection-only source guard invariant', () => {
  it('contains zero outbound disbursement, payout, transfer, direct-debit, or refund paths under src/**', () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const files = listTsFiles(srcDir);
    expect(files.length).toBeGreaterThanOrEqual(3);
    const forbidden = [
      /disburse/i,
      /payout/i,
      /transfer/i,
      /chi-ho/i,
      /chi hộ/i,
      /direct-debit/i,
      /direct_debit/i,
      /refund/i,
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(content, `${file} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
