// SPDX-License-Identifier: AGPL-3.0-only
// Bank feed providers (ADR-0039 point 2): the adapters behind the finance module's bank-feed port. A connection and its
// sealed credential live in the kernel's channel layer (ADR-0025); a provider knows how to list the accounts a
// credential reaches and how to pull an account's transactions since a cursor. Read-only by design: the interface has
// no capability that moves money, and an adapter for a provider that also offers payments implements none of it.
// Each adapter declares the hosts its fetch is bound to; the offline sandbox reaches none.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { TINGEE_PRODUCTION_HOST, TINGEE_UAT_HOST, tingeeBankFeed } from './tingee.ts';
import { SEPAY_PRODUCTION_HOST, SEPAY_SANDBOX_HOST, sepayBankFeed } from './sepay.ts';
import { WISE_PRODUCTION_HOST, WISE_SANDBOX_HOST, wiseBankFeed } from './wise.ts';
import { STRIPE_HOST, stripeBankFeed } from './stripe.ts';
import { PLAID_PRODUCTION_HOST, PLAID_SANDBOX_HOST, plaidBankFeed } from './plaid.ts';
import { GOCARDLESS_HOST, gocardlessBankFeed } from './gocardless.ts';
import { calendarDay, firstDayAfterDay, firstDayOfDayToken, firstDayOfIsoInstant, firstDayOfVietnamStamp } from './cursor.ts';

export { TINGEE_HOSTS, TINGEE_PRODUCTION_HOST, TINGEE_UAT_HOST, TingeeError, parseTingeeSecret, signTingeeRequest, tingeeBankFeed, vietnamStamp, minifyJson, type TingeeErrorKind, type TingeeOptions } from './tingee.ts';
export { SEPAY_HOSTS, SEPAY_PRODUCTION_HOST, SEPAY_SANDBOX_HOST, SepayError, parseSepaySecret, sepayBankFeed, signSepayWebhook, type SepayErrorKind, type SepayOptions } from './sepay.ts';
export { WISE_HOSTS, WISE_PRODUCTION_HOST, WISE_SANDBOX_HOST, WiseError, parseWiseSecret, wiseBankFeed, type WiseOptions } from './wise.ts';
export { STRIPE_HOST, STRIPE_HOSTS, StripeError, fromStripeMinorUnits, parseStripeSecret, stripeBankFeed, type StripeOptions } from './stripe.ts';
export {
  PLAID_HOSTS,
  PLAID_PRODUCTION_HOST,
  PLAID_SANDBOX_HOST,
  PlaidError,
  createPlaidLinkToken,
  exchangePlaidPublicToken,
  parsePlaidSecret,
  plaidBankFeed,
  type PlaidExchangeInput,
  type PlaidExchangeResult,
  type PlaidLinkTokenInput,
  type PlaidLinkTokenResult,
  type PlaidOptions,
  type PlaidSecret,
} from './plaid.ts';
export {
  GOCARDLESS_HOST,
  GOCARDLESS_HOSTS,
  GocardlessError,
  createGocardlessRequisition,
  getGocardlessRequisition,
  gocardlessBankFeed,
  listGocardlessInstitutions,
  parseGocardlessSecret,
  type GocardlessInstitution,
  type GocardlessOptions,
  type GocardlessRequisitionResult,
  type GocardlessRequisitionStatus,
  type GocardlessSecret,
} from './gocardless.ts';
export { BankFeedError, type BankFeedErrorKind } from './error.ts';

export const BANK_FEED_PROVIDERS = ['bank_sandbox', 'bank_tingee', 'bank_sepay', 'bank_wise', 'bank_stripe', 'bank_plaid', 'bank_gocardless'] as const;
export type BankFeedProviderId = (typeof BANK_FEED_PROVIDERS)[number];

export function isBankFeedProvider(value: string): value is BankFeedProviderId {
  return (BANK_FEED_PROVIDERS as readonly string[]).includes(value);
}

// How each provider's cursor is read for the first day a next pull fetches whole (cursor.ts). The type asks every provider for its reader, so a new one cannot be left out.
const CURSOR_FLOORS: Readonly<Record<BankFeedProviderId, (cursor: string) => string | null>> = {
  bank_sandbox: firstDayAfterDay,
  bank_tingee: firstDayOfVietnamStamp,
  bank_sepay: firstDayOfVietnamStamp,
  bank_wise: firstDayOfIsoInstant,
  bank_stripe: firstDayOfDayToken,
  bank_plaid: () => null,
  bank_gocardless: calendarDay,
};

