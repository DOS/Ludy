// SPDX-License-Identifier: AGPL-3.0-only
// The Wise adapter (#12909) against a fake Wise, offline: the credential, the hosts, profiles and balances, windows and the cursor, exact money, bad lines, refusals, and the source scan that keeps it read-only.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BankFeedError, WISE_HOSTS, WISE_SANDBOX_HOST, WiseError, allowlistedFetch, bankFeedHostedProviders, parseWiseSecret, wiseBankFeed, type Fetch } from '../src/index.ts';

const TOKEN = 'wise-token-for-tests-0123456789';
const SECRET = JSON.stringify({ apiToken: TOKEN });
const ACCOUNT = '101:202:USD';
const NOW = '2026-11-20T03:00:00.000Z';

interface Line {
  date: string;
  // As Wise writes it in JSON: the raw digits of a number.
  value: string;
  ref: string;
  currency?: string;
  type?: string;
  balance?: string;
  text?: string;
}
let counter = 0;
const line = (date: string, value: string, extra: Partial<Line> = {}): Line => ({ date, value, ref: `TRANSFER-${++counter}`, ...extra });
const json = (l: Line) =>
  `{"type":"${l.type ?? (l.value.startsWith('-') ? 'DEBIT' : 'CREDIT')}","date":"${l.date}","amount":{"value":${l.value},"currency":"${l.currency ?? 'USD'}"},"totalFees":{"value":0.5,"currency":"USD"},"details":{"type":"TRANSFER","description":${JSON.stringify(l.text ?? 'Sent money')},"paymentReference":"INV 7"},"runningBalance":${l.balance === undefined ? 'null' : `{"value":${l.balance},"currency":"USD"}`},"referenceNumber":${JSON.stringify(l.ref)}}`;

// Wise lists a statement newest first here; its interval takes both ends.
function setup(lines: Line[] = [], options: { now?: string; answer?: (url: URL) => Response | undefined } = {}) {
  const calls: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const fake: Fetch = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    const special = options.answer?.(url);
    if (special) return special;
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return new Response('{}', { status: 401 });
    if (url.pathname === '/2026Q4/profiles') {
      return new Response('[{"id":101,"type":"BUSINESS","businessName":"An\\u0000Co","currentState":"VISIBLE"},{"id":9007199254740993,"type":"PERSONAL","fullName":"Lan","currentState":"VISIBLE"},{"id":303,"type":"PERSONAL","currentState":"DEACTIVATED"}]');
    }
    if (url.pathname === '/2026Q4/profiles/101/balances') return new Response('[{"id":202,"currency":"USD"},{"id":203,"currency":"EUR"},{"id":202,"currency":"USD"},{"id":"x","currency":"USD"}]');
    if (url.pathname === '/2026Q4/profiles/9007199254740993/balances') return new Response('[{"id":404,"currency":"JPY"}]');
    if (url.pathname === '/2026Q4/profiles/101/balance-statements/202/statement.json') {
      const from = Date.parse(url.searchParams.get('intervalStart') as string);
      const to = Date.parse(url.searchParams.get('intervalEnd') as string);
      const inside = lines.filter((l) => !(Date.parse(l.date) < from || Date.parse(l.date) > to)).sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
      return new Response(`{"transactions":[${inside.map(json).join(',')}]}`);
    }
    return new Response('{}', { status: 404 });
  };
  const adapter = wiseBankFeed({ fetch: allowlistedFetch(WISE_HOSTS, fake), now: () => new Date(options.now ?? NOW) });
  return { adapter, calls, fake };
}

const failure = async (run: () => unknown): Promise<WiseError> => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(WiseError);
    expect(error).toBeInstanceOf(BankFeedError);
    expect((error as Error).message).not.toContain(TOKEN);
    return error as WiseError;
  }
  throw new Error('expected a WiseError');
};

