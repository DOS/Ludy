// SPDX-License-Identifier: AGPL-3.0-only
// The Stripe adapter (#12909) against a fake Stripe, offline: the restricted key, the host, currencies as accounts, minor units, gross and fee lines, payouts, paging and the composite cursor, bad items, refusals,
// and the source scan that keeps it read-only.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BankFeedError, STRIPE_HOSTS, StripeError, allowlistedFetch, bankFeedHostedProviders, fromStripeMinorUnits, parseStripeSecret, stripeBankFeed, type Fetch } from '../src/index.ts';

// Made-up keys, put together here so a secret scanner does not take them for real ones.
const fakeKey = (kind: string) => [kind, 'test', 'fakeForTests'].join('_');
const KEY = fakeKey('rk');
const SECRET = JSON.stringify({ apiToken: KEY });
const NOW = '2026-11-20T03:00:00.000Z';
const at = (iso: string) => Date.parse(iso) / 1000;

interface Txn {
  id: string;
  created: number;
  amount: number;
  fee: number;
  currency: string;
  type: string;
  description: string | null;
  balance_type?: string;
}
let counter = 0;
const txn = (created: string, amount: number, extra: Partial<Txn> = {}): Txn => ({ id: `txn_${++counter}`, created: at(created), amount, fee: 0, currency: 'usd', type: 'charge', description: null, ...extra });

