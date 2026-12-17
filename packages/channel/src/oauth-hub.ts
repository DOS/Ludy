// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral external OAuth hub client and sealed pointer codec (ADR-0025, #8077, #9255).
// When a hosted deployment configures CHANNEL_OAUTH_HUB_URL, Ludy stores only an encrypted
// OAuthHubRef pointer in its own credential vault and resolves fresh access tokens on demand
// from the pinned hub origin over HTTPS with a server-to-server API key.
// Self-hosted deployments leave CHANNEL_OAUTH_HUB_URL unset and keep direct OAuth unchanged.
import { requestSignal, type Fetch } from './oauth.ts';

export const OAUTH_HUB_ADS_READ_PROVIDERS = ['meta_ads', 'google_ads', 'tiktok_ads', 'x_ads', 'linkedin_ads'] as const;
export const OAUTH_HUB_ADS_WRITE_PROVIDERS = ['metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads'] as const;
export const OAUTH_HUB_ADS_PROVIDERS = [...OAUTH_HUB_ADS_READ_PROVIDERS, ...OAUTH_HUB_ADS_WRITE_PROVIDERS] as const;

export const OAUTH_HUB_SOCIAL_PROVIDERS = [
  'facebook_page',
  'instagram',
  'zalo_oa',
  'threads',
  'linkedin',
  'linkedin_page',
  'youtube',
  'tiktok',
  'x',
] as const;

export const OAUTH_HUB_PROVIDERS = [...OAUTH_HUB_ADS_PROVIDERS, ...OAUTH_HUB_SOCIAL_PROVIDERS] as const;

export type OAuthHubReadProviderId = (typeof OAUTH_HUB_ADS_READ_PROVIDERS)[number];
export type OAuthHubWriteProviderId = (typeof OAUTH_HUB_ADS_WRITE_PROVIDERS)[number];
export type OAuthHubAdsProviderId = (typeof OAUTH_HUB_ADS_PROVIDERS)[number];
export type OAuthHubSocialProviderId = (typeof OAUTH_HUB_SOCIAL_PROVIDERS)[number];
export type OAuthHubProviderId = (typeof OAUTH_HUB_PROVIDERS)[number];

export const OAUTH_HUB_ADS_PROVIDER_SLUGS = {
  meta_ads: 'meta-ads',
  google_ads: 'google-ads',
  tiktok_ads: 'tiktok-ads',
  x_ads: 'x-ads',
  linkedin_ads: 'linkedin-ads',
  metawrite_ads: 'metawrite-ads',
  googlewrite_ads: 'googlewrite-ads',
  tiktokwrite_ads: 'tiktokwrite-ads',
  xwrite_ads: 'xwrite-ads',
} as const satisfies Record<OAuthHubAdsProviderId, string>;

export const OAUTH_HUB_SOCIAL_PROVIDER_SLUGS = {
  facebook_page: 'facebook-page',
  instagram: 'instagram',
  zalo_oa: 'zalo-oa',
  threads: 'threads',
  linkedin: 'linkedin',
  linkedin_page: 'linkedin-page',
  youtube: 'youtube',
  tiktok: 'tiktok',
  x: 'x',
} as const satisfies Record<OAuthHubSocialProviderId, string>;

export const OAUTH_HUB_ALL_PROVIDER_SLUGS = {
  ...OAUTH_HUB_ADS_PROVIDER_SLUGS,
  ...OAUTH_HUB_SOCIAL_PROVIDER_SLUGS,
} as const satisfies Record<OAuthHubProviderId, string>;

export type OAuthHubAdsSlug = (typeof OAUTH_HUB_ADS_PROVIDER_SLUGS)[OAuthHubAdsProviderId];
export type OAuthHubSocialSlug = (typeof OAUTH_HUB_SOCIAL_PROVIDER_SLUGS)[OAuthHubSocialProviderId];
export type OAuthHubSlug = (typeof OAUTH_HUB_ALL_PROVIDER_SLUGS)[OAuthHubProviderId];

const HUB_SLUGS: ReadonlySet<string> = new Set(Object.values(OAUTH_HUB_ALL_PROVIDER_SLUGS));
const HUB_PROVIDERS_SET: ReadonlySet<string> = new Set(OAUTH_HUB_PROVIDERS);
const HUB_ADS_PROVIDERS_SET: ReadonlySet<string> = new Set(OAUTH_HUB_ADS_PROVIDERS);
const HUB_SOCIAL_PROVIDERS_SET: ReadonlySet<string> = new Set(OAUTH_HUB_SOCIAL_PROVIDERS);
const HUB_WRITE_PROVIDERS_SET: ReadonlySet<string> = new Set(OAUTH_HUB_ADS_WRITE_PROVIDERS);

