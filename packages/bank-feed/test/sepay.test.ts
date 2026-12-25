// SPDX-License-Identifier: AGPL-3.0-only
// The SePay adapter (ADR-0039, S1 of #5492) against a fake SePay: the credential, the two read calls, windows and paging, the cursor, money and dates, bad pages, refusals, and the
// source scan that keeps the adapter to the two read endpoints.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BANK_FEED_PROVIDERS, SEPAY_HOSTS, SEPAY_SANDBOX_HOST, SepayError, allowlistedFetch, bankFeedHostedProviders, parseSepaySecret, sepayBankFeed, signSepayWebhook, type BankFeedTransaction, type Fetch } from '../src/index.ts';
import { FakeSepay, type FakeAccount, type FakeTransaction } from './sepay-fake.ts';

const TOKEN = 'sepay-api-token-for-tests-0123456789abcdef0123456789abcdef';
const credential = (apiToken = TOKEN, webhookSecret?: string) => JSON.stringify(webhookSecret === undefined ? { apiToken } : { apiToken, webhookSecret });
const ACCOUNT_ID = '5d3c8a1e-0000-4000-8000-000000000001';

// 2026-11-20 10:00 in Vietnam.
const NOW = '2026-11-20T03:00:00Z';

function setup(options: { accounts?: FakeAccount[]; transactions?: FakeTransaction[]; now?: string; spacingMs?: number; still?: boolean; wrap?: (fake: FakeSepay) => Fetch } = {}) {
  const clock = { now: new Date(options.now ?? NOW) };
  const fake = new FakeSepay(clock, [TOKEN], options.accounts ?? [], options.transactions ?? []);
  const adapter = sepayBankFeed({
    fetch: allowlistedFetch(SEPAY_HOSTS, options.wrap ? options.wrap(fake) : fake.fetch),
    now: () => clock.now,
    ...(options.spacingMs === undefined ? {} : { spacingMs: options.spacingMs }),
    // A pause moves the clock the fake and the adapter share, unless the test holds it still to burst calls.
    sleep: async (ms) => {
      if (!options.still) clock.now = new Date(clock.now.getTime() + ms);
    },
  });
  return { clock, fake, adapter };
}

let counter = 0;
const tx = (when: string, amount: string, type: 'in' | 'out' = 'in', extra: Partial<FakeTransaction> = {}): FakeTransaction => {
  counter++;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    transaction_date: when,
    account_number: '0011223344',
    transfer_type: type,
    amount_in: type === 'in' ? amount : '0',
    amount_out: type === 'out' ? amount : '0',
    accumulated: 5_000_000,
    transaction_content: `Thanh toan ${counter}`,
    reference_number: `FT${String(counter).padStart(8, '0')}`,
    code: null,
    bank_account_id: ACCOUNT_ID,
    ...extra,
  };
};

const account = (over: Partial<FakeAccount> = {}): FakeAccount => ({ id: ACCOUNT_ID, account_holder_name: 'CONG TY ABC', account_number: '0011223344', bank_short_name: 'BIDV', active: 1, ...over });

// The answer of a call, changed by `change` before the adapter reads it (a page the real API would not send).
const changed =
  (inner: Fetch, change: (body: Record<string, unknown>) => void): Fetch =>
  async (input, init) => {
    const response = await inner(input, init);
    if (!response.ok) return response;
    const body = (await response.json()) as Record<string, unknown>;
    change(body);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };

// Every pull of an account until `more` is false, as the worker does it.
async function pullAll(adapter: ReturnType<typeof sepayBankFeed>, cursor: string | null = null) {
  const lines: BankFeedTransaction[] = [];
  const cursors: string[] = [];
  const more: boolean[] = [];
  for (let page = 0; page < 20; page++) {
    const pulled = await adapter.pull(credential(), ACCOUNT_ID, cursor);
    lines.push(...pulled.transactions);
    cursors.push(pulled.cursor);
    more.push(pulled.more);
    cursor = pulled.cursor;
    if (!pulled.more) break;
  }
  return { lines, cursors, more, cursor: cursor as string };
}

const failure = async (run: () => Promise<unknown>): Promise<SepayError> => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(SepayError);
    return error as SepayError;
  }
  throw new Error('expected the call to fail');
};