// The list as Stripe pages it: newest first, `starting_after` towards the past, `ending_before` towards the present.
function setup(items: Txn[] = [], options: { answer?: (url: URL) => Response | undefined } = {}) {
  const calls: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const clock = { now: new Date(NOW) };
  const fake: Fetch = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    const special = options.answer?.(url);
    if (special) return special;
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${KEY}`) return new Response('{}', { status: 401 });
    if (url.pathname === '/v1/account') return Response.json({ id: 'acct_test123' });
    if (url.pathname === '/v1/balance') return Response.json({ available: [{ amount: 1, currency: 'usd' }, { amount: 0, currency: 'jpy' }], pending: [{ amount: 5, currency: 'usd' }, { amount: 5, currency: 'eur' }] });
    if (url.pathname !== '/v1/balance_transactions') return new Response('{}', { status: 404 });
    const q = url.searchParams;
    const limit = Number(q.get('limit'));
    const all = items
      .map((item, i) => ({ item, i }))
      .filter(({ item }) => (q.get('currency') ?? item.currency) === item.currency && item.created >= Number(q.get('created[gte]') ?? 0) && item.created < Number(q.get('created[lt]') ?? Infinity))
      .sort((a, b) => b.item.created - a.item.created || b.i - a.i)
      .map(({ item }) => item);
    const before = q.get('ending_before');
    const after = q.get('starting_after');
    if (before !== null) {
      const newer = all.slice(0, all.findIndex((t) => t.id === before));
      return Response.json({ object: 'list', data: newer.slice(-limit), has_more: newer.length > limit });
    }
    const rest = after === null ? all : all.slice(all.findIndex((t) => t.id === after) + 1);
    return Response.json({ object: 'list', data: rest.slice(0, limit), has_more: rest.length > limit });
  };
  return { adapter: stripeBankFeed({ fetch: allowlistedFetch(STRIPE_HOSTS, fake), now: () => clock.now }), calls, clock, fake };
}

const failure = async (run: () => unknown): Promise<StripeError> => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(StripeError);
    expect(error).toBeInstanceOf(BankFeedError);
    expect((error as Error).message).not.toContain(KEY);
    return error as StripeError;
  }
  throw new Error('expected a StripeError');
};

describe('minor units', () => {
  it.each([
    ['12345', 'USD', '123.45'],
    ['-1', 'EUR', '-0.01'],
    ['100', 'GBP', '1'],
    ['500', 'JPY', '500'],
    ['250000', 'VND', '250000'],
    ['12340', 'KWD', '12.34'],
    ['12345', 'KWD', '12.345'],
    // Where Stripe's own writing differs from ISO 4217.
    ['500', 'ISK', '5'],
    ['500', 'UGX', '5'],
    ['500', 'MGA', '500'],
    ['9007199254740993', 'USD', '90071992547409.93'],
    ['-0', 'USD', '0'],
  ])('reads %s %s as %s', (digits, currency, amount) => {
    expect(fromStripeMinorUnits(digits, currency)).toBe(amount);
    expect(fromStripeMinorUnits(digits, currency.toLowerCase())).toBe(amount);
  });

  it('refuses what is not an integer of minor units', () => {
    for (const bad of ['', '1.5', '1e3', ' 1', '+1', '12345678901234567']) expect(fromStripeMinorUnits(bad, 'USD'), bad).toBeNull();
  });
});

describe('the credential and the host', () => {
  it('takes a restricted key alone: a full secret key can move money', async () => {
    expect(parseStripeSecret(SECRET)).toEqual({ apiToken: KEY });
    for (const bad of ['', '{}', '{"apiToken":""}', JSON.stringify({ apiToken: fakeKey('sk') }), JSON.stringify({ apiToken: 'pk_live_1' }), JSON.stringify({ apiToken: 'rk_test_a b' })]) {
      const error = await failure(() => parseStripeSecret(bad));
      expect(error.kind, bad).toBe('config');
      expect(error.message).not.toContain('fakeForTests');
    }
  });

  it('reaches api.stripe.com alone, with GET, the pinned version and the key in the header only', async () => {
    const { adapter, calls, fake } = setup();
    await adapter.accounts(SECRET);
    await adapter.check?.(SECRET);
    for (const { url, init } of calls) {
      expect(url.hostname).toBe('api.stripe.com');
      expect(url.href).not.toContain(KEY);
      expect([init?.method, init?.redirect, new Headers(init?.headers).get('stripe-version')]).toEqual(['GET', 'manual', '2026-12-16.endive']);
    }
    for (const host of ['files.stripe.com', 'connect.stripe.com', 'api.stripe.com.evil.example']) await expect(allowlistedFetch(STRIPE_HOSTS, fake)(`https://${host}/v1/balance`)).rejects.toThrow(/host not allowed/);
    expect(Object.keys(bankFeedHostedProviders({ tingee: false, stripe: true, fetchImpl: fake }))).toEqual(['bank_stripe']);
  });

  it('names no endpoint that moves money and no method but GET', () => {
    const code = readFileSync(new URL('../src/stripe.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect([...new Set(code.match(/\/v1\/[a-z_/]+/g))].sort()).toEqual(['/v1/account', '/v1/balance', '/v1/balance_transactions']);
    expect(code).not.toMatch(/'(POST|PUT|PATCH|DELETE)'/);
  });

  it('pins and verifies the Stripe account id so a key rotated to another account fails clearly (#12927)', async () => {
    const pinnedGood = JSON.stringify({ apiToken: KEY, accountId: 'acct_test123' });
    const pinnedOther = JSON.stringify({ apiToken: KEY, accountId: 'acct_other999' });
    expect(parseStripeSecret(pinnedGood)).toEqual({ apiToken: KEY, accountId: 'acct_test123' });
    expect((await failure(() => parseStripeSecret(JSON.stringify({ apiToken: KEY, accountId: 'bad' })))).kind).toBe('config');

    const { adapter } = setup();
    expect(await adapter.accountId(SECRET)).toBe('acct_test123');
    expect(await adapter.accountId(pinnedGood)).toBe('acct_test123');
    await adapter.check?.(pinnedGood);

    expect((await failure(() => adapter.accountId(pinnedOther))).kind).toBe('credentials');
    expect((await failure(() => adapter.check?.(pinnedOther))).kind).toBe('credentials');
    expect((await failure(() => adapter.accounts(pinnedOther))).kind).toBe('credentials');
    expect((await failure(() => adapter.pull(pinnedOther, 'balance:USD', null))).kind).toBe('credentials');
  });
});

describe('accounts', () => {
  it('is one account per currency held, available or pending, with ISO currency and no account number', async () => {
    expect(await setup().adapter.accounts(SECRET)).toEqual(['EUR', 'JPY', 'USD'].map((c) => ({ externalAccountId: `balance:${c}`, displayName: `Stripe ${c}`, accountNumber: '', currency: c })));
  });
});

