// SPDX-License-Identifier: AGPL-3.0-only
// The Stripe balance feed adapter (ADR-0039, #12909), built from Stripe's public documentation (https://docs.stripe.com/api/balance_transactions, /api/balance, /api/pagination, /currencies; read 2026-12-25) and
// nothing else. The credential is a RESTRICTED key (rk_) the owner makes in their own Stripe dashboard with read permission on balance and balance transactions, sealed by the kernel and opened by the worker only. A full
// secret key (sk_) can move money, so it is refused. It reads two endpoints, with GET: the balance (which currencies it holds) and the balance transactions.
// Stripe keeps one payments balance per currency, so each currency is one account. A payout, a failed payout and a canceled one are balance transactions of their own (types payout, payout_failure, payout_cancel), so the
// payouts endpoint is not read: listing both would count the same money twice.
// A balance transaction moves the balance by its amount less its fee. The two are two lines, so the books see the gross and the fee: `<id>` and `<id>-fee`.
import { Decimal } from '@ludy/l10n-vn';
import { cleanText, getJson, isRecord, readApiToken } from './answer.ts';
import { parseDayToken } from './cursor.ts';
import { BankFeedError, type BankFeedErrorKind } from './error.ts';
import type { BankFeedAccount, BankFeedProvider, BankFeedPull, BankFeedTransaction, Fetch } from './index.ts';

export const STRIPE_HOST = 'api.stripe.com';
export const STRIPE_HOSTS: readonly string[] = [STRIPE_HOST];
// The version of the API the pages above describe, sent with every call, so an account's own default version never changes an answer's shape.
const API_VERSION = '2026-12-16.endive';

const PAGE_SIZE = 100;
// Pages one pull reads at most: 2500 transactions, at most two lines each, within the 5000 lines one stored page takes.
const MAX_PAGES = 25;
const FIRST_PULL_DAYS = 31;
const MAX_WINDOW_DAYS = FIRST_PULL_DAYS + 1;
// A pull that reaches the present leaves the cursor this far back, so a transaction listed late is caught (its id keys it). An account with more than one pull's worth inside these days goes on from the newest transaction it
// read instead: going back would read the same pages for ever.
const OVERLAP_DAYS = 2;
const MAX_ANSWER_BYTES = 4_000_000;
const DAY_MS = 86_400_000;
const TEXT_KEYS: ReadonlySet<string> = new Set(['amount', 'fee']);

export class StripeError extends BankFeedError {
  constructor(kind: BankFeedErrorKind, message: string, itemIndex: number | null = null) {
    super(kind, message, itemIndex);
    this.name = 'StripeError';
  }
}

export interface StripeOptions {
  // Bound to STRIPE_HOSTS by the caller (allowlistedFetch); the adapter uses no other.
  fetch: Fetch;
  now?: () => Date;
}

const fail = (kind: BankFeedErrorKind, message: string) => new StripeError(kind, message);

const STRIPE_ACCOUNT_ID = /^acct_[A-Za-z0-9_]{1,64}$/;

// The sealed secret of a connection: {"apiToken": "rk_...", "accountId"?: "acct_..."}. A malformed one, or a key that is not a restricted one, is refused without echoing it.
export function parseStripeSecret(secret: string): { apiToken: string; accountId?: string } {
  const apiToken = readApiToken(secret);
  if (apiToken === null || !/^rk_(live|test)_[A-Za-z0-9_]+$/.test(apiToken)) throw fail('config', 'stripe: the stored credential is not a restricted key');
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw fail('config', 'stripe: the stored credential is not a restricted key');
  }
  const rawAccountId = isRecord(parsed) ? parsed.accountId : undefined;
  if (rawAccountId !== undefined && (typeof rawAccountId !== 'string' || !STRIPE_ACCOUNT_ID.test(rawAccountId))) {
    throw fail('config', 'stripe: the stored credential has an invalid account id');
  }
  return rawAccountId === undefined ? { apiToken } : { apiToken, accountId: rawAccountId };
}

// The decimals of a currency's minor unit as Stripe writes amounts: ISO 4217's, but for the ones Stripe's currency page sets apart. ISK and UGX have no minor unit in ISO 4217 and Stripe still writes them with two
// decimals; MGA has two in ISO 4217 and Stripe writes it with none. Every currency not named here has two.
const MINOR_UNIT_DECIMALS: ReadonlyMap<string, number> = new Map([
  ...['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'].map((code) => [code, 0] as const),
  ...['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'].map((code) => [code, 3] as const),
]);

// An integer of minor units, as its digits, in the currency's own unit: exact, through decimal.js. Null when it is not an integer or has more digits than the ledger's money takes.
export function fromStripeMinorUnits(digits: string, currency: string): string | null {
  if (!/^-?\d{1,16}$/.test(digits)) return null;
  const amount = new Decimal(digits).div(new Decimal(10).pow(MINOR_UNIT_DECIMALS.get(currency.toUpperCase()) ?? 2));
  return amount.isZero() ? '0' : amount.toFixed();
}

