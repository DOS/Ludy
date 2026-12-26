// SPDX-License-Identifier: AGPL-3.0-only
// The SePay bank feed adapter (ADR-0039, S1 of #5492), built from SePay's public documentation (https://developer.sepay.vn/en/sepay-api/v2/xac-thuc, .../giao-dich/danh-sach and .../tai-khoan-ngan-hang/danh-sach, read 2026-11-29) and nothing else.
// Each seller makes its own API token in its own SePay dashboard (Company Settings, API Access), so the credential is that token, plus the Secret Key of its own webhook when it uses one (S3), sealed by the kernel and opened by the worker only.
// It reads two endpoints: the bank accounts a token reaches and the transactions of one account in a window. It calls nothing else: the interface has no capability that moves money, and this file names no path of any other SePay product
// (a test reads this source to keep it so; it is a guard rail, and review is what holds the line: the v2 token has no scopes, so it could reach more than these two paths).
// Every call goes through the fetch it is given, which the caller binds to the hosts below (allowlistedFetch(SEPAY_HOSTS)).
// The shape of an answer (a `data` list and `meta.pagination`) is the one the pages show in their examples; the sandbox run (S5) settles what the pages leave open. To confirm there: the `data` and `meta.pagination` (`total`, `has_more`) shape,
// the names of the filters (`active`, `bank_account_id`, `transaction_date_from`, `transaction_date_to`, `transaction_date_sort`), the date format of the filters and whether the end second is inclusive, that an account's and a transaction's `id`
// are strings, that `reference_number` is the bank's own reference and never empty, and that `va_only` accounts read nothing on their main number, and that the `id` of a bank account is stable (the connection is keyed by the lowest active one: apps/kernel/src/bank-feed-sepay-key.ts), including that a rotated token lists the same ids.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BankFeedError } from './error.ts';
import type { BankFeedAccount, BankFeedHookAck, BankFeedHookHeaders, BankFeedHookNotice, BankFeedHookVerdict, BankFeedProvider, BankFeedPull, BankFeedTransaction, Fetch } from './index.ts';
import { vietnamStamp } from './tingee.ts';

export const SEPAY_PRODUCTION_HOST = 'userapi.sepay.vn';
export const SEPAY_HOSTS: readonly string[] = [SEPAY_PRODUCTION_HOST];
// The sandbox host, used only for the UAT run (S5); never part of the production allowlist.
export const SEPAY_SANDBOX_HOST = 'userapi-sandbox.sepay.vn';

// The only two paths this adapter calls.
const ACCOUNTS_PATH = '/v2/bank-accounts';
const TRANSACTIONS_PATH = '/v2/transactions';

// The documented limits: pages of at most 100, and 3 requests a second per source address (the pause below keeps one process under it).
const PAGE_SIZE = 100;
const DEFAULT_SPACING_MS = 400;
// A window the adapter asks for at most this many days at a time; a pull is stored in one command, which takes at most 5000 lines (BANK_FEED_MAX_LINES): a window that would bring more is halved, down to a day.
const MAX_WINDOW_DAYS = 10;
const MAX_LINES_PER_PULL = 5000;
// The first pull goes back this far; a pull that reaches the present is read again from this far back next time, so a line the bank posted late is caught (its reference keys it).
const FIRST_PULL_DAYS = 31;
const OVERLAP_DAYS = 2;
// Pages one window may take, so a loop that never ends stops.
const MAX_PAGES = 100;
// The most bytes of an answer the adapter reads: a page is at most 100 items of a few hundred bytes, so a larger one is not SePay's.
const MAX_ANSWER_BYTES = 2_000_000;
const DAY_MS = 86_400_000;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;

export type SepayErrorKind =
  // The API token was refused (HTTP 401).
  | 'credentials'
  // Too many calls from this address (HTTP 429): the job retries later.
  | 'rate_limited'
  // A page the adapter will not store: a line it cannot read. The cursor stays where it was.
  | 'bad_page'
  // A single day has more transactions than one pull may carry (a smaller window cannot help). The cursor stays where it was.
  | 'too_many_lines'
  // SePay answered something else, or not at all (an HTTP error, an answer of an unexpected shape).
  | 'upstream'
  // The adapter was asked something it cannot do (a malformed credential or cursor, a host that is not SePay's).
  | 'config';

// An error about a call or a page. Its message carries the HTTP status and the position of a bad item, never the token, a response body or a transaction's text.
// `itemIndex` is that position as a number (0-based, counted across the whole pull window, not within one page; null when the error is not about one item).
export class SepayError extends BankFeedError {
  declare readonly kind: SepayErrorKind;
  constructor(kind: SepayErrorKind, message: string, itemIndex: number | null = null) {
    super(kind, message, itemIndex);
    this.name = 'SepayError';
  }
}

