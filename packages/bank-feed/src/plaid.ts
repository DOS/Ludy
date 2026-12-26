// SPDX-License-Identifier: AGPL-3.0-only
// The Plaid read-only bank feed adapter (ADR-0039, Wave 26-2 #12947), built from Plaid's public Transactions API
// documentation (https://plaid.com/docs/api/products/transactions/, /link/token/create, /item/public_token/exchange,
// /accounts/get, /transactions/sync). Strictly read-only: only requests the `transactions` product and never calls
// payment initiation, transfer, or auth write endpoints. Every call goes through the host-bound allowlisted fetch.
// Amounts are parsed from exact JSON source text via reviver (never IEEE-754 floats) and converted to Ludy's sign
// convention (money in positive; Plaid reports outflow positive and inflow negative, so the sign is negated).
import { Decimal } from '@ludy/l10n-vn';
import { cleanText, isPrintableAscii, isRecord } from './answer.ts';
import { postJson } from './open-banking-post.ts';
import { calendarDay } from './cursor.ts';
import { BankFeedError, type BankFeedErrorKind } from './error.ts';
import type { BankFeedAccount, BankFeedProvider, BankFeedPull, BankFeedTransaction, Fetch } from './index.ts';

export const PLAID_PRODUCTION_HOST = 'production.plaid.com';
// The sandbox host, for local/UAT runs only; never part of the production allowlist.
export const PLAID_SANDBOX_HOST = 'sandbox.plaid.com';
export const PLAID_HOSTS: readonly string[] = [PLAID_PRODUCTION_HOST];

const MAX_ANSWER_BYTES = 10_000_000;
const SYNC_PAGE_COUNT = 500;
const MAX_CURSOR_LEN = 500;
const MAX_REMOVED_REFS = 5000;
const TEXT_KEYS: ReadonlySet<string> = new Set(['amount']);
const ALLOWED_COUNTRY_CODES = new Set(['US', 'CA', 'GB', 'IE', 'FR', 'ES', 'NL', 'DE', 'IT', 'PL', 'DK', 'NO', 'SE', 'EE', 'LT', 'LV', 'PT', 'BE']);
const CREDENTIAL_ERROR_CODES = new Set(['ITEM_LOGIN_REQUIRED', 'INVALID_ACCESS_TOKEN', 'INVALID_API_KEYS', 'INVALID_CLIENT_ID', 'INVALID_SECRET', 'ACCESS_NOT_GRANTED']);

export class PlaidError extends BankFeedError {
  constructor(kind: BankFeedErrorKind, message: string, itemIndex: number | null = null) {
    super(kind, message, itemIndex);
    this.name = 'PlaidError';
  }
}

export interface PlaidOptions {
  // Bound to the host by the caller (allowlistedFetch); the adapter uses no other.
  fetch: Fetch;
  host?: typeof PLAID_PRODUCTION_HOST | typeof PLAID_SANDBOX_HOST;
  // Optional deployment-level BYO credentials used when an org's sealed secret stores only its accessToken.
  clientId?: string | undefined;
  secret?: string | undefined;
}

export interface PlaidSecret {
  accessToken: string;
  clientId?: string | undefined;
  secret?: string | undefined;
}

export interface PlaidLinkTokenInput {
  clientId: string;
  secret: string;
  clientUserId: string;
  clientName: string;
  countryCodes: readonly string[];
  language?: string | undefined;
  redirectUri?: string | undefined;
}

export interface PlaidLinkTokenResult {
  linkToken: string;
  expiration: string;
}

export interface PlaidExchangeInput {
  clientId: string;
  secret: string;
  publicToken: string;
}

export interface PlaidExchangeResult {
  accessToken: string;
  itemId: string;
}

const fail = (kind: BankFeedErrorKind, message: string) => new PlaidError(kind, message);