const TRANSACTION_ID = /^[A-Za-z0-9_]{1,90}$/;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

interface Entry {
  id: string;
  at: number;
  lines: BankFeedTransaction[];
}

// One balance transaction as its lines; a message names what is wrong with it, never its content.
function toEntry(item: unknown, index: number, currency: string): Entry {
  const bad = (what: string): never => {
    throw new StripeError('bad_page', `stripe: transaction ${index} of the page has ${what}`, index);
  };
  if (!isRecord(item)) return bad('an unreadable shape');
  const id = item.id;
  if (typeof id !== 'string' || !TRANSACTION_ID.test(id)) return bad('no usable id');
  if (typeof item.created !== 'number' || !Number.isSafeInteger(item.created) || item.created < 0 || item.created > 253_402_300_799) return bad('an unreadable date');
  if (item.currency !== currency.toLowerCase()) return bad('another currency');
  const at = item.created * 1000;
  // Stripe's other balances (issuing, reserves) are not this account: what moves between them and this one has a transaction here too.
  if (item.balance_type !== undefined && item.balance_type !== null && item.balance_type !== 'payments') return { id, at, lines: [] };
  const units = (value: unknown): string => {
    const amount = typeof value === 'string' ? fromStripeMinorUnits(value, currency) : null;
    if (amount === null) return bad('an unreadable amount');
    // The ledger's money has at most two decimals: a third one that is not zero is refused, never rounded.
    return new Decimal(amount).decimalPlaces() > 2 ? bad('an amount with more than 2 decimals') : amount;
  };
  const amount = units(item.amount);
  const fee = units(item.fee);
  const type = cleanText(item.type);
  const description = [type, cleanText(item.description)].filter((part) => part !== '').join(': ').slice(0, 1000);
  const line = (signed: string, text: string, reference: string): BankFeedTransaction[] => (signed === '0' ? [] : [{ date: isoDay(at), description: text, amount: signed, balance: null, reference, currency }]);
  return { id, at, lines: [...line(amount, description, id), ...line(fee === '0' ? fee : new Decimal(fee).neg().toFixed(), `Stripe fee: ${description}`.slice(0, 1000), `${id}-fee`)] };
}

