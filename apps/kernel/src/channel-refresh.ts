// Renews channel tokens before they expire (Social plan §3.5, step S6.4, issue #374). Some providers hand out
// short-lived access tokens with single-use refresh tokens (Zalo OA: 25 hours and 3 months): a refresh rotates both,
// so two refreshes of one connection at once would leave one of them holding a dead token. One sweep runs at a time
// across worker processes (a session advisory lock), and each connection is refreshed once per sweep.
//
// What happens if a sweep dies:
// - before the provider call: nothing changed; the next sweep tries again;
// - after the call, before kernel.channel.refresh commits: the provider rotated the tokens and the new pair is lost;
//   the next refresh is refused and the connection is marked expired, so an owner or admin reconnects it. Nothing
//   is posted with a token nobody has.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Refresher } from '@ludy/channel';
import type { Db } from '@ludy/db';
import { DomainError, type CredentialBroker, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { sanitizeChannelRefreshError, type SealedChannelCredential } from '@ludy/kernel';

const ACTOR: SystemActor = { type: 'system', component: 'kernel.channel.refresh' };
// Refresh tokens that expire within this window: Zalo's access tokens last 25 hours, so a sweep every 10 minutes
// renews each one about 6 hours ahead, with room for a worker that was down for a while.
export const REFRESH_HORIZON_SECONDS = 6 * 3600;
export const REFRESH_SWEEP_MS = 10 * 60_000;
const REFRESH_LIMIT = 200;
const LOCK_KEY = 'crove.channel-refresh';

export interface RefreshDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  workerDb: Db;
  refreshers: Readonly<Record<string, Refresher>>;
}

export interface RefreshOutcome {
  refreshed: number;
  expired: number;
  failed: number;
  skipped: boolean;
}

interface Due {
  org_id: string;
  connection_id: string;
  provider: string;
  version: Date;
}

interface CachedRefresh {
  secret: string;
  expiresAt: Date | null;
}

// Sweep-local deduplication key for sibling connections within the same (orgId, provider) sharing one rotating grant
// (e.g. multiple X Ads accounts connected in one OAuth 2.0 PKCE exchange). Strictly scoped to (orgId, provider) and
// hashed so plaintext tokens never sit in map keys; never shared across orgs or sweeps.
function grantCacheKey(orgId: string, provider: string, secret: string): string {
  let tokenMaterial = secret;
  if (provider === 'x_ads' || provider === 'xwrite_ads') {
    try {
      const parsed = JSON.parse(secret) as { refreshToken?: unknown } | null;
      if (typeof parsed?.refreshToken === 'string' && parsed.refreshToken) {
        tokenMaterial = parsed.refreshToken;
      }
    } catch {
      // Malformed JSON falls back to hashing the raw secret; the refresher handles rejection.
    }
  }
  const digest = createHash('sha256').update(tokenMaterial).digest('hex');
  return `${orgId}\0${provider}\0${digest}`;
}

