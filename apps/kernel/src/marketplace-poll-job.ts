// SPDX-License-Identifier: AGPL-3.0-only
// The pull of a marketplace connection's orders, the worker's half (#2519, ADR-0045 point 7, plan stock-and-marketplaces.md section 8.7), run as the system for one connection. The credential
// is opened here and nowhere else (the API only seals it, ADR-0025). The provider is asked for the orders since the connection's cursor; what it lists is written as a CSV in the layout of the
// platform's own order report and ingested with finance.marketplace_connection.ingest_page (which runs kernel.file.ingest: source `upload`, the connection's entity, content type text/csv, and links the file to the connection), the SAME intake as a file a member drops in the Inbox.
// The normal extraction event then fires and readMarketplaceFile stages the file, so the parsing sandbox, the checks, the Inbox card and the 90-day retention apply unchanged.
//
// The poll itself never confirms: a member confirms in the Inbox, and a profile without a prior human-confirmed import writes no order and no stock by itself.
// When the linked connection is active with `auto_confirm = true` and the org already has a prior human-confirmed import for that platform (#2802), readMarketplaceFile auto-confirms the staged order report through finance.marketplace.confirm.
// It never calls a write endpoint of a platform: the port has none. The same page of orders gives the same bytes, so the intake's content hash recognises a repeat and stages nothing twice; the cursor moves only
// after the ingest succeeded. A failure records a state (unreachable, credentials, rate_limited, too_large), never the provider's own text. Nothing here logs or stores a credential or a
// provider's message: ids, counts and states.
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  MARKETPLACE_PLATFORM_LIMITS,
  MarketplaceProviderError,
  SANDBOX_MARKETPLACE_SECRET,
  incomeSpan,
  marketplaceCsvRows,
  marketplaceIncomeCsv,
  marketplaceOrdersCsv,
  ordersSpan,
  parseMarketplaceIncomePage,
  parseMarketplaceOrderPage,
  splitWritableOrders,
  type MarketplaceIncomeOptions,
  type MarketplaceOrder,
  type MarketplacePollEnding,
  type MarketplacePollTarget,
  type MarketplaceProvider,
  type MarketplaceAuthorizeTarget,
  type MarketplaceTestResult,
} from '@ludy/mod-finance';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, fileKey, putFile, sha256Hex, type BlobStore, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { readAuthorizeReturn } from './marketplace-authorize-return.ts';
import { firstIncomeDay, joinPollCursor, splitPollCursor } from './marketplace-income-leg.ts';

const SYSTEM = { type: 'system' as const, component: 'finance.marketplace' };

// The seller id a sealed secret names (the authorize step writes it beside the tokens, #4285): a short word or nothing. Anything else (a secret of another shape, a value that is not a plain id) is nothing, never
// an error: it only decides whether the previous seller is known, and a secret that does not parse was already refused by the trade.
const SELLER_REF = /^[A-Za-z0-9_-]{1,64}$/;
const sellerRefOf = (value: unknown): string | null => (typeof value === 'string' && SELLER_REF.test(value) ? value : null);
// The seller a connection's secret names: Lazada keeps `sellerId`; Shopee's seller is the shop, kept as `shopId` (its authorization's `sellerRef`), which a `sellerId` read never saw, so a changed shop was never
// compared (#5491 follow-up). The other adapters read as before.
function sellerIdOfSecret(secret: string, adapter: string): unknown {
  try {
    const parsed: unknown = JSON.parse(secret);
    if (typeof parsed !== 'object' || parsed === null) return null;
    return adapter === 'shopee' ? (parsed as { shopId?: unknown }).shopId : (parsed as { sellerId?: unknown }).sellerId;
  } catch {
    return null;
  }
}

export interface MarketplacePollJob {
  orgId: string;
  // The marketplace connection's id (the finance module's row), not the channel connection's.
  connectionId: string;
  // What the job does: a poll (also when left out), a connection test or the finish of a seller's authorization (#4238). Closed: see zMarketplaceJob.
  kind?: 'poll' | 'test' | 'authorize' | undefined;
}