// The first day (YYYY-MM-DD) whose transactions a feed will all still fetch after this cursor (#4218), or null for a cursor its provider does not write or a provider that is not here. Pure.
export function firstDayStillFetched(provider: string, cursor: string): string | null {
  return isBankFeedProvider(provider) ? CURSOR_FLOORS[provider](cursor) : null;
}

// An account a credential reaches, as the provider names it.
export interface BankFeedAccount {
  externalAccountId: string;
  displayName: string;
  // How the books learn the account's number (the digits a statement file is matched on, #2183). Left out: the account's external id IS its number (the test feed, Tingee). A string: the provider names the account by an
  // opaque id of its own (SePay's), and this is the number it reports with the grouping separators (spaces, dots, dashes) removed ('' when it reports none), so the id's digits are never read as a number.
  accountNumber?: string;
  // ISO 4217 3-letter uppercase currency code of the account, when reported by the provider (#12927).
  currency?: string;
}

// One transaction as the bank reports it: a signed decimal amount (money in positive), the balance after it when the
// provider gives one, and the bank's own reference (the one statement files print), which is the line's key.
export interface BankFeedTransaction {
  date: string;
  description: string;
  amount: string;
  balance: string | null;
  reference: string;
  // ISO 4217 3-letter uppercase currency code of the transaction, when reported by the provider (#12927).
  currency?: string;
}

// A pull: the transactions after the cursor, oldest first, the cursor to pull from next time, and whether more are
// waiting beyond this page.
export interface BankFeedPull {
  transactions: BankFeedTransaction[];
  // Bank transaction references the provider reported as removed in this sync page (e.g. Plaid /transactions/sync `removed`, #13072).
  removedReferences?: readonly string[];
  cursor: string;
  more: boolean;
}

// A connected login: the account id the channel connection is keyed by, its name, and the secret the kernel seals.
// `secret` never leaves the server: the caller seals it with the credential broker and drops it.
export interface BankFeedLogin {
  provider: BankFeedProviderId;
  externalAccountId: string;
  displayName: string;
  secret: string;
}

// A signed notice a provider posts when something happened to its accounts (ADR-0039): the raw request, as the route
// received it (exact body bytes before any decoding).
export interface BankFeedWebhookRequest {
  headers: Readonly<Record<string, string | undefined>>;
  body: Uint8Array;
}

// Why a notice was refused: its signature or timestamp is wrong (signature), or it is not one the adapter reads
// (malformed). The route answers 401 and 400; nothing is stored.
export class BankFeedWebhookRejected extends Error {
  readonly reason: 'signature' | 'malformed';
  constructor(reason: 'signature' | 'malformed') {
    super(`bank feed webhook rejected: ${reason}`);
    this.name = 'BankFeedWebhookRejected';
    this.reason = reason;
  }
}

// A notice a provider signs with the customer's OWN secret (Tingee, ADR-0039 as amended by #4203): it names no org, so the API stores the raw notice under the hook key of one connection, and the worker verifies it
// with that connection's sealed secret. `timestamp` and `signature` are the provider's headers as sent, `body` the exact raw bytes.
export interface BankFeedHookNotice {
  timestamp: string;
  signature: string;
  body: Uint8Array;
}

// signature: the HMAC does not match (a bad key, a changed body); client: it matches but the body names another client than the connection's; malformed: the body is not one the adapter reads.
export type BankFeedHookVerdict = 'ok' | 'signature' | 'client' | 'malformed';

