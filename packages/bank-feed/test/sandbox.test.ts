// SPDX-License-Identifier: AGPL-3.0-only
// The offline sandbox bank feed (ADR-0039): its logins, accounts and pulls, the same transactions for a day every time,
// pages and the cursor, and the refusals.
import { describe, expect, it } from 'vitest';
import { BANK_FEED_PROVIDERS, BankFeedWebhookRejected, WEBHOOK_WINDOW_MS, allowlistedFetch, bankFeedProviders, firstDayStillFetched, isBankFeedProvider, sandboxBankFeed, signSandboxWebhook } from '../src/index.ts';

const at = (iso: string) => () => new Date(iso);

describe('the sandbox bank feed', () => {
  it('connects a login of its own each time, with a secret the kernel seals', () => {
    const feed = sandboxBankFeed();
    const a = feed.connect('Ngân hàng thử');
    const b = feed.connect('Ngân hàng thử');
    expect(a).toMatchObject({ provider: 'bank_sandbox', displayName: 'Ngân hàng thử' });
    expect(a.externalAccountId).toMatch(/^sandbox-[0-9a-f]{16}$/);
    expect(a.externalAccountId).not.toBe(b.externalAccountId);
    expect(a.secret).not.toBe(b.secret);
    expect(feed.hosts).toEqual([]);
    expect(BANK_FEED_PROVIDERS).toContain(feed.id);
    expect(isBankFeedProvider('bank_sandbox')).toBe(true);
    expect(isBankFeedProvider('sandbox')).toBe(false);
  });

  it('lists its accounts, and pulls the week before today first, then from the cursor on', async () => {
    const feed = sandboxBankFeed(at('2026-11-10T08:00:00Z'));
    const { secret } = feed.connect('Thử');
    expect((await feed.accounts(secret)).map((a) => a.externalAccountId)).toEqual(['SBX-001', 'SBX-002']);
    const first = await feed.pull(secret, 'SBX-001', null);
    expect(first.cursor).toBe('2026-11-09');
    expect(first.more).toBe(false);
    expect(new Set(first.transactions.map((t) => t.date))).toEqual(new Set(['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09']));
    expect(first.transactions.every((t) => t.reference.startsWith('SBX-001-') && !/^-?0$/.test(t.amount))).toBe(true);
    // Nothing new until a day has passed.
    expect(await feed.pull(secret, 'SBX-001', first.cursor)).toEqual({ transactions: [], cursor: '2026-11-09', more: false });
    // A day later, that day alone; and the same transactions as any other pull of it.
    const next = await sandboxBankFeed(at('2026-11-11T08:00:00Z')).pull(secret, 'SBX-001', first.cursor);
    expect(new Set(next.transactions.map((t) => t.date))).toEqual(new Set(['2026-11-10']));
    expect((await sandboxBankFeed(at('2026-11-11T08:00:00Z')).pull(secret, 'SBX-001', '2026-11-09')).transactions).toEqual(next.transactions);
  });

  it('pages a long gap 31 days at a time', async () => {
    const feed = sandboxBankFeed(at('2026-11-10T08:00:00Z'));
    const { secret } = feed.connect('Thử');
    const page = await feed.pull(secret, 'SBX-002', '2026-08-31');
    expect(page).toMatchObject({ cursor: '2026-10-01', more: true });
    expect(await feed.pull(secret, 'SBX-002', page.cursor)).toMatchObject({ cursor: '2026-11-01', more: true });
  });

  it('refuses a secret it did not issue, an account it does not reach and a bad cursor', async () => {
    const feed = sandboxBankFeed();
    const { secret } = feed.connect('Thử');
    await expect(feed.accounts('stolen')).rejects.toThrow(/invalid secret/);
    await expect(feed.pull(secret, 'SBX-999', null)).rejects.toThrow(/unknown account/);
    await expect(feed.pull(secret, 'SBX-001', 'yesterday')).rejects.toThrow(/invalid cursor/);
  });
});