export interface SepayOptions {
  // Bound to SEPAY_HOSTS by the caller (allowlistedFetch); the adapter uses no other.
  fetch: Fetch;
  now?: () => Date;
  // Pause between two calls, so one address stays under 3 calls a second.
  spacingMs?: number;
  sleep?: (ms: number) => Promise<void>;
  // The documented production host by default; SEPAY_SANDBOX_HOST for the UAT run.
  host?: typeof SEPAY_SANDBOX_HOST | typeof SEPAY_PRODUCTION_HOST;
}

interface Credential {
  apiToken: string;
  webhookSecret: string | null;
}

const hasControlCharacter = (text: string): boolean => [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
const cleanText = (text: string): string => [...text].map((ch) => (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? ' ' : ch)).join('');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The sealed secret of a connection: {"apiToken": "...", "webhookSecret": "..."} with the second optional. A malformed one is refused without echoing it.
export function parseSepaySecret(secret: string): Credential {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    throw new SepayError('config', 'sepay: the stored credential is not readable');
  }
  const { apiToken, webhookSecret } = (value ?? {}) as Record<string, unknown>;
  const fine = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 200 && v === v.trim() && !hasControlCharacter(v);
  // The token goes into a header, so it is printable ASCII (anything else would make the header refuse it).
  if (!fine(apiToken) || !/^[\x21-\x7e]+$/.test(apiToken) || (webhookSecret !== undefined && !fine(webhookSecret))) throw new SepayError('config', 'sepay: the stored credential is not readable');
  return { apiToken, webhookSecret: webhookSecret === undefined ? null : webhookSecret };
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');

// The webhook (S3 of #5492), as SePay's public documentation describes it (https://developer.sepay.vn/en/sepay-webhooks/xac-thuc, read 2026-11-29): the seller makes the webhook in its own dashboard with the HMAC-SHA256 authentication and
// a Secret Key of its own, which it gives to Ludy with the token (the optional `webhookSecret`). SePay signs `<timestamp>.<raw body>` with that key, sends the hex as `X-SePay-Signature: sha256=<hex>` and the Unix seconds
// as `X-SePay-Timestamp`, and reads `{"success": true}` with 200 or 201 as delivered. A notice is only a hint to pull (ADR-0039): nothing in its body is stored as a transaction. To confirm in the sandbox run (S5): the
// signed string, the window, that SePay re-signs a retry with a fresh timestamp, and that the answer below is the one it reads.
const HOOK_WINDOW_MS = 5 * 60_000;
const SEPAY_HOOK_ACK: BankFeedHookAck = { status: 200, body: { success: true } };

// The header value SePay puts in X-SePay-Signature for a notice: `sha256=` and the hex HMAC-SHA256 of `<timestamp>.<body>` keyed by the webhook's Secret Key.
export function signSepayWebhook(secret: string, timestamp: string, body: Uint8Array | string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.`, 'utf8');
  return `sha256=${(typeof body === 'string' ? mac.update(body, 'utf8') : mac.update(body)).digest('hex')}`;
}

// The instant of yyyyMMddHHmmss in Vietnam time, or null when it is not a real calendar time. This is the cursor's form (the same as Tingee's, so the cut-over reader of the finance module reads both).
function parseStamp(text: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  return ms - VIETNAM_OFFSET_MS;
}

// A clock reading in Vietnam time as the `YYYY-MM-DD HH:mm:ss` a filter and a record's `transaction_date` use (to confirm: that the filters take this form).
function vietnamDateTime(date: Date): string {
  const v = new Date(date.getTime() + VIETNAM_OFFSET_MS);
  return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1, 2)}-${pad(v.getUTCDate(), 2)} ${pad(v.getUTCHours(), 2)}:${pad(v.getUTCMinutes(), 2)}:${pad(v.getUTCSeconds(), 2)}`;
}

// The response as JSON, with each money amount kept as the digits SePay wrote (a JSON number would go through a JS number, which Ludy's money never does).
const MONEY_KEYS = new Set(['amount_in', 'amount_out']);
function parseResponse(text: string): unknown {
  const reviver = (key: string, value: unknown, context?: { source?: string }): unknown =>
    MONEY_KEYS.has(key) && typeof value === 'number' && typeof context?.source === 'string' ? context.source : value;
  return JSON.parse(text, reviver as unknown as Parameters<typeof JSON.parse>[1]);
}

// One transaction as SePay reports it, as a line; a message names what is wrong with it (never its content). Null for a zero amount (nothing to book).
function toLine(item: unknown, index: number): BankFeedTransaction | null {
  const bad = (what: string): never => {
    throw new SepayError('bad_page', `sepay: transaction ${index} of the page has ${what}`, index);
  };
  if (!isRecord(item)) return bad('an unreadable shape');
  const type = item.transfer_type;
  if (type !== 'in' && type !== 'out') return bad('no known transfer type');
  const raw = type === 'in' ? item.amount_in : item.amount_out;
  if (typeof raw !== 'string' || !/^\d+(\.\d+)?$/.test(raw)) return bad('an unreadable amount');
  let digits = raw;
  if (digits.includes('.')) digits = digits.replace(/0+$/, '').replace(/\.$/, '');
  digits = digits.replace(/^0+(?=\d)/, '');
  if (/^0(\.0*)?$/.test(digits)) return null;
  if (/\.\d{3,}$/.test(digits)) return bad('an amount with more than 2 decimals');
  // The most integer digits the ledger's money takes (zMoney).
  if (digits.split('.')[0]!.length > 16) return bad('an amount with more than 16 digits');
  const when = typeof item.transaction_date === 'string' ? item.transaction_date : '';
  const stamp = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(when);
  if (!stamp || parseStamp(stamp.slice(1, 7).join('')) === null) return bad('an unreadable date');
  const code = typeof item.reference_number === 'string' ? item.reference_number.trim() : '';
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const reference = code.length >= 1 && code.length <= 100 ? code : id.length >= 1 && id.length <= 100 ? id : '';
  if (reference === '') return bad('no reference');
  const content = typeof item.transaction_content === 'string' ? cleanText(item.transaction_content).slice(0, 1000) : '';
  return {
    date: when.slice(0, 10),
    description: content,
    amount: type === 'out' ? `-${digits}` : digits,
    balance: null,
    reference,
    currency: 'VND',
  };
}

// The text of an answer, read in pieces and refused past MAX_ANSWER_BYTES (a declared length too large is refused before reading).
async function readAnswer(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    // The body is released, not left to hold the connection until the transport cleans up.
    await response.body?.cancel().catch(() => undefined);
    throw new SepayError('upstream', 'sepay: the answer is too large');
  }
  if (!response.body) {
    const text = await response.text();
    if (text.length > MAX_ANSWER_BYTES) throw new SepayError('upstream', 'sepay: the answer is too large');
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new SepayError('upstream', 'sepay: the answer is too large');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// One page of a list answer: its items, and whether more pages wait (`meta.pagination.has_more`, else the page numbers) and how many items the whole list holds. An answer without them is refused rather than read as one short page.
interface Page {
  items: unknown[];
  more: boolean;
  total: number;
}

export function sepayBankFeed(options: SepayOptions): BankFeedProvider {
  const now = options.now ?? (() => new Date());
  const spacingMs = options.spacingMs ?? DEFAULT_SPACING_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const host = options.host ?? SEPAY_PRODUCTION_HOST;
  if (host !== SEPAY_PRODUCTION_HOST && host !== SEPAY_SANDBOX_HOST) throw new SepayError('config', "sepay: that host is not SePay's");
  let lastCall = Number.NEGATIVE_INFINITY;

  // One authenticated GET; the page of a list answer.
  async function call(credential: Credential, path: string, query: Record<string, string>): Promise<Page> {
    // The slot is taken before waiting, so two calls in flight at once are spaced from each other too.
    const slot = Math.max(now().getTime(), lastCall + spacingMs);
    const wait = slot - now().getTime();
    lastCall = slot;
    if (wait > 0) await sleep(wait);
    let response: Response;
    try {
      // Spaces in a date are written %20 (not the + of a form), as a plain URL.
      const queryText = Object.entries(query)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join('&');
      response = await options.fetch(`https://${host}${path}?${queryText}`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${credential.apiToken}` },
      });
    } catch {
      throw new SepayError('upstream', 'sepay: the request did not complete');
    }
    // Only 401 says the token was refused: a 403 (a plan without the API, a block in front of it) is not cured by a new token, so it is an upstream answer.
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      throw new SepayError('credentials', 'sepay refused the credential (HTTP 401)');
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw new SepayError('rate_limited', 'sepay: too many requests (HTTP 429)');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SepayError('upstream', `sepay: HTTP ${response.status}`);
    }
    let answer: unknown;
    try {
      answer = parseResponse(await readAnswer(response));
    } catch (error) {
      if (error instanceof SepayError) throw error;
      throw new SepayError('upstream', 'sepay: the answer is not JSON');
    }
    if (!isRecord(answer) || !Array.isArray(answer.data)) throw new SepayError('upstream', 'sepay: the answer has an unexpected shape');
    const meta = isRecord(answer.meta) ? answer.meta : null;
    const pagination = meta !== null && isRecord(meta.pagination) ? meta.pagination : null;
    if (pagination === null || typeof pagination.total !== 'number') throw new SepayError('upstream', 'sepay: the answer has no pagination');
    const more =
      typeof pagination.has_more === 'boolean'
        ? pagination.has_more
        : typeof pagination.current_page === 'number' && typeof pagination.last_page === 'number'
          ? pagination.current_page < pagination.last_page
          : null;
    if (more === null) throw new SepayError('upstream', 'sepay: the answer does not say whether more pages wait');
    return { items: answer.data, more, total: pagination.total };
  }

  return {
    id: 'bank_sepay',
    hosts: SEPAY_HOSTS,

    // Where a SePay notice carries its timestamp and signature (x-sepay-timestamp, x-sepay-signature). It has no request id, so the id a waiting notice is deduplicated by is made from the two (a repeat of the same signed notice is a
    // no-op; a retry SePay signs again is a notice of its own, and the worker coalesces them into one pull). It has no address check, and the answer it reads as delivered is {"success": true}.
    hookHeaders(headers: Readonly<Record<string, string | undefined>>): BankFeedHookHeaders {
      const timestamp = headers['x-sepay-timestamp'];
      const signature = headers['x-sepay-signature'];
      // The signature is lowercased for the id only (the hex digits are the same in either case, and the check accepts both): two spellings of one signed notice are one notice, not two to pull for.
      const requestId = timestamp !== undefined && signature !== undefined ? createHash('sha256').update(`${timestamp}.${signature.toLowerCase()}`, 'utf8').digest('hex') : undefined;
      return { requestId, timestamp, signature };
    },
    hookIsValidation(): boolean {
      return false;
    },
    hookAck: SEPAY_HOOK_ACK,

    // The timestamp of a notice, checked by the API before it stores anything (no secret needed): Unix seconds, at most 5 minutes from this clock either way.
    hookTimestampFresh(timestamp: string, nowMs: number): boolean {
      if (!/^\d{10}$/.test(timestamp)) return false;
      return Math.abs(nowMs - Number(timestamp) * 1000) <= HOOK_WINDOW_MS;
    },

    // The worker's check of a stored notice: HMAC-SHA256 over `<timestamp>.<raw body>` with the connection's webhook Secret Key, in constant time, then that the body is a JSON object (SePay's body names no client, so a good
    // signature of the seller's own key is what ties the notice to the connection). It throws when the stored credential cannot be read (the worker then drops the notice and counts nothing against the hook).
    // A connection that holds no webhook secret yet (the address is made before SePay hands the key over, so a notice can arrive first) has nothing to check a notice with: it is not one that is verified, so it is
    // refused ('signature') and counted against the hook, and the stop after 10 refusals shows the owner that the Secret Key was never given, instead of the notices being dropped without a trace.
    verifyHook(secret: string, notice: BankFeedHookNotice): BankFeedHookVerdict {
      const credential = parseSepaySecret(secret);
      if (credential.webhookSecret === null) return 'signature';
      const given = /^sha256=([0-9a-fA-F]{64})$/.exec(notice.signature);
      if (!given) return 'signature';
      const expected = createHmac('sha256', credential.webhookSecret).update(`${notice.timestamp}.`, 'utf8').update(notice.body).digest();
      if (!timingSafeEqual(expected, Buffer.from(given[1] as string, 'hex'))) return 'signature';
      try {
        // A byte order mark is skipped by the decoder: the signature was checked on the raw bytes above.
        return isRecord(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(notice.body))) ? 'ok' : 'malformed';
      } catch {
        return 'malformed';
      }
    },

    // One call: a page of one account. It proves the token is accepted and the answer has the shape the adapter reads, and nothing more.
    async check(secret: string): Promise<void> {
      const credential = parseSepaySecret(secret);
      await call(credential, ACCOUNTS_PATH, { per_page: '1', page: '1' });
    },

    async accounts(secret: string): Promise<BankFeedAccount[]> {
      const credential = parseSepaySecret(secret);
      const found = new Map<string, BankFeedAccount>();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const answer = await call(credential, ACCOUNTS_PATH, { active: '1', per_page: String(PAGE_SIZE), page: String(page) });
        for (const item of answer.items) {
          // `active` says the bank connection is on (an account that is off reads nothing).
          if (!isRecord(item) || !(item.active === 1 || item.active === true || item.active === '1')) continue;
          const id = typeof item.id === 'string' ? item.id.trim() : '';
          if (id.length < 1 || id.length > 200 || hasControlCharacter(id)) continue;
          const bank = typeof item.bank_short_name === 'string' ? cleanText(item.bank_short_name).trim() : '';
          const number = typeof item.account_number === 'string' ? cleanText(item.account_number).trim() : '';
          const holder = typeof item.account_holder_name === 'string' ? cleanText(item.account_holder_name).trim() : '';
          // An account that takes money only through virtual accounts reads nothing on its main number: the name says so (to confirm in the sandbox: how its transactions appear).
          const vaOnly = item.va_only === true ? ' (VA only)' : '';
          const displayName = [bank, number].filter((p) => p !== '').join(' ') + (holder !== '' ? ` - ${holder}` : '') + vaOnly;
          // The id is SePay's own (opaque): the number the account reports travels apart from it ('' when SePay gives none), so the books never read digits out of the id.
          if (!found.has(id)) found.set(id, { externalAccountId: id, displayName: displayName.slice(0, 200), accountNumber: number.replace(/[\s.-]/g, '').slice(0, 64), currency: 'VND' });
        }
        if (!answer.more || answer.items.length === 0) return [...found.values()];
      }
      throw new SepayError('upstream', 'sepay: the account list never ended');
    },

    async pull(secret: string, externalAccountId: string, cursor: string | null): Promise<BankFeedPull> {
      const credential = parseSepaySecret(secret);
      if (externalAccountId.length < 1 || externalAccountId.length > 200 || hasControlCharacter(externalAccountId)) throw new SepayError('config', 'sepay: unknown account');
      const present = now().getTime();
      let from: number;
      if (cursor === null) {
        // The start of the day FIRST_PULL_DAYS ago, Vietnam time.
        const today = parseStamp(`${vietnamStamp(new Date(present)).slice(0, 8)}000000`) as number;
        from = today - FIRST_PULL_DAYS * DAY_MS;
      } else {
        const at = parseStamp(cursor);
        if (at === null) throw new SepayError('config', 'sepay: unreadable cursor');
        from = at;
      }
      let days = MAX_WINDOW_DAYS;
      for (;;) {
        // Both ends are inclusive and a second apart from the next window's start, so the span is a little under `days`.
        const end = Math.min(from + days * DAY_MS - 1000, present);
        const ordered: Array<{ at: string; id: string; line: BankFeedTransaction }> = [];
        let tooMany = false;
        let seen = 0;
        let lastTotal = 0;
        for (let page = 1; page <= MAX_PAGES; page++) {
          const answer = await call(credential, TRANSACTIONS_PATH, {
            bank_account_id: externalAccountId,
            transaction_date_from: vietnamDateTime(new Date(from)),
            transaction_date_to: vietnamDateTime(new Date(end)),
            transaction_date_sort: 'asc',
            per_page: String(PAGE_SIZE),
            page: String(page),
          });
          for (const [i, item] of answer.items.entries()) {
            const line = toLine(item, seen + i);
            if (line === null) continue;
            const row = item as Record<string, unknown>;
            ordered.push({ at: String(row.transaction_date), id: typeof row.id === 'string' ? row.id : '', line });
          }
          seen += answer.items.length;
          lastTotal = answer.total;
          if (answer.total > MAX_LINES_PER_PULL) tooMany = true;
          if (tooMany || !answer.more || answer.items.length === 0) break;
          if (page === MAX_PAGES) throw new SepayError('upstream', 'sepay: the transaction list never ended');
        }
        // A list that ended before its own total is a half page: nothing is stored and the cursor stays (a later pull reads it whole).
        if (!tooMany && seen < lastTotal) throw new SepayError('upstream', 'sepay: the transaction list ended before its total');
        if (tooMany) {
          if (days <= 1) throw new SepayError('too_many_lines', 'sepay: a single day has more transactions than one pull may carry');
          days = Math.max(1, Math.floor(days / 2));
          continue;
        }
        // Oldest first, as the port asks, whatever order the answer came in.
        ordered.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const more = end < present;
        // A window that reaches the present leaves the cursor OVERLAP_DAYS back (never behind where it started), so the next pull reads the last days again; an earlier one moves on to the next second.
        const next = more ? end + 1000 : Math.max(from, present - OVERLAP_DAYS * DAY_MS);
        return { transactions: ordered.map((o) => o.line), cursor: vietnamStamp(new Date(next)), more };
      }
    },
  };
}