// The three values of a hook notice the API stores for the worker, read from the request headers as this provider names them (S0 of #5492): the id a waiting notice is deduplicated by, the provider's timestamp and its
// signature, each exactly as sent. A header the provider did not send is undefined; the route checks the length and characters of what comes back and refuses the notice (400) when one is missing.
export interface BankFeedHookHeaders {
  requestId: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

// What the route answers a notice it stored, or deliberately did not store (a repeat, a stopped hook, an address check): the status and the JSON body the provider's retry logic reads as success.
export interface BankFeedHookAck {
  status: 200 | 201;
  body: Readonly<Record<string, string | number | boolean>>;
}

export interface BankFeedProvider {
  readonly id: BankFeedProviderId;
  // The hosts this adapter's fetch is bound to.
  readonly hosts: readonly string[];
  // A cheap test of a credential at connect time (one read call), for an adapter whose account list takes more than one: it throws when the provider refuses the credential. Without it the caller lists the accounts.
  check?(secret: string): Promise<void>;
  accounts(secret: string): Promise<BankFeedAccount[]>;
  pull(secret: string, externalAccountId: string, cursor: string | null): Promise<BankFeedPull>;
  // Checks a notice's signature before anything else and returns the provider's ids of the accounts it names, never
  // more than WEBHOOK_MAX_ACCOUNTS. Throws BankFeedWebhookRejected. The notice is only a hint to pull: nothing in its
  // body is stored as a transaction. An adapter without one takes no notices.
  verifyWebhook?(request: BankFeedWebhookRequest, now: number): string[];
  // For an adapter whose notices are signed with each customer's own secret: whether the notice's timestamp is within the provider's window (the API refuses a stale one before it stores anything, with no secret), and the
  // worker's check of the signature (HMAC, constant-time) and of the client the body names against the connection's own, with the connection's opened secret. It throws when the stored credential cannot be read.
  hookTimestampFresh?(timestamp: string, now: number): boolean;
  verifyHook?(secret: string, notice: BankFeedHookNotice): BankFeedHookVerdict;
  // The provider's own shape of a hook notice (S0 of #5492); each is optional, and an adapter that declares none gets the shape Tingee's notices have (see apps/kernel/src/bank-feed-hook.ts). `headers` are the request's, names
  // lower-cased. `hookHeaders` names where the request id, timestamp and signature are; `hookIsValidation` says the request is the provider's check of the address, answered for a known key and stored for none; `hookAck`
  // is the answer its retry logic reads as success.
  hookHeaders?(headers: Readonly<Record<string, string | undefined>>): BankFeedHookHeaders;
  hookIsValidation?(headers: Readonly<Record<string, string | undefined>>): boolean;
  readonly hookAck?: BankFeedHookAck;
}

// A control character in an id (a NUL makes the database refuse the whole batch) is not one a provider sends.
const hasControlCharacter = (text: string): boolean => [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

// The most accounts one notice may name.
export const WEBHOOK_MAX_ACCOUNTS = 100;
// A notice older (or newer) than this is refused, so a captured one cannot be replayed later.
export const WEBHOOK_WINDOW_MS = 10 * 60_000;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

// fetch limited to the hosts an adapter declares (ADR-0039 point 2), over https, with a timeout; a redirect is not
// followed, so an allowed host cannot hand the request and its credential to another one. Every adapter that reaches
// a provider gets its fetch from here (bankFeedProviders), never the global one.
export function allowlistedFetch(hosts: readonly string[], fetchImpl: Fetch = fetch, timeoutMs = 15_000): Fetch {
  const allowed = new Set(hosts);
  return async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== 'https:' || !allowed.has(url.hostname)) throw new Error(`host not allowed for this bank feed: ${url.hostname}`);
    return fetchImpl(url.toString(), { ...init, redirect: 'manual', signal: init?.signal ?? AbortSignal.timeout(timeoutMs) });
  };
}

// The adapters this deployment offers, by provider id: the sandbox when it is on (BANK_FEED_SANDBOX). A real adapter
// is built here with allowlistedFetch(itsHosts, fetchImpl); none exists yet (Tingee is #2045).
export function bankFeedProviders(options: { sandbox: boolean; now?: () => Date; sandboxWebhookSecret?: string | undefined }): Readonly<Record<string, BankFeedProvider>> {
  return options.sandbox ? { bank_sandbox: sandboxBankFeed(options.now, options.sandboxWebhookSecret) } : {};
}