describe('the adapters a deployment offers', () => {
  it('offers the sandbox only when it is on', () => {
    expect(Object.keys(bankFeedProviders({ sandbox: true }))).toEqual(['bank_sandbox']);
    expect(bankFeedProviders({ sandbox: false })).toEqual({});
  });

  it('binds an adapter to its hosts: https only, no other host, no redirect followed', async () => {
    const calls: Array<{ url: string; redirect: RequestInit['redirect'] }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, redirect: init?.redirect });
      return new Response('{}');
    };
    const bound = allowlistedFetch(['api.bank.example'], fetchImpl);
    await bound('https://api.bank.example/v1/accounts');
    await expect(bound('https://evil.example/v1/accounts')).rejects.toThrow(/host not allowed/);
    await expect(bound('http://api.bank.example/v1/accounts')).rejects.toThrow(/host not allowed/);
    expect(calls).toEqual([{ url: 'https://api.bank.example/v1/accounts', redirect: 'manual' }]);
  });
});

describe('the sandbox notice (ADR-0039)', () => {
  const SECRET = 'sandbox-webhook-secret-0123456789-abcdef';
  const NOW = Date.parse('2026-11-20T08:00:00Z');
  const feed = sandboxBankFeed(undefined, SECRET);
  const enc = (text: string) => new TextEncoder().encode(text);
  const notice = (body: Uint8Array | string, over: { timestamp?: number; secret?: string } = {}) => {
    const timestamp = over.timestamp ?? NOW;
    const raw = typeof body === 'string' ? enc(body) : body;
    return { headers: { 'x-request-timestamp': String(timestamp), 'x-signature': signSandboxWebhook(over.secret ?? SECRET, timestamp, raw) }, body: raw };
  };

  it('takes notices only when a secret is set', () => {
    expect(sandboxBankFeed().verifyWebhook).toBeUndefined();
    expect(Object.keys(bankFeedProviders({ sandbox: true, sandboxWebhookSecret: SECRET }))).toEqual(['bank_sandbox']);
    expect(bankFeedProviders({ sandbox: true, sandboxWebhookSecret: SECRET }).bank_sandbox?.verifyWebhook).toBeTypeOf('function');
    expect(bankFeedProviders({ sandbox: true }).bank_sandbox?.verifyWebhook).toBeUndefined();
  });

  it('names the accounts of a signed notice, each once', () => {
    expect(feed.verifyWebhook?.(notice('{"accounts":["SBX-001","SBX-002","SBX-001"]}'), NOW)).toEqual(['SBX-001', 'SBX-002']);
  });

  it('verifies non-ASCII UTF-8 and BOM-prefixed raw bytes and fails closed on single-byte modification or invalid UTF-8', () => {
    const nonAscii = enc('{"accounts":["SBX-Thử-01"],"note":"Thanh toán Nguyễn Văn Á"}');
    const signed = notice(nonAscii);
    expect(feed.verifyWebhook?.(signed, NOW)).toEqual(['SBX-Thử-01']);

    const flipped = Uint8Array.from(nonAscii);
    const nonAsciiIdx = flipped.findIndex((b) => b >= 0x80);
    expect(nonAsciiIdx).toBeGreaterThan(-1);
    flipped[nonAsciiIdx] = (flipped[nonAsciiIdx] as number) ^ 0x01;
    expect(() => feed.verifyWebhook?.({ headers: signed.headers, body: flipped }, NOW)).toThrow(BankFeedWebhookRejected);

    // Prepending an unsigned UTF-8 BOM to a signed body must fail signature verification.
    const plain = enc('{"accounts":["SBX-001"]}');
    const plainSigned = notice(plain);
    const bomPrefixed = Uint8Array.from([0xef, 0xbb, 0xbf, ...plain]);
    expect(() => feed.verifyWebhook?.({ headers: plainSigned.headers, body: bomPrefixed }, NOW)).toThrow(BankFeedWebhookRejected);

    // Signing the exact BOM-prefixed bytes succeeds.
    expect(feed.verifyWebhook?.(notice(bomPrefixed), NOW)).toEqual(['SBX-001']);

    // Valid signature over invalid UTF-8 bytes fails closed as malformed; bad signature fails as signature.
    const badUtf8 = Uint8Array.from([0x7b, 0xff, 0x7d]);
    try {
      feed.verifyWebhook?.(notice(badUtf8), NOW);
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(BankFeedWebhookRejected);
      expect((error as BankFeedWebhookRejected).reason).toBe('malformed');
    }
    try {
      feed.verifyWebhook?.({ headers: { 'x-request-timestamp': String(NOW), 'x-signature': 'f'.repeat(64) }, body: badUtf8 }, NOW);
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(BankFeedWebhookRejected);
      expect((error as BankFeedWebhookRejected).reason).toBe('signature');
    }
  });

  it('refuses a wrong signature, another secret, a body changed after signing, and a stale or future timestamp, before reading the body', () => {
    const body = '{"accounts":["SBX-001"]}';
    const reason = (request: { headers: Record<string, string | undefined>; body: Uint8Array }, at = NOW) => {
      try {
        feed.verifyWebhook?.(request, at);
      } catch (error) {
        return error instanceof BankFeedWebhookRejected ? error.reason : 'other';
      }
      return 'accepted';
    };
    expect(reason({ headers: { 'x-request-timestamp': String(NOW), 'x-signature': 'f'.repeat(64) }, body: enc(body) })).toBe('signature');
    expect(reason(notice(body, { secret: 'another-secret-0123456789-abcdefghijkl' }))).toBe('signature');
    expect(reason({ ...notice(body), body: enc('{"accounts":["SBX-002"]}') })).toBe('signature');
    expect(reason({ headers: {}, body: enc(body) })).toBe('signature');
    expect(reason(notice(body, { timestamp: NOW - WEBHOOK_WINDOW_MS - 1 }))).toBe('signature');
    expect(reason(notice(body, { timestamp: NOW + WEBHOOK_WINDOW_MS + 1 }))).toBe('signature');
    // A body that is not JSON is signed fine and still refused as malformed, never read as accounts.
    expect(reason(notice('not json'))).toBe('malformed');
    expect(reason(notice('{"accounts":[]}'))).toBe('malformed');
    expect(reason(notice(`{"accounts":${JSON.stringify(Array.from({ length: 101 }, (_, i) => `A${i}`))}}`))).toBe('malformed');
    expect(reason(notice('{"accounts":[1]}'))).toBe('malformed');
    // A control character in an account id would make the database refuse it: refused as malformed instead.
    expect(reason(notice('{"accounts":["SBX\\u0000001"]}'))).toBe('malformed');
    // A timestamp in seconds, or padded, is not the 13 digits the provider sends.
    expect(reason(notice(body, { timestamp: Math.floor(NOW / 1000) }))).toBe('signature');
    expect(reason(notice(body))).toBe('accepted');
  });
});