describe('the sealed credential and the adapter itself', () => {
  it('reads the token and the optional webhook secret, and refuses a malformed credential without echoing it', () => {
    expect(parseSepaySecret(credential())).toEqual({ apiToken: TOKEN, webhookSecret: null });
    expect(parseSepaySecret(credential(TOKEN, 'whsec-for-tests'))).toEqual({ apiToken: TOKEN, webhookSecret: 'whsec-for-tests' });
    for (const bad of ['not json', '{}', JSON.stringify({ apiToken: '' }), JSON.stringify({ apiToken: ` ${TOKEN}` }), JSON.stringify({ apiToken: `${TOKEN}\n` }), JSON.stringify({ apiToken: TOKEN, webhookSecret: '' }), JSON.stringify({ apiToken: TOKEN, webhookSecret: 5 }), JSON.stringify({ apiToken: 'x'.repeat(201) }), JSON.stringify({ apiToken: 'token-có-dấu' })]) {
      let error: unknown;
      try {
        parseSepaySecret(bad);
      } catch (e) {
        error = e;
      }
      expect(error, bad).toBeInstanceOf(SepayError);
      expect((error as SepayError).kind).toBe('config');
      expect(String((error as Error).message)).not.toContain(TOKEN);
    }
  });

  it("is a provider of its own, bound to SePay's production host, and takes its signed notices only as hints", () => {
    const { adapter } = setup();
    expect(adapter.id).toBe('bank_sepay');
    expect(BANK_FEED_PROVIDERS).toContain(adapter.id);
    expect(adapter.hosts).toEqual(['userapi.sepay.vn']);
    // A SePay notice is signed with each seller's own key, so it goes through the per-connection hook, not the deployment-wide webhook.
    expect(adapter.verifyWebhook).toBeUndefined();
    expect(adapter.verifyHook).toBeDefined();
  });

  it('refuses a host that is not SePay\'s, and reads the sandbox host only when it is asked for it', async () => {
    const clock = { now: new Date(NOW) };
    const fake = new FakeSepay(clock, [TOKEN], [account()]);
    expect(() => sepayBankFeed({ fetch: fake.fetch, host: 'evil.example' as never })).toThrow(SepayError);
    // The production allowlist does not hold the sandbox host: the call never reaches it.
    const blocked = sepayBankFeed({ fetch: allowlistedFetch(SEPAY_HOSTS, fake.fetch), host: SEPAY_SANDBOX_HOST, now: () => clock.now });
    expect(await failure(() => blocked.accounts(credential()))).toMatchObject({ kind: 'upstream' });
    expect(fake.requests).toEqual([]);
    const sandbox = sepayBankFeed({ fetch: allowlistedFetch([SEPAY_SANDBOX_HOST], fake.fetch), host: SEPAY_SANDBOX_HOST, now: () => clock.now });
    expect(await sandbox.accounts(credential())).toHaveLength(1);
    expect(fake.requests.map((r) => r.host)).toEqual([SEPAY_SANDBOX_HOST]);
  });
});