describe('the credential and the hosts', () => {
  it('reads the sealed token and refuses a malformed one without echoing it', async () => {
    expect(parseWiseSecret(SECRET)).toEqual({ apiToken: TOKEN });
    for (const bad of ['', 'x', 'null', '[]', '{}', '{"apiToken":""}', '{"apiToken":5}', JSON.stringify({ apiToken: `${TOKEN} \n` })]) expect((await failure(() => parseWiseSecret(bad))).kind, bad).toBe('config');
  });

  it('reaches its own host alone: the sandbox is off the production allowlist and any other host is refused', async () => {
    const { adapter, calls, fake } = setup();
    await adapter.accounts(SECRET);
    expect(new Set(calls.map((c) => c.url.hostname))).toEqual(new Set(['api.wise.com']));
    expect(calls.every((c) => c.init?.method === 'GET' && c.init.redirect === 'manual' && !c.url.href.includes(TOKEN))).toBe(true);
    for (const host of [WISE_SANDBOX_HOST, 'api.transferwise.com', 'api.wise.com.evil.example']) await expect(allowlistedFetch(WISE_HOSTS, fake)(`https://${host}/2026Q4/profiles`)).rejects.toThrow(/host not allowed/);
    // An adapter set to the sandbox behind the production allowlist reaches nothing.
    const crossed = wiseBankFeed({ fetch: allowlistedFetch(WISE_HOSTS, fake), host: WISE_SANDBOX_HOST });
    expect((await failure(() => crossed.accounts(SECRET))).kind).toBe('upstream');
    expect((await failure(() => wiseBankFeed({ fetch: fake, host: 'evil.example' as never }))).kind).toBe('config');
  });

  it('is offered only when the deployment turns it on, bound to one host', async () => {
    const seen: string[] = [];
    const fetchImpl: Fetch = async (url) => {
      seen.push(new URL(url).hostname);
      return new Response('[]');
    };
    expect(Object.keys(bankFeedHostedProviders({ tingee: false }))).toEqual([]);
    await bankFeedHostedProviders({ tingee: false, wise: true, fetchImpl }).bank_wise?.check?.(SECRET);
    await bankFeedHostedProviders({ tingee: false, wise: true, wiseSandbox: true, fetchImpl }).bank_wise?.check?.(SECRET);
    expect(seen).toEqual(['api.wise.com', 'api.wise-sandbox.com']);
  });

  it('names no endpoint that moves money and no method but GET', () => {
    const code = ['wise.ts', 'answer.ts'].map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')).join('\n').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/transfers|quotes|recipients|payments|batch|'(POST|PUT|PATCH|DELETE)'/i);
    expect(code.match(/method: '[A-Z]+'/g)).toEqual(["method: 'GET'"]);
  });
});

describe('accounts', () => {
  it('lists each balance of each live profile once, with ids kept exact, ISO currency, and no account number', async () => {
    expect(await setup().adapter.accounts(SECRET)).toEqual([
      { externalAccountId: '101:202:USD', displayName: 'Wise USD - An Co', accountNumber: '', currency: 'USD' },
      { externalAccountId: '101:203:EUR', displayName: 'Wise EUR - An Co', accountNumber: '', currency: 'EUR' },
      { externalAccountId: '9007199254740993:404:JPY', displayName: 'Wise JPY - Lan', accountNumber: '', currency: 'JPY' },
    ]);
  });
});

describe('check (SCA connect probe, #12927)', () => {
  it('probes one short statement window on the first active balance and succeeds when readable', async () => {
    const { adapter, calls } = setup();
    await adapter.check?.(SECRET);
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/2026Q4/profiles',
      '/2026Q4/profiles/101/balances',
      '/2026Q4/profiles/101/balance-statements/202/statement.json',
    ]);
    const statementQuery = Object.fromEntries((calls[2] as { url: URL }).url.searchParams);
    expect(statementQuery).toMatchObject({ currency: 'USD', type: 'COMPACT', intervalEnd: NOW });
  });

  it('fails fast with credentials when statement access is closed by SCA (HTTP 403)', async () => {
    const { adapter } = setup([], {
      answer: (url) => (url.pathname.endsWith('/statement.json') ? new Response('{}', { status: 403 }) : undefined),
    });
    expect((await failure(() => adapter.check?.(SECRET))).kind).toBe('credentials');
  });

  it('fails with upstream when the statement probe returns an unexpected shape', async () => {
    const { adapter } = setup([], {
      answer: (url) => (url.pathname.endsWith('/statement.json') ? new Response('{}', { status: 200 }) : undefined),
    });
    expect((await failure(() => adapter.check?.(SECRET))).kind).toBe('upstream');
  });
});

