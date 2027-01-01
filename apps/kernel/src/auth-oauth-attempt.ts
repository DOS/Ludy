// SPDX-License-Identifier: AGPL-3.0-only
// Dual-domain OAuth bounce & cross-tab attempt metadata (#13286).
// Stores minimal, short-lived metadata in the existing definer-only ludy_kernel.oauth_record table under
// model 'ChannelOAuthAttempt', keyed strictly by SHA-256(state) so the raw OAuth state never reaches Postgres.
// - returnOrigin is strictly validated against appOrigins(config) (APP_URL + APP_URL_ALIASES) on BOTH write and read
//   to prevent open redirects even if deployment configuration changes while an attempt is in flight.
// - The unauthenticated return-origin endpoint exposes ONLY { returnOrigin: string | null } and never consumes the
//   attempt or leaks org/user identifiers.
// - Authenticated same-origin cross-tab recovery verifies userId, provider, expiry, and live active owner/admin
//   membership before returning orgSlug, and oauthFinish / connectApp destroys the record upon consumption.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  isAdWriteProviderId,
  zOAuthAttemptProvider,
  zOAuthState,
  type OAuthAttemptProvider,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';

export const CHANNEL_OAUTH_ATTEMPT_MODEL = 'ChannelOAuthAttempt';
export const CHANNEL_OAUTH_ATTEMPT_TTL_SECONDS = 600;
export const OAUTH_RETURN_ORIGIN_PER_MINUTE = 60;

export const zOAuthReturnOriginInput = z.strictObject({
  provider: zOAuthAttemptProvider,
  state: zOAuthState,
});

// Member-editable personal integrations where non-viewer editors ('owner' | 'admin' | 'member') may start and recover OAuth attempts (#13595).
const EDITOR_OAUTH_ATTEMPT_PROVIDERS: ReadonlySet<OAuthAttemptProvider> = new Set([
  'google_calendar',
  'microsoft_calendar',
  'google_meet',
  'zoom',
  'microsoft_teams',
  'rep_mailbox_gmail',
  'rep_mailbox_outlook',
]);

// Enforces per-provider live membership role eligibility on authenticated cross-tab orgSlug recovery (#13286, #13595).
export function canResolveOAuthAttemptRole(provider: OAuthAttemptProvider, role: string): boolean {
  if (isAdWriteProviderId(provider)) return role === 'owner';
  if (EDITOR_OAUTH_ATTEMPT_PROVIDERS.has(provider)) {
    return role === 'owner' || role === 'admin' || role === 'member';
  }
  return role === 'owner' || role === 'admin';
}

export type OAuthAttemptMailScope = 'private' | 'shared';

const ATTEMPT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ChannelOAuthAttemptMeta {
  provider: string;
  orgId: string;
  userId: string;
  returnOrigin: string | null;
  mailScope?: OAuthAttemptMailScope | undefined;
  mailMailboxId?: string | undefined;
}

export interface StoredChannelOAuthAttemptMeta extends ChannelOAuthAttemptMeta {
  consumedAt: Date | null;
}

function stateKeyHash(state: string): Buffer {
  return createHash('sha256').update(state).digest();
}

function parseStrictOrigin(raw: string | null | undefined): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) return null;
  if (!URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  // Require strict origin-only form (no path, query, fragment, userinfo, or trailing slash).
  if (parsed.origin !== raw || parsed.username !== '' || parsed.password !== '') return null;
  return parsed;
}

// Validates a browser Origin against the deployment's exact allowlisted appOrigins (APP_URL + APP_URL_ALIASES).
// Returns the origin only when it is explicitly allowlisted and differs from canonicalAppOrigin; returns null for
// canonical origin, missing headers, or any non-allowlisted / downgraded origin to prevent open redirects.
export function resolveAllowedReturnOrigin(
  candidate: string | null | undefined,
  allowedOrigins: readonly string[],
  canonicalAppOrigin: string | null,
): string | null {
  const parsed = parseStrictOrigin(candidate);
  if (!parsed) return null;
  const origin = parsed.origin;
  if (!allowedOrigins.includes(origin)) return null;
  const canonical = parseStrictOrigin(canonicalAppOrigin)?.origin ?? null;
  if (canonical !== null) {
    if (canonical.startsWith('https://') && !origin.startsWith('https://')) return null;
    if (origin === canonical) return null;
  }
  return origin;
}

