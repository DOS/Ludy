// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  PaymentDisbursementError,
  TINGEE_DISBURSEMENT_HOSTS,
  TINGEE_DISBURSEMENT_UAT_HOST,
  assertIdempotencyKey,
  assertPositiveVndAmount,
  createSandboxDisbursementProvider,
  createTingeeDisbursementProvider,
  redactDisbursementText,
  signTingeeDisbursementPayload,
  vietnamTimestamp,
  type AllowlistedFetch,
} from '../src/index.ts';

const SECRET = JSON.stringify({ clientId: 'tingee-disb-client', secretToken: 'super-secret-token-12345' });

describe('@ludy/payment-disbursement', () => {
  it('enforces strict positive VND decimal strings and non-empty idempotency keys', () => {
    expect(assertPositiveVndAmount('1500000')).toBe('1500000');
    expect(assertPositiveVndAmount('1500000.5000')).toBe('1500000.5000');
    expect(() => assertPositiveVndAmount(1500000)).toThrow(PaymentDisbursementError);
    expect(() => assertPositiveVndAmount('0')).toThrow(PaymentDisbursementError);
    expect(() => assertPositiveVndAmount('-100')).toThrow(PaymentDisbursementError);
    expect(() => assertPositiveVndAmount(' 100 ')).toThrow(PaymentDisbursementError);

    expect(assertIdempotencyKey('LUDY-0123456789abcdef01234567')).toBe('LUDY-0123456789abcdef01234567');
    expect(() => assertIdempotencyKey('')).toThrow(PaymentDisbursementError);
    expect(() => assertIdempotencyKey('   ')).toThrow(PaymentDisbursementError);
  });

  it('redacts bank account digits and hex secrets from error messages', () => {
    const msg = redactDisbursementText(
      'failed for account 19034567890123 with Bearer tok_secret and sig ' + 'a'.repeat(64),
    );
    expect(msg).not.toContain('19034567890123');
    expect(msg).not.toContain('tok_secret');
    expect(msg).not.toContain('a'.repeat(64));
  });

  it('signs Tingee disbursement requests with HMAC-SHA512 and maps timeout/5xx to ambiguous without retry', async () => {
    const calls: Array<{ url: string; headers: Headers; body: string }> = [];
    const fixedNow = new Date('2026-12-25T10:00:00.000Z');
    const mockFetch: AllowlistedFetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url, headers, body });
      if (calls.length === 1) {
        return new Response(JSON.stringify({ code: '00', data: { transactionId: 'TG-991', status: 'submitted' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('gateway timeout', { status: 504 });
    };

    const provider = createTingeeDisbursementProvider({
      allowlistedFetch: mockFetch,
      host: TINGEE_DISBURSEMENT_UAT_HOST,
      now: () => fixedNow,
    });
    expect(TINGEE_DISBURSEMENT_HOSTS).toEqual(['open-api.tingee.vn', 'uat-open-api.tingee.vn']);

    const results = await provider.submitBatch(SECRET, {
      batchId: 'batch-1',
      items: [
        {
          idempotencyKey: 'LUDY-aaaaaaaaaaaaaaaaaaaaaaaa',
          amount: '2500000.0000',
          currency: 'VND',
          beneficiaryBankCode: 'VCB',
          beneficiaryAccountNumber: '0123456789',
          beneficiaryAccountName: 'CONG TY TNHH MINH AN',
          description: 'Thanh toan HD 001',
        },
        {
          idempotencyKey: 'LUDY-bbbbbbbbbbbbbbbbbbbbbbbb',
          amount: '1000000.0000',
          currency: 'VND',
          beneficiaryBankCode: 'ACB',
          beneficiaryAccountNumber: '9876543210',
          beneficiaryAccountName: 'CONG TY TNHH HOA SEN',
          description: 'Thanh toan HD 002',
        },
      ],
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://uat-open-api.tingee.vn/v1/disbursement/transfer');
    const ts = calls[0]!.headers.get('x-request-timestamp') ?? '';
    const sig = calls[0]!.headers.get('x-signature') ?? '';
    expect(calls[0]!.headers.get('x-client-id')).toBe('tingee-disb-client');
    expect(sig).toBe(signTingeeDisbursementPayload('super-secret-token-12345', ts, calls[0]!.body));

    expect(results[0]).toMatchObject({ status: 'submitted', providerTxId: 'TG-991' });
    expect(results[1]).toMatchObject({ status: 'ambiguous', providerCode: 'HTTP_504' });
  });

  it('verifies Tingee webhooks with replay window, hex pre-validation, and constant-time HMAC', () => {
    const fixedNow = new Date('2026-12-25T10:00:00.000Z');
    const provider = createTingeeDisbursementProvider({
      allowlistedFetch: async () => new Response('', { status: 500 }),
      now: () => fixedNow,
    });

    const ts = vietnamTimestamp(fixedNow, true);
    const body = JSON.stringify({
      clientId: 'tingee-disb-client',
      transactionId: 'TG-TX-778',
      clientTransactionId: 'LUDY-aaaaaaaaaaaaaaaaaaaaaaaa',
      status: 'succeeded',
      amount: '2500000.0000',
      currency: 'VND',
    });
    const validSig = signTingeeDisbursementPayload('super-secret-token-12345', ts, body);

    const ok = provider.verifyWebhook(SECRET, { timestamp: ts, signature: validSig, rawBody: body }, fixedNow);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.event.externalTxId).toBe('TG-TX-778');
      expect(ok.event.amount).toBe('2500000.0000');
      expect(ok.event.signatureSha512).toMatch(/^[0-9a-f]{128}$/);
      expect(ok.event.signatureSha512).not.toBe(validSig);
    }

    // Non-hex 128-char signature must return signature error cleanly, never throw RangeError.
    const badHex = provider.verifyWebhook(
      SECRET,
      { timestamp: ts, signature: 'z'.repeat(128), rawBody: body },
      fixedNow,
    );
    expect(badHex).toEqual({ ok: false, reason: 'signature' });

    // Stale >5 minutes timestamp rejected.
    const staleTs = vietnamTimestamp(new Date(fixedNow.getTime() - 6 * 60_000), true);
    const staleSig = signTingeeDisbursementPayload('super-secret-token-12345', staleTs, body);
    expect(provider.verifyWebhook(SECRET, { timestamp: staleTs, signature: staleSig, rawBody: body }, fixedNow)).toEqual(
      { ok: false, reason: 'timestamp' },
    );
  });

  it('runs offline sandbox disbursement deterministically with zero network calls', async () => {
    const sandbox = createSandboxDisbursementProvider({ now: () => new Date('2026-12-25T10:00:00.000Z') });
    expect(sandbox.hosts).toEqual([]);
    const results = await sandbox.submitBatch('', {
      batchId: 'sbx-batch',
      items: [
        {
          idempotencyKey: 'LUDY-111111111111111111111111',
          amount: '500000.0000',
          currency: 'VND',
          beneficiaryBankCode: 'VCB',
          beneficiaryAccountNumber: '0011223344',
          beneficiaryAccountName: 'NHA CUNG CAP A',
          description: 'Thanh toan HD 1',
        },
        {
          idempotencyKey: 'LUDY-222222222222222222222222',
          amount: '500000.0000',
          currency: 'VND',
          beneficiaryBankCode: 'VCB',
          beneficiaryAccountNumber: '0011223344',
          beneficiaryAccountName: 'NHA CUNG CAP A',
          description: 'SANDBOX_FAIL test',
        },
        {
          idempotencyKey: 'LUDY-333333333333333333333333',
          amount: '500000.0000',
          currency: 'VND',
          beneficiaryBankCode: 'VCB',
          beneficiaryAccountNumber: '0011223344',
          beneficiaryAccountName: 'NHA CUNG CAP A',
          description: 'SANDBOX_AMBIGUOUS test',
        },
      ],
    });
    expect(results.map((r) => r.status)).toEqual(['submitted', 'failed', 'ambiguous']);
    const resolved = await sandbox.getDisbursementStatus('', 'LUDY-333333333333333333333333');
    expect(resolved.status).toBe('succeeded');
  });

  it('preserves earlier item results and fails remaining items on mid-batch credentials (92/97) or clock (90/91) rejection', async () => {
    for (const rejectCode of ['92', '97', '90', '91']) {
      let callCount = 0;
      const provider = createTingeeDisbursementProvider({
        allowlistedFetch: async () => {
          callCount++;
          if (callCount === 1) {
            return new Response(
              JSON.stringify({ code: '00', data: { transactionId: 'TG-OK-1', status: 'submitted' } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ code: rejectCode, message: 'rejected' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        },
        host: TINGEE_DISBURSEMENT_UAT_HOST,
        now: () => new Date('2026-12-25T10:00:00.000Z'),
      });

      const results = await provider.submitBatch(SECRET, {
        batchId: `batch-${rejectCode}`,
        items: [
          {
            idempotencyKey: 'LUDY-111111111111111111111111',
            amount: '1000000.0000',
            currency: 'VND',
            beneficiaryBankCode: 'VCB',
            beneficiaryAccountNumber: '0123456789',
            beneficiaryAccountName: 'NCC A',
            description: 'HD 1',
          },
          {
            idempotencyKey: 'LUDY-222222222222222222222222',
            amount: '2000000.0000',
            currency: 'VND',
            beneficiaryBankCode: 'ACB',
            beneficiaryAccountNumber: '9876543210',
            beneficiaryAccountName: 'NCC B',
            description: 'HD 2',
          },
          {
            idempotencyKey: 'LUDY-333333333333333333333333',
            amount: '3000000.0000',
            currency: 'VND',
            beneficiaryBankCode: 'TCB',
            beneficiaryAccountNumber: '5555666677',
            beneficiaryAccountName: 'NCC C',
            description: 'HD 3',
          },
        ],
      });

      // Must stop after item 2 fails (no HTTP call for item 3) and return all 3 results.
      expect(callCount).toBe(2);
      expect(results).toEqual([
        {
          idempotencyKey: 'LUDY-111111111111111111111111',
          status: 'submitted',
          providerTxId: 'TG-OK-1',
          settledAt: undefined,
        },
        {
          idempotencyKey: 'LUDY-222222222222222222222222',
          status: 'failed',
          providerCode: rejectCode,
        },
        {
          idempotencyKey: 'LUDY-333333333333333333333333',
          status: 'failed',
          providerCode: rejectCode,
        },
      ]);
    }
  });

  it('maps non-definitive error responses (code 99, HTTP 409, non-JSON 4xx, malformed JSON, unknown 4xx codes, duplicate 97) to ambiguous instead of terminal failed', async () => {
    const cases: Array<{
      name: string;
      response: () => Response;
      expectedCode: string;
    }> = [
      {
        name: 'code 99 on HTTP 200',
        response: () =>
          new Response(JSON.stringify({ code: '99', message: 'system error' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        expectedCode: '99',
      },
      {
        name: 'code 99 on HTTP 400',
        response: () =>
          new Response(JSON.stringify({ code: '99', message: 'unknown refusal' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        expectedCode: '99',
      },
      {
        name: 'HTTP 409 conflict without code',
        response: () =>
          new Response(JSON.stringify({ message: 'conflict' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
        expectedCode: 'HTTP_409',
      },
      {
        name: 'HTTP 409 conflict even with code 92',
        response: () =>
          new Response(JSON.stringify({ code: '92', message: 'duplicate conflict' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
        expectedCode: '92',
      },
      {
        name: 'non-JSON 4xx HTML proxy error',
        response: () =>
          new Response('<html><body>403 Forbidden</body></html>', {
            status: 403,
            headers: { 'content-type': 'text/html' },
          }),
        expectedCode: 'HTTP_403',
      },
      {
        name: 'malformed JSON on HTTP 200',
        response: () =>
          new Response('{not-valid-json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        expectedCode: 'HTTP_200',
      },
      {
        name: 'unknown 4xx error code',
        response: () =>
          new Response(JSON.stringify({ code: '4001', message: 'unverified provider code' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        expectedCode: '4001',
      },
      {
        name: 'code 97 duplicate request message',
        response: () =>
          new Response(JSON.stringify({ code: '97', message: 'Duplicate request id' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        expectedCode: '97',
      },
    ];

    for (const tc of cases) {
      const provider = createTingeeDisbursementProvider({
        allowlistedFetch: async () => tc.response(),
        host: TINGEE_DISBURSEMENT_UAT_HOST,
        now: () => new Date('2026-12-25T10:00:00.000Z'),
      });
      const results = await provider.submitBatch(SECRET, {
        batchId: `batch-ambig-${tc.name}`,
        items: [
          {
            idempotencyKey: 'LUDY-cccccccccccccccccccccccc',
            amount: '1500000.0000',
            currency: 'VND',
            beneficiaryBankCode: 'VCB',
            beneficiaryAccountNumber: '0123456789',
            beneficiaryAccountName: 'NCC TEST',
            description: 'HD ambig',
          },
        ],
      });
      expect(results, tc.name).toEqual([
        {
          idempotencyKey: 'LUDY-cccccccccccccccccccccccc',
          status: 'ambiguous',
          providerCode: tc.expectedCode,
        },
      ]);
    }
  });
});