export const DEFAULT_OAUTH_HUB_APP_ID = 'ludy';
export const DEFAULT_OAUTH_HUB_APP_HEADER = 'X-App-ID';
export const OAUTH_HUB_APP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const OAUTH_HUB_APP_HEADER_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
export const OAUTH_HUB_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FORBIDDEN_APP_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'proxy-authorization',
  'transfer-encoding',
  'x-api-key',
]);

export const OAUTH_HUB_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RATE_LIMIT_MS = 15 * 60_000;
const MAX_RETRY_AFTER_SECONDS = 24 * 3600;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_METADATA_KEYS = 50;
const MAX_METADATA_KEY_LEN = 64;
const MAX_METADATA_VALUE_LEN = 512;

export type OAuthHubErrorKind = 'token_expired' | 'permission' | 'bad_request' | 'rate_limited' | 'transient' | 'unknown';
const HUB_ERROR_KINDS: ReadonlySet<string> = new Set<OAuthHubErrorKind>([
  'token_expired',
  'permission',
  'bad_request',
  'rate_limited',
  'transient',
  'unknown',
]);

/** Typed failure thrown by OAuthHubClient and ref codec without exposing raw credentials or upstream payloads. */
export class OAuthHubError extends Error {
  readonly kind: OAuthHubErrorKind;
  readonly code: string | undefined;
  readonly retryAt: Date | undefined;

  constructor(kind: OAuthHubErrorKind, code?: string, retryAt?: Date) {
    super(code ? `${kind}:${code}` : kind);
    this.name = 'OAuthHubError';
    this.kind = kind;
    this.code = code;
    this.retryAt = retryAt;
  }
}

/** Extracts normalized hub error fields from an OAuthHubError or compatible downstream wrapper error. */
export function readOAuthHubError(error: unknown): { kind: OAuthHubErrorKind; code: string | undefined; retryAt: Date | undefined } | null {
  if (error instanceof OAuthHubError) {
    return { kind: error.kind, code: error.code, retryAt: error.retryAt };
  }
  if (error instanceof Error) {
    const candidate = error as unknown as { kind?: unknown; code?: unknown; retryAt?: unknown };
    if (typeof candidate.kind === 'string' && HUB_ERROR_KINDS.has(candidate.kind)) {
      const code = typeof candidate.code === 'string' && SAFE_CODE.test(candidate.code) ? candidate.code : undefined;
      const retryAt = candidate.retryAt instanceof Date && Number.isFinite(candidate.retryAt.getTime()) ? candidate.retryAt : undefined;
      return { kind: candidate.kind as OAuthHubErrorKind, code, retryAt };
    }
  }
  return null;
}

export function isOAuthHubProvider(value: string): value is OAuthHubProviderId {
  return HUB_PROVIDERS_SET.has(value);
}

export function isOAuthHubAdsProvider(value: string): value is OAuthHubAdsProviderId {
  return HUB_ADS_PROVIDERS_SET.has(value);
}

export function isOAuthHubSocialProvider(value: string): value is OAuthHubSocialProviderId {
  return HUB_SOCIAL_PROVIDERS_SET.has(value);
}

export function isOAuthHubWriteProvider(value: string): value is OAuthHubWriteProviderId {
  return HUB_WRITE_PROVIDERS_SET.has(value);
}

export function isOAuthHubSlug(value: string): value is OAuthHubSlug {
  return HUB_SLUGS.has(value);
}

export function oauthHubSlugOf<P extends OAuthHubProviderId>(provider: P): (typeof OAUTH_HUB_ALL_PROVIDER_SLUGS)[P] {
  return OAUTH_HUB_ALL_PROVIDER_SLUGS[provider];
}

export function isValidOAuthHubAppHeader(header: string): boolean {
  return OAUTH_HUB_APP_HEADER_PATTERN.test(header) && !FORBIDDEN_APP_HEADERS.has(header.toLowerCase());
}

export function normalizeOAuthHubBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('CHANNEL_OAUTH_HUB_URL must be a valid http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('CHANNEL_OAUTH_HUB_URL must use http: or https:');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('CHANNEL_OAUTH_HUB_URL must not contain userinfo');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('CHANNEL_OAUTH_HUB_URL must not contain query parameters or a hash');
  }
  return url.toString().replace(/\/+$/, '');
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeCode = (value: unknown): string | undefined => (typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined);

function parseRetryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d{1,6}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_RETRY_AFTER_SECONDS) {
      return seconds * 1000;
    }
    return undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    const delta = dateMs - nowMs;
    return delta <= MAX_RETRY_AFTER_SECONDS * 1000 ? delta : MAX_RETRY_AFTER_SECONDS * 1000;
  }
  return undefined;
}

export interface OAuthHubRef<S extends OAuthHubSlug = OAuthHubSlug> {
  readonly kind: 'oauth_hub_ref';
  readonly version: 1;
  readonly hubSlug: S;
  readonly hubConnectionId: string;
  readonly externalAccountId: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

function validateRefMetadata(raw: unknown): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new OAuthHubError('unknown', 'BAD_SECRET');
  const entries = Object.entries(raw);
  if (entries.length > MAX_METADATA_KEYS) throw new OAuthHubError('unknown', 'BAD_SECRET');
  const clean = Object.create(null) as Record<string, string>;
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > MAX_METADATA_KEY_LEN || key === '__proto__' || key === 'prototype' || key in Object.prototype) {
      throw new OAuthHubError('unknown', 'BAD_SECRET');
    }
    if (typeof value !== 'string' || value.length > MAX_METADATA_VALUE_LEN) {
      throw new OAuthHubError('unknown', 'BAD_SECRET');
    }
    clean[key] = value;
  }
  return Object.keys(clean).length > 0 ? Object.freeze({ ...clean }) : undefined;
}

function validateOAuthHubRef(parsed: unknown): OAuthHubRef | null {
  if (!isRecord(parsed) || parsed.kind !== 'oauth_hub_ref') return null;
  if (parsed.version !== 1) throw new OAuthHubError('unknown', 'BAD_SECRET');
  if (typeof parsed.hubSlug !== 'string' || !isOAuthHubSlug(parsed.hubSlug)) {
    throw new OAuthHubError('unknown', 'BAD_SECRET');
  }
  if (typeof parsed.hubConnectionId !== 'string' || !OAUTH_HUB_UUID_PATTERN.test(parsed.hubConnectionId)) {
    throw new OAuthHubError('unknown', 'BAD_SECRET');
  }
  if (typeof parsed.externalAccountId !== 'string' || parsed.externalAccountId.trim() === '' || parsed.externalAccountId.length > 200) {
    throw new OAuthHubError('unknown', 'BAD_SECRET');
  }
  const metadata = validateRefMetadata(parsed.metadata);
  return Object.freeze({
    kind: 'oauth_hub_ref',
    version: 1,
    hubSlug: parsed.hubSlug,
    hubConnectionId: parsed.hubConnectionId,
    externalAccountId: parsed.externalAccountId,
    ...(metadata ? { metadata } : {}),
  });
}

// Returns null for non-hub secrets (100% passthrough for direct OAuth credentials).
// Throws OAuthHubError('unknown', 'BAD_SECRET') only when kind === 'oauth_hub_ref' is malformed.
export function parseOAuthHubRef(raw: string): OAuthHubRef | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return validateOAuthHubRef(parsed);
}

export function serializeOAuthHubRef(ref: OAuthHubRef): string {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(JSON.stringify(ref));
  } catch {
    throw new OAuthHubError('unknown', 'BAD_SECRET');
  }
  const checked = validateOAuthHubRef(snapshot);
  if (!checked) throw new OAuthHubError('unknown', 'BAD_SECRET');
  return JSON.stringify(checked);
}

export interface OAuthHubCredential {
  readonly connectionId: string;
  readonly provider: string;
  readonly access_token: string;
  readonly expires_at: string | null;
  readonly scopes: readonly string[];
  readonly external_account_id: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface OAuthHubClientOptions {
  baseUrl: string;
  apiKey: string;
  appId?: string;
  appHeader?: string;
  fetch?: Fetch;
  now?: () => Date;
  timeoutMs?: number;
}

function extractBodyCode(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined;
  if (isRecord(body.error)) {
    return safeCode(body.error.code) ?? safeCode(body.error.reason) ?? safeCode(body.error.status);
  }
  return safeCode(body.code) ?? safeCode(body.reason) ?? safeCode(body.error) ?? safeCode(body.status);
}

function isReauthOrRevokedBody(body: Record<string, unknown> | null): boolean {
  if (!body) return false;
  const errObj = isRecord(body.error) ? body.error : null;
  const candidates = [
    body.code,
    body.reason,
    body.status,
    body.error,
    errObj?.code,
    errObj?.reason,
    errObj?.status,
  ];
  return candidates.some((val) => {
    if (typeof val !== 'string') return false;
    const lower = val.toLowerCase();
    return lower === 'needs_reauth' || lower === 'revoked' || lower.includes('needs_reauth') || lower.includes('revoked');
  });
}

function parseScopes(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim()))];
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}

