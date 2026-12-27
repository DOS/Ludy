// SPDX-License-Identifier: AGPL-3.0-only
// The Wise bank feed adapter (ADR-0039, #12909), built from Wise's public documentation (https://docs.wise.com/api-reference: profile list, balance list, balance statement; read 2026-12-25) and nothing else.
// The credential is an API token the owner makes in their own Wise account, sealed by the kernel and opened by the worker only. It reads three endpoints: the profiles a token reaches, a profile's balances, and one
// balance's statement in a window. It calls nothing else, and only with GET: the interface has no capability that moves money, and this file names no path of Wise's transfers, quotes or recipients.
// Every call goes through the fetch it is given, which the caller binds to one host below (allowlistedFetch).
// A Wise balance holds one currency, so each balance is one account. Its line is Wise's COMPACT statement line: one per transaction.
// Statements are behind strong customer authentication for profiles outside US, AU, NZ, SG, CA and MY, and a personal token of an EU or UK profile may not read them at all: Wise answers 403, reported as `upstream` on that account alone.
// To confirm in a sandbox run, as the pages leave it open: whether a compact line's amount includes `totalFees` (the ledger's running-balance check shows it if not), the order of the lines, and whether the end of the
// interval is inclusive (windows share their boundary instant, so either reading loses nothing).
import { Decimal } from '@ludy/l10n-vn';
import { cleanText, getJson, isRecord, readApiToken, type GetOptions } from './answer.ts';
import { calendarDay, parseIsoInstant } from './cursor.ts';
import { BankFeedError, type BankFeedErrorKind } from './error.ts';
import type { BankFeedAccount, BankFeedProvider, BankFeedPull, BankFeedTransaction, Fetch } from './index.ts';

export const WISE_PRODUCTION_HOST = 'api.wise.com';
// The sandbox host, for a UAT run only; never part of the production allowlist. Wise shut the earlier one (api.sandbox.transferwise.tech) down on 2026-06-30: it answers 410.
export const WISE_SANDBOX_HOST = 'api.wise-sandbox.com';
export const WISE_HOSTS: readonly string[] = [WISE_PRODUCTION_HOST];

// The version of the API the pages above describe, which is part of each path.
const API_VERSION = '2026Q4';
// The first pull goes back this far; a pull that reaches the present is read again from OVERLAP_DAYS back next time, so a line posted late is caught (its reference keys it).
const FIRST_PULL_DAYS = 31;
const OVERLAP_DAYS = 2;
// The most days one call asks for (Wise allows 469). A window with more lines than one stored page takes, or a larger answer than the limit, is halved, down to a day.
const MAX_WINDOW_DAYS = FIRST_PULL_DAYS + 1;
const MAX_LINES_PER_PULL = 5000;
const MAX_ANSWER_BYTES = 20_000_000;
// Profiles read at most: each costs a call.
const MAX_PROFILES = 20;
const DAY_MS = 86_400_000;
const TEXT_KEYS: ReadonlySet<string> = new Set(['id', 'value']);

export class WiseError extends BankFeedError {
  constructor(kind: BankFeedErrorKind, message: string, itemIndex: number | null = null) {
    super(kind, message, itemIndex);
    this.name = 'WiseError';
  }
}

export interface WiseOptions {
  // Bound to the host by the caller (allowlistedFetch); the adapter uses no other.
  fetch: Fetch;
  now?: () => Date;
  // The production host by default; WISE_SANDBOX_HOST for a UAT run.
  host?: typeof WISE_PRODUCTION_HOST | typeof WISE_SANDBOX_HOST;
}

const fail = (kind: BankFeedErrorKind, message: string) => new WiseError(kind, message);

// The sealed secret of a connection: {"apiToken": "..."}. A malformed one is refused without echoing it.
export function parseWiseSecret(secret: string): { apiToken: string } {
  const apiToken = readApiToken(secret);
  if (apiToken === null) throw fail('config', 'wise: the stored credential is not readable');
  return { apiToken };
}

// The adapter's own id of a balance: Wise's profile id, balance id and currency (the statement call needs all three).
const ACCOUNT_ID = /^(\d{1,20}):(\d{1,20}):([A-Z]{3})$/;

// The amount of a {value, currency} pair in the balance's currency, exact; null when it is not one, or has more decimals or digits than the ledger's money takes.
function money(value: unknown, currency: string): InstanceType<typeof Decimal> | null {
  if (!isRecord(value) || value.currency !== currency || typeof value.value !== 'string' || !/^-?\d{1,16}(\.\d{1,10})?$/.test(value.value)) return null;
  const amount = new Decimal(value.value);
  return amount.decimalPlaces() > 2 ? null : amount;
}