export async function refreshChannels(deps: RefreshDeps): Promise<RefreshOutcome> {
  const providers = Object.keys(deps.refreshers);
  const outcome: RefreshOutcome = { refreshed: 0, expired: 0, failed: 0, skipped: false };
  if (providers.length === 0) return outcome;
  return deps.workerDb.connection().execute(async (db) => {
    const { rows } = await sql<{ locked: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended(${LOCK_KEY}, 0)) AS locked`.execute(db);
    if (!rows[0]?.locked) return { ...outcome, skipped: true };
    const rotatedByGrant = new Map<string, CachedRefresh>();
    try {
      // Each provider with its own window: a Zalo token (25 hours) a few hours ahead, a 60-day Threads token a week ahead.
      const due = { rows: [] as Due[] };
      for (const provider of providers) {
        const horizon = deps.refreshers[provider]?.horizonSeconds ?? REFRESH_HORIZON_SECONDS;
        const { rows: part } = await sql<Due>`
        SELECT org_id, connection_id, provider, version
          FROM ludy_kernel.channel_refresh_due(${REFRESH_LIMIT}::int, ${[provider]}::text[], ${horizon}::int)`.execute(db);
        due.rows.push(...part);
      }
      for (const row of due.rows) {
        const refresher = deps.refreshers[row.provider];
        if (!refresher) continue;
        const result = await refreshOne(deps, refresher, row, rotatedByGrant).catch((error: unknown) => {
          const code = error instanceof DomainError ? sanitizeChannelRefreshError(error.code) : 'UNEXPECTED_ERROR';
          console.error(`[channel-refresh] connection=${row.connection_id} org=${row.org_id} provider=${row.provider} code=${code}`);
          return recordRefreshFailure(deps, row, code);
        });
        if (result !== 'skipped') outcome[result] += 1;
      }
      return outcome;
    } finally {
      rotatedByGrant.clear();
      await sql`SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended(${LOCK_KEY}, 0))`.execute(db);
    }
  });
}

async function recordRefreshFailure(deps: RefreshDeps, row: Due, rawCode: string): Promise<'failed'> {
  const code = sanitizeChannelRefreshError(rawCode);
  const options = { actor: ACTOR, orgId: row.org_id };
  const ifVersion = row.version.toISOString();
  try {
    const recorded = await deps.runtime.execute<{ recorded: boolean; failures: number; backoffSeconds: number; enteredBackoff: boolean }>(
      'kernel.channel.refresh_fail',
      { connectionId: row.connection_id, ifVersion, code },
      options,
    );
    if (recorded.recorded && recorded.enteredBackoff) {
      console.warn(
        `[channel-refresh] backoff connection=${row.connection_id} org=${row.org_id} provider=${row.provider} code=${code} failures=${recorded.failures} backoff_seconds=${recorded.backoffSeconds}`,
      );
    }
  } catch (error) {
    // Do not mask the original failure; log only ids and sanitized DomainError code or UNEXPECTED_ERROR, never raw name, message, or tokens.
    const errCode = error instanceof DomainError ? sanitizeChannelRefreshError(error.code) : 'UNEXPECTED_ERROR';
    console.error(`[channel-refresh] record_fail connection=${row.connection_id} org=${row.org_id} provider=${row.provider} err=${errCode}`);
  }
  return 'failed';
}

async function refreshOne(
  deps: RefreshDeps,
  refresher: Refresher,
  row: Due,
  rotatedByGrant: Map<string, CachedRefresh>,
): Promise<'refreshed' | 'expired' | 'failed' | 'skipped'> {
  const options = { actor: ACTOR, orgId: row.org_id };
  const ifVersion = row.version.toISOString();
  let sealed: SealedChannelCredential;
  try {
    sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: row.connection_id }, options);
  } catch (error) {
    // The member who connected it left, or it is no longer active: the publish path reports it; nothing to renew.
    if (error instanceof DomainError) {
      if (error.code === 'CHANNEL_NOT_FOUND' || error.code === 'CHANNEL_NOT_ACTIVE') return 'failed';
      return recordRefreshFailure(deps, row, error.code);
    }
    throw error;
  }
  const binding = { orgId: row.org_id, provider: sealed.provider, externalAccountId: sealed.externalAccountId };
  const secret = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, binding);
  const cacheKey = grantCacheKey(row.org_id, row.provider, secret);
  let rotated = rotatedByGrant.get(cacheKey);
  if (!rotated) {
    const result = await refresher.refresh(secret);
    if ('refused' in result) {
      await deps.runtime.execute('kernel.channel.mark_expired', { connectionId: row.connection_id, reason: `refresh refused (${result.refused})`.slice(0, 200), ifVersion }, options);
      return 'expired';
    }
    if ('skipped' in result) return 'skipped';
    if ('failed' in result) return recordRefreshFailure(deps, row, result.failed);
    rotated = { secret: result.secret, expiresAt: result.expiresAt };
    // Cache immediately after provider rotation so sibling connections in the same org sharing this single-use
    // refresh token reuse the newly rotated pair instead of spending a dead token.
    rotatedByGrant.set(cacheKey, rotated);
  }
  const next = deps.broker.seal(rotated.secret, binding);
  const command = { connectionId: row.connection_id, ifVersion, expiresAt: rotated.expiresAt?.toISOString() ?? null, credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') } };
  // The provider has rotated the tokens: this write is the only copy of them, so a passing database error is retried.
  for (let attempt = 1; ; attempt++) {
    try {
      const stored = await deps.runtime.execute<{ refreshed: boolean }>('kernel.channel.refresh', command, options);
      return stored.refreshed ? 'refreshed' : 'failed';
    } catch (error) {
      if (attempt >= 3 || error instanceof DomainError) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
}