// Bounds OAuth hub JSON responses so oversized or chunked streams fail closed without exhausting memory.
async function readHubJson(
  response: Response,
  signal: AbortSignal,
  maxBytes: number = OAUTH_HUB_MAX_BODY_BYTES,
): Promise<unknown> {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    throw new OAuthHubError('transient', 'TIMEOUT');
  }
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && contentLength.trim() !== '') {
    for (const part of contentLength.split(',')) {
      const trimmed = part.trim();
      if (trimmed === '') continue;
      const declared = Number(trimmed);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new OAuthHubError('transient', 'RESPONSE_TOO_LARGE');
      }
    }
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      let piece: Awaited<ReturnType<typeof reader.read>>;
      try {
        piece = await reader.read();
      } catch {
        await reader.cancel().catch(() => undefined);
        throw new OAuthHubError('transient', signal.aborted ? 'TIMEOUT' : 'NETWORK');
      }
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new OAuthHubError('transient', 'TIMEOUT');
      }
      if (piece.done) break;
      if (!piece.value) continue;
      total += piece.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OAuthHubError('transient', 'RESPONSE_TOO_LARGE');
      }
      chunks.push(piece.value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  if (total === 0) return null;
  try {
    // Use TextDecoder so a leading UTF-8 BOM is stripped like Response.json().
    return JSON.parse(new TextDecoder('utf-8').decode(Buffer.concat(chunks, total))) as unknown;
  } catch {
    return null;
  }
}

