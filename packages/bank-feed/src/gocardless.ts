// SPDX-License-Identifier: AGPL-3.0-only
// The GoCardless Bank Account Data (UK/EU PSD2 AIS) read-only bank feed adapter (ADR-0039, Wave 26-2 #12947),
// built from GoCardless Bank Account Data's public Open Banking API documentation
// (https://developer.gocardless.com/bank-account-data/overview). Strictly read-only: only calls token exchange,
// institution listing, read-only requisition creation/inspection, account details, and booked transactions.
// Zero payment initiation or transfer endpoints exist here. Every call goes through allowlistedFetch bound to
// bankaccountdata.gocardless.com.
import { Decimal } from '@ludy/l10n-vn';
import { cleanText, getJson, isPrintableAscii, isRecord } from './answer.ts';
import { postJson } from './open-banking-post.ts';
import { calendarDay } from './cursor.ts';
import { BankFeedError, type BankFeedErrorKind } from './error.ts';
import type { BankFeedAccount, BankFeedProvider, BankFeedPull, BankFeedTransaction, Fetch } from './index.ts';

export const GOCARDLESS_HOST = 'bankaccountdata.gocardless.com';
export const GOCARDLESS_HOSTS: readonly string[] = [GOCARDLESS_HOST];

const FIRST_PULL_DAYS = 31;
const OVERLAP_DAYS = 2;
const MAX_WINDOW_DAYS = FIRST_PULL_DAYS + 1;
const MAX_LINES_PER_PULL = 5000;
const MAX_ANSWER_BYTES = 10_000_000;
const MAX_ACCOUNTS = 50;
const DAY_MS = 86_400_000;
const TEXT_KEYS: ReadonlySet<string> = new Set(['amount']);
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class GocardlessError extends BankFeedError {
  constructor(kind: BankFeedErrorKind, message: string, itemIndex: number | null = null) {
    super(kind, message, itemIndex);
    this.name = 'GocardlessError';
  }
}

export interface GocardlessOptions {
  // Bound to GOCARDLESS_HOSTS by the caller (allowlistedFetch); the adapter uses no other.
  fetch: Fetch;
  now?: () => Date;
  // Optional deployment-level BYO credentials used when an org's sealed secret stores only its requisitionId.
  secretId?: string | undefined;
  secretKey?: string | undefined;
}

export interface GocardlessSecret {
  requisitionId: string;
  secretId?: string | undefined;
  secretKey?: string | undefined;
}

export interface GocardlessInstitution {
  id: string;
  name: string;
  bic: string;
}

export interface GocardlessRequisitionResult {
  requisitionId: string;
  link: string;
}

export interface GocardlessRequisitionStatus {
  requisitionId: string;
  status: string;
  reference: string;
  accounts: string[];
}

const fail = (kind: BankFeedErrorKind, message: string) => new GocardlessError(kind, message);
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// The sealed secret of a GoCardless connection: {"requisitionId": "...", "secretId"?: "...", "secretKey"?: "..."}.
// Malformed secrets are refused without echoing any key.
export function parseGocardlessSecret(secret: string): GocardlessSecret {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    throw fail('config', 'gocardless: the stored credential is not readable');
  }
  if (!isRecord(value) || typeof value.requisitionId !== 'string' || !ID_RE.test(value.requisitionId)) {
    throw fail('config', 'gocardless: the stored credential is not readable');
  }
  const hasId = value.secretId !== undefined;
  const hasKey = value.secretKey !== undefined;
  if (hasId !== hasKey) {
    throw fail('config', 'gocardless: the stored credential is incomplete');
  }
  if (hasId && (!isPrintableAscii(value.secretId) || !isPrintableAscii(value.secretKey))) {
    throw fail('config', 'gocardless: the stored credential is not readable');
  }
  return {
    requisitionId: value.requisitionId,
    ...(hasId ? { secretId: value.secretId as string, secretKey: value.secretKey as string } : {}),
  };
}

async function obtainAccessToken(fetchImpl: Fetch, creds: { secretId: string; secretKey: string }): Promise<string> {
  if (!isPrintableAscii(creds.secretId) || !isPrintableAscii(creds.secretKey)) {
    throw fail('config', 'gocardless: API credentials are not configured');
  }
  const answer = await postJson({
    name: 'gocardless',
    fetch: fetchImpl,
    url: `https://${GOCARDLESS_HOST}/api/v2/token/new/`,
    headers: {},
    body: { secret_id: creds.secretId, secret_key: creds.secretKey },
    maxBytes: 256_000,
    textKeys: new Set(),
    fail,
  });
  if (answer === null || !isRecord(answer.value) || !isPrintableAscii(answer.value.access, 4000)) {
    throw fail('upstream', 'gocardless: token answer has an unexpected shape');
  }
  return answer.value.access;
}