export interface MarketplacePollDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  store: BlobStore;
  providers: Readonly<Record<string, MarketplaceProvider>>;
}

export type MarketplacePollOutcome =
  // The connection is left alone (gone, no longer active, its adapter off on this deployment): nothing was asked and nothing is recorded.
  | { state: 'skipped'; reason: string }
  | { state: MarketplacePollEnding; orders: number; staged: boolean };

interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

// The connection's id is in the name, so the Inbox files of one connection can be told from every other (the finance module counts what waits for a connection by it).
const csvFilename = (platform: string, connectionId: string, orders: readonly MarketplaceOrder[]): string => {
  const span = ordersSpan(orders);
  return `don-hang-${platform}-${connectionId}${span ? `-${span.from}-${span.to}` : ''}.csv`;
};

// The most pages one run reads: a shop with more waiting is caught up over the next runs (the sweep queues one every fifteen minutes), so no run holds the worker for long. Each page is ingested and
// its cursor recorded before the next is asked, so a run that stops anywhere loses nothing.
export const MARKETPLACE_MAX_PAGES_PER_RUN = 5;

// The job's payload (ids only), closed: a `kind` the worker does not know is refused, never guessed. A job queued before `kind` existed has none and is a poll.
export const MARKETPLACE_JOB_KINDS = ['poll', 'test', 'authorize'] as const;
export const zMarketplaceJob = z.strictObject({ orgId: zId, connectionId: zId, kind: z.enum(MARKETPLACE_JOB_KINDS).optional() });
export const marketplaceJobKind = (job: { kind?: (typeof MARKETPLACE_JOB_KINDS)[number] | undefined }): (typeof MARKETPLACE_JOB_KINDS)[number] => job.kind ?? 'poll';

// The credential: the offline provider has none; a real one is opened here from the sealed copy, and refused once the member who connected it may no longer use it or the connection is no longer
// active (a `null` then, after the connection was marked expired when its owner left).
async function openSecret(deps: MarketplacePollDeps, provider: MarketplaceProvider, orgId: string, channelConnectionId: string, options: { actor: typeof SYSTEM; orgId: string }): Promise<string | null> {
  if (provider.hosts.length === 0) return SANDBOX_MARKETPLACE_SECRET;
  try {
    const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: channelConnectionId }, options);
    return String(deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId }));
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE')) {
      if (error.code === 'CHANNEL_OWNER_LEFT') await deps.runtime.execute('kernel.channel.mark_expired', { connectionId: channelConnectionId, reason: 'owner_left' }, options);
      return null;
    }
    throw error;
  }
}

export type MarketplaceAuthorizeOutcome =
  | { state: 'skipped'; reason: string }
  // `superseded`: the connection or the code changed after the worker read it (a reconnect, a second authorization): the new credential was NOT stored and nothing was overwritten.
  | { state: 'authorized' | 'refused' | 'failed' | 'superseded' };