// The sealed secret of a Plaid connection: {"accessToken": "...", "clientId"?: "...", "secret"?: "..."}.
// Malformed secrets are refused without echoing any token or key.
export function parsePlaidSecret(secret: string): PlaidSecret {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    throw fail('config', 'plaid: the stored credential is not readable');
  }
  if (!isRecord(value) || !isPrintableAscii(value.accessToken)) {
    throw fail('config', 'plaid: the stored credential is not readable');
  }
  const hasClientId = value.clientId !== undefined;
  const hasSecret = value.secret !== undefined;
  if (hasClientId !== hasSecret) {
    throw fail('config', 'plaid: the stored credential is incomplete');
  }
  if (hasClientId && (!isPrintableAscii(value.clientId) || !isPrintableAscii(value.secret))) {
    throw fail('config', 'plaid: the stored credential is not readable');
  }
  return {
    accessToken: value.accessToken,
    ...(hasClientId ? { clientId: value.clientId as string, secret: value.secret as string } : {}),
  };
}

function assertPlaidHost(host: string): typeof PLAID_PRODUCTION_HOST | typeof PLAID_SANDBOX_HOST {
  if (host !== PLAID_PRODUCTION_HOST && host !== PLAID_SANDBOX_HOST) {
    throw fail('config', "plaid: that host is not Plaid's");
  }
  return host;
}

async function plaidPost(
  fetchImpl: Fetch,
  host: typeof PLAID_PRODUCTION_HOST | typeof PLAID_SANDBOX_HOST,
  path: string,
  body: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const answer = await postJson({
    name: 'plaid',
    fetch: fetchImpl,
    url: `https://${host}${path}`,
    headers: {},
    body,
    maxBytes: MAX_ANSWER_BYTES,
    textKeys: TEXT_KEYS,
    fail,
    classifyErrorBody: (errorBody) => {
      if (!isRecord(errorBody)) return null;
      const code = typeof errorBody.error_code === 'string' ? errorBody.error_code : '';
      if (CREDENTIAL_ERROR_CODES.has(code)) return { kind: 'credentials', message: `plaid refused the credential (${code})` };
      if (code === 'RATE_LIMIT_EXCEEDED') return { kind: 'rate_limited', message: 'plaid: too many requests' };
      return null;
    },
  });
  if (answer === null) throw fail('upstream', 'plaid: the answer is too large');
  if (!isRecord(answer.value)) throw fail('upstream', 'plaid: the answer has an unexpected shape');
  return answer.value;
}

// Create a strictly read-only Plaid Link token (`products: ['transactions']` only; never payment_initiation or transfer).
export async function createPlaidLinkToken(
  fetchImpl: Fetch,
  host: typeof PLAID_PRODUCTION_HOST | typeof PLAID_SANDBOX_HOST,
  input: PlaidLinkTokenInput,
): Promise<PlaidLinkTokenResult> {
  const validHost = assertPlaidHost(host);
  if (!isPrintableAscii(input.clientId) || !isPrintableAscii(input.secret)) {
    throw fail('config', 'plaid: missing or unreadable API credentials');
  }
  const countries = [...new Set(input.countryCodes.map((c) => c.toUpperCase()).filter((c) => ALLOWED_COUNTRY_CODES.has(c)))];
  if (countries.length === 0) throw fail('config', 'plaid: at least one supported country code is required');
  const payload: Record<string, unknown> = {
    client_id: input.clientId,
    secret: input.secret,
    client_name: cleanText(input.clientName).slice(0, 30) || 'Ludy',
    language: input.language && /^[a-z]{2}$/.test(input.language) ? input.language : 'en',
    country_codes: countries,
    user: { client_user_id: cleanText(input.clientUserId).slice(0, 128) || 'ludy-org' },
    // Strictly read-only transactions feed: zero payment initiation, zero transfer scopes.
    products: ['transactions'],
    ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}),
  };
  const answer = await plaidPost(fetchImpl, validHost, '/link/token/create', payload);
  if (!isPrintableAscii(answer.link_token, 500) || typeof answer.expiration !== 'string') {
    throw fail('upstream', 'plaid: link token response has an unexpected shape');
  }
  return { linkToken: answer.link_token, expiration: answer.expiration };
}