export async function listGocardlessInstitutions(
  fetchImpl: Fetch,
  creds: { secretId: string; secretKey: string },
  country: string,
): Promise<GocardlessInstitution[]> {
  const code = country.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw fail('config', 'gocardless: invalid ISO country code');
  const accessToken = await obtainAccessToken(fetchImpl, creds);
  const answer = await getJson({
    name: 'gocardless',
    fetch: fetchImpl,
    url: `https://${GOCARDLESS_HOST}/api/v2/institutions/?country=${encodeURIComponent(code)}`,
    headers: { authorization: `Bearer ${accessToken}` },
    maxBytes: MAX_ANSWER_BYTES,
    textKeys: new Set(),
    fail,
  });
  if (answer === null || !Array.isArray(answer.value)) {
    throw fail('upstream', 'gocardless: institutions answer has an unexpected shape');
  }
  const out: GocardlessInstitution[] = [];
  for (const item of answer.value) {
    if (!isRecord(item) || typeof item.id !== 'string' || !ID_RE.test(item.id)) continue;
    const name = cleanText(item.name);
    if (!name) continue;
    out.push({ id: item.id, name: name.slice(0, 200), bic: cleanText(item.bic).slice(0, 32) });
  }
  return out;
}

export async function createGocardlessRequisition(
  fetchImpl: Fetch,
  creds: { secretId: string; secretKey: string },
  input: { redirectUri: string; institutionId: string; reference: string },
): Promise<GocardlessRequisitionResult> {
  if (!ID_RE.test(input.institutionId) || !isPrintableAscii(input.reference, 200)) {
    throw fail('config', 'gocardless: invalid requisition parameters');
  }
  const accessToken = await obtainAccessToken(fetchImpl, creds);
  const answer = await postJson({
    name: 'gocardless',
    fetch: fetchImpl,
    url: `https://${GOCARDLESS_HOST}/api/v2/requisitions/`,
    headers: { authorization: `Bearer ${accessToken}` },
    body: {
      redirect: input.redirectUri,
      institution_id: input.institutionId,
      reference: input.reference,
      account_selection: false,
    },
    maxBytes: 256_000,
    textKeys: new Set(),
    fail,
  });
  if (answer === null || !isRecord(answer.value) || typeof answer.value.id !== 'string' || !ID_RE.test(answer.value.id) || typeof answer.value.link !== 'string') {
    throw fail('upstream', 'gocardless: requisition answer has an unexpected shape');
  }
  let parsedLink: URL;
  try {
    parsedLink = new URL(answer.value.link);
  } catch {
    throw fail('upstream', 'gocardless: requisition link is not a valid URL');
  }
  if (parsedLink.protocol !== 'https:') {
    throw fail('upstream', 'gocardless: requisition link must use https');
  }
  return { requisitionId: answer.value.id, link: parsedLink.toString() };
}

export async function getGocardlessRequisition(
  fetchImpl: Fetch,
  creds: { secretId: string; secretKey: string },
  requisitionId: string,
): Promise<GocardlessRequisitionStatus> {
  if (!ID_RE.test(requisitionId)) throw fail('config', 'gocardless: invalid requisition id');
  const accessToken = await obtainAccessToken(fetchImpl, creds);
  const answer = await getJson({
    name: 'gocardless',
    fetch: fetchImpl,
    url: `https://${GOCARDLESS_HOST}/api/v2/requisitions/${encodeURIComponent(requisitionId)}/`,
    headers: { authorization: `Bearer ${accessToken}` },
    maxBytes: 1_000_000,
    textKeys: new Set(),
    fail,
  });
  if (answer === null || !isRecord(answer.value) || typeof answer.value.status !== 'string' || !Array.isArray(answer.value.accounts)) {
    throw fail('upstream', 'gocardless: requisition status answer has an unexpected shape');
  }
  const accounts = answer.value.accounts.filter((a): a is string => typeof a === 'string' && ID_RE.test(a));
  return {
    requisitionId,
    status: answer.value.status,
    reference: typeof answer.value.reference === 'string' ? answer.value.reference : '',
    accounts,
  };
}

