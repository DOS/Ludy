// SPDX-License-Identifier: AGPL-3.0-only
// The embedded OAuth 2.1 authorization server of the MCP endpoint (ADR-0032 decisions 1 to 9, ADR-0051 decision 2, issue #2975).
//
// `oidc-provider` is the protocol engine (PKCE with S256 only, RFC 8707 resource indicators, RFC 9207 `iss`, dynamic client registration,
// OAuth Client ID Metadata Documents, revocation, refresh token rotation with reuse detection). It stores no user: the account id of every
// grant is the `user_account` id of a person who signed in with Supabase Auth, resolved by the consent route below. Nothing here is a
// session of the SPA: the provider's own cookies authorize only an interaction, never /api.
//
// What this file fixes, so a deployment cannot weaken it:
//   - one resource, `PUBLIC_URL/mcp`, the scopes `ludy.read`, `ludy.member.read` (#7647: a member's own tasks, published meetings, and note metadata, member grant only), and the write scopes `ludy.social.draft` (#3227: a Social draft for a person to review), `ludy.engage.write`, `ludy.ads.draft` (#3858,
//     per-line scopes), and `ludy.notes.draft_write` (#6826), each optional scope explicitly ticked on the consent page; any other resource is `invalid_target`, any other scope `invalid_scope`;
//   - public clients only (no client secret, `token_endpoint_auth_method: none`), authorization code with PKCE, refresh token;
//   - access tokens are JWTs (RFC 9068), ES256, 60 minutes (#13664, ADR-0032 2026-12-29 amendment), audience exactly the resource, with the grant and org of the live agent_grant
//     as claims; the token is refused at the endpoint the moment the grant is no longer in good standing (ludy_kernel.mcp_grant_verify);
//   - a code lives 60 seconds, a refresh token 30 days and rotates (concurrent or within-30s retries with the same client_id share a fail-closed in-memory grace window; a replay after 30s destroys the grant's tokens), the authorization server's own
//     session 15 minutes, an interaction 10 minutes;
//   - the consent page is the SPA's, strictly first-party on PUBLIC_URL (in split-origin HTTPS deployments where APP_URL is another origin, issuer, metadata, consent, and interaction cookies stay on PUBLIC_URL).
import { sql } from 'kysely';
import { createLocalJWKSet, exportJWK, importJWK, jwtVerify, type JSONWebKeySet, type JWK } from 'jose';
import Provider, { errors, type Configuration } from 'oidc-provider';
import type { Db } from '@ludy/db';
import { MCP_SCOPE_IDS, MCP_WRITE_SCOPE_IDS } from '@ludy/kernel-contract';
import { createAccountEmailAccess } from './auth-access.ts';
import type { Config } from './config.ts';
import { oauthAdapterFor, keyHash } from './oauth-adapter.ts';

export const MCP_SCOPE = MCP_SCOPE_IDS[0];
// The private read scope of a member-bound grant (#7647): own tasks, own published meetings/action items, and own note metadata (never note body or transcripts). Never part of a company grant and off by default unless ticked.
export const MCP_MEMBER_READ_SCOPE = MCP_SCOPE_IDS[1];
// The scope of the one MCP write (#3227): a draft Social post. Never part of a grant unless the person ticked it on the consent page.
export const MCP_DRAFT_SCOPE = MCP_SCOPE_IDS[2];
// Company-grant scopes only (`ludy.read` plus write scopes; never `ludy.member.read`). Used for pairing tokens and company catalog profiles.
export const MCP_COMPANY_SCOPES = [MCP_SCOPE, ...MCP_WRITE_SCOPE_IDS] as const;
// Every scope this server offers a client: the read scope, the member private read scope, and the write scopes (each optional scope is a choice the person makes on the consent page, off by default; ADR-0051 decision 11, #7647).
export const MCP_OFFERED_SCOPES = [MCP_SCOPE, MCP_MEMBER_READ_SCOPE, ...MCP_WRITE_SCOPE_IDS] as const;
// Accounting Partner Connect scopes (#11699, ADR-0070): strictly isolated from MCP scopes and bound to ${PUBLIC_URL}/partner/v1.
export const PARTNER_READ_SCOPE = 'finance:partner:read';
export const PARTNER_DOSSIER_SCOPE = 'finance:partner:dossier';
export const PARTNER_DOC_REQUEST_SCOPE = 'finance:partner:doc-request';
export const PARTNER_PROPOSE_SCOPE = 'finance:partner:propose';
export const PARTNER_OPTIONAL_SCOPES = [PARTNER_DOSSIER_SCOPE, PARTNER_DOC_REQUEST_SCOPE, PARTNER_PROPOSE_SCOPE] as const;
export const PARTNER_OFFERED_SCOPES = [PARTNER_READ_SCOPE, ...PARTNER_OPTIONAL_SCOPES] as const;
const MCP_SCOPE_SET: ReadonlySet<string> = new Set(MCP_OFFERED_SCOPES);
const PARTNER_SCOPE_SET: ReadonlySet<string> = new Set(PARTNER_OFFERED_SCOPES);

function classifyScopes(raw: unknown): { hasMcp: boolean; hasPartner: boolean } {
  const tokens = typeof raw === 'string' ? raw.split(/\s+/).filter((s) => s.length > 0) : [];
  let hasMcp = false;
  let hasPartner = false;
  for (const token of tokens) {
    if (MCP_SCOPE_SET.has(token)) hasMcp = true;
    if (PARTNER_SCOPE_SET.has(token)) hasPartner = true;
  }
  return { hasMcp, hasPartner };
}
export const ACCESS_TOKEN_SECONDS = 3600;
export const REFRESH_GRACE_SECONDS = 30;
const REFRESH_GRACE_MS = REFRESH_GRACE_SECONDS * 1000;
const MAX_REFRESH_GRACE_ENTRIES = 2_000;
const CODE_SECONDS = 60;
const REFRESH_SECONDS = 30 * 24 * 3600;
const SESSION_SECONDS = 900;
const INTERACTION_SECONDS = 600;
const GRANT_SECONDS = 90 * 24 * 3600;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

type RunDb = <O>(fn: (db: Db) => Promise<O>) => Promise<O>;

// The claims the access token carries beyond the standard ones: the live grant it belongs to and its org.
export const GRANT_CLAIM = 'ludy_grant';
export const ORG_CLAIM = 'ludy_org';