// Exchange a one-time Plaid public_token from Link for a permanent read-only access_token.
export async function exchangePlaidPublicToken(
  fetchImpl: Fetch,
  host: typeof PLAID_PRODUCTION_HOST | typeof PLAID_SANDBOX_HOST,
  input: PlaidExchangeInput,
): Promise<PlaidExchangeResult> {
  const validHost = assertPlaidHost(host);
  if (!isPrintableAscii(input.clientId) || !isPrintableAscii(input.secret) || !isPrintableAscii(input.publicToken, 500)) {
    throw fail('config', 'plaid: missing or unreadable exchange parameters');
  }
  const answer = await plaidPost(fetchImpl, validHost, '/item/public_token/exchange', {
    client_id: input.clientId,
    secret: input.secret,
    public_token: input.publicToken,
  });
  if (!isPrintableAscii(answer.access_token) || !isPrintableAscii(answer.item_id, 200)) {
    throw fail('upstream', 'plaid: token exchange response has an unexpected shape');
  }
  return { accessToken: answer.access_token, itemId: answer.item_id };
}

const isSafeCursor = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= MAX_CURSOR_LEN && /^[\x21-\x7e]+$/.test(value);

function toLine(item: unknown, index: number, externalAccountId: string): BankFeedTransaction | null {
  const bad = (what: string): never => {
    throw new PlaidError('bad_page', `plaid: transaction ${index} of the sync page has ${what}`, index);
  };
  if (!isRecord(item)) return bad('an unreadable shape');
  if (typeof item.account_id !== 'string' || item.account_id !== externalAccountId) return null;
  if (item.pending === true) return null;
  const rawDate = typeof item.date === 'string' ? item.date : '';
  const date = calendarDay(rawDate);
  if (date === null) return bad('an unreadable date');
  if (typeof item.amount !== 'string' || !/^-?\d{1,16}(\.\d{1,10})?$/.test(item.amount)) return bad('an unreadable amount');
  const rawAmount = new Decimal(item.amount);
  if (rawAmount.decimalPlaces() > 2) return bad('an amount with more than 2 decimals');
  if (rawAmount.isZero()) return null;
  // Plaid reports money out as positive and money in as negative; Ludy uses money in as positive.
  const signed = rawAmount.neg();
  const reference = cleanText(item.transaction_id);
  if (reference === '' || reference.length > 100) return bad('no usable reference');
  const merchant = cleanText(item.merchant_name);
  const name = cleanText(item.name);
  const description = (merchant && name && merchant !== name ? `${merchant} - ${name}` : merchant || name || 'Plaid transaction').slice(0, 1000);
  const currency = typeof item.iso_currency_code === 'string' && /^[A-Z]{3}$/.test(item.iso_currency_code) ? item.iso_currency_code : undefined;
  return { date, description, amount: signed.toFixed(), balance: null, reference, ...(currency ? { currency } : {}) };
}