// One statement line; a message names what is wrong with it, never its content. Null for a zero amount (nothing to book).
function toLine(item: unknown, index: number, currency: string): { at: number; line: BankFeedTransaction } | null {
  const bad = (what: string): never => {
    throw new WiseError('bad_page', `wise: transaction ${index} of the statement has ${what}`, index);
  };
  if (!isRecord(item)) return bad('an unreadable shape');
  const amount = money(item.amount, currency);
  if (amount === null) return bad('an unreadable amount');
  if (amount.isZero()) return null;
  // Wise signs the amount and names the direction: the two must agree, or money in could be read as money out.
  if (item.type !== (amount.isNegative() ? 'DEBIT' : 'CREDIT')) return bad('a direction that does not match its amount');
  const when = typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(item.date) ? item.date : '';
  const at = Date.parse(when);
  if (Number.isNaN(at) || calendarDay(when.slice(0, 10)) === null) return bad('an unreadable date');
  const reference = cleanText(item.referenceNumber);
  if (reference === '' || reference.length > 100) return bad('no usable reference');
  let balance: string | null = null;
  if (item.runningBalance !== undefined && item.runningBalance !== null) {
    const running = money(item.runningBalance, currency);
    if (running === null) return bad('an unreadable balance');
    balance = running.toFixed();
  }
  const details = isRecord(item.details) ? item.details : {};
  const note = cleanText(details.paymentReference);
  const description = [cleanText(details.description), note].filter((part) => part !== '').join(' - ');
  return { at, line: { date: new Date(at).toISOString().slice(0, 10), description: description.slice(0, 1000), amount: amount.toFixed(), balance, reference, currency } };
}