// The adapters of the real providers this deployment offers, by provider id (ADR-0039, #2045, S2 of #5492): Tingee when BANK_FEED_TINGEE is on, SePay when BANK_FEED_SEPAY is on. Each reaches only its own host,
// through allowlistedFetch; `uat` points Tingee at its UAT host and `sepaySandbox` points SePay at its sandbox host for the UAT run (and each leaves its production host out of the allowlist). The sandbox is not here: it reaches
// no host and stays in bankFeedProviders, so what a worker reaches is classified field by field (channels.bankFeeds reaches nothing, channels.bankFeedHosted a provider).
export function bankFeedHostedProviders(options: {
  tingee: boolean;
  uat?: boolean;
  sepay?: boolean;
  sepaySandbox?: boolean;
  wise?: boolean;
  wiseSandbox?: boolean;
  stripe?: boolean;
  plaid?: boolean;
  plaidSandbox?: boolean;
  plaidClientId?: string | undefined;
  plaidSecret?: string | undefined;
  gocardless?: boolean;
  gocardlessSecretId?: string | undefined;
  gocardlessSecretKey?: string | undefined;
  fetchImpl?: Fetch;
  now?: () => Date;
}): Readonly<Record<string, BankFeedProvider>> {
  const providers: Record<string, BankFeedProvider> = {};
  if (options.tingee) {
    const host = options.uat === true ? TINGEE_UAT_HOST : TINGEE_PRODUCTION_HOST;
    providers.bank_tingee = tingeeBankFeed({
      fetch: allowlistedFetch([host], options.fetchImpl ?? fetch),
      host,
      ...(options.now ? { now: options.now } : {}),
    });
  }
  if (options.sepay === true) {
    const host = options.sepaySandbox === true ? SEPAY_SANDBOX_HOST : SEPAY_PRODUCTION_HOST;
    providers.bank_sepay = sepayBankFeed({
      fetch: allowlistedFetch([host], options.fetchImpl ?? fetch),
      host,
      ...(options.now ? { now: options.now } : {}),
    });
  }
  if (options.wise === true) {
    const host = options.wiseSandbox === true ? WISE_SANDBOX_HOST : WISE_PRODUCTION_HOST;
    providers.bank_wise = wiseBankFeed({
      fetch: allowlistedFetch([host], options.fetchImpl ?? fetch),
      host,
      ...(options.now ? { now: options.now } : {}),
    });
  }
  if (options.stripe === true) {
    providers.bank_stripe = stripeBankFeed({
      fetch: allowlistedFetch([STRIPE_HOST], options.fetchImpl ?? fetch),
      ...(options.now ? { now: options.now } : {}),
    });
  }
  if (options.plaid === true) {
    const host = options.plaidSandbox === true ? PLAID_SANDBOX_HOST : PLAID_PRODUCTION_HOST;
    providers.bank_plaid = plaidBankFeed({
      fetch: allowlistedFetch([host], options.fetchImpl ?? fetch),
      host,
      ...(options.plaidClientId ? { clientId: options.plaidClientId } : {}),
      ...(options.plaidSecret ? { secret: options.plaidSecret } : {}),
    });
  }
  if (options.gocardless === true) {
    providers.bank_gocardless = gocardlessBankFeed({
      fetch: allowlistedFetch([GOCARDLESS_HOST], options.fetchImpl ?? fetch),
      ...(options.now ? { now: options.now } : {}),
      ...(options.gocardlessSecretId ? { secretId: options.gocardlessSecretId } : {}),
      ...(options.gocardlessSecretKey ? { secretKey: options.gocardlessSecretKey } : {}),
    });
  }
  return providers;
}

// The offline sandbox (ADR-0039): no network, so the connect, map and sync flow runs on a laptop and in tests. Its
// secret is random and sealed like any other, so the credential path is exercised end to end. It reaches two accounts
// and reports, for each day, the same transactions every time it is asked (references derived from the account and
// the day), so overlapping pulls and statement files exercise the dedupe. The cursor is the last day pulled.
const SANDBOX_ACCOUNTS: readonly BankFeedAccount[] = [
  { externalAccountId: 'SBX-001', displayName: 'Sandbox Bank 001', currency: 'VND' },
  { externalAccountId: 'SBX-002', displayName: 'Sandbox Bank 002', currency: 'VND' },
];
// Days a pull covers at most, and the days a first pull goes back.
const SANDBOX_PAGE_DAYS = 31;
const SANDBOX_FIRST_DAYS = 7;
const DAY_MS = 86_400_000;
const SECRET = /^sbx_[A-Za-z0-9_-]{43}$/;

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

// A day's transactions of one account: a transfer in and, every other day, a fee; amounts from a hash of the account
// and the day, whole VND.
function sandboxDay(account: string, day: string): BankFeedTransaction[] {
  const seed = createHash('sha256').update(`${account}|${day}`).digest();
  const compact = day.replaceAll('-', '');
  const lines: BankFeedTransaction[] = [
    { date: day, description: 'Khach hang chuyen khoan', amount: String(100_000 * (1 + (seed[0] as number))), balance: null, reference: `${account}-${compact}-1`, currency: 'VND' },
  ];
  if ((seed[1] as number) % 2 === 0) lines.push({ date: day, description: 'Phi dich vu', amount: '-11000', balance: null, reference: `${account}-${compact}-2`, currency: 'VND' });
  return lines;
}

