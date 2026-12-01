// SPDX-License-Identifier: AGPL-3.0-only
// The webhook of a bank feed whose provider signs its notices with each customer's OWN secret (Tingee; #4203, S3 of #2045; ADR-0039 as amended). Such a notice names no org and its signature can only be checked with
// the secret of the connection it belongs to, which only the worker can open. So each connection has an address of its own, `/api/bank-feed/<provider>/webhook/<hookKey>`: the key is 128 random bits of which only
// the SHA-256 is kept (ludy_finance.bank_feed_hook), and the org and the connection come from OUR row for that hash, never from the body.
//   The API (acceptBankFeedHook): after the per-address limit and the body cap (http.ts, before this runs) it checks the headers and the timestamp window, looks the hash up, applies a budget per hook, and stores the RAW
//   notice for the worker (ludy_finance.bank_feed_hook_put_notice): the request id, the provider's timestamp and signature as sent, the body. It checks no signature (it has no secret) and stores no transaction.
//   The worker (claimBankFeedHookNotices, verifyBankFeedHookNotices): claims the waiting notices, opens each connection's sealed secret, has the adapter verify the HMAC (constant-time) and that the body names the
//   connection's own client, and queues one coalesced pull for each connection with a good notice (apps/kernel/src/worker.ts). Request-id deduplication covers waiting rows only: once claim deletes a notice,
//   a valid replay is accepted again and coalesces into one pull per singleton slot (BANK_FEED_NOTICE_SLOT_SECONDS), pulling from the stored cursor. A refused notice is counted on the hook generation that
//   received it; ten in an hour stop it until it is rotated.
// The notice's body is personal data (the transfer content and the payer's name): deleted on claim, and any notice older than ten minutes, whatever its state, goes at the next claim or the nightly sweep (it can
// stay longer while the worker is down, or if Finance or the connector is switched off after it was stored, until the sweep runs again, an erasure or the org purge), and
// nothing here logs it, the signature, the hook key or the secret: a log line carries a count and a code.
import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { Database, Db } from '@ludy/db';
import type { BankFeedHookAck, BankFeedHookHeaders, BankFeedProvider } from '@ludy/bank-feed';
import { BANK_FEED_HOOK_KEY_LENGTH } from '@ludy/kernel-contract';
import type { CredentialBroker, Runtime } from '@ludy/kernel-runtime';

// The most a notice's body may be: the provider's notices are a few hundred bytes (a transaction), so a larger one is not its.
export const MAX_BANK_FEED_HOOK_BYTES = 16 * 1024;
// Notices a single hook takes a minute; more are answered 429 and the provider retries (a provider retries a few times a minute apart).
export const BANK_FEED_HOOKS_PER_MINUTE = 60;
// The relay claims this many notices at a time.
export const BANK_FEED_HOOK_CLAIM = 100;