export interface AccessTokenClaims {
  grantId: string;
  orgId: string;
  clientId: string;
  userId: string;
  scopes: string[];
}

export interface RefreshGrantCapture {
  oauthGrantId: string;
  grantId: string;
  orgId: string;
  clientId: string;
  isPartner: boolean;
}

export interface RefreshGraceRequest {
  clientId: string;
  refreshToken: string;
  requestedResource: string;
  requestedScope: string;
}

export type RefreshGraceOutcome =
  | { kind: 'ok'; body: Record<string, unknown>; status: 200 }
  | { kind: 'http'; body: Record<string, unknown>; status: number }
  | { kind: 'bypass' }
  | { kind: 'unavailable' }
  | { kind: 'error' };

export interface RefreshGraceCapture {
  grant: RefreshGrantCapture | null;
  onCaptured?: (grant: RefreshGrantCapture) => void;
  onSuccess?: (grant: RefreshGrantCapture, body: Record<string, unknown>, expiresIn: number) => boolean;
  onError?: (status: number, body: Record<string, unknown>) => void;
}

export interface RefreshGraceLeader {
  readonly capture: RefreshGraceCapture;
  readonly isEvicted: () => boolean;
  completeOk(grant: RefreshGrantCapture, body: Record<string, unknown>, expiresIn: number): boolean;
  completeHttp(status: number, body: Record<string, unknown>): void;
  completeError(): void;
  release(): void;
}

export type RefreshGraceClaim =
  | { kind: 'hit'; outcome: RefreshGraceOutcome }
  | { kind: 'leader'; leader: RefreshGraceLeader }
  | { kind: 'bypass' };

export interface RefreshGraceController {
  claim(req: RefreshGraceRequest): Promise<RefreshGraceClaim>;
  bindRequest(req: object, capture: RefreshGraceCapture): void;
  unbindRequest(req: object): void;
  evictByOauthGrantId(oauthGrantId: string): void;
  evictByAgentGrantId(agentGrantId: string): void;
}

export interface OauthServerOptions {
  now?: () => number;
}

export interface OauthServer {
  readonly provider: Provider;
  // The issuer and the two isolated resources (MCP and Accounting Partner Connect), as the metadata names them.
  readonly issuer: string;
  readonly resource: string;
  readonly partnerResource: string;
  // Verifies an MCP access token (signature, issuer, /mcp audience, expiry and claims), or null for every refusal alike.
  verifyAccessToken(token: string): Promise<AccessTokenClaims | null>;
  // Verifies an Accounting Partner Connect access token (signature, issuer, /partner/v1 audience, expiry and claims), or null.
  verifyPartnerAccessToken(token: string): Promise<AccessTokenClaims | null>;
  // Fail-closed 30-second concurrent-refresh grace controller (in-memory only, zero plaintext tokens in PostgreSQL).
  readonly refreshGrace: RefreshGraceController;
}

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

export function mcpResourceOf(config: Pick<Config, 'PUBLIC_URL'>): string {
  return `${trimSlash(config.PUBLIC_URL)}/mcp`;
}

export function partnerResourceOf(config: Pick<Config, 'PUBLIC_URL'>): string {
  return `${trimSlash(config.PUBLIC_URL)}/partner/v1`;
}

// The public half of the signing keys: what the provider publishes and what the endpoint verifies with.
async function publicKeySet(privateSet: JSONWebKeySet): Promise<JSONWebKeySet> {
  const keys = await Promise.all(
    privateSet.keys.map(async (key) => {
      const imported = await importJWK(key, 'ES256', { extractable: true });
      if (imported instanceof Uint8Array) throw new Error('OAUTH_JWKS holds a symmetric key');
      // The private part (`d`) never leaves: only the public coordinates, the id and the algorithm are published.
      const exported = await exportJWK(imported);
      const publicKey: JWK = { kty: exported.kty ?? 'EC', crv: exported.crv ?? 'P-256', x: exported.x ?? '', y: exported.y ?? '', ...(key.kid ? { kid: key.kid } : {}), alg: 'ES256', use: 'sig' };
      return publicKey;
    }),
  );
  return { keys };
}

interface GraceCacheEntry {
  key: string;
  clientId: string;
  requestedResource: string;
  requestedScope: string;
  grant: RefreshGrantCapture;
  body: Record<string, unknown>;
  expiresIn: number;
  createdAt: number;
  expiresAt: number;
  returnedRefreshKey: string;
  returnedRefreshHash: Buffer;
  evicted: boolean;
}

type FlightResult =
  | { kind: 'ok'; entry: GraceCacheEntry }
  | { kind: 'http'; status: number; body: Record<string, unknown> }
  | { kind: 'error' };

interface InFlightRefresh {
  key: string;
  clientId: string;
  requestedResource: string;
  requestedScope: string;
  oauthGrantId: string | null;
  agentGrantId: string | null;
  evicted: boolean;
  settled: boolean;
  promise: Promise<FlightResult>;
  resolve: (result: FlightResult) => void;
}

const INVALID_GRANT_BODY = { error: 'invalid_grant', error_description: 'the grant is no longer valid' } as const;
const INVALID_GRANT_OUTCOME: RefreshGraceOutcome = { kind: 'http', status: 400, body: { ...INVALID_GRANT_BODY } };

// Injective cache key: length-prefixed UTF-8 client_id prevents ':' collisions with CIMD URLs.
const refreshGraceKey = (clientId: string, refreshToken: string): string =>
  keyHash(`${Buffer.byteLength(clientId, 'utf8')}:${clientId}:${refreshToken}`).toString('hex');

function addToIndex(index: Map<string, Set<string>>, id: string, key: string): void {
  let set = index.get(id);
  if (!set) {
    set = new Set();
    index.set(id, set);
  }
  set.add(key);
}

function removeFromIndex(index: Map<string, Set<string>>, id: string, key: string): void {
  const set = index.get(id);
  if (!set) return;
  set.delete(key);
  if (set.size === 0) index.delete(id);
}

function addEntryToReturnedIndex(index: Map<string, Set<GraceCacheEntry>>, returnedKey: string, entry: GraceCacheEntry): void {
  let set = index.get(returnedKey);
  if (!set) {
    set = new Set();
    index.set(returnedKey, set);
  }
  set.add(entry);
}

function removeEntryFromReturnedIndex(index: Map<string, Set<GraceCacheEntry>>, returnedKey: string, entry: GraceCacheEntry): void {
  const set = index.get(returnedKey);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) index.delete(returnedKey);
}