// The webhook (S3 of #5492): SePay signs `<timestamp>.<raw body>` with the seller's own Secret Key (HMAC-SHA256), sends `X-SePay-Signature: sha256=<hex>` and `X-SePay-Timestamp` in Unix seconds, and reads `{"success": true}`.
describe('the webhook notice', () => {
  const KEY = 'sepay-webhook-secret-key-for-tests';
  const hookCredential = credential(TOKEN, KEY);
  const NOW_S = Math.floor(Date.parse(NOW) / 1000);
  const body = JSON.stringify({ id: 92704, gateway: 'Vietcombank', transactionDate: '2026-11-20 10:00:00', accountNumber: '0011223344', content: 'Thanh toan hoa don 123', transferType: 'in', transferAmount: 2277000, referenceCode: 'FT26324' });
  // An independent signer, written from the documentation: HMAC-SHA256 of `<timestamp>.<body>`, hex, behind `sha256=`.
  const sign = (timestamp: string, text: string, key = KEY) => `sha256=${createHmac('sha256', key).update(`${timestamp}.${text}`, 'utf8').digest('hex')}`;
  const adapter = setup().adapter;
  const notice = (over: { timestamp?: string; signature?: string; body?: Uint8Array } = {}) => {
    const timestamp = over.timestamp ?? String(NOW_S);
    return { timestamp, signature: over.signature ?? sign(timestamp, body), body: over.body ?? new TextEncoder().encode(body) };
  };

  it('signs like the documentation says', () => {
    expect(signSepayWebhook(KEY, String(NOW_S), body)).toBe(sign(String(NOW_S), body));
    expect(signSepayWebhook(KEY, String(NOW_S), new TextEncoder().encode(body))).toBe(sign(String(NOW_S), body));
    expect(signSepayWebhook(KEY, String(NOW_S), body)).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('declares where its notice carries its timestamp and signature, that it has no address check, and what it answers', () => {
    const signature = sign('1763607600', body);
    const headers = adapter.hookHeaders?.({ 'x-sepay-timestamp': '1763607600', 'x-sepay-signature': signature });
    expect(headers).toMatchObject({ timestamp: '1763607600', signature });
    // The id a waiting notice is deduplicated by is made from the two, within what the route accepts (1 to 100 characters).
    expect(headers?.requestId).toMatch(/^[0-9a-f]{64}$/);
    expect(adapter.hookHeaders?.({ 'x-sepay-timestamp': '1763607600', 'x-sepay-signature': signature })?.requestId).toBe(headers?.requestId);
    expect(adapter.hookHeaders?.({ 'x-sepay-timestamp': '1763607601', 'x-sepay-signature': signature })?.requestId).not.toBe(headers?.requestId);
    // Two spellings of one signature (the hex in capitals) are one notice: the same id, so the second is not pulled for again; the signature itself is kept as it came.
    const shouting = `sha256=${signature.slice('sha256='.length).toUpperCase()}`;
    expect(adapter.hookHeaders?.({ 'x-sepay-timestamp': '1763607600', 'x-sepay-signature': shouting })).toMatchObject({ requestId: headers?.requestId, signature: shouting });
    expect(adapter.hookHeaders?.({ 'x-sepay-timestamp': '1763607600' })).toEqual({ requestId: undefined, timestamp: '1763607600', signature: undefined });
    expect(adapter.hookHeaders?.({})).toEqual({ requestId: undefined, timestamp: undefined, signature: undefined });
    // Another provider's headers mean nothing here.
    expect(adapter.hookHeaders?.({ 'x-request-id': 'r', 'x-request-timestamp': '1', 'x-signature': 's' })?.requestId).toBeUndefined();
    expect(adapter.hookIsValidation?.({ 'webhook-type': 'url-validation' })).toBe(false);
    expect(adapter.hookAck).toEqual({ status: 200, body: { success: true } });
  });

  it('accepts a timestamp of Unix seconds within 5 minutes of the clock, either way, and nothing else', () => {
    const at = Date.parse(NOW);
    const fresh = (timestamp: string) => adapter.hookTimestampFresh?.(timestamp, at);
    expect(fresh(String(NOW_S))).toBe(true);
    expect(fresh(String(NOW_S - 300))).toBe(true);
    expect(fresh(String(NOW_S + 300))).toBe(true);
    expect(fresh(String(NOW_S - 301))).toBe(false);
    expect(fresh(String(NOW_S + 301))).toBe(false);
    for (const bad of ['', '176360760', '17636076000', '1763607600.5', ' 1763607600', '1763607600 ', 'abcdefghij', '2026-11-20']) expect(fresh(bad), bad).toBe(false);
  });

  it('verifies the signature of the exact bytes with the seller\'s own key, in constant time', () => {
    expect(adapter.verifyHook?.(hookCredential, notice())).toBe('ok');
    // A changed byte, another key, another timestamp, the hex in capitals: only the last is the same signature.
    expect(adapter.verifyHook?.(hookCredential, notice({ body: new TextEncoder().encode(body.replace('2277000', '9277000')) }))).toBe('signature');
    expect(adapter.verifyHook?.(credential(TOKEN, 'another-secret-key'), notice())).toBe('signature');
    expect(adapter.verifyHook?.(hookCredential, { ...notice(), timestamp: String(NOW_S + 1) })).toBe('signature');
    const signature = notice().signature;
    expect(adapter.verifyHook?.(hookCredential, { ...notice(), signature: `sha256=${signature.slice(7).toUpperCase()}` })).toBe('ok');
    for (const bad of ['', 'sha256=', 'sha256=zz', signature.slice(7), `sha1=${signature.slice(7)}`, `${signature}00`, `sha256=${signature.slice(7, -1)}`, ` ${signature}`]) {
      expect(adapter.verifyHook?.(hookCredential, { ...notice(), signature: bad }), bad).toBe('signature');
    }
  });

  it('keeps a validly signed body that is not a JSON object apart from a refused signature', () => {
    for (const text of ['not json', '[1,2]', '"text"', '']) expect(adapter.verifyHook?.(hookCredential, notice({ signature: sign(String(NOW_S), text), body: new TextEncoder().encode(text) })), text).toBe('malformed');
    const invalid = Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d]);
    const mac = createHmac('sha256', KEY).update(`${NOW_S}.`, 'utf8').update(invalid).digest('hex');
    expect(adapter.verifyHook?.(hookCredential, notice({ signature: `sha256=${mac}`, body: invalid }))).toBe('malformed');
    // A byte order mark is signed with the rest and does not stop a good object from being read.
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]);
    const bomMac = createHmac('sha256', KEY).update(`${NOW_S}.`, 'utf8').update(bom).digest('hex');
    expect(adapter.verifyHook?.(hookCredential, notice({ signature: `sha256=${bomMac}`, body: new Uint8Array(bom) }))).toBe('ok');
  });

  it('throws, rather than refuse the notice, when the credential cannot be read', () => {
    for (const secret of ['not json', JSON.stringify({ apiToken: TOKEN, webhookSecret: '' })]) {
      let error: unknown;
      try {
        adapter.verifyHook?.(secret, notice());
      } catch (e) {
        error = e;
      }
      expect(error, secret).toBeInstanceOf(SepayError);
      expect(String((error as Error).message)).not.toContain(TOKEN);
    }
  });

  it('refuses, and so counts against the hook, a notice of a connection that holds no webhook secret yet', () => {
    expect(adapter.verifyHook?.(credential(), notice())).toBe('signature');
    // Whatever the notice says: nothing can be checked, so a well-signed one (under some key) is refused too.
    expect(adapter.verifyHook?.(credential(), notice({ signature: sign(String(NOW_S), body) }))).toBe('signature');
  });
});

