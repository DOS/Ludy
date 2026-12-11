// Verifies Supabase Auth (GoTrue) access tokens and maps them to Crove user accounts (ADR-0028 section 1).
// Self-host signs with HS256 (shared secret); hosted Supabase publishes asymmetric keys via JWKS. Verification is
// local; the session status check runs later, in the request transaction (Runtime + SessionStatusSource), and R3
// commands confirm the token live with Supabase Auth when the session check does not read Auth (jwt).
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Db } from '@ludy/db';
import { EXTERNAL_ORG_MAX_CLAIMS, resolveIdentity, zExternalOrgClaim, type ExternalOrgClaim } from '@ludy/kernel';
import { DomainError, toDomainError, type Aal, type UserActor } from '@ludy/kernel-runtime';
import type { Config } from './config.ts';
import { createAccountEmailAccess, createEmailAccess } from './auth-access.ts';
import { createLiveCheck, type LiveCheck } from './sessions.ts';
import { extensionTokenAccountEmail, isExtensionBearer, verifyExtensionBearer, type ExtensionIdentity } from './auth-extension.ts';

export interface AuthUser {
  userId: string;
  email: string;
  name: string | null;
  // From the token of this request: aal2 only when the session passed MFA.
  aal: Aal;
  // Supabase Auth session id (`session_id`); a refresh keeps it.
  sessionId: string;
  // Unix seconds of the newest second-factor `amr` entry, or null.
  mfaAt: number | null;
  // Unix seconds of this request's token `exp`. The invalidation stream (issue #69) ends then, since it outlives the
  // request; unset (tests, embedders) the stream ends after its maximum lifetime.
  tokenExp?: number;
  // R3 live check of this request's token with Supabase Auth (jwt session check only); see UserActor.confirmLive.
  confirmLive?: () => Promise<void>;
  // Set when the request carried a Ludy extension token (issue #2582): the token, its one org and its scopes. The
  // user is the token's member; there is no browser session (sessionId is empty, email and name are not loaded).
  extension?: ExtensionIdentity;
  // Verified identity provider issuer and subject from the signed JWT (matching ludy_kernel.user_account(issuer, subject)).
  // Absent on extension tokens and unverified callers.
  issuer?: string;
  subject?: string;
  // Verified external OIDC organization claims parsed only when EXTERNAL_ORG_SYNC_MODE=jwt (ADR-0068, #8037).
  // Strictly absent when EXTERNAL_ORG_SYNC_MODE=off and on extension tokens.
  externalOrgs?: readonly ExternalOrgClaim[];
  activeExternalOrgId?: string | null;
}

export interface VerifiedToken {
  issuer: string;
  subject: string;
  email: string;
  name: string | null;
  aal: Aal;
  sessionId: string;
  mfaAt: number | null;
  // The token's `exp` (unix seconds); verified and required.
  expiresAt: number;
  // Parsed only when EXTERNAL_ORG_SYNC_MODE=jwt (ADR-0068, #8037).
  externalOrgs?: readonly ExternalOrgClaim[];
  activeExternalOrgId?: string | null;
}

interface SupabaseClaims extends JWTPayload {
  email?: unknown;
  role?: unknown;
  aal?: unknown;
  session_id?: unknown;
  is_anonymous?: unknown;
  amr?: unknown;
  user_metadata?: { full_name?: unknown; name?: unknown; email_verified?: unknown };
  organizations?: unknown;
  active_org_id?: unknown;
}