function toLine(item: unknown, index: number): BankFeedTransaction | null {
  const bad = (what: string): never => {
    throw new GocardlessError('bad_page', `gocardless: transaction ${index} of the page has ${what}`, index);
  };
  if (!isRecord(item)) return bad('an unreadable shape');
  const txAmount = isRecord(item.transactionAmount) ? item.transactionAmount : null;
  if (!txAmount || typeof txAmount.amount !== 'string' || !/^-?\d{1,16}(\.\d{1,10})?$/.test(txAmount.amount)) {
    return bad('an unreadable amount');
  }
  const amount = new Decimal(txAmount.amount);
  if (amount.decimalPlaces() > 2) return bad('an amount with more than 2 decimals');
  if (amount.isZero()) return null;
  const rawDate = typeof item.bookingDate === 'string' ? item.bookingDate : typeof item.valueDate === 'string' ? item.valueDate : '';
  const date = calendarDay(rawDate);
  if (date === null) return bad('an unreadable date');
  const reference = cleanText(item.transactionId) || cleanText(item.internalTransactionId) || cleanText(item.entryReference);
  if (reference === '' || reference.length > 100) return bad('no usable reference');

  let balance: string | null = null;
  if (isRecord(item.balanceAfterTransaction) && isRecord(item.balanceAfterTransaction.balanceAmount)) {
    const balObj = item.balanceAfterTransaction.balanceAmount;
    if (typeof balObj.amount === 'string' && /^-?\d{1,16}(\.\d{1,10})?$/.test(balObj.amount) && balObj.currency === txAmount.currency) {
      const balDec = new Decimal(balObj.amount);
      if (balDec.decimalPlaces() > 2) return bad('an unreadable balance');
      balance = balDec.toFixed();
    }
  }

  const parts: string[] = [];
  const party = amount.isNegative() ? cleanText(item.creditorName) : cleanText(item.debtorName);
  if (party) parts.push(party);
  const unstructured = cleanText(item.remittanceInformationUnstructured);
  if (unstructured) {
    parts.push(unstructured);
  } else if (Array.isArray(item.remittanceInformationUnstructuredArray)) {
    const joined = item.remittanceInformationUnstructuredArray.map((s) => cleanText(s)).filter(Boolean).join(' ');
    if (joined) parts.push(joined);
  }
  const description = (parts.join(' - ') || 'Bank transaction').slice(0, 1000);
  const currency = typeof txAmount.currency === 'string' && /^[A-Z]{3}$/.test(txAmount.currency) ? txAmount.currency : undefined;
  return { date, description, amount: amount.toFixed(), balance, reference, ...(currency ? { currency } : {}) };
}