const HOOK_KEY = new RegExp(`^[A-Za-z0-9_-]{${BANK_FEED_HOOK_KEY_LENGTH}}$`);
const hasControlCharacter = (text: string): boolean => [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

export const bankFeedHookKeyHash = (key: string): string => createHash('sha256').update(key, 'utf8').digest('hex');

// What a provider's notice looks like when its adapter declares nothing of its own (S0 of #5492): the shape Tingee's are, which is all the route knew before the adapter could say (BankFeedProvider.hookHeaders, hookIsValidation, hookAck).
const defaultHookHeaders = (headers: Readonly<Record<string, string | undefined>>): BankFeedHookHeaders => ({
  requestId: headers['x-request-id'],
  timestamp: headers['x-request-timestamp'],
  signature: headers['x-signature'],
});
const defaultHookIsValidation = (headers: Readonly<Record<string, string | undefined>>): boolean => (headers['webhook-type'] ?? '').toLowerCase() === 'url-validation';
const DEFAULT_HOOK_ACK: BankFeedHookAck = { status: 200, body: { code: '00', message: 'Success' } };

// The answer the route gives for a notice it stored or deliberately did not: the provider's own, else the default.
export const bankFeedHookAckOf = (provider: BankFeedProvider): BankFeedHookAck => provider.hookAck ?? DEFAULT_HOOK_ACK;

// What the provider answers to: its adapter's own success answer (hookAck, 200 or 201 with its own body; the route sends it for a status 200 here) for a notice that is stored or deliberately not (a duplicate, a stopped hook, a validation challenge); the codes below otherwise. An unknown key is a 404 and
// nothing is stored for it.
export type BankFeedHookOutcome =
  | { status: 200 }
  | { status: 400; code: 'WEBHOOK_MALFORMED' | 'WEBHOOK_STALE' }
  | { status: 404 }
  | { status: 429; retryAfterSeconds: number }
  | { status: 503; code: 'BANK_FEED_HOOK_BUSY' };

export interface BankFeedHookRequest {
  key: string;
  headers: Readonly<Record<string, string | undefined>>;
  body: Uint8Array | string;
}

export interface BankFeedHookBudget {
  take(key: string): { allowed: boolean; retryAfterSeconds: number };
}

export async function acceptBankFeedHook(runtime: Runtime, provider: BankFeedProvider, request: BankFeedHookRequest, budget: BankFeedHookBudget, now: number = Date.now()): Promise<BankFeedHookOutcome> {
  if (!provider.hookTimestampFresh) throw new Error('the adapter takes no hook notices');
  // A key of the wrong shape cannot be one of ours: nothing is looked up for it.
  if (!HOOK_KEY.test(request.key)) return { status: 404 };
  const hash = bankFeedHookKeyHash(request.key);
  const lookup = async (): Promise<{ hookId: string; standing: string } | null> =>
    runtime.orgless(async (db) => {
      const { rows } = await sql<{ hook_id: string; standing: string }>`SELECT hook_id, standing FROM ludy_finance.bank_feed_hook_lookup(${provider.id}, ${hash})`.execute(db);
      const row = rows[0];
      return row ? { hookId: row.hook_id, standing: row.standing } : null;
    });
  // The provider's check of an address, when a customer saves it in its portal: answered for a key we know, nothing stored.
  if (provider.hookIsValidation ? provider.hookIsValidation(request.headers) : defaultHookIsValidation(request.headers)) {
    return (await lookup()) ? { status: 200 } : { status: 404 };
  }
  const { requestId, timestamp, signature } = provider.hookHeaders ? provider.hookHeaders(request.headers) : defaultHookHeaders(request.headers);
  const fine = (v: string | undefined, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max && !hasControlCharacter(v);
  if (!fine(requestId, 100) || !fine(timestamp, 40) || !fine(signature, 256)) return { status: 400, code: 'WEBHOOK_MALFORMED' };
  let bodyText: string;
  if (typeof request.body === 'string') {
    if (request.body.length === 0 || request.body.includes('\u0000') || !request.body.isWellFormed() || Buffer.byteLength(request.body, 'utf8') > MAX_BANK_FEED_HOOK_BYTES) {
      return { status: 400, code: 'WEBHOOK_MALFORMED' };
    }
    bodyText = request.body;
  } else {
    if (request.body.byteLength === 0 || request.body.byteLength > MAX_BANK_FEED_HOOK_BYTES || request.body.includes(0)) {
      return { status: 400, code: 'WEBHOOK_MALFORMED' };
    }
    try {
      // Preserve any leading UTF-8 BOM (ignoreBOM: true) so the worker verifies HMAC over the exact wire bytes.
      bodyText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(request.body);
    } catch {
      return { status: 400, code: 'WEBHOOK_MALFORMED' };
    }
  }
  if (!provider.hookTimestampFresh(timestamp, now)) return { status: 400, code: 'WEBHOOK_STALE' };
  const hook = await lookup();
  if (!hook) return { status: 404 };
  // A hook stopped by refused notices answers like a stored one, so the provider stops retrying; nothing is stored.
  if (hook.standing !== 'ok') return { status: 200 };
  const turn = budget.take(hook.hookId);
  if (!turn.allowed) return { status: 429, retryAfterSeconds: turn.retryAfterSeconds };
  const put = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ put: string }>`
        SELECT ludy_finance.bank_feed_hook_put_notice(${hook.hookId}::uuid, ${hash}, ${requestId}, ${timestamp}, ${signature}, ${bodyText}) AS put`.execute(db);
      return rows[0]?.put ?? 'gone';
    } catch (error) {
      // Catch inside orgless before Runtime.orgless wraps SQLSTATE 54000 into an INTERNAL DomainError.
      if (error instanceof Error && error.message.includes('BANK_FEED_HOOK_BACKLOG_FULL')) {
        return 'busy';
      }
      throw error;
    }
  });
  if (put === 'accepted' || put === 'duplicate') return { status: 200 };
  if (put === 'busy') return { status: 503, code: 'BANK_FEED_HOOK_BUSY' };
  return { status: 404 };
}

export interface BankFeedHookNoticeRow {
  orgId: string;
  hookId: string;
  generation: number;
  connectionId: string;
  provider: string;
  requestId: string;
  timestamp: string;
  signature: string;
  body: string;
}

export interface BankFeedHookClaimBatch {
  rows: BankFeedHookNoticeRow[];
  // Total queue rows popped (including inactive/stopped hooks dropped in SQL as NULL placeholders)
  // so the relay loop keeps draining whenever a full batch was consumed.
  claimed: number;
}