describe('the hosted adapters of a deployment', () => {
  const ok = JSON.stringify({ status: 'success', data: [], meta: { pagination: { total: 0, per_page: 1, current_page: 1, last_page: 1, has_more: false } } });
  const hostsCalled = async (options: { tingee: boolean; sepay?: boolean; sepaySandbox?: boolean }) => {
    const seen: string[] = [];
    const providers = bankFeedHostedProviders({
      ...options,
      fetchImpl: async (input) => {
        seen.push(new URL(input).hostname);
        return new Response(ok, { status: 200 });
      },
    });
    await providers.bank_sepay?.check?.(credential());
    return { providers, seen };
  };

  it('offers SePay only when it is on, at the production host by default and at the sandbox host only for the sandbox run, next to Tingee', async () => {
    expect((await hostsCalled({ tingee: false })).providers).toEqual({});
    expect((await hostsCalled({ tingee: false, sepaySandbox: true })).providers).toEqual({});
    const production = await hostsCalled({ tingee: false, sepay: true });
    expect(Object.keys(production.providers)).toEqual(['bank_sepay']);
    expect(production.seen).toEqual(['userapi.sepay.vn']);
    expect((await hostsCalled({ tingee: false, sepay: true, sepaySandbox: true })).seen).toEqual([SEPAY_SANDBOX_HOST]);
    expect(Object.keys((await hostsCalled({ tingee: true, sepay: true })).providers).sort()).toEqual(['bank_sepay', 'bank_tingee']);
    // What an adapter declares it reaches stays the production host.
    expect(production.providers.bank_sepay?.hosts).toEqual(SEPAY_HOSTS);
  });
});