function addFlightToIndex(index: Map<string, Set<InFlightRefresh>>, id: string, flight: InFlightRefresh): void {
  let set = index.get(id);
  if (!set) {
    set = new Set();
    index.set(id, set);
  }
  set.add(flight);
}

function removeFlightFromIndex(index: Map<string, Set<InFlightRefresh>>, id: string, flight: InFlightRefresh): void {
  const set = index.get(id);
  if (!set) return;
  set.delete(flight);
  if (set.size === 0) index.delete(id);
}

export async function createOauthServer(config: Config, run: RunDb, options?: OauthServerOptions): Promise<OauthServer> {
  const now = options?.now ?? Date.now;
  const issuer = trimSlash(config.PUBLIC_URL);
  const resource = mcpResourceOf(config);
  const partnerResource = partnerResourceOf(config);
  const privateSet = JSON.parse(config.OAUTH_JWKS ?? '{"keys":[]}') as JSONWebKeySet;
  const publicSet = await publicKeySet(privateSet);
  const verifyKeys = createLocalJWKSet(publicSet);
  const allowedOrigins = (config.MCP_ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter((o) => o.length > 0);
  // AUTH_ALLOWED_EMAILS for a refresh (issue #3223): no access token is signed for the grant of an account the list leaves out; null while the list is unset.
  const accountAccess = createAccountEmailAccess(config.AUTH_ALLOWED_EMAILS);
  const cookieKeys = (config.OAUTH_COOKIE_KEYS ?? '').split(',').map((k) => k.trim()).filter((k) => k.length > 0);

  // Per-request capture map keyed by the Node IncomingMessage object so extraTokenClaims and grant.success/grant.error
  // correlate without AsyncLocalStorage or any `.run()` call (keeps invariant job-egress static scan clean).
  const captureByReq = new WeakMap<object, RefreshGraceCapture>();
  const captureGrant = (req: object | undefined, grant: RefreshGrantCapture): void => {
    if (!req) return;
    const box = captureByReq.get(req);
    if (!box) return;
    box.grant = grant;
    box.onCaptured?.(grant);
  };

  // Bounded, strictly in-memory 30-second concurrent-refresh grace cache (zero plaintext tokens in PostgreSQL; #13664, ADR-0032 2026-12-29 amendment).
  const graceCache = new Map<string, GraceCacheEntry>();
  const entriesByOauthGrant = new Map<string, Set<string>>();
  const entriesByAgentGrant = new Map<string, Set<string>>();
  const entriesByReturnedRefresh = new Map<string, Set<GraceCacheEntry>>();
  const inFlight = new Map<string, InFlightRefresh>();
  const flightsByOauthGrant = new Map<string, Set<InFlightRefresh>>();
  const flightsByAgentGrant = new Map<string, Set<InFlightRefresh>>();
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  const stopSweepIfEmpty = (): void => {
    if (graceCache.size === 0 && sweepTimer !== null) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  };

  const deleteGraceEntry = (entry: GraceCacheEntry): void => {
    if (graceCache.get(entry.key) !== entry) return;
    graceCache.delete(entry.key);
    removeFromIndex(entriesByOauthGrant, entry.grant.oauthGrantId, entry.key);
    removeFromIndex(entriesByAgentGrant, entry.grant.grantId, entry.key);
    removeEntryFromReturnedIndex(entriesByReturnedRefresh, entry.returnedRefreshKey, entry);
    stopSweepIfEmpty();
  };

  const sweepExpired = (): void => {
    const currentNow = now();
    for (const candidate of graceCache.values()) {
      if (candidate.expiresAt <= currentNow) deleteGraceEntry(candidate);
      else break;
    }
    stopSweepIfEmpty();
  };

  const ensureSweepTimer = (): void => {
    if (sweepTimer !== null) return;
    sweepTimer = setInterval(() => {
      const currentNow = now();
      for (const candidate of graceCache.values()) {
        if (candidate.expiresAt <= currentNow) deleteGraceEntry(candidate);
      }
      stopSweepIfEmpty();
    }, REFRESH_GRACE_MS);
    sweepTimer.unref?.();
  };

  const storeGraceEntry = (entry: GraceCacheEntry): void => {
    const existing = graceCache.get(entry.key);
    if (existing) deleteGraceEntry(existing);
    // Prune expired head entries on insert (insertion order matches expiresAt under monotonic clocks) and cap size.
    sweepExpired();
    while (graceCache.size >= MAX_REFRESH_GRACE_ENTRIES) {
      const oldest = graceCache.values().next().value;
      if (!oldest) break;
      deleteGraceEntry(oldest);
    }
    graceCache.set(entry.key, entry);
    addToIndex(entriesByOauthGrant, entry.grant.oauthGrantId, entry.key);
    addToIndex(entriesByAgentGrant, entry.grant.grantId, entry.key);
    addEntryToReturnedIndex(entriesByReturnedRefresh, entry.returnedRefreshKey, entry);
    ensureSweepTimer();
  };

  // Advance any cached predecessor whose returned refresh token was just rotated to a new token (R0 -> R1 -> R2 within 30s)
  // without extending the predecessor's original 30s deadline. Predecessors with a different resource/scope are dropped so
  // a retry never receives either a consumed refresh token or a token for a different scope/resource.
  const advancePredecessors = (consumedKey: string, nextKey: string, nextHash: Buffer, req: RefreshGraceRequest, grant: RefreshGrantCapture, body: Record<string, unknown>, expiresIn: number, createdAt: number): void => {
    if (consumedKey === nextKey) return;
    const predecessors = entriesByReturnedRefresh.get(consumedKey);
    if (!predecessors) return;
    const currentNow = now();
    for (const pred of predecessors) {
      removeEntryFromReturnedIndex(entriesByReturnedRefresh, consumedKey, pred);
      if (pred.evicted || pred.expiresAt <= currentNow) {
        deleteGraceEntry(pred);
        continue;
      }
      if (
        pred.clientId === req.clientId &&
        pred.requestedResource === req.requestedResource &&
        pred.requestedScope === req.requestedScope &&
        pred.grant.oauthGrantId === grant.oauthGrantId
      ) {
        pred.body = { ...body };
        pred.expiresIn = expiresIn;
        pred.createdAt = createdAt;
        pred.returnedRefreshKey = nextKey;
        pred.returnedRefreshHash = nextHash;
        addEntryToReturnedIndex(entriesByReturnedRefresh, nextKey, pred);
      } else {
        deleteGraceEntry(pred);
      }
    }
  };

  const evictByOauthGrantId = (oauthGrantId: string): void => {
    const keys = entriesByOauthGrant.get(oauthGrantId);
    if (keys) {
      for (const key of keys) {
        const entry = graceCache.get(key);
        if (entry) {
          entry.evicted = true;
          deleteGraceEntry(entry);
        }
      }
    }
    const flights = flightsByOauthGrant.get(oauthGrantId);
    if (flights) {
      for (const flight of flights) flight.evicted = true;
    }
  };

  const evictByAgentGrantId = (agentGrantId: string): void => {
    const keys = entriesByAgentGrant.get(agentGrantId);
    if (keys) {
      for (const key of keys) {
        const entry = graceCache.get(key);
        if (entry) {
          entry.evicted = true;
          deleteGraceEntry(entry);
        }
      }
    }
    const flights = flightsByAgentGrant.get(agentGrantId);
    if (flights) {
      for (const flight of flights) flight.evicted = true;
    }
  };

  type StandingCheckResult = 'ok' | 'invalid_grant' | 'refresh_consumed';

  // Single combined DB round-trip: verifies live grant standing, optional AUTH_ALLOWED_EMAILS allow-list,
  // and confirms the returned refresh token still exists and is unconsumed (so we never return a stale token).
  const verifyRefreshGrantStanding = async (grant: RefreshGrantCapture, returnedRefreshHash: Buffer): Promise<StandingCheckResult> => {
    if (grant.isPartner) {
      const { rows } = accountAccess
        ? await run((db) =>
            sql<{ grant_id: string; org_id: string; client_id: string; expires_at: Date | null; email: string | null; refresh_present: boolean | null; refresh_consumed_at: Date | null }>`
              SELECT g.grant_id, g.org_id, g.client_id, g.expires_at,
                     ludy_kernel.partner_grant_account_email(g.grant_id) AS email,
                     r.present AS refresh_present,
                     r.consumed_at AS refresh_consumed_at
              FROM ludy_kernel.partner_grant_for_oauth(${grant.oauthGrantId}::text) g
              LEFT JOIN (
                SELECT true AS present, consumed_at
                FROM ludy_kernel.oauth_record_find('RefreshToken'::text, ${returnedRefreshHash}::bytea)
                LIMIT 1
              ) r ON true
            `.execute(db),
          )
        : await run((db) =>
            sql<{ grant_id: string; org_id: string; client_id: string; expires_at: Date | null; email: string | null; refresh_present: boolean | null; refresh_consumed_at: Date | null }>`
              SELECT g.grant_id, g.org_id, g.client_id, g.expires_at,
                     NULL::text AS email,
                     r.present AS refresh_present,
                     r.consumed_at AS refresh_consumed_at
              FROM ludy_kernel.partner_grant_for_oauth(${grant.oauthGrantId}::text) g
              LEFT JOIN (
                SELECT true AS present, consumed_at
                FROM ludy_kernel.oauth_record_find('RefreshToken'::text, ${returnedRefreshHash}::bytea)
                LIMIT 1
              ) r ON true
            `.execute(db),
          );
      const row = rows[0];
      if (!row || row.grant_id !== grant.grantId || row.org_id !== grant.orgId || row.client_id !== grant.clientId) return 'invalid_grant';
      if (row.expires_at !== null && new Date(row.expires_at).getTime() <= now()) return 'invalid_grant';
      if (accountAccess) {
        try {
          accountAccess(row.email);
        } catch {
          return 'invalid_grant';
        }
      }
      if (row.refresh_present !== true || row.refresh_consumed_at !== null) return 'refresh_consumed';
      return 'ok';
    }
    const { rows } = accountAccess
      ? await run((db) =>
          sql<{ grant_id: string; org_id: string; client_id: string; email: string | null; refresh_present: boolean | null; refresh_consumed_at: Date | null }>`
            SELECT g.grant_id, g.org_id, g.client_id,
                   ludy_kernel.mcp_grant_account_email(g.grant_id) AS email,
                   r.present AS refresh_present,
                   r.consumed_at AS refresh_consumed_at
            FROM ludy_kernel.mcp_grant_for_oauth(${grant.oauthGrantId}::text) g
            LEFT JOIN (
              SELECT true AS present, consumed_at
              FROM ludy_kernel.oauth_record_find('RefreshToken'::text, ${returnedRefreshHash}::bytea)
              LIMIT 1
            ) r ON true
          `.execute(db),
        )
      : await run((db) =>
          sql<{ grant_id: string; org_id: string; client_id: string; email: string | null; refresh_present: boolean | null; refresh_consumed_at: Date | null }>`
            SELECT g.grant_id, g.org_id, g.client_id,
                   NULL::text AS email,
                   r.present AS refresh_present,
                   r.consumed_at AS refresh_consumed_at
            FROM ludy_kernel.mcp_grant_for_oauth(${grant.oauthGrantId}::text) g
            LEFT JOIN (
              SELECT true AS present, consumed_at
              FROM ludy_kernel.oauth_record_find('RefreshToken'::text, ${returnedRefreshHash}::bytea)
              LIMIT 1
            ) r ON true
          `.execute(db),
        );
    const row = rows[0];
    if (!row || row.grant_id !== grant.grantId || row.org_id !== grant.orgId || row.client_id !== grant.clientId) return 'invalid_grant';
    if (accountAccess) {
      try {
        accountAccess(row.email);
      } catch {
        return 'invalid_grant';
      }
    }
    if (row.refresh_present !== true || row.refresh_consumed_at !== null) return 'refresh_consumed';
    return 'ok';
  };

  const remainingExpiresIn = (expiresIn: number, createdAt: number): number =>
    Math.max(1, expiresIn - Math.floor(Math.max(0, now() - createdAt) / 1000));

  const activeRotation = (entry: GraceCacheEntry, self?: InFlightRefresh): InFlightRefresh | undefined => {
    const candidate = inFlight.get(entry.returnedRefreshKey);
    if (!candidate || candidate === self || candidate.settled || candidate.clientId !== entry.clientId) return undefined;
    return candidate;
  };

  const serveVerifiedEntry = async (entry: GraceCacheEntry, flight?: InFlightRefresh): Promise<RefreshGraceOutcome> => {
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      // If the entry's current returned refresh token is actively rotating (R1 -> R2), wait for that flight to
      // settle so advancePredecessors updates or deletes this entry before we check consumed_at in PostgreSQL.
      const rotating = activeRotation(entry, flight);
      if (rotating) {
        await rotating.promise;
        if (entry.evicted || flight?.evicted) {
          evictByOauthGrantId(entry.grant.oauthGrantId);
          return INVALID_GRANT_OUTCOME;
        }
        if (now() >= entry.expiresAt) {
          deleteGraceEntry(entry);
          return { kind: 'bypass' };
        }
        if (graceCache.get(entry.key) !== entry) {
          return { kind: 'bypass' };
        }
      }
      const checkedHash = entry.returnedRefreshHash;
      let standing: StandingCheckResult;
      try {
        standing = await verifyRefreshGrantStanding(entry.grant, checkedHash);
      } catch {
        return { kind: 'unavailable' };
      }
      if (standing === 'invalid_grant') {
        evictByOauthGrantId(entry.grant.oauthGrantId);
        return INVALID_GRANT_OUTCOME;
      }
      if (entry.evicted || flight?.evicted) {
        evictByOauthGrantId(entry.grant.oauthGrantId);
        return INVALID_GRANT_OUTCOME;
      }
      if (now() >= entry.expiresAt) {
        deleteGraceEntry(entry);
        return { kind: 'bypass' };
      }
      if (graceCache.get(entry.key) !== entry) {
        return { kind: 'bypass' };
      }
      if (standing === 'refresh_consumed') {
        // A concurrent R1 -> R2 rotation may have advanced this entry while our DB read was in flight.
        if (!entry.returnedRefreshHash.equals(checkedHash)) continue;
        // Or the rotation may still be in flight after consuming R1 in PostgreSQL.
        if (activeRotation(entry, flight)) continue;
        deleteGraceEntry(entry);
        return { kind: 'bypass' };
      }
      // If a newer rotation superseded checkedHash or started in flight during our DB read,
      // wait for it and re-verify before returning so stale R1 is never handed out.
      if (!entry.returnedRefreshHash.equals(checkedHash)) continue;
      if (activeRotation(entry, flight)) continue;
      return { kind: 'ok', status: 200, body: { ...entry.body, expires_in: remainingExpiresIn(entry.expiresIn, entry.createdAt) } };
    }
    // Retry contention stayed active across all attempts: fail closed with 503 and keep the grace entry
    // so the client can retry instead of forwarding a consumed token to oidc-provider and revoking the grant.
    return { kind: 'unavailable' };
  };

  const refreshGrace: RefreshGraceController = {
    async claim(req: RefreshGraceRequest): Promise<RefreshGraceClaim> {
      const key = refreshGraceKey(req.clientId, req.refreshToken);
      const cached = graceCache.get(key);
      if (cached) {
        if (now() >= cached.expiresAt) {
          deleteGraceEntry(cached);
        } else if (cached.clientId !== req.clientId || cached.requestedResource !== req.requestedResource || cached.requestedScope !== req.requestedScope) {
          return { kind: 'bypass' };
        } else {
          return { kind: 'hit', outcome: await serveVerifiedEntry(cached) };
        }
      }

      const existing = inFlight.get(key);
      if (existing) {
        if (existing.clientId !== req.clientId || existing.requestedResource !== req.requestedResource || existing.requestedScope !== req.requestedScope) {
          return { kind: 'bypass' };
        }
        const settled = await existing.promise;
        if (settled.kind === 'ok') {
          if (existing.evicted || settled.entry.evicted) return { kind: 'hit', outcome: INVALID_GRANT_OUTCOME };
          return { kind: 'hit', outcome: await serveVerifiedEntry(settled.entry, existing) };
        }
        if (settled.kind === 'http') {
          return { kind: 'hit', outcome: { kind: 'http', status: settled.status, body: settled.body } };
        }
        return { kind: 'hit', outcome: { kind: 'error' } };
      }

      let resolveFlight!: (result: FlightResult) => void;
      const promise = new Promise<FlightResult>((resolve) => {
        resolveFlight = resolve;
      });
      const flight: InFlightRefresh = {
        key,
        clientId: req.clientId,
        requestedResource: req.requestedResource,
        requestedScope: req.requestedScope,
        oauthGrantId: null,
        agentGrantId: null,
        evicted: false,
        settled: false,
        promise,
        resolve: resolveFlight,
      };
      inFlight.set(key, flight);
      const settle = (result: FlightResult): void => {
        if (flight.settled) return;
        flight.settled = true;
        flight.resolve(result);
      };
      const completeOk = (grant: RefreshGrantCapture, body: Record<string, unknown>, expiresIn: number): boolean => {
        if (flight.settled) return !flight.evicted;
        if (flight.evicted || grant.clientId !== req.clientId) {
          settle({ kind: 'http', status: 400, body: { ...INVALID_GRANT_BODY } });
          return false;
        }
        const nextRefreshToken = String(body.refresh_token);
        const returnedRefreshKey = refreshGraceKey(req.clientId, nextRefreshToken);
        const returnedRefreshHash = keyHash(nextRefreshToken);
        const createdAt = now();
        advancePredecessors(key, returnedRefreshKey, returnedRefreshHash, req, grant, body, expiresIn, createdAt);
        const entry: GraceCacheEntry = {
          key,
          clientId: req.clientId,
          requestedResource: req.requestedResource,
          requestedScope: req.requestedScope,
          grant,
          body: { ...body },
          expiresIn,
          createdAt,
          expiresAt: createdAt + REFRESH_GRACE_MS,
          returnedRefreshKey,
          returnedRefreshHash,
          evicted: false,
        };
        storeGraceEntry(entry);
        settle({ kind: 'ok', entry });
        return true;
      };
      const capture: RefreshGraceCapture = {
        grant: null,
        onCaptured: (grant) => {
          if (flight.oauthGrantId !== grant.oauthGrantId) {
            if (flight.oauthGrantId) removeFlightFromIndex(flightsByOauthGrant, flight.oauthGrantId, flight);
            flight.oauthGrantId = grant.oauthGrantId;
            addFlightToIndex(flightsByOauthGrant, grant.oauthGrantId, flight);
          }
          if (flight.agentGrantId !== grant.grantId) {
            if (flight.agentGrantId) removeFlightFromIndex(flightsByAgentGrant, flight.agentGrantId, flight);
            flight.agentGrantId = grant.grantId;
            addFlightToIndex(flightsByAgentGrant, grant.grantId, flight);
          }
        },
        onSuccess: (grant, body, expiresIn) => completeOk(grant, body, expiresIn),
        onError: (status, body) => settle({ kind: 'http', status, body }),
      };
      const leader: RefreshGraceLeader = {
        capture,
        isEvicted: () => flight.evicted,
        completeOk,
        completeHttp: (status, body) => settle({ kind: 'http', status, body }),
        completeError: () => settle({ kind: 'error' }),
        release: () => {
          if (inFlight.get(key) === flight) inFlight.delete(key);
          if (flight.oauthGrantId) removeFlightFromIndex(flightsByOauthGrant, flight.oauthGrantId, flight);
          if (flight.agentGrantId) removeFlightFromIndex(flightsByAgentGrant, flight.agentGrantId, flight);
          if (!flight.settled) settle({ kind: 'error' });
        },
      };
      return { kind: 'leader', leader };
    },
    bindRequest: (req, capture) => {
      captureByReq.set(req, capture);
    },
    unbindRequest: (req) => {
      captureByReq.delete(req);
    },
    evictByOauthGrantId,
    evictByAgentGrantId,
  };

  const configuration: Configuration = {
    adapter: oauthAdapterFor(run, { onRevokeGrant: evictByOauthGrantId }),
    jwks: privateSet as unknown as Configuration['jwks'],
    cookies: { keys: cookieKeys },
    // Dynamic registration and metadata documents only: no client is configured here.
    clients: [],
    // `ludy.read` and the write scopes (`ludy.social.draft`, `ludy.engage.write`, `ludy.ads.draft`) are the resource server's scopes (getResourceServerInfo) and are listed here too, because the provider accepts a scope in a client's
    // registration or request only from this list, and the official MCP client registers with the scope the resource metadata advertises. The consent grants it
    // as a resource scope and also as a scope of the provider (see mcp-endpoint.ts), so an authorization that names it does not loop back to the consent page.
    scopes: ['openid', ...MCP_OFFERED_SCOPES, ...PARTNER_OFFERED_SCOPES],
    claims: {},
    // Public clients only: a client holds no secret, so nothing to steal from its registration.
    clientAuthMethods: ['none'],
    clientDefaults: { grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', id_token_signed_response_alg: 'ES256' },
    pkce: { required: () => true },
    // The registration policy of this deployment, run for every client at registration (the provider's own rules for web and native clients stay): no wildcard in
    // a redirect URI, no user information, plain http only on a loopback address of a native client. The property it hangs on is one no client sets.
    extraClientMetadata: {
      properties: ['ludy_policy'],
      validator: (_ctx, key, value, metadata) => {
        if (value !== undefined) throw new errors.InvalidClientMetadata(`${key} is not a client property`);
        // No URL the server would fetch on a stranger's behalf (the provider reads sector_identifier_uri and jwks_uri itself, with no size bound for the first),
        // no front-channel or back-channel hook, and a registration that stays small: an anonymous client holds a row for a day.
        for (const field of ['sector_identifier_uri', 'jwks_uri', 'jwks', 'request_uris', 'initiate_login_uri', 'backchannel_logout_uri', 'frontchannel_logout_uri', 'post_logout_redirect_uris', 'tls_client_auth_subject_dn']) {
          if ((metadata as Record<string, unknown>)[field] !== undefined) throw new errors.InvalidClientMetadata(`${field} is not accepted`);
        }
        if (JSON.stringify(metadata).length > 4096) throw new errors.InvalidClientMetadata('client metadata is too large');
        if (typeof metadata.client_name === 'string' && metadata.client_name.length > 120) throw new errors.InvalidClientMetadata('client_name is at most 120 characters');
        if (Array.isArray(metadata.redirect_uris) && metadata.redirect_uris.length > 5) throw new errors.InvalidClientMetadata('at most 5 redirect_uris');
        const uris = Array.isArray(metadata.redirect_uris) ? (metadata.redirect_uris as unknown[]) : [];
        for (const uri of uris) {
          const parsed = typeof uri === 'string' ? URL.parse(uri) : null;
          if (!parsed || (uri as string).includes('*') || parsed.username !== '' || parsed.password !== '') throw new errors.InvalidRedirectUri('redirect_uris must be exact addresses, with no wildcard or user information');
          if (parsed.protocol === 'http:' && !(metadata.application_type === 'native' && LOOPBACK_HOSTS.has(parsed.hostname))) {
            throw new errors.InvalidRedirectUri('redirect_uris must use https, or http on a loopback address for a native client');
          }
        }
      },
    },
    // OAuth 2.1 only: the authorization code, nothing on the front channel; no sector identifier is ever fetched.
    responseTypes: ['code'],
    sectorIdentifierUriValidate: () => false,
    fetchResponseBodyLimits: { clientMetadata: 5120, jwks_uri: 16_384, sector_identifier_uri: 4096 } as never,
    // A browser page may call the token and registration endpoints only from an origin the deployment lists (MCP_ALLOWED_ORIGINS), never `*`.
    clientBasedCORS: (_ctx, origin) => allowedOrigins.includes(origin),
    features: {
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      devInteractions: { enabled: false },
      introspection: { enabled: false },
      userinfo: { enabled: false },
      clientCredentials: { enabled: false },
      deviceFlow: { enabled: false },
      revocation: { enabled: true },
      // Dynamic client registration (RFC 7591) for MCP clients that still register themselves (ADR-0051 decision 1 of #2975). No initial access token: a
      // registered client holds no right until a person consents, and one that never obtains a grant is gone after 30 days (the adapter's default
      // life). Redirect URIs are https, or loopback http for a native client, each matched exactly: the provider's own rules for web and native.
      registration: { enabled: true, initialAccessToken: false },
      // OAuth Client ID Metadata Documents (draft-02, experimental in the library): an https client_id is fetched, through the provider's own
      // fetch, which refuses private, loopback and link-local addresses and answers within 2.5 seconds with a bounded body.
      clientIdMetadataDocument: { enabled: true, ack: 'draft-02' },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (ctx) => {
          const rawScope = typeof ctx.oidc?.params?.scope === 'string' ? ctx.oidc.params.scope : '';
          const { hasMcp, hasPartner } = classifyScopes(rawScope);
          if (hasMcp && hasPartner) throw new errors.InvalidScope('MCP and accounting partner scopes cannot be mixed', rawScope);
          return hasPartner ? partnerResource : resource;
        },
        useGrantedResource: async () => true,
        getResourceServerInfo: async (ctx, indicator) => {
          if (indicator !== resource && indicator !== partnerResource) throw new errors.InvalidTarget();
          const rawScope = typeof ctx.oidc?.params?.scope === 'string' ? ctx.oidc.params.scope : '';
          const { hasMcp, hasPartner } = classifyScopes(rawScope);
          if (hasMcp && hasPartner) throw new errors.InvalidScope('MCP and accounting partner scopes cannot be mixed', rawScope);
          if (indicator === resource && hasPartner) throw new errors.InvalidScope('accounting partner scopes require the partner resource', rawScope);
          if (indicator === partnerResource && hasMcp) throw new errors.InvalidScope('MCP scopes cannot be requested for the accounting partner resource', rawScope);
          if (indicator === partnerResource) {
            if ((ctx.oidc?.route === 'authorization' || rawScope !== '') && !rawScope.split(/\s+/).includes(PARTNER_READ_SCOPE)) {
              throw new errors.InvalidScope('accounting partner requests must include finance:partner:read', rawScope);
            }
            return { scope: PARTNER_OFFERED_SCOPES.join(' '), audience: partnerResource, accessTokenTTL: ACCESS_TOKEN_SECONDS, accessTokenFormat: 'jwt', jwt: { sign: { alg: 'ES256' } } };
          }
          return { scope: MCP_OFFERED_SCOPES.join(' '), audience: resource, accessTokenTTL: ACCESS_TOKEN_SECONDS, accessTokenFormat: 'jwt', jwt: { sign: { alg: 'ES256' } } };
        },
      },
    },
    ttl: {
      AccessToken: ACCESS_TOKEN_SECONDS,
      AuthorizationCode: CODE_SECONDS,
      RefreshToken: REFRESH_SECONDS,
      Session: SESSION_SECONDS,
      Interaction: INTERACTION_SECONDS,
      Grant: GRANT_SECONDS,
    },
    rotateRefreshToken: () => true,
    // A refresh token for every client that may use one (it asks no `offline_access`): the grant, not the scope string, is the authority.
    issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    // The consent page is the SPA's, on this origin. The provider scopes its interaction cookie to this path, which the SPA's calls to
    // /oauth/interaction/:uid/... then carry.
    interactions: { url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}` },
    routes: {
      authorization: '/oauth/authorize',
      token: '/oauth/token',
      registration: '/oauth/register',
      revocation: '/oauth/revoke',
      jwks: '/oauth/jwks',
    },
    // The account of a grant is a person's user_account id. Nothing else is known of them here.
    // With AUTH_ALLOWED_EMAILS set, the account behind the grant the token belongs to is checked here too (#3223): this runs in the refresh grant
    // before the old refresh token is consumed and the rotated one saved, so a refused refresh leaves the client's token usable once the account is
    // listed again, instead of tripping the provider's reuse detection and revoking the grant for good. A grant with no agent_grant row yet (the
    // code exchange) passes here and is judged by extraTokenClaims.
    findAccount: async (_ctx, id, token) => {
      const grantId = (token as { grantId?: string } | undefined)?.grantId;
      if (accountAccess && grantId) {
        const { rows } = await run((db) =>
          sql<{ email: string | null }>`SELECT ludy_kernel.mcp_grant_account_email(g.grant_id) AS email FROM ludy_kernel.mcp_grant_for_oauth(${grantId}::text) g`.execute(db),
        );
        const partnerEmailRows =
          rows.length > 0
            ? []
            : (
                await run((db) =>
                  sql<{ email: string | null }>`SELECT ludy_kernel.partner_grant_account_email(g.grant_id) AS email FROM ludy_kernel.partner_grant_for_oauth(${grantId}::text) g`.execute(db),
                )
              ).rows;
        const emailRow = rows[0] ?? partnerEmailRows[0];
        if (emailRow) {
          try {
            accountAccess(emailRow.email);
          } catch {
            return undefined;
          }
        }
      }
      return { accountId: id, claims: async () => ({ sub: id }) };
    },
    // The access token names the live grant and org. Without one (revoked, expired, stopped, the person no longer an owner or admin) no token is
    // signed, so a refresh after a revoke fails here as well as at its destroyed refresh token.
    extraTokenClaims: async (ctx, token) => {
      const grantId = (token as { grantId?: string }).grantId;
      if (!grantId) throw new errors.InvalidGrant('no grant');
      const aud = (token as { aud?: string | string[] }).aud;
      const isPartner = aud === partnerResource || (Array.isArray(aud) && aud.includes(partnerResource));
      const isMcp = aud === resource || (Array.isArray(aud) && aud.includes(resource));
      if (isPartner && isMcp) throw new errors.InvalidGrant('mixed audience is not allowed');
      if (isPartner) {
        const { rows } = await run((db) =>
          sql<{ grant_id: string; org_id: string; user_id: string; client_id: string; expires_at: Date | null }>`
            SELECT grant_id, org_id, user_id, client_id, expires_at FROM ludy_kernel.partner_grant_for_oauth(${grantId}::text)
          `.execute(db),
        );
        const row = rows[0];
        if (!row) throw new errors.InvalidGrant('the partner grant is no longer valid');
        if (row.expires_at !== null && new Date(row.expires_at).getTime() <= Date.now()) {
          throw new errors.InvalidGrant('the partner grant has expired');
        }
        if (accountAccess) {
          const { rows: owner } = await run((db) =>
            sql<{ email: string | null }>`SELECT ludy_kernel.partner_grant_account_email(${row.grant_id}::uuid) AS email`.execute(db),
          );
          try {
            accountAccess(owner[0]?.email);
          } catch {
            throw new errors.InvalidGrant('the account is not allowed to use this deployment');
          }
        }
        if (row.expires_at === null) {
          // Continuous partner grants remain active until explicitly revoked: verify grant ownership and advance exp before save(),
          // then re-check live standing so a concurrent revoke cannot leave a resurrected provider grant.
          const liveGrant = await provider.Grant.find(grantId);
          if (liveGrant && liveGrant.accountId === row.user_id && liveGrant.clientId === row.client_id) {
            liveGrant.exp = Math.floor(Date.now() / 1000) + GRANT_SECONDS;
            await liveGrant.save();
            const { rows: stillLive } = await run((db) =>
              sql<{ grant_id: string }>`SELECT grant_id FROM ludy_kernel.partner_grant_for_oauth(${grantId}::text)`.execute(db),
            );
            if (!stillLive[0]) {
              await liveGrant.destroy().catch(() => undefined);
              throw new errors.InvalidGrant('the partner grant is no longer valid');
            }
            // Also renew any dynamically registered Client record so continuous grants do not lapse at 400 days.
            const clientHash = keyHash(row.client_id);
            const { rows: clientRows } = await run((db) =>
              sql<{ payload: unknown }>`SELECT payload FROM ludy_kernel.oauth_record_find('Client'::text, ${clientHash}::bytea)`.execute(db),
            );
            if (clientRows[0]) {
              await run((db) =>
                sql`SELECT ludy_kernel.oauth_record_upsert(
                  'Client'::text,
                  ${clientHash}::bytea,
                  ${JSON.stringify(clientRows[0]!.payload)}::jsonb,
                  NULL::text,
                  NULL::text,
                  pg_catalog.clock_timestamp() + interval '399 days'
                )`.execute(db),
              );
            }
          }
        }
        captureGrant(ctx.req, { oauthGrantId: grantId, grantId: row.grant_id, orgId: row.org_id, clientId: row.client_id, isPartner: true });
        return { [GRANT_CLAIM]: row.grant_id, [ORG_CLAIM]: row.org_id };
      }
      const { rows } = await run((db) =>
        sql<{ grant_id: string; org_id: string; client_id: string }>`SELECT grant_id, org_id, client_id FROM ludy_kernel.mcp_grant_for_oauth(${grantId}::text)`.execute(db),
      );
      const row = rows[0];
      if (!row) throw new errors.InvalidGrant('the grant is no longer valid');
      if (accountAccess) {
        const { rows: owner } = await run((db) => sql<{ email: string | null }>`SELECT ludy_kernel.mcp_grant_account_email(${row.grant_id}::uuid) AS email`.execute(db));
        try {
          accountAccess(owner[0]?.email);
        } catch {
          throw new errors.InvalidGrant('the account is not allowed to use this deployment');
        }
      }
      captureGrant(ctx.req, { oauthGrantId: grantId, grantId: row.grant_id, orgId: row.org_id, clientId: row.client_id, isPartner: false });
      return { [GRANT_CLAIM]: row.grant_id, [ORG_CLAIM]: row.org_id };
    },
    // Errors are JSON with the OAuth error code, never a page: the clients are programs, and nothing of the server's state is shown.
    renderError: async (ctx, out) => {
      ctx.type = 'application/json';
      ctx.body = { error: out.error, error_description: out.error_description };
    },
  };

  const provider = new Provider(issuer, configuration);
  provider.on('grant.revoked', (_ctx, grantId) => {
    if (typeof grantId === 'string') evictByOauthGrantId(grantId);
  });
  // Capture the rotated token pair directly from oidc-provider before Koa checks socket writability, so a client
  // disconnect after token consumption still populates the 30s grace cache instead of causing a grant-revoking retry.
  provider.on('grant.success', (ctx) => {
    const capture = captureByReq.get(ctx.req);
    if (!capture || !capture.grant) return;
    const body = ctx.body as Record<string, unknown> | undefined;
    if (
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      typeof body.access_token === 'string' &&
      body.access_token.length > 0 &&
      typeof body.refresh_token === 'string' &&
      body.refresh_token.length > 0 &&
      typeof body.expires_in === 'number' &&
      Number.isFinite(body.expires_in) &&
      body.expires_in > 0
    ) {
      capture.onSuccess?.(capture.grant, body, body.expires_in);
    }
  });
  provider.on('grant.error', (ctx, err) => {
    const capture = captureByReq.get(ctx.req);
    if (!capture) return;
    const body = ctx.body as Record<string, unknown> | undefined;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const status = typeof ctx.status === 'number' && ctx.status >= 400 ? ctx.status : ((err as { statusCode?: number }).statusCode ?? 400);
      capture.onError?.(status, body);
    }
  });
  // Behind a TLS-terminating proxy the provider has to read the original scheme and host from the forwarded headers (the same hop count the edge uses).
  if (config.TRUSTED_PROXY_HOPS > 0) provider.proxy = true;

  async function verifyAccessToken(token: string): Promise<AccessTokenClaims | null> {
    try {
      const { payload, protectedHeader } = await jwtVerify(token, verifyKeys, { issuer, audience: resource, algorithms: ['ES256'], typ: 'at+jwt' });
      void protectedHeader;
      const grantId = payload[GRANT_CLAIM];
      const orgId = payload[ORG_CLAIM];
      const clientId = payload.client_id;
      const scope = typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter((s) => s.length > 0) : [];
      if (typeof grantId !== 'string' || typeof orgId !== 'string' || typeof clientId !== 'string' || typeof payload.sub !== 'string') return null;
      if (!scope.includes(MCP_SCOPE) || scope.some((s) => PARTNER_SCOPE_SET.has(s))) return null;
      return { grantId, orgId, clientId, userId: payload.sub, scopes: scope.filter((s) => (MCP_SCOPE_IDS as readonly string[]).includes(s)) };
    } catch {
      return null;
    }
  }

  async function verifyPartnerAccessToken(token: string): Promise<AccessTokenClaims | null> {
    try {
      const { payload, protectedHeader } = await jwtVerify(token, verifyKeys, { issuer, audience: partnerResource, algorithms: ['ES256'], typ: 'at+jwt' });
      void protectedHeader;
      const grantId = payload[GRANT_CLAIM];
      const orgId = payload[ORG_CLAIM];
      const clientId = payload.client_id;
      const scope = typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter((s) => s.length > 0) : [];
      if (typeof grantId !== 'string' || typeof orgId !== 'string' || typeof clientId !== 'string' || typeof payload.sub !== 'string') return null;
      if (!scope.includes(PARTNER_READ_SCOPE) || scope.some((s) => MCP_SCOPE_SET.has(s))) return null;
      return { grantId, orgId, clientId, userId: payload.sub, scopes: scope.filter((s) => PARTNER_SCOPE_SET.has(s)) };
    } catch {
      return null;
    }
  }

  return { provider, issuer, resource, partnerResource, verifyAccessToken, verifyPartnerAccessToken, refreshGrace };
}