/** HTTP client for the optional vendor-neutral external OAuth hub with pinned origin and no redirects. */
export class OAuthHubClient {
  readonly baseUrl: string;
  readonly pinnedOrigin: string;
  readonly host: string;
  readonly appId: string;
  readonly appHeader: string;
  private readonly apiKey: string;
  private readonly fetchImpl: Fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(options: OAuthHubClientOptions) {
    this.baseUrl = normalizeOAuthHubBaseUrl(options.baseUrl);
    const parsedUrl = new URL(this.baseUrl);
    this.pinnedOrigin = parsedUrl.origin;
    this.host = parsedUrl.hostname;
    const apiKey = options.apiKey.trim();
    if (apiKey === '') throw new Error('CHANNEL_OAUTH_HUB_API_KEY must be non-empty');
    this.apiKey = apiKey;
    const appId = options.appId ?? DEFAULT_OAUTH_HUB_APP_ID;
    if (!OAUTH_HUB_APP_ID_PATTERN.test(appId)) {
      throw new Error('CHANNEL_OAUTH_HUB_APP_ID must match /^[a-z0-9][a-z0-9_-]{0,63}$/');
    }
    this.appId = appId;
    const appHeader = options.appHeader ?? DEFAULT_OAUTH_HUB_APP_HEADER;
    if (!isValidOAuthHubAppHeader(appHeader)) {
      throw new Error('CHANNEL_OAUTH_HUB_APP_HEADER must be a valid HTTP header name');
    }
    this.appHeader = appHeader;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private buildInternalUrl(hubSlug: OAuthHubSlug, connectionId: string, action: 'credential' | 'revoke'): string {
    if (!isOAuthHubSlug(hubSlug)) throw new OAuthHubError('bad_request', 'BAD_PROVIDER');
    if (!OAUTH_HUB_UUID_PATTERN.test(connectionId)) throw new OAuthHubError('bad_request', 'BAD_CONNECTION_ID');
    const url = new URL(`${this.baseUrl}/internal/${hubSlug}/connections/${connectionId}/${action}`);
    if (url.origin !== this.pinnedOrigin) throw new OAuthHubError('unknown', 'HOST_NOT_ALLOWED');
    return url.toString();
  }

  private headers(): Record<string, string> {
    return {
      'X-API-Key': this.apiKey,
      [this.appHeader]: this.appId,
      Accept: 'application/json',
    };
  }

  private async send(url: string, method: 'GET' | 'POST', signal?: AbortSignal): Promise<{ response: Response; signal: AbortSignal }> {
    if (new URL(url).origin !== this.pinnedOrigin) {
      throw new OAuthHubError('unknown', 'HOST_NOT_ALLOWED');
    }
    const ownSignal = signal ? AbortSignal.any([AbortSignal.timeout(this.timeoutMs), signal]) : AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = requestSignal(ownSignal);
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: this.headers(),
        redirect: 'error',
        signal: combinedSignal,
      });
      return { response, signal: combinedSignal };
    } catch {
      throw new OAuthHubError('transient', combinedSignal.aborted ? 'TIMEOUT' : 'NETWORK');
    }
  }

  private rateLimitError(response: Response, code?: string): OAuthHubError {
    const nowMs = this.now().getTime();
    const waitMs = parseRetryAfterMs(response.headers.get('retry-after'), nowMs) ?? DEFAULT_RATE_LIMIT_MS;
    return new OAuthHubError('rate_limited', code ?? '429', new Date(nowMs + waitMs));
  }

  async resolveCredential(hubSlug: OAuthHubSlug, connectionId: string, signal?: AbortSignal): Promise<OAuthHubCredential> {
    const url = this.buildInternalUrl(hubSlug, connectionId, 'credential');
    const { response, signal: combinedSignal } = await this.send(url, 'GET', signal);
    let json: unknown = null;
    try {
      json = await readHubJson(response, combinedSignal);
    } catch (error) {
      if (response.status === 429) {
        throw this.rateLimitError(response);
      }
      throw error;
    }
    const body = isRecord(json) ? json : null;

    if (!response.ok) {
      const code = extractBodyCode(body);
      if (response.status === 401 || response.status === 404) {
        throw new OAuthHubError('token_expired', code ?? String(response.status));
      }
      if (response.status === 403) {
        if (isReauthOrRevokedBody(body)) {
          throw new OAuthHubError('token_expired', code ?? 'REVOKED');
        }
        throw new OAuthHubError('permission', code ?? '403');
      }
      if (response.status === 429) {
        throw this.rateLimitError(response, code);
      }
      if (response.status >= 500) {
        throw new OAuthHubError('transient', code ?? String(response.status));
      }
      throw new OAuthHubError('bad_request', code ?? String(response.status));
    }

    const payload = body && isRecord(body.data) ? body.data : body;
    if (!payload) throw new OAuthHubError('transient', 'BAD_RESPONSE');

    const accessToken = typeof payload.access_token === 'string' && payload.access_token.trim() !== '' ? payload.access_token : '';
    if (accessToken === '') throw new OAuthHubError('transient', 'NO_ACCESS_TOKEN');

    const returnedId =
      typeof payload.connectionId === 'string'
        ? payload.connectionId
        : typeof payload.connection_id === 'string'
          ? payload.connection_id
          : connectionId;
    if (!OAUTH_HUB_UUID_PATTERN.test(returnedId) || returnedId.toLowerCase() !== connectionId.toLowerCase()) {
      throw new OAuthHubError('unknown', 'CONNECTION_MISMATCH');
    }

    let provider: string = hubSlug;
    if (payload.provider !== undefined) {
      if (typeof payload.provider !== 'string' || payload.provider.trim().toLowerCase() !== hubSlug) {
        throw new OAuthHubError('permission', 'PROVIDER_MISMATCH');
      }
      provider = hubSlug;
    }
    const expiresAt = typeof payload.expires_at === 'string' && Number.isFinite(Date.parse(payload.expires_at)) ? payload.expires_at : null;
    const externalAccountId =
      typeof payload.external_account_id === 'string' && payload.external_account_id.trim() !== '' ? payload.external_account_id.trim() : null;
    const metadata = isRecord(payload.metadata) ? payload.metadata : {};

    return {
      connectionId: returnedId,
      provider,
      access_token: accessToken,
      expires_at: expiresAt,
      scopes: parseScopes(payload.scopes),
      external_account_id: externalAccountId,
      metadata,
    };
  }

  async revokeConnection(hubSlug: OAuthHubSlug, connectionId: string): Promise<{ how: 'revoked' | 'gone' }> {
    const url = this.buildInternalUrl(hubSlug, connectionId, 'revoke');
    let response: Response;
    try {
      ({ response } = await this.send(url, 'POST'));
    } catch (error) {
      const parsed = readOAuthHubError(error);
      throw new OAuthHubError(parsed?.kind === 'rate_limited' ? 'rate_limited' : 'transient', 'NOT_REVOKED', parsed?.retryAt);
    }

    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { how: 'revoked' };
    if (response.status === 404) return { how: 'gone' };
    if (response.status === 429) {
      throw this.rateLimitError(response, 'NOT_REVOKED');
    }
    throw new OAuthHubError('transient', 'NOT_REVOKED');
  }
}