describe('firstDayStillFetched', () => {
  it('reads each provider\'s own cursor, and gives null for a provider that is not here, an inherited name included', () => {
    const own: Record<(typeof BANK_FEED_PROVIDERS)[number], { cursor: string; expected: string | null }> = {
      bank_sandbox: { cursor: '2026-11-18', expected: '2026-11-19' },
      bank_tingee: { cursor: '20261118083000', expected: '2026-11-19' },
      bank_sepay: { cursor: '20261118083000', expected: '2026-11-19' },
      bank_wise: { cursor: '2026-11-18T08:30:00.000Z', expected: '2026-11-19' },
      bank_stripe: { cursor: '2026-11-18|txn_1', expected: '2026-11-19' },
      bank_plaid: { cursor: 'opaque-cursor-1', expected: null },
      bank_gocardless: { cursor: '2026-11-19', expected: '2026-11-19' },
    };
    for (const [provider, { cursor, expected }] of Object.entries(own)) {
      expect(firstDayStillFetched(provider, cursor), provider).toBe(expected);
      expect(firstDayStillFetched(provider, 'garbage'), provider).toBeNull();
    }
    for (const provider of ['bank_other', 'toString', '__proto__', '']) expect(firstDayStillFetched(provider, '2026-11-18'), provider).toBeNull();
  });
});