// The sandbox's notice, in the shape a real provider's is (Tingee's, as its public documentation describes it): headers
// x-request-timestamp (milliseconds, 13 digits) and x-signature, the hex HMAC-SHA256 under the deployment's secret of
// `<timestamp>:<body>` with the timestamp as sent and the exact body bytes; the body is JSON {"accounts": ["SBX-001", ...]}.
export function signSandboxWebhook(secret: string, timestamp: number | string, body: Uint8Array | string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}:`, 'utf8');
  return (typeof body === 'string' ? mac.update(body, 'utf8') : mac.update(body)).digest('hex');
}

export function sandboxBankFeed(
  now: () => Date = () => new Date(),
  webhookSecret?: string,
): BankFeedProvider & { connect(displayName: string): BankFeedLogin } {
  const check = (secret: string) => {
    if (!SECRET.test(secret)) throw new Error('sandbox bank feed: invalid secret');
  };
  return {
    id: 'bank_sandbox',
    hosts: [],
    connect(displayName: string): BankFeedLogin {
      const secret = `sbx_${randomBytes(32).toString('base64url')}`;
      // The login is keyed by its secret's hash, so each connect is a login of its own.
      const login = createHash('sha256').update(secret).digest('hex').slice(0, 16);
      return { provider: 'bank_sandbox', externalAccountId: `sandbox-${login}`, displayName, secret };
    },
    ...(webhookSecret
      ? {
          verifyWebhook(request: BankFeedWebhookRequest, at: number): string[] {
            const timestamp = request.headers['x-request-timestamp'] ?? '';
            const given = request.headers['x-signature'] ?? '';
            if (!/^\d{13}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(given)) throw new BankFeedWebhookRejected('signature');
            const expected = Buffer.from(signSandboxWebhook(webhookSecret, timestamp, request.body), 'hex');
            if (!timingSafeEqual(expected, Buffer.from(given, 'hex'))) throw new BankFeedWebhookRejected('signature');
            if (Math.abs(at - Number(timestamp)) > WEBHOOK_WINDOW_MS) throw new BankFeedWebhookRejected('signature');
            let accounts: unknown;
            try {
              const text = new TextDecoder('utf-8', { fatal: true }).decode(request.body);
              accounts = (JSON.parse(text) as { accounts?: unknown }).accounts;
            } catch {
              throw new BankFeedWebhookRejected('malformed');
            }
            if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length > WEBHOOK_MAX_ACCOUNTS || !accounts.every((a) => typeof a === 'string' && a.length >= 1 && a.length <= 200 && !hasControlCharacter(a))) {
              throw new BankFeedWebhookRejected('malformed');
            }
            return [...new Set(accounts as string[])];
          },
        }
      : {}),
    async accounts(secret: string): Promise<BankFeedAccount[]> {
      check(secret);
      return [...SANDBOX_ACCOUNTS];
    },
    async pull(secret: string, externalAccountId: string, cursor: string | null): Promise<BankFeedPull> {
      check(secret);
      if (!SANDBOX_ACCOUNTS.some((a) => a.externalAccountId === externalAccountId)) throw new Error('sandbox bank feed: unknown account');
      if (cursor !== null && !/^\d{4}-\d{2}-\d{2}$/.test(cursor)) throw new Error('sandbox bank feed: invalid cursor');
      // Up to yesterday: today's transactions are not final.
      const last = dayMs(isoDay(now().getTime())) - DAY_MS;
      const first = cursor === null ? last - (SANDBOX_FIRST_DAYS - 1) * DAY_MS : dayMs(cursor) + DAY_MS;
      const end = Math.min(last, first + (SANDBOX_PAGE_DAYS - 1) * DAY_MS);
      const transactions: BankFeedTransaction[] = [];
      for (let ms = first; ms <= end; ms += DAY_MS) transactions.push(...sandboxDay(externalAccountId, isoDay(ms)));
      return { transactions, cursor: end >= first ? isoDay(end) : (cursor ?? isoDay(last)), more: end < last };
    },
  };
}