// The relay's claim of waiting notices (ludy_finance.bank_feed_hook_claim, the worker login's alone). Notices
// older than ten minutes are swept first (ADR-0039), then up to BANK_FEED_HOOK_CLAIM remaining rows are
// deleted and returned with active rows plus all-NULL placeholders for stopped/inactive hooks.
export async function claimBankFeedHookBatch(trx: Transaction<Database>): Promise<BankFeedHookClaimBatch> {
  const { rows } = await sql<{
    org_id: string | null;
    hook_id: string | null;
    generation: number | null;
    connection_id: string | null;
    provider: string | null;
    request_id: string | null;
    notice_timestamp: string | null;
    signature: string | null;
    body: string | null;
  }>`
    SELECT org_id, hook_id, generation, connection_id, provider, request_id, notice_timestamp, signature, body FROM ludy_finance.bank_feed_hook_claim(${BANK_FEED_HOOK_CLAIM}::int)`.execute(trx);
  const active: BankFeedHookNoticeRow[] = [];
  for (const r of rows) {
    if (
      r.org_id === null ||
      r.hook_id === null ||
      r.generation === null ||
      r.connection_id === null ||
      r.provider === null ||
      r.request_id === null ||
      r.notice_timestamp === null ||
      r.signature === null ||
      r.body === null
    ) {
      continue;
    }
    active.push({
      orgId: r.org_id,
      hookId: r.hook_id,
      generation: Number(r.generation),
      connectionId: r.connection_id,
      provider: r.provider,
      requestId: r.request_id,
      timestamp: r.notice_timestamp,
      signature: r.signature,
      body: r.body,
    });
  }
  return { rows: active, claimed: rows.length };
}

export async function claimBankFeedHookNotices(trx: Transaction<Database>): Promise<BankFeedHookNoticeRow[]> {
  return (await claimBankFeedHookBatch(trx)).rows;
}

// The nightly sweep of notices older than ten minutes (ludy_finance.bank_feed_hook_sweep), for a worker that was away: how many went.
export async function sweepBankFeedHookNotices(workerDb: Db): Promise<number> {
  const { rows } = await sql<{ swept: number }>`SELECT ludy_finance.bank_feed_hook_sweep() AS swept`.execute(workerDb);
  return Number(rows[0]?.swept ?? 0);
}

// Counts a refused notice on its hook when the hook's generation still matches what the claim saw; true when the hook is now stopped (ten within an hour). The worker calls it AFTER the claim's transaction has committed, never inside it: the claim holds the deleted notices'
// row locks, and an API retry of the same request id that holds the hook's lock would otherwise wait on the claim while the claim waits on the hook.
export async function rejectBankFeedHook(db: Db | Transaction<Database>, hookId: string, generation: number): Promise<boolean> {
  const { rows } = await sql<{ stopped: boolean }>`SELECT ludy_finance.bank_feed_hook_reject(${hookId}::uuid, ${generation}::int) AS stopped`.execute(db);
  return rows[0]?.stopped === true;
}

// What became of a claimed notice: `ok` (the signature and the client are the connection's: a pull is queued), `refused` (counted on the hook), `dropped` (nothing to do: the adapter or the credential is not there, the
// body is signed but not one the adapter reads, or the secret cannot be read).
export type BankFeedHookVerdict = 'ok' | 'refused' | 'dropped';

export interface BankFeedHookDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  providers: Readonly<Record<string, BankFeedProvider>>;
  reject: (hookId: string, generation: number) => Promise<unknown>;
}

interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

const SYSTEM = { type: 'system' as const, component: 'finance.bank_feed' };

// One verdict for each claimed notice, in order. A connection's secret is opened once for the batch. Nothing is logged here: the worker prints the counts.
export async function verifyBankFeedHookNotices(deps: BankFeedHookDeps, rows: readonly BankFeedHookNoticeRow[]): Promise<BankFeedHookVerdict[]> {
  const secrets = new Map<string, string | null>();
  const secretOf = async (row: BankFeedHookNoticeRow): Promise<string | null> => {
    const key = `${row.orgId}:${row.connectionId}`;
    if (secrets.has(key)) return secrets.get(key) as string | null;
    let secret: string | null = null;
    try {
      const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: row.connectionId }, { actor: SYSTEM, orgId: row.orgId });
      secret = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId: row.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
    } catch {
      // A connection whose owner left or that is no longer active, whose key was retired or whose sealed envelope cannot be opened has no secret to check with. That is the connection's own state, not the batch's:
      // its notices are dropped (a notice is only a hint, the daily pull makes it up) so one broken credential never holds back the other orgs' notices in the shared claim.
    }
    secrets.set(key, secret);
    return secret;
  };
  const verdicts: BankFeedHookVerdict[] = [];
  for (const row of rows) {
    const provider = Object.hasOwn(deps.providers, row.provider) ? (deps.providers[row.provider] as BankFeedProvider) : undefined;
    if (!provider?.verifyHook) {
      verdicts.push('dropped');
      continue;
    }
    const secret = await secretOf(row);
    if (secret === null) {
      verdicts.push('dropped');
      continue;
    }
    let verdict: ReturnType<NonNullable<BankFeedProvider['verifyHook']>>;
    try {
      verdict = provider.verifyHook(secret, { timestamp: row.timestamp, signature: row.signature, body: new TextEncoder().encode(row.body) });
    } catch {
      // A stored credential the adapter cannot read: not the notice's fault, so it is not counted against the hook.
      verdicts.push('dropped');
      continue;
    }
    if (verdict === 'ok') {
      verdicts.push('ok');
    } else if (verdict === 'malformed') {
      // Signed with the connection's own secret but not a notice the adapter reads: dropped, not counted.
      verdicts.push('dropped');
    } else {
      await deps.reject(row.hookId, row.generation);
      verdicts.push('refused');
    }
  }
  return verdicts;
}