export async function saveChannelOAuthAttemptMeta(
  runtime: Pick<Runtime, 'orgless'>,
  input: {
    state: string;
    provider: string;
    orgId: string;
    userId: string;
    returnOrigin: string | null;
    mailScope?: OAuthAttemptMailScope | undefined;
    mailMailboxId?: string | undefined;
    ttlSeconds?: number;
  },
): Promise<void> {
  // Lightweight unit-test runtime stubs omit runtime.orgless; skip persistence cleanly there.
  if (typeof runtime.orgless !== 'function') return;
  const rawTtl = input.ttlSeconds ?? CHANNEL_OAUTH_ATTEMPT_TTL_SECONDS;
  const ttlSeconds = Math.min(900, Math.max(60, Math.trunc(Number.isFinite(rawTtl) ? rawTtl : CHANNEL_OAUTH_ATTEMPT_TTL_SECONDS)));
  const mailScope: OAuthAttemptMailScope | undefined =
    input.mailScope === 'shared' ? 'shared' : input.mailScope === 'private' ? 'private' : undefined;
  const mailMailboxId: string | undefined =
    input.mailMailboxId && ATTEMPT_UUID_RE.test(input.mailMailboxId) ? input.mailMailboxId : undefined;
  const payload: ChannelOAuthAttemptMeta = {
    provider: input.provider,
    orgId: input.orgId,
    userId: input.userId,
    returnOrigin: input.returnOrigin,
    ...(mailScope !== undefined ? { mailScope } : {}),
    ...(mailMailboxId !== undefined ? { mailMailboxId } : {}),
  };
  // Compute expires_at on PostgreSQL's own clock (matching ludy_kernel.oauth_state_create) so JS-vs-DB clock skew
  // or fake JS timers in DB tests never violate oauth_record_upsert's clock_timestamp() expiry guard.
  await runtime.orgless((db) =>
    sql`SELECT ludy_kernel.oauth_record_upsert(
      ${CHANNEL_OAUTH_ATTEMPT_MODEL}::text,
      ${stateKeyHash(input.state)}::bytea,
      ${JSON.stringify(payload)}::jsonb,
      ${null}::text,
      ${null}::text,
      pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => ${ttlSeconds}::integer)
    )`.execute(db),
  );
}

export async function findChannelOAuthAttemptMeta(
  runtime: Pick<Runtime, 'orgless'>,
  state: string,
): Promise<StoredChannelOAuthAttemptMeta | null> {
  if (typeof runtime.orgless !== 'function') return null;
  const { rows } = await runtime.orgless((db) =>
    sql<{ payload: unknown; consumed_at: Date | null }>`
      SELECT payload, consumed_at
      FROM ludy_kernel.oauth_record_find(${CHANNEL_OAUTH_ATTEMPT_MODEL}::text, ${stateKeyHash(state)}::bytea)`
      .execute(db),
  );
  const row = rows[0];
  if (!row || typeof row.payload !== 'object' || row.payload === null || Array.isArray(row.payload)) return null;
  const p = row.payload as Record<string, unknown>;
  if (
    typeof p['provider'] !== 'string' ||
    typeof p['orgId'] !== 'string' ||
    typeof p['userId'] !== 'string' ||
    (p['returnOrigin'] !== null && p['returnOrigin'] !== undefined && typeof p['returnOrigin'] !== 'string') ||
    (p['mailScope'] !== undefined && p['mailScope'] !== 'private' && p['mailScope'] !== 'shared') ||
    (p['mailMailboxId'] !== undefined && (typeof p['mailMailboxId'] !== 'string' || !ATTEMPT_UUID_RE.test(p['mailMailboxId'])))
  ) {
    return null;
  }
  const mailScope: OAuthAttemptMailScope | undefined =
    p['mailScope'] === 'shared' ? 'shared' : p['mailScope'] === 'private' ? 'private' : undefined;
  const mailMailboxId: string | undefined =
    typeof p['mailMailboxId'] === 'string' && ATTEMPT_UUID_RE.test(p['mailMailboxId'])
      ? p['mailMailboxId']
      : undefined;
  return {
    provider: p['provider'],
    orgId: p['orgId'],
    userId: p['userId'],
    returnOrigin: typeof p['returnOrigin'] === 'string' ? p['returnOrigin'] : null,
    ...(mailScope !== undefined ? { mailScope } : {}),
    ...(mailMailboxId !== undefined ? { mailMailboxId } : {}),
    consumedAt: row.consumed_at ?? null,
  };
}

export async function destroyChannelOAuthAttemptMeta(
  runtime: Pick<Runtime, 'orgless'>,
  state: string,
): Promise<void> {
  if (typeof runtime.orgless !== 'function') return;
  await runtime.orgless((db) =>
    sql`SELECT ludy_kernel.oauth_record_destroy(${CHANNEL_OAUTH_ATTEMPT_MODEL}::text, ${stateKeyHash(state)}::bytea)`.execute(db),
  );
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export async function destroyChannelOAuthAttemptMetaByHash(
  runtime: Pick<Runtime, 'orgless'>,
  stateHash: string,
): Promise<void> {
  if (typeof runtime.orgless !== 'function') return;
  // Accept both `sha256:<64 hex>` (returned by oauthStateHash / stored in authorize_state_hash) and bare 64-char hex.
  const hex = stateHash.startsWith('sha256:') ? stateHash.slice('sha256:'.length) : stateHash;
  if (!SHA256_HEX_RE.test(hex)) return;
  const keyHash = Buffer.from(hex, 'hex');
  await runtime.orgless((db) =>
    sql`SELECT ludy_kernel.oauth_record_destroy(${CHANNEL_OAUTH_ATTEMPT_MODEL}::text, ${keyHash}::bytea)`.execute(db),
  );
}