// `amr` methods that prove a second factor: TOTP, phone (SMS or voice) and WebAuthn, in the spellings Supabase
// Auth uses. `otp`, `password`, `magiclink` and `oauth` are first factors.
const SECOND_FACTORS = new Set(['totp', 'mfa/totp', 'phone', 'mfa/phone', 'webauthn', 'mfa/webauthn']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOCK_TOLERANCE_S = 30;

export function actorOf(user: AuthUser): UserActor {
  // An extension token has no session and no second factor; the runtime checks the token itself in each transaction.
  if (user.extension) {
    return { type: 'user', userId: user.userId, aal: 'aal1', mfaAt: null, extension: { tokenId: user.extension.tokenId, scopes: user.extension.scopes, client: user.extension.client ?? 'extension' } };
  }
  const actor: UserActor = { type: 'user', userId: user.userId, aal: user.aal, sessionId: user.sessionId, mfaAt: user.mfaAt };
  if (user.confirmLive) actor.confirmLive = user.confirmLive;
  return actor;
}

// Newest timestamp of a second-factor `amr` entry (entries are { method, timestamp }).
export function mfaTimestamp(amr: unknown): number | null {
  if (!Array.isArray(amr)) return null;
  let newest: number | null = null;
  for (const entry of amr) {
    if (!entry || typeof entry !== 'object') continue;
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    if (typeof method !== 'string' || !SECOND_FACTORS.has(method)) continue;
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue;
    if (newest === null || timestamp > newest) newest = timestamp;
  }
  return newest;
}

const invalid = () => new DomainError('UNAUTHENTICATED', 401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');

// Supabase Auth's OAuth 2.1 server (issue #272, ADR-0028 section 1, ADR-0032) signs the access tokens it issues to
// third-party OAuth clients with the same key, `aud` and `role` as a browser session's. In the Supabase Auth source
// (v2.197.0, internal/tokens/service.go) they differ only by `client_id` (the client's UUID, `omitempty`, so a
// browser token never carries the claim) and `scope`, and their session's `amr` holds the first factor
// `oauth_provider/authorization_code` (internal/models/factor.go), kept by every refresh. A browser never holds
// such a token, so the kernel refuses it outright: third-party access goes through the Crove authorization server.
// The amr test is load-bearing, not a fallback: an MFA verification on the OAuth session (internal/api/token.go,
// updateMFASessionAndClaims) reissues its token without `client_id` but with the session's amr, and a Custom Access
// Token hook may drop `client_id` too.
const OAUTH_CLIENT_AMR_PREFIX = 'oauth_provider/';

export const oauthClientRefused = () =>
  new DomainError('OAUTH_CLIENT_TOKEN_REFUSED', 401, 'Mã truy cập này được cấp cho một ứng dụng bên thứ ba, không dùng để đăng nhập');

// True when the token was issued to an OAuth client the kernel does not accept: any `client_id` claim (whatever its
// value) other than `acceptedClientId`, or an `amr` entry (an object's `method`, or a bare string) from the OAuth
// server's authorization code grant on a token that carries no `client_id`.
//
// `acceptedClientId` is the deployment's own OAuth App (AUTH_OAUTH_CLIENT_ID, issue #4704, ADR-0028 amendment
// 2026-11-24): a token whose `client_id` is that UUID (any letter case) is the deployment's own sign-in. Unset (null or
// undefined) nothing is accepted, as before. Only a string claim can match, so an array, a number or a null `client_id`
// is refused whatever is configured. The `amr` test stays for every token without `client_id`: a token for the accepted
// client's own session that lost `client_id` (an MFA verification on it, or a hook) is refused too, because nothing
// then names the client.
export function issuedToOAuthClient(claims: Record<string, unknown>, acceptedClientId: string | null | undefined = null): boolean {
  if (Object.hasOwn(claims, 'client_id')) {
    const { client_id: clientId } = claims;
    return !(acceptedClientId && typeof clientId === 'string' && clientId.toLowerCase() === acceptedClientId.toLowerCase());
  }
  const { amr } = claims;
  if (!Array.isArray(amr)) return false;
  return amr.some((entry) => {
    const method = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? (entry as { method?: unknown }).method : undefined;
    return typeof method === 'string' && method.toLowerCase().startsWith(OAUTH_CLIENT_AMR_PREFIX);
  });
}

// Supabase Auth's bearer syntax (internal/api/helpers.go, `(?i)^bearer (\S+$)`), widened to any whitespace after the
// scheme: its stricter syntax is a subset of this one, so every header it would read is read here too.
const BEARER = /^bearer\s+(\S+)$/i;

// The /auth/v1 proxy's test (issue #277): true when the Authorization header carries a JWT whose payload, decoded
// WITHOUT verifying it, was issued to an OAuth client the deployment does not accept (`issuedToOAuthClient`). It only
// ever refuses: Supabase Auth verifies every token it accepts, so a forged or altered token gains nothing from passing
// here. A header that is not a bearer JWS with a JSON object payload is not one, and Supabase Auth rejects it itself.
// Never logs the token.
export function bearerIssuedToOAuthClient(authorization: string | null | undefined, acceptedClientId: string | null | undefined = null): boolean {
  const token = BEARER.exec(authorization?.trim() ?? '')?.[1];
  if (!token) return false;
  let claims: Record<string, unknown>;
  try {
    claims = decodeJwt(token);
  } catch {
    return false;
  }
  return issuedToOAuthClient(claims, acceptedClientId);
}

// Parses the verified JWT `organizations` claim (ADR-0068 section 2): bounded to EXTERNAL_ORG_MAX_CLAIMS (50),
// deduplicated by external org id, ignoring malformed entries so bad claims never crash sign-in.
// Returns undefined when the claim is absent or not an array (an explicit empty array [] is preserved so revoked
// memberships for that issuer can be reconciled).
function parseExternalOrgClaims(raw: unknown): readonly ExternalOrgClaim[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const claims: ExternalOrgClaim[] = [];
  for (const entry of raw) {
    if (claims.length >= EXTERNAL_ORG_MAX_CLAIMS) break;
    const parsed = zExternalOrgClaim.safeParse(entry);
    if (!parsed.success) continue;
    if (seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    claims.push(parsed.data);
  }
  return claims;
}

function parseActiveExternalOrgId(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return undefined;
  return trimmed;
}

// Signature, algorithm family, issuer, audience and expiry, then the claims Ludy relies on. Every failure is 401:
// OAUTH_CLIENT_TOKEN_REFUSED for a token issued to an OAuth client other than the deployment's own, UNAUTHENTICATED otherwise.
export function createTokenVerifier(config: Config, keys: { jwks?: JWTVerifyGetKey } = {}) {
  const jwks = keys.jwks ?? (config.AUTH_JWKS_URL ? createRemoteJWKSet(new URL(config.AUTH_JWKS_URL), { cacheMaxAge: 10 * 60_000 }) : null);
  const emailAccess = createEmailAccess(config.AUTH_ALLOWED_EMAILS);
  const secret = config.AUTH_JWT_SECRET ? new TextEncoder().encode(config.AUTH_JWT_SECRET) : null;
  // The one OAuth client whose tokens are accepted (AUTH_OAUTH_CLIENT_ID, issue #4704); null: none.
  const oauthClientId = config.AUTH_OAUTH_CLIENT_ID ?? null;
  const externalOrgSyncJwt = config.EXTERNAL_ORG_SYNC_MODE === 'jwt';
  const options = {
    issuer: config.AUTH_ISSUER,
    audience: config.AUTH_AUDIENCE,
    requiredClaims: ['iss', 'aud', 'exp', 'sub', 'session_id'],
    clockTolerance: CLOCK_TOLERANCE_S,
  };

  return async function verify(token: string): Promise<VerifiedToken> {
    let claims: SupabaseClaims;
    try {
      // One family per deployment: JWKS (ES256/RS256) when configured, otherwise HS256 with the shared secret.
      if (jwks) claims = (await jwtVerify(token, jwks, { ...options, algorithms: ['ES256', 'RS256'] })).payload as SupabaseClaims;
      else if (secret) claims = (await jwtVerify(token, secret, { ...options, algorithms: ['HS256'] })).payload as SupabaseClaims;
      else throw invalid();
    } catch {
      throw invalid();
    }
    // First after the signature, so the answer names the reason; nothing below (and no database work) runs for it.
    if (issuedToOAuthClient(claims, oauthClientId)) throw oauthClientRefused();
    const { sub, iss, email, role, session_id: sessionId } = claims;
    if (typeof sub !== 'string' || sub === '' || typeof iss !== 'string') throw invalid();
    if (role !== 'authenticated' || claims.is_anonymous === true) throw invalid();
    // Crove identifies and adds members by email, so phone-only accounts are refused until a later ADR.
    if (typeof email !== 'string' || email.trim() === '') throw invalid();
    if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw invalid();
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw invalid();
    // After every claim check and before any database work: a refused address never gets a user account.
    emailAccess(email, claims.user_metadata?.email_verified);
    const meta = claims.user_metadata;
    const name = typeof meta?.full_name === 'string' ? meta.full_name : typeof meta?.name === 'string' ? meta.name : null;
    const externalOrgs = externalOrgSyncJwt ? parseExternalOrgClaims(claims.organizations) : undefined;
    const activeExternalOrgId = externalOrgSyncJwt ? parseActiveExternalOrgId(claims.active_org_id) : undefined;
    return {
      issuer: iss,
      subject: sub,
      email,
      name,
      // A missing or unknown aal claim counts as the lowest level.
      aal: claims.aal === 'aal2' ? 'aal2' : 'aal1',
      sessionId: sessionId.toLowerCase(),
      mfaAt: mfaTimestamp(claims.amr),
      expiresAt: claims.exp,
      ...(externalOrgs !== undefined ? { externalOrgs } : {}),
      ...(activeExternalOrgId !== undefined ? { activeExternalOrgId } : {}),
    };
  };
}

export type TokenVerifier = ReturnType<typeof createTokenVerifier>;

// Database errors from the identity checks map to 401, 403 or 503 like the per-request check.
async function withDomainErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toDomainError(error);
  }
}

export function createAuthenticator(
  config: Config,
  db: Db,
  verify: TokenVerifier = createTokenVerifier(config),
  liveCheck: LiveCheck | null = createLiveCheck(config),
) {
  // Caches only the identity mapping; no authorization decision. Assurance and session come from every token.
  const cache = new Map<string, { user: Pick<AuthUser, 'userId' | 'email' | 'name' | 'issuer' | 'subject'>; expires: number }>();
  // AUTH_ALLOWED_EMAILS for the credential that carries no email (issue #3223); null while the list is unset.
  const accountAccess = createAccountEmailAccess(config.AUTH_ALLOWED_EMAILS);

  return async function authenticate(header: string | undefined): Promise<AuthUser> {
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
    if (!token) throw new DomainError('UNAUTHENTICATED', 401, 'Bạn cần đăng nhập');
    // The Ludy extension's own kind of credential (issue #2582): never a JWT, never the identity cache.
    if (isExtensionBearer(token)) {
      // With AUTH_ALLOWED_EMAILS set: the owner's email against the list, before verifyExtensionBearer, which stamps last_used_at (a refusal writes nothing).
      // A token no row has gives no email and falls through to the 401 below, as before.
      if (accountAccess) {
        const email = await extensionTokenAccountEmail(db, token);
        if (email !== null) accountAccess(email);
      }
      const extension = await verifyExtensionBearer(db, token);
      return { userId: extension.userId, email: '', name: null, aal: 'aal1', sessionId: '', mfaAt: null, extension };
    }
    const verified = await verify(token);
    // Bound to this token; called only by the runtime, for R3 (ADR-0028 section 5). No call to Auth otherwise.
    const confirmLive = liveCheck ? () => liveCheck(token, verified.subject) : undefined;
    const perToken = {
      aal: verified.aal,
      sessionId: verified.sessionId,
      mfaAt: verified.mfaAt,
      tokenExp: verified.expiresAt,
      ...(confirmLive ? { confirmLive } : {}),
      ...(verified.externalOrgs !== undefined ? { externalOrgs: verified.externalOrgs } : {}),
      ...(verified.activeExternalOrgId !== undefined ? { activeExternalOrgId: verified.activeExternalOrgId } : {}),
    };
    const issuer = verified.issuer;
    const key = `${issuer}|${verified.subject}`;
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now() && hit.user.email === verified.email) return { ...hit.user, ...perToken };
    // Checked first: a revoked, signed-out or disabled session never updates the account's email or name.
    const userId = await withDomainErrors(() =>
      resolveIdentity(db, {
        issuer,
        subject: verified.subject,
        email: verified.email,
        name: verified.name,
        sessionId: verified.sessionId,
        upstream: config.AUTH_SESSION_CHECK === 'db',
        acceptedOauthClient: config.AUTH_OAUTH_CLIENT_ID ?? null,
      }),
    );
    const user = { userId, email: verified.email, name: verified.name, issuer, subject: verified.subject };
    cache.set(key, { user, expires: Date.now() + 5 * 60_000 });
    if (cache.size > 10_000) cache.clear();
    return { ...user, ...perToken };
  };
}

export type Authenticate = ReturnType<typeof createAuthenticator>;