// The finish of a seller's authorization, the worker's half (#4238): the one-time code and the connection's secret are opened here and nowhere else, the code is traded with the seller's own secret (the
// provider's `authorize`, one call, never repeated: a code is single use), and a good answer replaces the connection's credential and marks the authorization done in ONE command, so the tokens are never
// half stored. A refusal or a failure is recorded as such and the code is cleared whatever the result. Nothing here logs or stores a token, a code or the platform's text: ids and a state.
export async function runMarketplaceAuthorize(deps: MarketplacePollDeps, job: MarketplacePollJob): Promise<MarketplaceAuthorizeOutcome> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const target = await deps.runtime.query<MarketplaceAuthorizeTarget>('finance.marketplace_connection.authorize_target', { id: job.connectionId }, options);
  if (target.action === 'none') return { state: 'skipped', reason: target.reason };
  // A code that waited past the window is not traded: it is recorded as failed (and the sealed code cleared) so the seller sees it and authorizes again.
  if (target.action === 'expired') {
    await deps.runtime.execute('finance.marketplace_connection.authorize_record', { id: job.connectionId, codeDigest: target.codeDigest, outcome: 'failed' }, options);
    return { state: 'failed' };
  }
  if (!Object.hasOwn(deps.providers, target.adapter)) return { state: 'skipped', reason: 'provider_off' };
  const provider = deps.providers[target.adapter] as MarketplaceProvider;
  if (!provider.authorize) return { state: 'skipped', reason: 'no_authorize' };
  const record = async (outcome: 'refused' | 'failed'): Promise<MarketplaceAuthorizeOutcome> => {
    await deps.runtime.execute('finance.marketplace_connection.authorize_record', { id: job.connectionId, codeDigest: target.codeDigest, outcome }, options);
    return { state: outcome };
  };
  // The connection's secret (and the binding it is sealed under, for sealing the new one) and the code, each opened for its own binding.
  let sealed: SealedChannelCredential;
  try {
    sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: target.channelConnectionId }, options);
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE')) {
      if (error.code === 'CHANNEL_OWNER_LEFT') await deps.runtime.execute('kernel.channel.mark_expired', { connectionId: target.channelConnectionId, reason: 'owner_left' }, options);
      return record('failed');
    }
    throw error;
  }
  const binding = { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId };
  let secret: string;
  let code: string;
  try {
    secret = String(deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, binding));
    code = String(deps.broker.open({ keyId: target.codeKeyId, envelope: Buffer.from(target.codeEnvelope, 'base64') }, { orgId: job.orgId, provider: sealed.provider, externalAccountId: target.codeAccount }));
  } catch {
    // A secret or a code that does not open under its own binding is not one this system sealed: nothing is asked of the platform.
    console.warn(`[marketplace] ${job.connectionId.slice(0, 8)}: authorize, a sealed value did not open`);
    return record('failed');
  }
  let result;
  try {
    // The sealed text is the code, or the code with the shop id the platform's return named (#5491, slice 3); an adapter that needs only the code ignores the second part.
    const opened = readAuthorizeReturn(code);
    result = opened.returned ? await provider.authorize(secret, opened.code, opened.returned) : await provider.authorize(secret, opened.code);
  } catch {
    // The port's trade answers a result and does not throw; anything that does is not kept (its text may carry a URL or a header). The code may be spent, so it is not asked again.
    return record('failed');
  }
  if ('refused' in result) return record('refused');
  if ('failed' in result) return record('failed');
  const next = deps.broker.seal(result.granted.secret, binding);
  // When a TikTok Shop authorization grants customer-service scopes (`seller.cs.read`), provision/refresh the paired
  // `tiktok_shop` Hộp thư channel connection in the same transaction (#8186).
  let chatSync:
    | {
        provider: 'tiktok_shop';
        externalAccountId: string;
        displayName: string;
        scopes: string[];
        expiresAt: string | null;
        credential: { keyId: string; envelope: string };
      }
    | undefined;
  if (target.adapter === 'tiktok_shop') {
    try {
      const grantedObj = JSON.parse(result.granted.secret) as { shopId?: unknown; scopes?: unknown };
      const shopId = typeof grantedObj.shopId === 'string' && grantedObj.shopId.trim().length > 0 ? grantedObj.shopId.trim() : null;
      const rawScopes = Array.isArray(grantedObj.scopes) ? grantedObj.scopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0) : [];
      const csScopes = rawScopes.filter((s) => s === 'seller.cs.read' || s === 'seller.cs.write');
      if (shopId && csScopes.includes('seller.cs.read')) {
        const chatBinding = { orgId: job.orgId, provider: 'tiktok_shop', externalAccountId: shopId };
        const chatSealed = deps.broker.seal(result.granted.secret, chatBinding);
        chatSync = {
          provider: 'tiktok_shop',
          externalAccountId: shopId,
          displayName: 'TikTok Shop',
          scopes: csScopes,
          expiresAt: result.granted.accessExpiresAt ? result.granted.accessExpiresAt.toISOString() : null,
          credential: { keyId: chatSealed.keyId, envelope: chatSealed.envelope.toString('base64') },
        };
      }
    } catch {
      chatSync = undefined;
    }
  }
  const command = {
    id: job.connectionId,
    codeDigest: target.codeDigest,
    ifVersion: target.channelVersion,
    expiresAt: result.granted.accessExpiresAt.toISOString(),
    reauthorizeBy: result.granted.refreshExpiresAt ? result.granted.refreshExpiresAt.toISOString() : null,
    credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') },
    // Which seller authorized, and which one the connection's previous secret named: the command refuses a different seller (#4285). Short words only, read from the two secrets this step already holds.
    sellerRef: sellerRefOf(result.granted.sellerRef ?? null),
    priorSellerRef: sellerRefOf(sellerIdOfSecret(secret, target.adapter)),
    ...(chatSync ? { chatSync } : {}),
  };
  // The platform has spent the code and given the pair: this command holds the only copy of the tokens, so a passing database error is tried again (the command is safe to repeat: it records only the pending
  // authorization of this code, once).
  for (let attempt = 1; ; attempt++) {
    try {
      const stored = await deps.runtime.execute<{ recorded: boolean }>('finance.marketplace_connection.authorize_complete', command, options);
      return { state: stored.recorded ? 'authorized' : 'superseded' };
    } catch (error) {
      if (error instanceof DomainError) return record('failed');
      if (attempt >= 3) {
        // The tokens are lost with this job (the code is spent): at least the sealed code is cleared and the seller sees a failure, as far as the database lets this one write through.
        await record('failed').catch(() => undefined);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
}

export type MarketplaceTestOutcome = { state: 'skipped'; reason: string } | { state: MarketplaceTestResult };

// The connection test, the worker's half (#4238): open the credential, ask the provider's one cheap read, record the state. It never moves the cursor and never ingests: the only thing it writes is the
// test state (finance.marketplace_connection.record_test). What was refused or unreachable is a state, never the provider's text.
export async function runMarketplaceTest(deps: MarketplacePollDeps, job: MarketplacePollJob): Promise<MarketplaceTestOutcome> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const target = await deps.runtime.query<MarketplacePollTarget>('finance.marketplace_connection.poll_target', { id: job.connectionId }, options);
  if (target.action === 'none') return { state: 'skipped', reason: target.reason };
  if (!Object.hasOwn(deps.providers, target.adapter)) return { state: 'skipped', reason: 'provider_off' };
  const provider = deps.providers[target.adapter] as MarketplaceProvider;
  const secret = await openSecret(deps, provider, job.orgId, target.channelConnectionId, options);
  let state: MarketplaceTestResult;
  if (secret === null) {
    state = 'wrong_credentials';
  } else {
    try {
      state = await provider.testConnection(secret);
    } catch {
      // The port's test answers a state and does not throw; anything that does is not kept (its text may carry a URL or a header).
      state = 'unreachable';
    }
  }
  await deps.runtime.execute('finance.marketplace_connection.record_test', { id: job.connectionId, state }, options);
  return { state };
}

// A connection whose last poll failed is not asked again at once (Lazada may disable an app for many failing calls, and a refused login does not mend itself): the sweep's poll is skipped until this
// long after the failed one. A refused login waits longest (it needs the seller to act); the rest wait an hour. A good poll clears it, and so does any change of the state.
export const MARKETPLACE_BACKOFF_MS: Readonly<Record<string, number>> = { credentials: 6 * 3_600_000, unreachable: 3_600_000, rate_limited: 3_600_000, too_large: 3_600_000, not_recognized: 3_600_000 };

export async function runMarketplacePoll(deps: MarketplacePollDeps, job: MarketplacePollJob, maxPages: number = MARKETPLACE_MAX_PAGES_PER_RUN, now: () => Date = () => new Date()): Promise<MarketplacePollOutcome> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const target = await deps.runtime.query<MarketplacePollTarget>('finance.marketplace_connection.poll_target', { id: job.connectionId }, options);
  if (target.action === 'none') return { state: 'skipped', reason: target.reason };
  // The adapter switched off on this deployment: nothing is sent and the connection's record is left as it was.
  if (!Object.hasOwn(deps.providers, target.adapter)) return { state: 'skipped', reason: 'provider_off' };
  const provider = deps.providers[target.adapter] as MarketplaceProvider;
  // Backing off after a failed poll: only a provider that reaches a host (the offline one cannot fail this way).
  const wait = target.lastPollState === null ? undefined : MARKETPLACE_BACKOFF_MS[target.lastPollState];
  if (provider.hosts.length > 0 && wait !== undefined && target.lastPolledAt !== null && now().getTime() - Date.parse(target.lastPolledAt) < wait) return { state: 'skipped', reason: 'backoff' };
  // What each leg holds now (shared cursor plus its own poll state): a poll that changes nothing it holds writes nothing (the 15-minute sweep would otherwise add an audit row for every connection
  // every time), and after a page the next one starts from the cursor the page recorded. Income failures only back off the income leg so orders keep polling normally (#4306).
  const held = { cursor: target.cursor, state: target.lastPollState, incomeState: target.lastIncomePollState };
  const writePoll = async (leg: 'orders' | 'income', fields: { state: MarketplacePollEnding; cursor?: string }) => {
    // A failure of a provider that reaches a host is always written (its time starts that leg's back-off, one row an hour at most); anything else that changes nothing the row holds is not.
    const prevState = leg === 'income' ? held.incomeState : held.state;
    const unchanged = fields.state === prevState && (fields.cursor === undefined || fields.cursor === held.cursor);
    if (unchanged && !(provider.hosts.length > 0 && fields.state !== 'ok')) return;
    await deps.runtime.execute(
      'finance.marketplace_connection.record_poll',
      leg === 'income' ? { id: job.connectionId, leg, ...fields } : { id: job.connectionId, ...fields },
      options,
    );
    if (leg === 'income') held.incomeState = fields.state;
    else held.state = fields.state;
    if (fields.cursor !== undefined) held.cursor = fields.cursor;
  };
  const record = (fields: { state: MarketplacePollEnding; cursor?: string }) => writePoll('orders', fields);
  const recordIncome = (fields: { state: MarketplacePollEnding; cursor?: string }) => writePoll('income', fields);

  const secret = await openSecret(deps, provider, job.orgId, target.channelConnectionId, options);
  if (secret === null) {
    await record({ state: 'credentials' });
    return { state: 'credentials', orders: 0, staged: false };
  }

  // At most `maxPages` pages: a page the provider says has more behind it (and that was ingested and recorded) is followed by the next; anything else ends the run with that page's outcome.
  let orders = 0;
  let staged = false;
  let last: MarketplacePageResult = { outcome: { state: 'ok', orders: 0, staged: false }, more: false };
  for (let pages = 0; pages < Math.max(1, maxPages); pages++) {
    // Before every page after the first, the same gate as the first: a member who has left, or a connection closed meanwhile, ends the run (the credential is opened again, never kept past that).
    const current = pages === 0 ? secret : await openSecret(deps, provider, job.orgId, target.channelConnectionId, options);
    if (current === null) {
      await record({ state: 'credentials' });
      last = { outcome: { state: 'credentials', orders: 0, staged: false }, more: false };
      break;
    }
    last = await pollPage({ deps, job, target, provider, secret: current, record, held, options });
    orders += last.outcome.orders;
    staged = staged || last.outcome.staged;
    if (!last.more) break;
  }
  // The income leg (#4302) runs after a whole orders leg only, and respects its own independent back-off (#4306): a state the orders leg ended in (credentials, rate limit, unreachable) is not made worse
  // by asking the same account for more. Its files are the days of income the platform has paid, one file a day; nothing is confirmed and nothing posts.
  const incomeWait = held.incomeState === null ? undefined : MARKETPLACE_BACKOFF_MS[held.incomeState];
  const incomeBackedOff =
    provider.hosts.length > 0 &&
    incomeWait !== undefined &&
    target.lastIncomePolledAt !== null &&
    now().getTime() - Date.parse(target.lastIncomePolledAt) < incomeWait;
  if (last.outcome.state === 'ok' && typeof provider.listIncome === 'function' && !incomeBackedOff) {
    const parts = splitPollCursor(held.cursor);
    const lastSettlementEnd =
      parts.income === null
        ? await deps.runtime.query<string | null>('finance.marketplace_connection.last_settlement_end', { legalEntityId: target.legalEntityId, platform: target.platform }, options)
        : null;
    const incomeOptions: MarketplaceIncomeOptions = {
      minStartDay: firstIncomeDay({ nowMs: now().getTime(), createdAt: target.createdAt, lastSettlementEnd }),
      cache: new Map<string, unknown>(),
    };
    // Bound the income leg by the same `maxPages` cap (at least 1) as the orders leg (#4306).
    for (let pages = 0; pages < Math.max(1, maxPages); pages++) {
      const current = await openSecret(deps, provider, job.orgId, target.channelConnectionId, options);
      if (current === null) {
        await recordIncome({ state: 'credentials' });
        last = { outcome: { state: 'credentials', orders: 0, staged: false }, more: false };
        break;
      }
      const income = await pollIncomePage({ deps, job, target, provider, secret: current, record: recordIncome, held, options, incomeOptions });
      staged = staged || income.outcome.staged;
      last = { outcome: { state: income.outcome.state, orders: 0, staged: false }, more: income.more };
      if (!income.more) break;
    }
  }
  return { state: last.outcome.state, orders, staged };
}