export function wiseBankFeed(options: WiseOptions): BankFeedProvider {
  const now = options.now ?? (() => new Date());
  const host = options.host ?? WISE_PRODUCTION_HOST;
  if (host !== WISE_PRODUCTION_HOST && host !== WISE_SANDBOX_HOST) throw fail('config', "wise: that host is not Wise's");

  const call = (apiToken: string, path: string, query: Record<string, string> = {}, refuse: GetOptions['fail'] = fail) => {
    const search = new URLSearchParams(query).toString();
    return getJson({
      name: 'wise',
      fetch: options.fetch,
      url: `https://${host}/${API_VERSION}${path}${search === '' ? '' : `?${search}`}`,
      headers: { authorization: `Bearer ${apiToken}` },
      maxBytes: MAX_ANSWER_BYTES,
      textKeys: TEXT_KEYS,
      fail: refuse,
    });
  };
  const list = async (apiToken: string, path: string, query?: Record<string, string>): Promise<unknown[]> => {
    const answer = await call(apiToken, path, query);
    if (answer === null || !Array.isArray(answer.value)) throw fail('upstream', 'wise: the answer has an unexpected shape');
    return answer.value;
  };

  return {
    id: 'bank_wise',
    hosts: [host],

    // Verifies the token is accepted and probes one short statement window on the first active balance, so tokens whose
    // statements are closed by strong customer authentication (EU/UK personal tokens) fail fast at connect time (#12927).
    async check(secret: string): Promise<void> {
      const { apiToken } = parseWiseSecret(secret);
      const profiles = (await list(apiToken, '/profiles')).filter(
        (p): p is Record<string, unknown> => isRecord(p) && typeof p.id === 'string' && /^\d{1,20}$/.test(p.id) && p.currentState !== 'DEACTIVATED',
      );
      for (const profile of profiles.slice(0, MAX_PROFILES)) {
        for (const balance of await list(apiToken, `/profiles/${profile.id as string}/balances`, { types: 'STANDARD' })) {
          if (!isRecord(balance) || typeof balance.id !== 'string' || typeof balance.currency !== 'string') continue;
          const externalAccountId = `${profile.id as string}:${balance.id}:${balance.currency}`;
          if (!ACCOUNT_ID.test(externalAccountId)) continue;
          const present = now().getTime();
          const answer = await call(apiToken, `/profiles/${profile.id as string}/balance-statements/${balance.id}/statement.json`, {
            currency: balance.currency,
            intervalStart: new Date(present - DAY_MS).toISOString(),
            intervalEnd: new Date(present).toISOString(),
            type: 'COMPACT',
          });
          if (answer !== null && (!isRecord(answer.value) || !Array.isArray(answer.value.transactions))) {
            throw fail('upstream', 'wise: the answer has an unexpected shape');
          }
          return;
        }
      }
    },

    async accounts(secret: string): Promise<BankFeedAccount[]> {
      const { apiToken } = parseWiseSecret(secret);
      const found = new Map<string, BankFeedAccount>();
      const profiles = (await list(apiToken, '/profiles')).filter(
        (p): p is Record<string, unknown> => isRecord(p) && typeof p.id === 'string' && /^\d{1,20}$/.test(p.id) && p.currentState !== 'DEACTIVATED',
      );
      for (const profile of profiles.slice(0, MAX_PROFILES)) {
        const holder = cleanText(profile.businessName) || cleanText(profile.fullName);
        for (const balance of await list(apiToken, `/profiles/${profile.id as string}/balances`, { types: 'STANDARD' })) {
          if (!isRecord(balance) || typeof balance.id !== 'string' || typeof balance.currency !== 'string') continue;
          const externalAccountId = `${profile.id as string}:${balance.id}:${balance.currency}`;
          if (!ACCOUNT_ID.test(externalAccountId) || found.has(externalAccountId)) continue;
          // The ids are Wise's own, never an account number: '' says so, and the books never read digits out of them.
          found.set(externalAccountId, {
            externalAccountId,
            displayName: [`Wise ${balance.currency}`, holder].filter((part) => part !== '').join(' - ').slice(0, 200),
            accountNumber: '',
            currency: balance.currency,
          });
        }
      }
      return [...found.values()];
    },

    async pull(secret: string, externalAccountId: string, cursor: string | null): Promise<BankFeedPull> {
      const { apiToken } = parseWiseSecret(secret);
      const account = ACCOUNT_ID.exec(externalAccountId);
      if (!account) throw fail('config', 'wise: unknown account');
      const [, profileId, balanceId, currency] = account as unknown as [string, string, string, string];
      const present = now().getTime();
      // A first pull starts at the beginning (UTC) of the day FIRST_PULL_DAYS ago.
      const from = cursor === null ? Math.floor(present / DAY_MS) * DAY_MS - FIRST_PULL_DAYS * DAY_MS : parseIsoInstant(cursor);
      if (from === null) throw fail('config', 'wise: unreadable cursor');
      // A cursor at or after this clock (it was set back): nothing to ask for yet.
      if (from >= present) return { transactions: [], cursor: new Date(from).toISOString(), more: false };
      for (let days = MAX_WINDOW_DAYS; ; days = Math.max(1, Math.floor(days / 2))) {
        // No window ends within the overlap when it can help it, so the cursor stays OVERLAP_DAYS back: a first try goes on to the present, a halved one stops where the overlap starts.
        const reach = from + days * DAY_MS;
        const settled = present - OVERLAP_DAYS * DAY_MS;
        const end = reach <= settled ? reach : days === MAX_WINDOW_DAYS ? present : from < settled ? settled : Math.min(reach, present);
        const answer = await call(
          apiToken,
          `/profiles/${profileId}/balance-statements/${balanceId}/statement.json`,
          { currency, intervalStart: new Date(from).toISOString(), intervalEnd: new Date(end).toISOString(), type: 'COMPACT' },
          // One profile's statements may be closed to a token that reads another's: a 403 here is this account's, not the whole connection's.
          (kind, message, status) => fail(status === 403 ? 'upstream' : kind, message),
        );
        if (answer !== null && (!isRecord(answer.value) || !Array.isArray(answer.value.transactions))) throw fail('upstream', 'wise: the answer has an unexpected shape');
        const items = answer === null ? null : ((answer.value as Record<string, unknown>).transactions as unknown[]);
        if (items === null || items.length > MAX_LINES_PER_PULL) {
          if (days <= 1) throw fail('too_many_lines', 'wise: a single day has more transactions than one pull may carry');
          continue;
        }
        const read = items.map((item, i) => toLine(item, i, currency)).filter((line) => line !== null);
        // Oldest first. Lines of one instant keep the order of the list, turned around when the list came newest first, so the running balance reads on.
        const first = read[0];
        const last = read.at(-1);
        if (first && last && first.at > last.at) read.reverse();
        read.sort((a, b) => a.at - b.at);
        const more = end < present;
        // A window that reaches the present leaves the cursor OVERLAP_DAYS back, never behind where it started.
        const next = more ? end : Math.max(from, settled);
        return { transactions: read.map((r) => r.line), cursor: new Date(next).toISOString(), more };
      }
    },
  };
}