describe('listing the accounts', () => {
  it('lists the active accounts once each, by SePay id, named by bank, number and holder, and says when an account takes money only through virtual accounts', async () => {
    const { adapter, fake } = setup({
      accounts: [account(), account({ id: 'b0000000-0000-4000-8000-000000000002', account_number: '0011223355', bank_short_name: 'MBBank', va_only: true }), account({ id: 'c0000000-0000-4000-8000-000000000003', active: 0 })],
    });
    const listed = await adapter.accounts(credential());
    // The number the account reports travels apart from its opaque id, so the books never read digits out of the id (#2183).
    expect(listed).toEqual([
      { externalAccountId: ACCOUNT_ID, displayName: 'BIDV 0011223344 - CONG TY ABC', accountNumber: '0011223344', currency: 'VND' },
      { externalAccountId: 'b0000000-0000-4000-8000-000000000002', displayName: 'MBBank 0011223355 - CONG TY ABC (VA only)', accountNumber: '0011223355', currency: 'VND' },
    ]);
    expect(fake.requests.map((r) => r.path)).toEqual(['/v2/bank-accounts']);
    expect(fake.requests[0]?.query).toMatchObject({ active: '1', per_page: '100', page: '1' });
  });

  it('passes the account number on with its grouping removed, and an empty one when SePay gives none', async () => {
    const { adapter } = setup({ accounts: [account({ account_number: '0011 223-344.55' }), account({ id: 'e0000000-0000-4000-8000-000000000005', account_number: '' })] });
    const listed = await adapter.accounts(credential());
    expect(listed.map((a) => a.accountNumber)).toEqual(['001122334455', '']);
  });

  it('skips an account that is off even when the answer holds it, and follows the pages', async () => {
    const many = Array.from({ length: 150 }, (_, i) => account({ id: `d0000000-0000-4000-8000-${String(i).padStart(12, '0')}`, account_number: `00${i}` }));
    const off = account({ id: 'e0000000-0000-4000-8000-000000000009', active: 0 });
    // The wrapper drops the `active` filter, as an answer that ignored it would.
    const { adapter, fake } = setup({
      accounts: [...many, off],
      wrap: (f) => (input, init) => {
        const url = new URL(input);
        url.searchParams.delete('active');
        return f.fetch(url.toString(), init);
      },
    });
    const listed = await adapter.accounts(credential());
    expect(listed).toHaveLength(150);
    expect(listed.some((a) => a.externalAccountId === off.id)).toBe(false);
    expect(fake.requests).toHaveLength(2);
  });

  it('proves the token with one small call', async () => {
    const { adapter, fake } = setup({ accounts: [account()] });
    await adapter.check?.(credential());
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.query).toMatchObject({ per_page: '1', page: '1' });
  });
});