export function plaidBankFeed(options: PlaidOptions): BankFeedProvider & {
  createLinkToken(input: Omit<PlaidLinkTokenInput, 'clientId' | 'secret'> & { clientId?: string | undefined; secret?: string | undefined }): Promise<PlaidLinkTokenResult>;
  exchangePublicToken(input: Omit<PlaidExchangeInput, 'clientId' | 'secret'> & { clientId?: string | undefined; secret?: string | undefined }): Promise<PlaidExchangeResult>;
} {
  const host = assertPlaidHost(options.host ?? PLAID_PRODUCTION_HOST);

  const resolveAppCreds = (override?: { clientId?: string | undefined; secret?: string | undefined }): { clientId: string; secret: string } => {
    const clientId = override?.clientId ?? options.clientId;
    const secret = override?.secret ?? options.secret;
    if (!isPrintableAscii(clientId) || !isPrintableAscii(secret)) {
      throw fail('config', 'plaid: API credentials are not configured');
    }
    return { clientId, secret };
  };

  return {
    id: 'bank_plaid',
    hosts: [host],

    createLinkToken(input) {
      const creds = resolveAppCreds(input);
      return createPlaidLinkToken(options.fetch, host, { ...input, ...creds });
    },

    exchangePublicToken(input) {
      const creds = resolveAppCreds(input);
      return exchangePlaidPublicToken(options.fetch, host, { ...input, ...creds });
    },

    async check(secret: string): Promise<void> {
      const parsed = parsePlaidSecret(secret);
      const creds = resolveAppCreds(parsed);
      const answer = await plaidPost(options.fetch, host, '/accounts/get', {
        client_id: creds.clientId,
        secret: creds.secret,
        access_token: parsed.accessToken,
      });
      if (!Array.isArray(answer.accounts)) throw fail('upstream', 'plaid: accounts answer has an unexpected shape');
    },

    async accounts(secret: string): Promise<BankFeedAccount[]> {
      const parsed = parsePlaidSecret(secret);
      const creds = resolveAppCreds(parsed);
      const answer = await plaidPost(options.fetch, host, '/accounts/get', {
        client_id: creds.clientId,
        secret: creds.secret,
        access_token: parsed.accessToken,
      });
      if (!Array.isArray(answer.accounts)) throw fail('upstream', 'plaid: accounts answer has an unexpected shape');
      const found = new Map<string, BankFeedAccount>();
      for (const item of answer.accounts) {
        if (!isRecord(item) || !isPrintableAscii(item.account_id, 200)) continue;
        if (found.has(item.account_id)) continue;
        const name = cleanText(item.official_name) || cleanText(item.name) || 'Plaid account';
        const mask = cleanText(item.mask);
        const balances = isRecord(item.balances) ? item.balances : {};
        const currency = typeof balances.iso_currency_code === 'string' && /^[A-Z]{3}$/.test(balances.iso_currency_code) ? balances.iso_currency_code : '';
        const label = [name, mask ? `(••••${mask})` : '', currency].filter(Boolean).join(' ').slice(0, 200);
        // Plaid account_id is opaque: '' tells finance never to read digits from it.
        found.set(item.account_id, { externalAccountId: item.account_id, displayName: label, accountNumber: '', ...(currency ? { currency } : {}) });
      }
      return [...found.values()];
    },

    async pull(secret: string, externalAccountId: string, cursor: string | null): Promise<BankFeedPull> {
      const parsed = parsePlaidSecret(secret);
      const creds = resolveAppCreds(parsed);
      if (!isPrintableAscii(externalAccountId, 200)) throw fail('config', 'plaid: unknown account');
      if (cursor !== null && !isSafeCursor(cursor)) throw fail('config', 'plaid: unreadable cursor');
      const answer = await plaidPost(options.fetch, host, '/transactions/sync', {
        client_id: creds.clientId,
        secret: creds.secret,
        access_token: parsed.accessToken,
        ...(cursor === null ? {} : { cursor }),
        count: SYNC_PAGE_COUNT,
        options: { account_id: externalAccountId },
      });
      if (!Array.isArray(answer.added) || typeof answer.has_more !== 'boolean') {
        throw fail('upstream', 'plaid: sync answer has an unexpected shape');
      }
      const nextCursor = typeof answer.next_cursor === 'string' && answer.next_cursor !== '' ? answer.next_cursor : cursor;
      if (!isSafeCursor(nextCursor)) {
        throw fail('upstream', 'plaid: sync answer carried no usable cursor');
      }
      const modified = Array.isArray(answer.modified) ? answer.modified : [];
      const combined = [...answer.added, ...modified];
      const transactions: BankFeedTransaction[] = [];
      for (let i = 0; i < combined.length; i++) {
        const line = toLine(combined[i], i, externalAccountId);
        if (line !== null) transactions.push(line);
      }
      transactions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.reference.localeCompare(b.reference)));
      const removedRaw = Array.isArray(answer.removed) ? answer.removed : [];
      const removedSet = new Set<string>();
      for (const item of removedRaw) {
        if (!isRecord(item)) continue;
        if (typeof item.account_id === 'string' && item.account_id !== externalAccountId) continue;
        const ref = cleanText(item.transaction_id);
        if (ref === '' || ref.length > 100) continue;
        removedSet.add(ref);
        if (removedSet.size >= MAX_REMOVED_REFS) break;
      }
      const removedReferences = removedSet.size > 0 ? [...removedSet].sort() : undefined;
      return {
        transactions,
        ...(removedReferences ? { removedReferences } : {}),
        cursor: nextCursor,
        more: answer.has_more,
      };
    },
  };
}