describe('pull', () => {
  it('books the gross and the fee apart, and a payout and its failure once each', async () => {
    const { adapter } = setup([
      txn('2026-11-01T10:00:00Z', 10000, { id: 'txn_charge', fee: 320, description: 'Order\n7' }),
      txn('2026-11-02T10:00:00Z', -9680, { id: 'txn_payout', type: 'payout', description: 'STRIPE PAYOUT' }),
      txn('2026-11-03T10:00:00Z', 9680, { id: 'txn_failed', type: 'payout_failure' }),
      txn('2026-11-04T10:00:00Z', -500, { id: 'txn_refund', type: 'refund', fee: -15 }),
      txn('2026-11-04T11:00:00Z', 700, { id: 'txn_issuing', balance_type: 'issuing' }),
      txn('2026-11-04T12:00:00Z', 900, { id: 'txn_other', currency: 'eur' }),
    ]);
    const pull = await adapter.pull(SECRET, 'balance:USD', null);
    const row = (date: string, description: string, amount: string, reference: string) => ({ date, description, amount, balance: null, reference, currency: 'USD' });
    expect(pull.transactions).toEqual([
      row('2026-11-01', 'charge: Order 7', '100', 'txn_charge'),
      row('2026-11-01', 'Stripe fee: charge: Order 7', '-3.2', 'txn_charge-fee'),
      row('2026-11-02', 'payout: STRIPE PAYOUT', '-96.8', 'txn_payout'),
      row('2026-11-03', 'payout_failure', '96.8', 'txn_failed'),
      row('2026-11-04', 'refund', '-5', 'txn_refund'),
      row('2026-11-04', 'Stripe fee: refund', '0.15', 'txn_refund-fee'),
    ]);
    expect(pull).toMatchObject({ cursor: '2026-11-04|txn_issuing', more: false });
  });

  it('goes on after the token, page by page, oldest first, and reads on from where it stopped', async () => {
    const start = Date.parse('2026-11-10T00:00:00Z');
    // 3000 transactions, one every five minutes: past one pull's 2500.
    const items = Array.from({ length: 3000 }, (_, i) => txn(new Date(start + i * 288_000).toISOString(), 100 + i));
    const { adapter, clock } = setup(items);
    clock.now = new Date(start + 3000 * 288_000);
    const first = items[0] as Txn;
    const one = await adapter.pull(SECRET, 'balance:USD', `2026-11-10|${first.id}`);
    expect(one.more).toBe(true);
    expect(one.transactions.map((t) => t.reference)).toEqual(items.slice(1, 2501).map((t) => t.id));
    const two = await adapter.pull(SECRET, 'balance:USD', one.cursor);
    expect(two.more).toBe(false);
    expect(two.transactions.map((t) => t.reference)).toEqual(items.slice(2501).map((t) => t.id));
    // The next pull reads again from there: whatever this one held after it, and a late one.
    const token = two.cursor.split('|')[1];
    const kept = items.find((t) => t.id === token) ?? first;
    items.push(txn(new Date(clock.now.getTime() - 3_600_000).toISOString(), 5, { id: 'txn_late' }));
    const three = await adapter.pull(SECRET, 'balance:USD', two.cursor);
    expect(three.transactions.map((t) => t.reference)).toContain('txn_late');
    expect(three.transactions).toHaveLength(items.length - 1 - items.indexOf(kept));
  });

  it('stays two days back after a resume whose first window ends close to the present', async () => {
    // 32 days from 2026-10-18 end on 2026-11-19, inside the overlap: one window goes on to the present.
    const { adapter } = setup([txn('2026-11-17T01:00:00Z', 100, { id: 'txn_settled' }), txn('2026-11-19T12:00:00Z', 100)]);
    const pull = await adapter.pull(SECRET, 'balance:USD', '2026-10-18|');
    expect(pull).toMatchObject({ cursor: '2026-11-17|txn_settled', more: false });
    expect(pull.transactions).toHaveLength(2);
  });

  it('keeps the cursor when nothing new has settled, and moves an empty account on by day', async () => {
    const recent = txn('2026-11-20T01:00:00Z', 100);
    const { adapter } = setup([txn('2026-11-19T01:00:00Z', 100, { id: 'txn_seen' }), recent]);
    expect(await adapter.pull(SECRET, 'balance:USD', '2026-11-19|txn_seen')).toMatchObject({ cursor: '2026-11-19|txn_seen', more: false, transactions: [{ reference: recent.id }] });
    expect(await adapter.pull(SECRET, 'balance:EUR', null)).toEqual({ transactions: [], cursor: '2026-11-18|', more: false });
    expect(await adapter.pull(SECRET, 'balance:EUR', '2026-11-20|')).toEqual({ transactions: [], cursor: '2026-11-20|', more: false });
  });

  it('stops a halved window at the last day before the overlap', async () => {
    const { adapter } = setup(Array.from({ length: 2600 }, (_, i) => txn(new Date(Date.parse('2026-11-03T00:00:00Z') + i * 560_000).toISOString(), 1)));
    expect(await adapter.pull(SECRET, 'balance:USD', '2026-11-03|')).toMatchObject({ cursor: '2026-11-18|', more: true });
  });

  it('halves a first window that holds too much, and says so when one day does', async () => {
    const spread = Array.from({ length: 2600 }, (_, i) => txn(new Date(Date.parse('2026-10-20T00:00:00Z') + i * 1_000_000).toISOString(), 1));
    const { adapter } = setup(spread);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let more = true, n = 0; more && n < 12; n++) {
      const pull = await adapter.pull(SECRET, 'balance:USD', cursor);
      seen.push(...pull.transactions.map((t) => t.reference));
      ({ cursor, more } = pull);
    }
    expect(seen).toEqual(spread.map((t) => t.id));
    const crowded = setup(Array.from({ length: 2501 }, () => txn('2026-11-01T00:00:00Z', 1)));
    let error: unknown;
    let c: string | null = null;
    for (let n = 0; n < 20 && !error; n++) {
      try {
        c = (await crowded.adapter.pull(SECRET, 'balance:USD', c)).cursor;
      } catch (e) {
        error = e;
      }
    }
    expect((error as StripeError).kind).toBe('too_many_lines');
  });

  it.each([
    ['no id', { id: '' }],
    ['another currency', { currency: 'eur' }],
    ['a fraction of a minor unit', { amount: 1.5 }],
    ['no date', { created: Number.NaN }],
  ])('refuses a page with %s, naming the position and not the content', async (_what, change) => {
    const data = [txn('2026-11-02T00:00:00Z', 1), { ...txn('2026-11-01T00:00:00Z', 7777, { description: 'private text' }), ...change }];
    const error = await failure(() => setup([], { answer: () => Response.json({ data, has_more: false }) }).adapter.pull(SECRET, 'balance:USD', null));
    expect([error.kind, error.itemIndex]).toEqual(['bad_page', 1]);
    expect(error.message).not.toMatch(/private|7777/);
  });

  it('refuses a third decimal the ledger cannot hold, never rounding it', async () => {
    const pull = (amount: number) => setup([txn('2026-11-01T00:00:00Z', amount, { currency: 'kwd' })]).adapter.pull(SECRET, 'balance:KWD', null);
    expect((await pull(12340)).transactions[0]?.amount).toBe('12.34');
    expect((await failure(() => pull(12345))).kind).toBe('bad_page');
  });

  it('refuses an account or a cursor it did not write', async () => {
    const { adapter, calls } = setup();
    for (const account of ['', 'USD', 'balance:usd', 'balance:USD&x=1']) expect((await failure(() => adapter.pull(SECRET, account, null))).kind, account).toBe('config');
    for (const cursor of ['', '2026-11-19', '2026-02-30|', '2026-11-19|a b', 'txn_1']) expect((await failure(() => adapter.pull(SECRET, 'balance:USD', cursor))).kind, cursor).toBe('config');
    expect(calls).toHaveLength(0);
  });
});

describe('refusals', () => {
  it.each([
    [401, 'credentials'],
    [403, 'credentials'],
    [429, 'rate_limited'],
    [400, 'upstream'],
    [500, 'upstream'],
  ])('reports HTTP %i as %s without the body', async (status, kind) => {
    const error = await failure(() => setup([], { answer: () => new Response('secret body', { status }) }).adapter.accounts(SECRET));
    expect(error.kind).toBe(kind);
    expect(error.message).not.toContain('secret body');
  });

  it('refuses an answer of another shape, and an empty page that says more wait', async () => {
    for (const body of [{}, [], { data: [] }, { data: [], has_more: true }]) expect((await failure(() => setup([], { answer: () => Response.json(body) }).adapter.check?.(SECRET))).kind, JSON.stringify(body)).toBe('upstream');
  });
});