describe('pulling the transactions of one account', () => {
  it('reads the first 31 days in windows of 10, oldest first, and leaves the cursor two days back once it reaches the present', async () => {
    const early = tx('2026-10-25 15:00:00', '500000');
    const first = tx('2026-10-21 09:30:00', '120000');
    const fee = tx('2026-10-22 08:00:00', '11000', 'out');
    const late = tx('2026-11-19 23:30:00', '75000');
    const { adapter, fake } = setup({ transactions: [early, first, fee, late] });
    const pulled = await pullAll(adapter);
    expect(pulled.lines.map((l) => [l.date, l.amount, l.reference, l.balance])).toEqual([
      ['2026-10-21', '120000', first.reference_number, null],
      ['2026-10-22', '-11000', fee.reference_number, null],
      ['2026-10-25', '500000', early.reference_number, null],
      ['2026-11-19', '75000', late.reference_number, null],
    ]);
    expect(pulled.lines[0]?.description).toBe(first.transaction_content);
    expect(pulled.more).toEqual([true, true, true, false]);
    expect(pulled.cursors).toEqual(['20261030000000', '20261109000000', '20261119000000', '20261119000000']);
    const spans = fake.requests.filter((r) => r.path === '/v2/transactions').map((r) => `${r.query.transaction_date_from} to ${r.query.transaction_date_to}`);
    expect(spans.slice(0, 3)).toEqual(['2026-10-20 00:00:00 to 2026-10-29 23:59:59', '2026-10-30 00:00:00 to 2026-11-08 23:59:59', '2026-11-09 00:00:00 to 2026-11-18 23:59:59']);
    expect(spans[3]?.startsWith('2026-11-19 00:00:00 to 2026-11-20 10:00:0')).toBe(true);
    // The account is asked for by its SePay id, oldest first, in pages of 100.
    expect(fake.requests.find((r) => r.path === '/v2/transactions')?.query).toMatchObject({ bank_account_id: ACCOUNT_ID, transaction_date_sort: 'asc', per_page: '100', page: '1' });
  });

  it('reads the next pull from the cursor, so a line the bank posted late is read again and its reference keys it', async () => {
    const posted = tx('2026-11-19 22:00:00', '90000');
    const { adapter } = setup({ transactions: [posted] });
    const again = await adapter.pull(credential(), ACCOUNT_ID, '20261119000000');
    expect(again.transactions.map((l) => l.reference)).toEqual([posted.reference_number]);
    expect(again.more).toBe(false);
  });

  it('follows the pages of a window', async () => {
    const day = Array.from({ length: 250 }, (_, i) => tx(`2026-10-21 ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`, '1000'));
    const { adapter, fake } = setup({ transactions: day });
    const pulled = await adapter.pull(credential(), ACCOUNT_ID, null);
    expect(pulled.transactions).toHaveLength(250);
    expect(new Set(pulled.transactions.map((l) => l.reference)).size).toBe(250);
    expect(fake.requests.filter((r) => r.path === '/v2/transactions').map((r) => r.query.page)).toEqual(['1', '2', '3']);
  });

  it('keeps the digits of an amount beyond 2^53, drops trailing zeros and a zero amount, and refuses more than 16 integer digits or 2 decimals', async () => {
    const big = tx('2026-10-21 09:00:00', '9007199254740993');
    const cents = tx('2026-10-21 09:01:00', '1000.50');
    const zero = tx('2026-10-21 09:02:00', '0.00');
    const { adapter } = setup({ transactions: [big, cents, zero] });
    const lines = (await adapter.pull(credential(), ACCOUNT_ID, null)).transactions;
    expect(lines.map((l) => l.amount)).toEqual(['9007199254740993', '1000.5']);
    for (const [amount, what] of [
      ['12345678901234567', 'more than 16 digits'],
      ['1000.555', 'more than 2 decimals'],
    ] as const) {
      const error = await failure(() => setup({ transactions: [tx('2026-10-21 09:00:00', amount)] }).adapter.pull(credential(), ACCOUNT_ID, null));
      expect(error).toMatchObject({ kind: 'bad_page', itemIndex: 0 });
      expect(error.message).toContain(what);
    }
  });

  it('keys a line without a bank reference on the SePay id, and cleans control characters out of its text', async () => {
    const noRef = tx('2026-10-21 09:00:00', '5000', 'in', { reference_number: '', transaction_content: 'Chuyen\u0007 khoan\n' });
    const { adapter } = setup({ transactions: [noRef] });
    const [line] = (await adapter.pull(credential(), ACCOUNT_ID, null)).transactions;
    expect(line?.reference).toBe(noRef.id);
    expect(line?.description).toBe('Chuyen  khoan ');
  });

  it('refuses a page with a line it cannot read, names its position and never its content, and leaves the cursor where it was', async () => {
    const lines = [tx('2026-10-21 09:00:00', '1000'), tx('2026-10-21 09:01:00', '2000', 'in', { transaction_content: 'SECRET-PAYER-NAME' })];
    const cases: Array<[string, (record: Record<string, unknown>) => void]> = [
      [
        'no known transfer type',
        (r) => {
          r.transfer_type = 'sideways';
        },
      ],
      [
        'an unreadable amount',
        (r) => {
          r.amount_in = 'abc';
        },
      ],
      [
        'an unreadable date',
        (r) => {
          r.transaction_date = '2026-13-40 99:00:00';
        },
      ],
      [
        'no reference',
        (r) => {
          r.reference_number = '';
          r.id = '';
        },
      ],
      ['an unreadable shape', () => undefined],
    ];
    for (const [what, change] of cases) {
      const { adapter } = setup({
        transactions: lines,
        wrap: (f) =>
          changed(f.fetch, (body) => {
            const data = body.data as unknown[];
            if (what === 'an unreadable shape') data[1] = 'not a record';
            else change(data[1] as Record<string, unknown>);
          }),
      });
      const error = await failure(() => adapter.pull(credential(), ACCOUNT_ID, null));
      expect(error, what).toMatchObject({ kind: 'bad_page', itemIndex: 1 });
      expect(error.message).toContain(what);
      expect(error.message).not.toContain('SECRET-PAYER-NAME');
    }
  });

  it('halves a window that would bring more than 5000 lines, and gives up on a single day that has more', async () => {
    const spread = Array.from({ length: 5200 }, (_, i) => tx(`2026-10-${20 + Math.floor(i / 520)} ${String(Math.floor((i % 520) / 60)).padStart(2, '0')}:${String((i % 520) % 60).padStart(2, '0')}:00`, '1000'));
    const { adapter, fake } = setup({ transactions: spread });
    const first = await adapter.pull(credential(), ACCOUNT_ID, null);
    expect(first.transactions.length).toBeLessThanOrEqual(5000);
    expect(first.more).toBe(true);
    const tos = fake.requests.filter((r) => r.path === '/v2/transactions').map((r) => r.query.transaction_date_to);
    expect(tos[0]).toBe('2026-10-29 23:59:59');
    expect(tos.at(-1)).toBe('2026-10-24 23:59:59');

    const oneDay = Array.from({ length: 5200 }, (_, i) => tx(`2026-10-20 ${String(Math.floor(i / 3600)).padStart(2, '0')}:${String(Math.floor((i % 3600) / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`, '1000'));
    const error = await failure(() => setup({ transactions: oneDay }).adapter.pull(credential(), ACCOUNT_ID, null));
    expect(error).toMatchObject({ kind: 'too_many_lines', itemIndex: null });
    expect(error.message).toContain('a single day');
  });

  it('refuses a list that ends before its own total, so a half page is never stored and the cursor stays', async () => {
    const day = Array.from({ length: 250 }, (_, i) => tx(`2026-10-21 ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`, '1000'));
    const { adapter } = setup({
      transactions: day,
      wrap: (f) =>
        changed(f.fetch, (body) => {
          const pagination = (body.meta as { pagination: Record<string, unknown> }).pagination;
          if (pagination.current_page === 2) pagination.has_more = false;
        }),
    });
    expect(await failure(() => adapter.pull(credential(), ACCOUNT_ID, null))).toMatchObject({ kind: 'upstream' });
  });

  it('reads a NAPAS static QR transfer (no balance, no code) like any other line', async () => {
    const qr = tx('2026-10-21 09:00:00', '50000', 'in', { accumulated: 0, code: null, reference_number: 'QR0001' });
    const { adapter } = setup({ transactions: [qr] });
    expect((await adapter.pull(credential(), ACCOUNT_ID, null)).transactions).toEqual([{ date: '2026-10-21', description: qr.transaction_content, amount: '50000', balance: null, reference: 'QR0001', currency: 'VND' }]);
  });

  it('refuses a cursor or an account id it cannot read', async () => {
    const { adapter, fake } = setup();
    for (const cursor of ['yesterday', '2026-11-19', '20261340000000', '20261119250000']) expect(await failure(() => adapter.pull(credential(), ACCOUNT_ID, cursor)), cursor).toMatchObject({ kind: 'config' });
    for (const id of ['', 'a'.repeat(201), 'id\u0000x']) expect(await failure(() => adapter.pull(credential(), id, null)), id).toMatchObject({ kind: 'config' });
    expect(fake.requests).toEqual([]);
  });
});