describe('pull', () => {
  it('starts 31 UTC days back, reads oldest first with exact amounts, and leaves the cursor two days back', async () => {
    const { adapter, calls } = setup([
      line('2026-11-01T09:00:00.000Z', '1234567890123456.10', { ref: 'A', balance: '1234567890123456.1', text: 'Received\u0007 money' }),
      line('2026-11-02T23:59:59.999Z', '-0.3', { ref: 'B', balance: '1234567890123455.80' }),
      line('2026-11-03T00:00:00.000Z', '0', { ref: 'ZERO' }),
    ]);
    const pull = await adapter.pull(SECRET, ACCOUNT, null);
    expect(pull).toEqual({
      transactions: [
        { date: '2026-11-01', description: 'Received  money - INV 7', amount: '1234567890123456.1', balance: '1234567890123456.1', reference: 'A', currency: 'USD' },
        { date: '2026-11-02', description: 'Sent money - INV 7', amount: '-0.3', balance: '1234567890123455.8', reference: 'B', currency: 'USD' },
      ],
      cursor: '2026-11-18T03:00:00.000Z',
      more: false,
    });
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries((calls[0] as { url: URL }).url.searchParams)).toEqual({ currency: 'USD', intervalStart: '2026-10-20T00:00:00.000Z', intervalEnd: NOW, type: 'COMPACT' });
  });

  it('walks windows to the present, losing nothing at a boundary', async () => {
    const days = ['2026-10-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z', '2026-11-20T02:59:59.000Z'].map((d) => line(d, '1'));
    const { adapter } = setup(days);
    const seen = new Set<string>();
    let cursor = '2026-10-01T00:00:00.000Z';
    let pages = 0;
    for (let more = true; more; pages++) {
      const pull = await adapter.pull(SECRET, ACCOUNT, cursor);
      for (const t of pull.transactions) seen.add(t.reference);
      ({ cursor, more } = pull);
    }
    expect(pages).toBe(2);
    expect(seen).toEqual(new Set(days.map((d) => d.ref)));
    // Read again from two days back, never behind where it started.
    expect(cursor).toBe('2026-11-18T03:00:00.000Z');
  });

  it('stays two days back after a resume whose first window ends close to the present', async () => {
    const { adapter } = setup([line('2026-11-19T12:00:00.000Z', '1')]);
    expect(await adapter.pull(SECRET, ACCOUNT, '2026-10-18T00:00:00.000Z')).toMatchObject({ cursor: '2026-11-18T03:00:00.000Z', more: false, transactions: [{ date: '2026-11-19' }] });
  });

  it('halves a window that holds too much, down to a day', async () => {
    const busy = Array.from({ length: 5001 }, (_, i) => line(new Date(Date.parse('2026-11-10T00:00:00Z') + i * 20_000).toISOString(), '1'));
    const { adapter, calls } = setup(busy);
    const pull = await adapter.pull(SECRET, ACCOUNT, '2026-11-10T00:00:00.000Z');
    expect(calls.length).toBeGreaterThan(1);
    expect(pull.more).toBe(true);
    expect(pull.transactions.length).toBeLessThanOrEqual(5000);
    const crowded = setup(busy.map((l) => ({ ...l, date: '2026-11-10T01:00:00.000Z' })));
    expect((await failure(() => crowded.adapter.pull(SECRET, ACCOUNT, '2026-11-10T00:00:00.000Z'))).kind).toBe('too_many_lines');
  });

  it('stops a halved window where the overlap starts', async () => {
    const { adapter } = setup(Array.from({ length: 5001 }, (_, i) => line(new Date(Date.parse('2026-11-03T00:00:00Z') + i * 280_000).toISOString(), '1')));
    const pull = await adapter.pull(SECRET, ACCOUNT, '2026-11-03T00:00:00.000Z');
    expect(pull).toMatchObject({ cursor: '2026-11-18T03:00:00.000Z', more: true });
  });

  it('asks for nothing when the cursor is ahead of this clock', async () => {
    const { adapter, calls } = setup();
    expect(await adapter.pull(SECRET, ACCOUNT, '2026-11-21T00:00:00.000Z')).toEqual({ transactions: [], cursor: '2026-11-21T00:00:00.000Z', more: false });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['another currency', { currency: 'EUR' }],
    ['a third decimal', { value: '1.005' }],
    ['an exponent', { value: '1e3' }],
    ['a direction against the sign', { type: 'DEBIT' }],
    ['no reference', { ref: ' ' }],
    ['a day off the calendar', { date: '2026-02-30T00:00:00Z' }],
    ['a date without a zone', { date: '2026-11-19T00:00:00' }],
  ])('refuses a page with %s, naming the position and not the content', async (_what, change) => {
    const bad = { ...line('2026-11-19T10:00:00.000Z', '77.77', { text: 'private text' }), ...change };
    const { adapter } = setup([], { answer: () => new Response(`{"transactions":[${json(line('2026-11-19T11:00:00Z', '1'))},${json(bad)}]}`) });
    const error = await failure(() => adapter.pull(SECRET, ACCOUNT, '2026-11-19T00:00:00.000Z'));
    expect([error.kind, error.itemIndex]).toEqual(['bad_page', 1]);
    expect(error.message).not.toMatch(/private|77\.77/);
  });

  it('refuses an account or a cursor it did not write', async () => {
    const { adapter, calls } = setup();
    for (const account of ['', '101', '101:202', '101:202:usd', '../1:2:USD', '101:202:USD?x=1']) expect((await failure(() => adapter.pull(SECRET, account, null))).kind, account).toBe('config');
    for (const cursor of ['', '2026-11-19', '2026-02-30T00:00:00.000Z', '20261119000000']) expect((await failure(() => adapter.pull(SECRET, ACCOUNT, cursor))).kind, cursor).toBe('config');
    expect(calls).toHaveLength(0);
  });
});

