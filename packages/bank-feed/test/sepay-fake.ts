// SPDX-License-Identifier: AGPL-3.0-only
// A fake SePay for the adapter's tests (S1 of #5492): no network and no real data. It is a `fetch` the adapter is handed, and it answers the way SePay's public documentation
// says (https://developer.sepay.vn/en/sepay-api/v2/, read 2026-11-29): it checks the Bearer token, the 3 requests a second limit per address, and answers the two read
// endpoints the adapter uses with a `data` list and `meta.pagination`, filters and pages of at most 100. Its fixtures are written by hand from the documented shapes.
import type { Fetch } from '../src/index.ts';

export interface FakeAccount {
  id: string;
  account_holder_name: string;
  account_number: string;
  accumulated?: number;
  bank_short_name: string;
  bank_full_name?: string;
  account_type?: string;
  active: 0 | 1;
  va_only?: boolean;
  [extra: string]: unknown;
}

export interface FakeTransaction {
  id: string;
  // `YYYY-MM-DD HH:mm:ss`, Vietnam time.
  transaction_date: string;
  account_number: string;
  transfer_type: 'in' | 'out';
  // The digits as SePay writes the JSON number, so an amount beyond 2^53 or with a fraction reaches the adapter untouched.
  amount_in: string;
  amount_out: string;
  accumulated?: number;
  transaction_content?: string;
  reference_number?: string;
  code?: string | null;
  bank_account_id: string;
  [extra: string]: unknown;
}

export interface Seen {
  path: string;
  host: string;
  query: Record<string, string>;
  status: number;
  // The Authorization header as sent.
  authorization: string | null;
}

const VIETNAM_OFFSET_MS = 7 * 3_600_000;

// `YYYY-MM-DD HH:mm:ss` in Vietnam time to an instant, or null.
const dateTimeToMs = (text: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  return Date.UTC(y, mo - 1, d, h, mi, s) - VIETNAM_OFFSET_MS;
};

export class FakeSepay {
  readonly requests: Seen[] = [];
  private readonly calls: number[] = [];
  private readonly clock: { now: Date };
  private readonly tokens: ReadonlySet<string>;
  accounts: FakeAccount[];
  transactions: FakeTransaction[];

  constructor(
    // The fake's own clock; the adapter's may differ.
    clock: { now: Date },
    tokens: readonly string[],
    accounts: FakeAccount[] = [],
    transactions: FakeTransaction[] = [],
  ) {
    this.clock = clock;
    this.tokens = new Set(tokens);
    this.accounts = accounts;
    this.transactions = transactions;
  }

  private json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    const text = JSON.stringify(body);
    // An amount is a JSON number in SePay's answer: put the digits back as a bare token.
    return new Response(text.replace(/"__AMOUNT__([^"]*)"/g, '$1'), { status, headers: { 'content-type': 'application/json', ...headers } });
  }

  private page<T>(items: T[], query: Record<string, string>) {
    const perPage = Math.min(Math.max(Number(query.per_page ?? 20) || 20, 1), 100);
    const current = Math.max(Number(query.page ?? 1) || 1, 1);
    const last = Math.max(Math.ceil(items.length / perPage), 1);
    return {
      slice: items.slice((current - 1) * perPage, current * perPage),
      pagination: { total: items.length, per_page: perPage, current_page: current, last_page: last, has_more: current < last },
    };
  }

  readonly fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const at = this.clock.now.getTime();
    const query: Record<string, string> = Object.fromEntries(url.searchParams.entries());
    const answer = (status: number, body: unknown, extra: Record<string, string> = {}): Response => {
      this.requests.push({ path: url.pathname, host: url.hostname, query, status, authorization: headers.get('authorization') });
      return this.json(status, body, extra);
    };
    // 3 requests a second per address, checked before the token as SePay does.
    this.calls.push(at);
    while (this.calls.length > 0 && (this.calls[0] as number) < at - 1000) this.calls.shift();
    if (this.calls.length > 3) return answer(429, { status: 'error', message: 'Too many requests' }, { 'retry-after': '1' });
    if ((init?.method ?? 'GET') !== 'GET') return answer(405, { status: 'error', message: 'Method not allowed' });
    const token = /^Bearer (.+)$/.exec(headers.get('authorization') ?? '')?.[1] ?? '';
    if (!this.tokens.has(token)) return answer(401, { status: 'error', message: 'Unauthenticated' });

    if (url.pathname === '/v2/bank-accounts') {
      let found = this.accounts;
      if (query.active !== undefined) found = found.filter((a) => String(a.active) === query.active);
      const { slice, pagination } = this.page(found, query);
      return answer(200, { status: 'success', data: slice.map((a) => ({ ...a, last_transaction: '2026-11-19 10:00:00', label: null, created_at: '2026-01-01 00:00:00', bank_bin: '970418', connection_type: 'api' })), meta: { pagination } });
    }
    if (url.pathname === '/v2/transactions') {
      const from = query.transaction_date_from === undefined ? null : dateTimeToMs(query.transaction_date_from);
      const to = query.transaction_date_to === undefined ? null : dateTimeToMs(query.transaction_date_to);
      if ((query.transaction_date_from !== undefined && from === null) || (query.transaction_date_to !== undefined && to === null)) return answer(422, { status: 'error', message: 'Invalid date' });
      let found = this.transactions.filter((t) => (query.bank_account_id === undefined || t.bank_account_id === query.bank_account_id) && (from === null || (dateTimeToMs(t.transaction_date) as number) >= from) && (to === null || (dateTimeToMs(t.transaction_date) as number) <= to));
      // Newest first unless asked: the order of the default answer is not what the adapter may rely on.
      found = [...found].sort((a, b) => (a.transaction_date < b.transaction_date ? 1 : a.transaction_date > b.transaction_date ? -1 : 0));
      if (query.transaction_date_sort === 'asc') found.reverse();
      const { slice, pagination } = this.page(found, query);
      const data = slice.map((t) => ({ ...t, va: null, va_id: null, bank_brand_name: 'BIDV', webhook_success: 1, amount_in: `__AMOUNT__${t.amount_in}`, amount_out: `__AMOUNT__${t.amount_out}` }));
      return answer(200, { status: 'success', data, meta: { pagination } });
    }
    return answer(404, { status: 'error', message: 'Not found' });
  };
}