describe('refusals and limits', () => {
  it('reads a refused token (401) as credentials and never echoes the token', async () => {
    const { adapter } = setup({ accounts: [account()] });
    const bad = credential('another-token-that-sepay-does-not-know-0123456789');
    for (const run of [() => adapter.check?.(bad), () => adapter.accounts(bad), () => adapter.pull(bad, ACCOUNT_ID, null)]) {
      const error = await failure(async () => run());
      expect(error.kind).toBe('credentials');
      expect(error.message).not.toContain('another-token');
    }
  });

  it('reads 403 (a plan without the API, a block in front of it) as upstream, not as a refused token', async () => {
    const forbidden = sepayBankFeed({ fetch: allowlistedFetch(SEPAY_HOSTS, async () => new Response('{}', { status: 403 })), now: () => new Date(NOW), sleep: async () => {} });
    expect(await failure(() => forbidden.accounts(credential()))).toMatchObject({ kind: 'upstream' });
  });

  it('reads 429 as rate_limited, and with its own pause stays under 3 requests a second', async () => {
    const burst = setup({ spacingMs: 0, still: true });
    for (let i = 0; i < 3; i++) await burst.adapter.check?.(credential());
    expect(await failure(async () => burst.adapter.check?.(credential()))).toMatchObject({ kind: 'rate_limited' });
    const paced = setup({ accounts: [account()] });
    for (let i = 0; i < 12; i++) await paced.adapter.check?.(credential());
    expect(paced.fake.requests.every((r) => r.status === 200)).toBe(true);
  });

  it('reads an HTTP error, an answer that is not JSON, one of another shape and a huge one as upstream', async () => {
    const cases: Array<[string, Fetch]> = [
      ['http 500', async () => new Response('oops', { status: 500 })],
      ['not json', async () => new Response('<html>', { status: 200 })],
      ['no data list', async () => new Response(JSON.stringify({ status: 'success' }), { status: 200 })],
      ['huge', async () => new Response('{}', { status: 200, headers: { 'content-length': '3000000' } })],
      ['network', async () => Promise.reject(new Error('down'))],
      ['huge stream without a declared length', async () => new Response('x'.repeat(2_100_000), { status: 200 })],
    ];
    for (const [what, fetchImpl] of cases) {
      const adapter = sepayBankFeed({ fetch: allowlistedFetch(SEPAY_HOSTS, fetchImpl), now: () => new Date(NOW), sleep: async () => {} });
      const error = await failure(() => adapter.accounts(credential()));
      expect(error.kind, what).toBe('upstream');
      expect(error.message).not.toContain(TOKEN);
    }
  });

  it('refuses an answer without pagination, or that does not say whether more pages wait, rather than reading it as one short page', async () => {
    const withoutMeta = (b: Record<string, unknown>): void => {
      delete b.meta;
    };
    const withoutMore = (b: Record<string, unknown>): void => {
      b.meta = { pagination: { total: 1 } };
    };
    for (const change of [withoutMeta, withoutMore]) {
      const { adapter } = setup({ transactions: [tx('2026-10-21 09:00:00', '1000')], accounts: [account()], wrap: (f) => changed(f.fetch, change) });
      expect(await failure(() => adapter.pull(credential(), ACCOUNT_ID, null))).toMatchObject({ kind: 'upstream' });
      expect(await failure(() => adapter.accounts(credential()))).toMatchObject({ kind: 'upstream' });
    }
  });

  it('sends the token in a Bearer header only, and reaches nothing but the two read paths', async () => {
    const { adapter, fake } = setup({ accounts: [account()], transactions: [tx('2026-10-21 09:00:00', '1000')] });
    await adapter.accounts(credential());
    await adapter.pull(credential(), ACCOUNT_ID, null);
    expect(fake.requests.every((r) => r.authorization === `Bearer ${TOKEN}` && !JSON.stringify(r.query).includes(TOKEN))).toBe(true);
    expect([...new Set(fake.requests.map((r) => r.path))].sort()).toEqual(['/v2/bank-accounts', '/v2/transactions']);
    expect([...new Set(fake.requests.map((r) => r.host))]).toEqual(['userapi.sepay.vn']);
  });
});