export function stripeBankFeed(options: StripeOptions): BankFeedProvider & { accountId(secret: string): Promise<string> } {
  const now = options.now ?? (() => new Date());

  async function call(apiToken: string, path: string, query: Record<string, string>): Promise<Record<string, unknown>> {
    const search = new URLSearchParams(query).toString();
    const answer = await getJson({
      name: 'stripe',
      fetch: options.fetch,
      url: `https://${STRIPE_HOST}${path}${search === '' ? '' : `?${search}`}`,
      headers: { authorization: `Bearer ${apiToken}`, 'stripe-version': API_VERSION },
      maxBytes: MAX_ANSWER_BYTES,
      textKeys: TEXT_KEYS,
      fail,
    });
    if (answer === null) throw fail('upstream', 'stripe: the answer is too large');
    if (!isRecord(answer.value)) throw fail('upstream', 'stripe: the answer has an unexpected shape');
    return answer.value;
  }

  // One page of balance transactions, newest first as Stripe lists them, and whether more wait in the direction asked.
  async function page(apiToken: string, query: Record<string, string>): Promise<{ items: unknown[]; more: boolean }> {
    const answer = await call(apiToken, '/v1/balance_transactions', { limit: String(PAGE_SIZE), ...query });
    if (!Array.isArray(answer.data) || typeof answer.has_more !== 'boolean') throw fail('upstream', 'stripe: the answer has an unexpected shape');
    if (answer.data.length === 0 && answer.has_more) throw fail('upstream', 'stripe: an empty page says more wait');
    return { items: answer.data, more: answer.has_more };
  }

  // Verifies the key's Stripe account id (GET /v1/account) and refuses a rotated key that belongs to a different account (#12927).
  async function verifyAccount(parsed: { apiToken: string; accountId?: string }): Promise<string> {
    const answer = await call(parsed.apiToken, '/v1/account', {});
    if (typeof answer.id !== 'string' || !STRIPE_ACCOUNT_ID.test(answer.id)) {
      throw fail('upstream', 'stripe: the account answer has an unexpected shape');
    }
    if (parsed.accountId !== undefined && answer.id !== parsed.accountId) {
      throw fail('credentials', 'stripe: the key belongs to a different Stripe account');
    }
    return answer.id;
  }

  return {
    id: 'bank_stripe',
    hosts: STRIPE_HOSTS,

    // Resolves the Stripe account id (acct_...) this restricted key belongs to, verifying any pinned accountId.
    async accountId(secret: string): Promise<string> {
      return verifyAccount(parseStripeSecret(secret));
    },

    // Verifies the key's Stripe account identity (and pinned accountId when present) and that it may read balance transactions.
    async check(secret: string): Promise<void> {
      const parsed = parseStripeSecret(secret);
      await verifyAccount(parsed);
      await page(parsed.apiToken, { limit: '1' });
    },

    async accounts(secret: string): Promise<BankFeedAccount[]> {
      const parsed = parseStripeSecret(secret);
      if (parsed.accountId !== undefined) await verifyAccount(parsed);
      const balance = await call(parsed.apiToken, '/v1/balance', {});
      if (!Array.isArray(balance.available) || !Array.isArray(balance.pending)) throw fail('upstream', 'stripe: the answer has an unexpected shape');
      const currencies = new Set<string>();
      for (const part of [...balance.available, ...balance.pending] as unknown[]) {
        if (isRecord(part) && typeof part.currency === 'string' && /^[a-z]{3}$/.test(part.currency)) currencies.add(part.currency.toUpperCase());
      }
      // The id is the adapter's own, never an account number: '' says so.
      return [...currencies].sort().map((currency) => ({ externalAccountId: `balance:${currency}`, displayName: `Stripe ${currency}`, accountNumber: '', currency }));
    },

    async pull(secret: string, externalAccountId: string, cursor: string | null): Promise<BankFeedPull> {
      const parsed = parseStripeSecret(secret);
      if (parsed.accountId !== undefined) await verifyAccount(parsed);
      const { apiToken } = parsed;
      const currency = /^balance:([A-Z]{3})$/.exec(externalAccountId)?.[1];
      if (currency === undefined) throw fail('config', 'stripe: unknown account');
      const present = now().getTime();
      const at = cursor === null ? { day: isoDay(present - FIRST_PULL_DAYS * DAY_MS), token: null } : parseDayToken(cursor);
      if (at === null) throw fail('config', 'stripe: unreadable cursor');
      const filter = { currency: currency.toLowerCase() };
      const settled = present - OVERLAP_DAYS * DAY_MS;
      const linesOf = (entries: readonly Entry[]) => entries.flatMap((entry) => entry.lines);
      // The newest transaction old enough that nothing is listed before it any more.
      const settledCursor = (entries: readonly Entry[]): string | null => {
        const entry = entries.findLast((e) => e.at <= settled);
        return entry ? `${isoDay(entry.at)}|${entry.id}` : null;
      };

      if (at.token !== null) {
        // From a transaction on: `ending_before` gives the page of transactions right after it, so page by page this walks towards the present.
        const entries: Entry[] = [];
        let token = at.token;
        let more = true;
        for (let n = 0; n < MAX_PAGES && more; n++) {
          const answer = await page(apiToken, { ...filter, ending_before: token });
          const seen = entries.length;
          entries.push(...answer.items.map((item, i) => toEntry(item, seen + i, currency)).reverse());
          more = answer.more;
          token = entries.at(-1)?.id ?? token;
        }
        const newest = entries.at(-1);
        const next = more && newest ? `${isoDay(newest.at)}|${newest.id}` : (settledCursor(entries) ?? (cursor as string));
        return { transactions: linesOf(entries), cursor: next, more };
      }

      // From the start of a day: windows of whole days, each walked back from its newest transaction (Stripe lists no other way), halved when it holds more than one pull may carry.
      const from = Date.parse(`${at.day}T00:00:00Z`);
      for (let days = MAX_WINDOW_DAYS; ; days = Math.max(1, Math.floor(days / 2))) {
        // No window ends within the overlap when it can help it, so the cursor stays OVERLAP_DAYS back: a first try goes on to the present, a halved one stops at the last day that begins before the overlap.
        const reach = from + days * DAY_MS;
        const settledDay = Math.floor(settled / DAY_MS) * DAY_MS;
        const end = reach > settled && days < MAX_WINDOW_DAYS && from < settledDay ? settledDay : reach;
        const bounded = end <= (days === MAX_WINDOW_DAYS ? settled : present);
        const entries: Entry[] = [];
        let more = true;
        for (let n = 0; n < MAX_PAGES && more; n++) {
          const last = entries.at(-1);
          const answer = await page(apiToken, {
            ...filter,
            'created[gte]': String(from / 1000),
            ...(bounded ? { 'created[lt]': String(end / 1000) } : {}),
            ...(last ? { starting_after: last.id } : {}),
          });
          const seen = entries.length;
          entries.push(...answer.items.map((item, i) => toEntry(item, seen + i, currency)));
          more = answer.more;
        }
        if (more) {
          if (days <= 1) throw fail('too_many_lines', 'stripe: a single day has more transactions than one pull may carry');
          continue;
        }
        entries.reverse();
        // A window short of the present goes on from its end. One that reaches it goes on from a settled transaction, or, with none, from a later day that is still OVERLAP_DAYS back.
        const next = bounded ? `${isoDay(end)}|` : (settledCursor(entries) ?? `${isoDay(Math.max(from, settled))}|`);
        return { transactions: linesOf(entries), cursor: next, more: bounded };
      }
    },
  };
}