export function gocardlessBankFeed(options: GocardlessOptions): BankFeedProvider & {
  listInstitutions(country: string, override?: { secretId?: string | undefined; secretKey?: string | undefined }): Promise<GocardlessInstitution[]>;
  createRequisition(input: { redirectUri: string; institutionId: string; reference: string; secretId?: string | undefined; secretKey?: string | undefined }): Promise<GocardlessRequisitionResult>;
  getRequisition(requisitionId: string, override?: { secretId?: string | undefined; secretKey?: string | undefined }): Promise<GocardlessRequisitionStatus>;
} {
  const now = options.now ?? (() => new Date());

  const resolveAppCreds = (override?: { secretId?: string | undefined; secretKey?: string | undefined }): { secretId: string; secretKey: string } => {
    const secretId = override?.secretId ?? options.secretId;
    const secretKey = override?.secretKey ?? options.secretKey;
    if (!isPrintableAscii(secretId) || !isPrintableAscii(secretKey)) {
      throw fail('config', 'gocardless: API credentials are not configured');
    }
    return { secretId, secretKey };
  };

  return {
    id: 'bank_gocardless',
    hosts: GOCARDLESS_HOSTS,

    listInstitutions(country, override) {
      return listGocardlessInstitutions(options.fetch, resolveAppCreds(override), country);
    },

    createRequisition(input) {
      return createGocardlessRequisition(options.fetch, resolveAppCreds(input), {
        redirectUri: input.redirectUri,
        institutionId: input.institutionId,
        reference: input.reference,
      });
    },

    getRequisition(requisitionId, override) {
      return getGocardlessRequisition(options.fetch, resolveAppCreds(override), requisitionId);
    },

    async check(secret: string): Promise<void> {
      const parsed = parseGocardlessSecret(secret);
      const req = await getGocardlessRequisition(options.fetch, resolveAppCreds(parsed), parsed.requisitionId);
      if (req.status !== 'LN') throw fail('credentials', 'gocardless: requisition is not linked');
    },

    async accounts(secret: string): Promise<BankFeedAccount[]> {
      const parsed = parseGocardlessSecret(secret);
      const creds = resolveAppCreds(parsed);
      const req = await getGocardlessRequisition(options.fetch, creds, parsed.requisitionId);
      if (req.status !== 'LN') throw fail('credentials', 'gocardless: requisition is not linked');
      const accessToken = await obtainAccessToken(options.fetch, creds);
      const out: BankFeedAccount[] = [];
      for (const accountId of req.accounts.slice(0, MAX_ACCOUNTS)) {
        const answer = await getJson({
          name: 'gocardless',
          fetch: options.fetch,
          url: `https://${GOCARDLESS_HOST}/api/v2/accounts/${encodeURIComponent(accountId)}/details/`,
          headers: { authorization: `Bearer ${accessToken}` },
          maxBytes: 256_000,
          textKeys: new Set(),
          fail,
        });
        const acct = answer !== null && isRecord(answer.value) && isRecord(answer.value.account) ? answer.value.account : {};
        const name = cleanText(acct.name) || cleanText(acct.product) || cleanText(acct.ownerName) || 'GoCardless account';
        const currency = typeof acct.currency === 'string' && /^[A-Z]{3}$/.test(acct.currency) ? acct.currency : '';
        const iban = cleanText(acct.iban);
        const tail = iban.length >= 4 ? `(••••${iban.slice(-4)})` : '';
        const displayName = [name, tail, currency].filter(Boolean).join(' ').slice(0, 200);
        // GoCardless account UUID is opaque: '' tells finance never to read digits from it.
        out.push({ externalAccountId: accountId, displayName, accountNumber: '', ...(currency ? { currency } : {}) });
      }
      return out;
    },

    async pull(secret: string, externalAccountId: string, cursor: string | null): Promise<BankFeedPull> {
      const parsed = parseGocardlessSecret(secret);
      const creds = resolveAppCreds(parsed);
      if (!ID_RE.test(externalAccountId)) throw fail('config', 'gocardless: unknown account');
      const presentMs = now().getTime();
      const todayDay = isoDay(presentMs);
      const todayMs = Date.parse(`${todayDay}T00:00:00Z`);
      const fromDay = cursor === null ? isoDay(todayMs - FIRST_PULL_DAYS * DAY_MS) : calendarDay(cursor);
      if (fromDay === null) throw fail('config', 'gocardless: unreadable cursor');
      const fromMs = Date.parse(`${fromDay}T00:00:00Z`);
      if (fromMs > todayMs) return { transactions: [], cursor: fromDay, more: false };

      const accessToken = await obtainAccessToken(options.fetch, creds);
      const settledMs = todayMs - OVERLAP_DAYS * DAY_MS;

      for (let days = MAX_WINDOW_DAYS; ; days = Math.max(1, Math.floor(days / 2))) {
        const reachMs = fromMs + (days - 1) * DAY_MS;
        const endMs = reachMs <= settledMs ? reachMs : days === MAX_WINDOW_DAYS ? todayMs : fromMs < settledMs ? settledMs : Math.min(reachMs, todayMs);
        const dateTo = isoDay(endMs);
        const answer = await getJson({
          name: 'gocardless',
          fetch: options.fetch,
          url: `https://${GOCARDLESS_HOST}/api/v2/accounts/${encodeURIComponent(externalAccountId)}/transactions/?date_from=${encodeURIComponent(fromDay)}&date_to=${encodeURIComponent(dateTo)}`,
          headers: { authorization: `Bearer ${accessToken}` },
          maxBytes: MAX_ANSWER_BYTES,
          textKeys: TEXT_KEYS,
          fail,
        });
        const booked =
          answer !== null && isRecord(answer.value) && isRecord(answer.value.transactions) && Array.isArray(answer.value.transactions.booked)
            ? (answer.value.transactions.booked as unknown[])
            : null;
        if (answer !== null && booked === null) {
          throw fail('upstream', 'gocardless: transactions answer has an unexpected shape');
        }
        if (booked === null || booked.length > MAX_LINES_PER_PULL) {
          if (days <= 1) throw fail('too_many_lines', 'gocardless: a single day has more transactions than one pull may carry');
          continue;
        }
        const transactions = booked.map((item, i) => toLine(item, i)).filter((line): line is BankFeedTransaction => line !== null);
        transactions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.reference.localeCompare(b.reference)));
        const more = endMs < todayMs;
        const nextMs = more ? endMs + DAY_MS : Math.max(fromMs, settledMs);
        return { transactions, cursor: isoDay(nextMs), more };
      }
    },
  };
}