interface MarketplacePageResult {
  outcome: { state: MarketplacePollEnding; orders: number; staged: boolean };
  // The page was ingested and recorded and the provider says more waits behind it.
  more: boolean;
}

interface PageContext {
  deps: MarketplacePollDeps;
  job: MarketplacePollJob;
  target: Extract<MarketplacePollTarget, { action: 'poll' }>;
  provider: MarketplaceProvider;
  secret: string;
  record: (fields: { state: MarketplacePollEnding; cursor?: string }) => Promise<void>;
  held: { cursor: string | null; state: string | null; incomeState: string | null };
  options: { actor: typeof SYSTEM; orgId: string };
}

interface IncomePageContext extends PageContext {
  incomeOptions: MarketplaceIncomeOptions;
}

async function pollPage(ctx: PageContext): Promise<MarketplacePageResult> {
  const { deps, job, target, provider, secret, record, held, options } = ctx;
  const stop = (state: MarketplacePollEnding, orders = 0): MarketplacePageResult => ({ outcome: { state, orders, staged: false }, more: false });
  let given;
  try {
    given = await provider.listOrders(secret, target.platform, splitPollCursor(held.cursor).orders);
  } catch (error) {
    // The cursor stays where it was: the next poll asks for the same orders again.
    // Anything that is not the port's own error is made one of its kind here: its message (which a client library may fill with a URL or a header) is neither kept nor logged, and pg-boss
    // never stores it in the job's output.
    const state: MarketplacePollEnding = error instanceof MarketplaceProviderError ? error.kind : 'unreachable';
    await record({ state });
    console.warn(`[marketplace] ${job.connectionId.slice(0, 8)}: ${state}`);
    return stop(state);
  }

  // The page is checked before anything of it is used (#2840 point 2): decimal strings, real days, known stages, bounded lengths and no field the port does not name. A page that fails is the
  // state `not_recognized`, the cursor stays and nothing is written; its content is never kept or logged, so a provider's text cannot reach pg-boss's error or the log.
  const page = parseMarketplaceOrderPage(given);
  if (page === null) {
    await record({ state: 'not_recognized' });
    console.warn(`[marketplace] ${job.connectionId.slice(0, 8)}: not_recognized`);
    return stop('not_recognized');
  }
  // A page past what the intake accepts is recorded as such and never ingested; the cursor stays, so an owner sees it rather than a silent gap. The limit is on ORDERS, counted by order number: a
  // platform that keeps the state of each item (Lazada) answers an order whose items are in different states as one port order for each state.
  const limit = MARKETPLACE_PLATFORM_LIMITS[target.platform];
  if (new Set(page.orders.map((order) => order.orderNo)).size > limit.pageSize) {
    await record({ state: 'too_large' });
    return stop('too_large', page.orders.length);
  }
  // Nothing new: the poll is recorded with the cursor the provider gave back (and not at all when that changes nothing).
  // The cursor the orders leg moves is its own part of the stored one: the income part beside it is kept as it is.
  const parts = splitPollCursor(held.cursor);
  let moved: { cursor?: string } = {};
  if (page.nextCursor && page.nextCursor !== parts.orders) {
    try {
      const joined = joinPollCursor({ orders: page.nextCursor, income: parts.income });
      if (joined !== null) moved = { cursor: joined };
    } catch {
      // A cursor that holds the separator or leaves no room for the income part is not one the stored form can carry: refused like any answer the port does not name.
      await record({ state: 'not_recognized' });
      return stop('not_recognized');
    }
  }
  if (page.orders.length === 0) {
    await record({ state: 'ok', ...moved });
    return stop('ok');
  }

  // An order the platform's layout cannot carry (a fractional quantity on a platform that writes a row for each unit) is left out and named as a state, never half written.
  const { writable, refused } = splitWritableOrders(target.platform, page.orders);
  const cursor = moved;
  if (writable.length === 0) {
    await record({ state: 'not_recognized', ...cursor });
    return stop('not_recognized');
  }
  // The rows are counted BEFORE any is built (#2840 point 1): a few lines with huge quantities on a platform that writes a row for each unit are refused here, never materialised.
  if (marketplaceCsvRows(target.platform, writable) > EXTRACT_LIMITS.maxOrderLines) {
    await record({ state: 'too_large' });
    return stop('too_large', page.orders.length);
  }
  let csv: string;
  try {
    csv = marketplaceOrdersCsv(target.platform, writable, job.connectionId);
  } catch {
    // The writer refused a page it cannot carry; its message is not kept, and the cursor stays.
    await record({ state: 'not_recognized' });
    return stop('not_recognized');
  }
  const bytes = new TextEncoder().encode(csv);
  // The rows were counted exactly above (the connection row and the head row are not order lines), so only the size is checked here.
  if (bytes.byteLength > EXTRACT_LIMITS.maxOrderReportBytes) {
    await record({ state: 'too_large' });
    return stop('too_large', page.orders.length);
  }
  const sha256 = sha256Hex(bytes);
  const storageKey = fileKey(job.orgId, sha256);
  const generation = await putFile(deps.store, storageKey, bytes, 'text/csv', sha256);
  // The same intake as an upload (source `upload`: the file-source CHECK has no source of its own for a platform's pull, and a new one would need a migration of the hot file table). The
  // content hash dedupes a page read twice, and the extraction job that the event queues stages it for a member. A throw here leaves the cursor where it was, so the retry reads the page again.
  // The command files it and links the file to the connection in the same transaction (#4250); the entity is the connection's, read there, and the source is fixed.
  const filed = await deps.runtime.execute<{ fileId: string; duplicate: boolean }>(
    'finance.marketplace_connection.ingest_page',
    { marketplaceConnectionId: job.connectionId, filename: csvFilename(target.platform, job.connectionId, writable), contentType: 'text/csv', sizeBytes: bytes.byteLength, sha256, storageKey, generation },
    options,
  );
  // Only now does the cursor move. A page that was already ingested hands nothing new to the Inbox.
  const state: MarketplacePollEnding = refused > 0 ? 'not_recognized' : 'ok';
  await record({ state, ...cursor });
  // The next page is read only when this one was whole (`ok`), moved the cursor and the provider says more waits: a page read twice (the same bytes) or a cursor that did not move would loop on the
  // same window, so the run ends there.
  const more = state === 'ok' && page.more === true && cursor.cursor !== undefined && !filed.duplicate;
  return { outcome: { state, orders: filed.duplicate ? 0 : writable.length, staged: !filed.duplicate }, more };
}