describe('refusals', () => {
  it.each([
    [401, 'credentials'],
    [403, 'credentials'],
    [429, 'rate_limited'],
    [302, 'upstream'],
    [404, 'upstream'],
    [500, 'upstream'],
  ])('reports HTTP %i as %s without the body', async (status, kind) => {
    const { adapter } = setup([], { answer: () => new Response('secret body', { status }) });
    const error = await failure(() => adapter.accounts(SECRET));
    expect(error.kind).toBe(kind);
    expect(error.message).not.toContain('secret body');
  });

  it('keeps a statement closed to the token on its own account, and a refused token on the connection', async () => {
    for (const [status, kind] of [[403, 'upstream'], [401, 'credentials']] as const) {
      const { adapter } = setup([], { answer: () => new Response('{}', { status }) });
      expect((await failure(() => adapter.pull(SECRET, ACCOUNT, null))).kind).toBe(kind);
    }
  });

  it('reports an answer it cannot read, or none at all, as upstream', async () => {
    for (const body of ['<html>', '{}', 'null']) expect((await failure(() => setup([], { answer: () => new Response(body) }).adapter.accounts(SECRET))).kind, body).toBe('upstream');
    const dead = wiseBankFeed({ fetch: async () => Promise.reject(new Error(`ECONNRESET ${TOKEN}`)) });
    expect((await failure(() => dead.check?.(SECRET))).kind).toBe('upstream');
  });
});