describe('the adapter keeps to what it is for', () => {
  // The whole source, comments included, minus the documentation links: nothing here names another path or host, so a scan of the raw text cannot be hidden by a comment trick.
  const source = readFileSync(new URL('../src/sepay.ts', import.meta.url), 'utf8').replace(/https:\/\/developer\.sepay\.vn\/[\w/.-]+/g, '');

  it("names no path but the two read ones, and no host but SePay's production and sandbox hosts", () => {
    const paths = [...new Set([...source.matchAll(/'\/v\d\/[\w/_-]+'/g)].map((m) => m[0]))].sort();
    expect(paths).toEqual(["'/v2/bank-accounts'", "'/v2/transactions'"]);
    const hosts = [...new Set([...source.matchAll(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.sepay\.vn/g)].map((m) => m[0]))].sort();
    expect(hosts).toEqual(['userapi-sandbox.sepay.vn', 'userapi.sepay.vn']);
  });

  it('calls only through the two path constants, so a path cannot be built from pieces', () => {
    const calls = [...source.matchAll(/\bcall\(\s*credential\s*,\s*([^,]+),/g)].map((m) => (m[1] as string).trim());
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.every((c) => c === 'ACCOUNTS_PATH' || c === 'TRANSACTIONS_PATH')).toBe(true);
    expect(source).toMatch(/const ACCOUNTS_PATH = '\/v2\/bank-accounts';/);
    expect(source).toMatch(/const TRANSACTIONS_PATH = '\/v2\/transactions';/);
  });

  it('only reads (GET), never reaches for the global fetch or a Node network module, and names no other SePay product', () => {
    expect(source).not.toMatch(/(?<![.\w])fetch\s*\(/);
    expect(source).not.toMatch(/from 'node:(https?|net|tls|http2|dgram)'/);
    expect(source).not.toMatch(/method:\s*'(?!GET')/);
    expect(source).not.toMatch(/refund|payment|\/orders?\b|\/va\b|terminal|bankhub|\/oauth|\/webhooks?\b/i);
  });

  it('keeps the money out of JS numbers: no parse of an amount into a number', () => {
    expect(source).not.toMatch(/(parseFloat|parseInt|Number)\s*\(\s*(raw|digits|item\.amount|line\.amount|item\.amount_in|item\.amount_out)/);
    expect(source).not.toMatch(/parseFloat/);
  });
});