// One day of the income leg: ask the provider for the next closed payment day after the income part of the cursor, check the page, write the day's lines as the platform's income CSV and ingest it with
// the SAME command as an order page (the income reader of the worker takes it from there), then, only then, move the income part. A day with no lines moves the cursor and writes nothing.
async function pollIncomePage(ctx: IncomePageContext): Promise<MarketplacePageResult> {
  const { deps, job, target, provider, secret, record, held, options, incomeOptions } = ctx;
  const stop = (state: MarketplacePollEnding): MarketplacePageResult => ({ outcome: { state, orders: 0, staged: false }, more: false });
  const parts = splitPollCursor(held.cursor);
  let given;
  try {
    given = await (provider.listIncome as NonNullable<MarketplaceProvider['listIncome']>)(secret, target.platform, parts.income, incomeOptions);
  } catch (error) {
    // The cursor stays: the next poll asks for the same day again. The error's text is neither kept nor logged (see pollPage).
    const state: MarketplacePollEnding = error instanceof MarketplaceProviderError ? error.kind : 'unreachable';
    await record({ state });
    console.warn(`[marketplace] ${job.connectionId.slice(0, 8)}: income ${state}`);
    return stop(state);
  }
  const page = parseMarketplaceIncomePage(given);
  if (page === null) {
    await record({ state: 'not_recognized' });
    console.warn(`[marketplace] ${job.connectionId.slice(0, 8)}: income not_recognized`);
    return stop('not_recognized');
  }
  // The stored cursor: the orders part untouched, the income part as the provider gave it back (a cursor that cannot be joined is refused like a page the port does not name).
  let next: { cursor?: string } = {};
  if (page.nextCursor && page.nextCursor !== parts.income) {
    try {
      const joined = joinPollCursor({ orders: parts.orders, income: page.nextCursor });
      if (joined !== null) next = { cursor: joined };
    } catch {
      await record({ state: 'not_recognized' });
      return stop('not_recognized');
    }
  }
  if (page.lines.length === 0) {
    // Nothing eligible to read yet (first run before a closed day exists): leave cursor and income state untouched so the UI does not show a completed pull or anchor past a later manual import.
    if (parts.income === null && page.nextCursor === null && held.incomeState === null) {
      return { outcome: { state: 'ok', orders: 0, staged: false }, more: false };
    }
    await record({ state: 'ok', ...next });
    return { outcome: { state: 'ok', orders: 0, staged: false }, more: page.more === true && next.cursor !== undefined };
  }
  if (page.lines.length > EXTRACT_LIMITS.maxIncomeLines) {
    await record({ state: 'too_large' });
    return stop('too_large');
  }
  let csv: string;
  try {
    csv = marketplaceIncomeCsv(target.platform, page.lines, job.connectionId);
  } catch {
    await record({ state: 'not_recognized' });
    return stop('not_recognized');
  }
  const bytes = new TextEncoder().encode(csv);
  if (bytes.byteLength > EXTRACT_LIMITS.maxOrderReportBytes) {
    await record({ state: 'too_large' });
    return stop('too_large');
  }
  const sha256 = sha256Hex(bytes);
  const storageKey = fileKey(job.orgId, sha256);
  const generation = await putFile(deps.store, storageKey, bytes, 'text/csv', sha256);
  const span = incomeSpan(page.lines);
  const filed = await deps.runtime.execute<{ fileId: string; duplicate: boolean }>(
    'finance.marketplace_connection.ingest_page',
    { marketplaceConnectionId: job.connectionId, filename: `thu-nhap-${target.platform}-${job.connectionId}${span ? `-${span.from}-${span.to}` : ''}.csv`, contentType: 'text/csv', sizeBytes: bytes.byteLength, sha256, storageKey, generation },
    options,
  );
  await record({ state: 'ok', ...next });
  return { outcome: { state: 'ok', orders: 0, staged: !filed.duplicate }, more: page.more === true && next.cursor !== undefined };
}
