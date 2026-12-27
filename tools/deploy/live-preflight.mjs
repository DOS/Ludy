#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Read-only live preflight healthcheck for Ludy deployments (beta / pilot; #12771).
// Verifies real .env settings and live endpoints (/readyz, /version, APP_URL, WEB_URL,
// AGENT_GATEWAY_URL ES256 RFC 7523 token exchange, CHANNEL_OAUTH_HUB_PROVIDERS consistency,
// and AUTH_POST_LOGOUT_URL) without writing any files or ever printing secrets.
import { createPrivateKey, randomUUID as defaultRandomUUID, sign } from 'node:crypto';
import { readFileSync as defaultReadFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * @typedef {'PASS' | 'WARN' | 'FAIL'} CheckStatus
 * @typedef {{ id: string, status: CheckStatus, detail: string }} CheckResult
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 262_144;
const ASSERTION_LIFETIME_SECONDS = 300;
const ES256_RAW_SIGNATURE_BYTES = 64;
const JWT_CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const PROVISION_SCOPE = 'agents:provision';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const P256_CURVES = new Set(['prime256v1', 'secp256r1', 'P-256']);
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const OAUTH_HUB_PROVIDERS = Object.freeze([
  'meta_ads',
  'google_ads',
  'tiktok_ads',
  'x_ads',
  'linkedin_ads',
  'metawrite_ads',
  'googlewrite_ads',
  'tiktokwrite_ads',
  'xwrite_ads',
  'facebook_page',
  'instagram',
  'zalo_oa',
  'threads',
  'linkedin',
  'linkedin_page',
  'youtube',
  'tiktok',
  'x',
]);

const OAUTH_HUB_PROVIDER_SET = new Set(OAUTH_HUB_PROVIDERS);
const META_ADS_OAUTH_PROVIDERS = Object.freeze([
  {
    provider: 'meta_ads',
    hubSlug: 'meta-ads',
    appIdEnv: 'CHANNEL_META_ADS_APP_ID',
    appSecretEnv: 'CHANNEL_META_ADS_APP_SECRET',
  },
  {
    provider: 'metawrite_ads',
    hubSlug: 'metawrite-ads',
    appIdEnv: 'CHANNEL_META_ADS_WRITE_APP_ID',
    appSecretEnv: 'CHANNEL_META_ADS_WRITE_APP_SECRET',
  },
]);
const META_OAUTH_HOSTS = new Set(['www.facebook.com', 'facebook.com', 'm.facebook.com']);
const META_OAUTH_DIALOG_PATH_RE = /^(?:\/v\d+\.\d+)?\/dialog\/oauth$/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const NUMERIC_APP_ID_RE = /^\d{1,32}$/;
const DEFAULT_OAUTH_HUB_APP_ID = 'ludy';
const OAUTH_HUB_APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Maps direct OAuth env vars (CHANNEL_*_APP_ID / CLIENT_ID / CLIENT_KEY) to their provider id.
// `pinterest` is direct-only (not in OAUTH_HUB_PROVIDERS).
export const CHANNEL_DIRECT_ENV_MAP = Object.freeze({
  CHANNEL_META_APP_ID: 'facebook_page',
  CHANNEL_INSTAGRAM_APP_ID: 'instagram',
  CHANNEL_META_ADS_APP_ID: 'meta_ads',
  CHANNEL_META_ADS_WRITE_APP_ID: 'metawrite_ads',
  CHANNEL_GOOGLE_ADS_CLIENT_ID: 'google_ads',
  CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: 'googlewrite_ads',
  CHANNEL_LINKEDIN_ADS_CLIENT_ID: 'linkedin_ads',
  CHANNEL_TIKTOK_ADS_APP_ID: 'tiktok_ads',
  CHANNEL_TIKTOK_ADS_WRITE_APP_ID: 'tiktokwrite_ads',
  CHANNEL_X_ADS_CLIENT_ID: 'x_ads',
  CHANNEL_X_ADS_WRITE_CLIENT_ID: 'xwrite_ads',
  CHANNEL_ZALO_APP_ID: 'zalo_oa',
  CHANNEL_THREADS_APP_ID: 'threads',
  CHANNEL_LINKEDIN_CLIENT_ID: 'linkedin',
  CHANNEL_LINKEDIN_PAGE_CLIENT_ID: 'linkedin_page',
  CHANNEL_GOOGLE_CLIENT_ID: 'youtube',
  CHANNEL_TIKTOK_CLIENT_KEY: 'tiktok',
  CHANNEL_X_CLIENT_ID: 'x',
  CHANNEL_PINTEREST_APP_ID: 'pinterest',
});

const SECRET_ENV_KEY_RE = /(?:SECRET|TOKEN|PRIVATE_KEY|API_KEY|PASSWORD|DATABASE_URL|ANON_KEY|ENCRYPTION_KEY|CREDENTIAL)/i;

/** @param {string} value */
function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** @param {string} value */
function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

/** @param {string | undefined} raw */
function trimmed(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

/**
 * Scrubs any known secrets, PEM blocks, JWTs, bearer tokens, or URL credentials from output text.
 * @param {string} text
 * @param {readonly string[]} [knownSecrets]
 * @returns {string}
 */
export function redactSecrets(text, knownSecrets = []) {
  let out = String(text);
  for (const secret of knownSecrets) {
    if (typeof secret !== 'string') continue;
    const candidate = secret.trim();
    if (candidate.length < 8) continue;
    out = out.split(candidate).join('[REDACTED]');
    const escapedNewlines = candidate.replaceAll('\n', '\\n');
    if (escapedNewlines !== candidate && escapedNewlines.length >= 8) {
      out = out.split(escapedNewlines).join('[REDACTED]');
    }
  }
  out = out.replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED_PEM]');
  out = out.replace(/-----BEGIN [A-Z0-9 ]+-----/g, '[REDACTED_PEM]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  return out;
}

/**
 * Collects secret values from an env object so redactSecrets can scrub them as defense-in-depth.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {readonly string[]} [extraSecrets]
 * @returns {string[]}
 */
function collectKnownSecrets(env, extraSecrets = []) {
  /** @type {string[]} */
  const secrets = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const v = value.trim();
    if (v.length < 8) continue;
    if (SECRET_ENV_KEY_RE.test(key) || v.includes('-----BEGIN ')) {
      secrets.push(v);
    }
  }
  for (const extra of extraSecrets) {
    if (typeof extra === 'string' && extra.trim().length >= 8) {
      secrets.push(extra.trim());
    }
  }
  return secrets;
}

/**
 * Parses a .env file into a plain key/value object without mutating process.env.
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnvFileContent(content) {
  /** @type {Record<string, string>} */
  const out = {};
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const eqIdx = stripped.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = stripped.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eqIdx + 1).trim();
    if (val.startsWith('"')) {
      const match = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(val);
      if (match && match[1] !== undefined) {
        val = match[1].replace(/\\([nrt"\\])/g, (_m, ch) => {
          if (ch === 'n') return '\n';
          if (ch === 'r') return '\r';
          if (ch === 't') return '\t';
          return ch;
        });
      }
    } else if (val.startsWith("'")) {
      const match = /^'([^']*)'(?:\s+#.*)?$/.exec(val);
      if (match && match[1] !== undefined) {
        val = match[1];
      }
    } else {
      const commentIdx = val.indexOf(' #');
      if (commentIdx !== -1) {
        val = val.slice(0, commentIdx).trim();
      }
    }
    out[key] = val;
  }
  return out;
}

/**
 * Parses CLI flags for live-preflight.mjs.
 * @param {readonly string[]} argv
 * @returns {{
 *   help: boolean,
 *   envFile?: string,
 *   sampleGrantId?: string,
 *   publicUrl?: string,
 *   appUrl?: string,
 *   webUrl?: string,
 *   allowDirectOAuth?: string,
 *   timeoutMs: number,
 * }}
 */
export function parseArgs(argv) {
  /** @type {{
   *   help: boolean,
   *   envFile?: string,
   *   sampleGrantId?: string,
   *   publicUrl?: string,
   *   appUrl?: string,
   *   webUrl?: string,
   *   allowDirectOAuth?: string,
   *   timeoutMs: number,
   * }} */
  const parsed = { help: false, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      continue;
    }
    const next = () => {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return val;
    };
    if (arg === '--env-file') {
      parsed.envFile = next();
    } else if (arg === '--sample-grant-id') {
      parsed.sampleGrantId = next();
    } else if (arg === '--public-url') {
      parsed.publicUrl = next();
    } else if (arg === '--app-url') {
      parsed.appUrl = next();
    } else if (arg === '--web-url') {
      parsed.webUrl = next();
    } else if (arg === '--allow-direct-oauth') {
      parsed.allowDirectOAuth = next();
    } else if (arg === '--timeout-ms') {
      const raw = Number(next());
      if (!Number.isSafeInteger(raw) || raw < MIN_TIMEOUT_MS || raw > MAX_TIMEOUT_MS) {
        throw new Error(`--timeout-ms must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
      }
      parsed.timeoutMs = raw;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}

/**
 * Formats a safe network error description without exposing response bodies or credentials.
 * @param {unknown} error
 * @returns {string}
 */
function describeNetworkError(error) {
  if (!(error instanceof Error)) return 'request failed';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'request timed out';
  const cause = /** @type {{ code?: unknown } | undefined} */ (error.cause);
  if (cause && typeof cause.code === 'string' && SAFE_TOKEN_RE.test(cause.code)) {
    return `network error (${cause.code})`;
  }
  if (SAFE_TOKEN_RE.test(error.name)) {
    return `network error (${error.name})`;
  }
  return 'network error';
}

/**
 * Reads a bounded JSON object from a fetch Response without ever retaining oversized bodies.
 * @param {Response} response
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function readBoundedJsonObject(response) {
  try {
    const reader = response.body?.getReader();
    if (!reader) {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) return null;
      const parsed = JSON.parse(text);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? /** @type {Record<string, unknown>} */ (parsed)
        : null;
    }
    /** @type {Uint8Array[]} */
    const chunks = [];
    let total = 0;
    let completed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          break;
        }
        if (value) {
          total += value.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            return null;
          }
          chunks.push(value);
        }
      }
    } finally {
      if (!completed) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const text = Buffer.concat(chunks).toString('utf8');
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? /** @type {Record<string, unknown>} */ (parsed)
      : null;
  } catch {
    return null;
  }
}

/**
 * Validates a base HTTP(S) URL with no credentials, query, fragment, or control chars.
 * @param {string} raw
 * @param {{ requireHttpsUnlessLoopback?: boolean, allowPath?: boolean }} [opts]
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
function validateHttpUrl(raw, opts = {}) {
  const value = trimmed(raw);
  if (value === '') return { ok: false, error: 'URL is empty' };
  if (value.length > 2048 || hasControlChars(value)) {
    return { ok: false, error: 'URL contains control characters or exceeds 2048 chars' };
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: 'invalid URL syntax' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'URL must not contain credentials' };
  }
  if (parsed.search !== '' || parsed.hash !== '' || value.includes('#')) {
    return { ok: false, error: 'URL must not contain query parameters or fragment' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'URL must use http or https' };
  }
  if (opts.requireHttpsUnlessLoopback && parsed.protocol !== 'https:' && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: 'URL must use https (http allowed only for loopback)' };
  }
  if (!opts.allowPath && parsed.pathname !== '/' && parsed.pathname !== '') {
    return { ok: false, error: 'URL must be an origin without a path' };
  }
  return { ok: true, url: trimTrailingSlashes(parsed.toString()) };
}

/**
 * Checks GET <PUBLIC_URL>/readyz and GET <PUBLIC_URL>/version.
 * @param {{
 *   publicUrl?: string | undefined,
 *   fetchImpl?: typeof fetch | undefined,
 *   timeoutMs?: number | undefined,
 * }} params
 * @returns {Promise<CheckResult[]>}
 */
export async function checkReadyzAndVersion(params) {
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const validated = validateHttpUrl(params.publicUrl ?? '', { allowPath: true });
  if (!validated.ok) {
    return [
      { id: 'readyz', status: 'FAIL', detail: `PUBLIC_URL invalid: ${validated.error}` },
      { id: 'version', status: 'FAIL', detail: `PUBLIC_URL invalid: ${validated.error}` },
    ];
  }
  const baseUrl = validated.url;

  /** @type {CheckResult} */
  let readyzResult;
  try {
    const res = await fetchImpl(`${baseUrl}/readyz`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await readBoundedJsonObject(res);
    if (res.status === 200 && body?.ready === true) {
      readyzResult = { id: 'readyz', status: 'PASS', detail: 'HTTP 200, ready=true' };
    } else {
      const reason = typeof body?.reason === 'string' && SAFE_TOKEN_RE.test(body.reason) ? ` (reason=${body.reason})` : '';
      readyzResult = {
        id: 'readyz',
        status: 'FAIL',
        detail: `HTTP ${res.status}${reason}${res.status === 200 ? ', ready is not true' : ''}`,
      };
    }
  } catch (error) {
    readyzResult = { id: 'readyz', status: 'FAIL', detail: describeNetworkError(error) };
  }

  /** @type {CheckResult} */
  let versionResult;
  try {
    const res = await fetchImpl(`${baseUrl}/version`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await readBoundedJsonObject(res);
    if (res.status !== 200 || !body) {
      versionResult = { id: 'version', status: 'FAIL', detail: `HTTP ${res.status}, invalid or unreadable JSON` };
    } else if (!Array.isArray(body.migrationsMissing)) {
      versionResult = { id: 'version', status: 'FAIL', detail: 'HTTP 200, migrationsMissing is not an array' };
    } else if (body.migrationsMissing.length > 0) {
      versionResult = {
        id: 'version',
        status: 'FAIL',
        detail: `HTTP 200, ${body.migrationsMissing.length} migration(s) missing`,
      };
    } else {
      const build = typeof body.build === 'string' && SAFE_TOKEN_RE.test(body.build) ? `, build=${body.build}` : '';
      versionResult = { id: 'version', status: 'PASS', detail: `HTTP 200, migrationsMissing=[]${build}` };
    }
  } catch (error) {
    versionResult = { id: 'version', status: 'FAIL', detail: describeNetworkError(error) };
  }

  return [readyzResult, versionResult];
}

/**
 * Checks GET <APP_URL> and GET <WEB_URL> (when set) return HTTP 200.
 * @param {{
 *   appUrl?: string | undefined,
 *   webUrl?: string | undefined,
 *   fetchImpl?: typeof fetch | undefined,
 *   timeoutMs?: number | undefined,
 * }} params
 * @returns {Promise<CheckResult[]>}
 */
export async function checkFrontendUrls(params) {
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  /** @type {Array<[string, string | undefined]>} */
  const targets = [
    ['app_url', params.appUrl],
    ['web_url', params.webUrl],
  ];
  /** @type {CheckResult[]} */
  const results = [];

  for (const [id, rawUrl] of targets) {
    const label = id.toUpperCase();
    const cleaned = trimmed(rawUrl);
    if (cleaned === '') {
      results.push({ id, status: 'WARN', detail: `${label} not set (skipped)` });
      continue;
    }
    const validated = validateHttpUrl(cleaned, { allowPath: true });
    if (!validated.ok) {
      results.push({ id, status: 'FAIL', detail: `${label} invalid: ${validated.error}` });
      continue;
    }
    try {
      const res = await fetchImpl(validated.url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      if (res.status === 200) {
        results.push({ id, status: 'PASS', detail: 'HTTP 200' });
      } else {
        results.push({ id, status: 'FAIL', detail: `HTTP ${res.status} (expected 200)` });
      }
    } catch (error) {
      results.push({ id, status: 'FAIL', detail: describeNetworkError(error) });
    }
  }

  return results;
}

/** @param {string} rawPem */
function normalizePem(rawPem) {
  const value = rawPem.trim();
  if (value.includes('\\n') && !value.includes('\n')) {
    return value.replaceAll('\\n', '\n');
  }
  return value;
}

/**
 * Parses and validates an EC P-256 private key for ES256 signing.
 * Never includes PEM content in thrown errors.
 * @param {string} pem
 * @returns {import('node:crypto').KeyObject}
 */
function parseP256PrivateKey(pem) {
  const normalized = normalizePem(pem);
  if (normalized === '') {
    throw new Error('AGENT_GATEWAY private key PEM is empty');
  }
  let key;
  try {
    key = createPrivateKey(normalized);
  } catch {
    throw new Error('AGENT_GATEWAY private key PEM is invalid');
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ec') {
    throw new Error('AGENT_GATEWAY private key must be an EC private key for ES256');
  }
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (typeof curve !== 'string' || !P256_CURVES.has(curve)) {
    throw new Error('AGENT_GATEWAY private key must use P-256 curve for ES256');
  }
  return key;
}

/**
 * Builds an ES256 RFC 7523 client assertion JWT.
 * @param {{
 *   clientId: string,
 *   keyId: string,
 *   audience: string,
 *   privateKey: import('node:crypto').KeyObject,
 *   nowMs?: number | undefined,
 *   jti?: string | undefined,
 * }} params
 * @returns {string}
 */
export function buildClientAssertionJwt(params) {
  const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: params.keyId }),
    'utf8',
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: params.clientId,
      sub: params.clientId,
      aud: params.audience,
      iat: nowSeconds,
      exp: nowSeconds + ASSERTION_LIFETIME_SECONDS,
      jti: params.jti ?? defaultRandomUUID(),
    }),
    'utf8',
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: params.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  if (signature.length !== ES256_RAW_SIGNATURE_BYTES) {
    throw new Error('ES256 signature must be 64 bytes');
  }
  return `${signingInput}.${signature.toString('base64url')}`;
}

/**
 * Executes a single POST /v1/apps/oauth/token exchange and verifies HTTP 200 + access_token presence.
 * Never returns or logs the assertion or access token.
 * @param {{
 *   tokenEndpointUrl: string,
 *   clientId: string,
 *   keyId: string,
 *   privateKey: import('node:crypto').KeyObject,
 *   scope?: string | undefined,
 *   grantId?: string | undefined,
 *   fetchImpl: typeof fetch,
 *   timeoutMs: number,
 *   nowMs: number,
 *   jti: string,
 * }} params
 * @returns {Promise<{ ok: true } | { ok: false, detail: string }>}
 */
async function verifyTokenExchange(params) {
  const assertion = buildClientAssertionJwt({
    clientId: params.clientId,
    keyId: params.keyId,
    audience: params.tokenEndpointUrl,
    privateKey: params.privateKey,
    nowMs: params.nowMs,
    jti: params.jti,
  });
  const form = new URLSearchParams();
  form.set('grant_type', 'client_credentials');
  form.set('client_assertion_type', JWT_CLIENT_ASSERTION_TYPE);
  form.set('client_assertion', assertion);
  form.set('client_id', params.clientId);
  if (params.scope !== undefined) form.set('scope', params.scope);
  if (params.grantId !== undefined) form.set('grant_id', params.grantId);

  try {
    const res = await params.fetchImpl(params.tokenEndpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(params.timeoutMs),
    });
    const body = await readBoundedJsonObject(res);
    if (res.status !== 200) {
      const oauthErr = typeof body?.error === 'string' && SAFE_TOKEN_RE.test(body.error) ? ` (error=${body.error})` : '';
      return { ok: false, detail: `HTTP ${res.status}${oauthErr}` };
    }
    const token = body?.access_token;
    if (typeof token !== 'string' || token.trim() === '') {
      return { ok: false, detail: 'HTTP 200 but access_token missing in response' };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, detail: describeNetworkError(error) };
  }
}

/**
 * Verifies AGENT_GATEWAY_URL ES256 RFC 7523 token exchange for scope=agents:provision
 * and optional company-mode grant exchange (without member).
 * @param {{
 *   env: Readonly<Record<string, string | undefined>>,
 *   sampleGrantId?: string | undefined,
 *   fetchImpl?: typeof fetch | undefined,
 *   timeoutMs?: number | undefined,
 *   nowMs?: (() => number) | undefined,
 *   randomUUID?: (() => string) | undefined,
 *   readFileSync?: ((path: string, encoding: 'utf8') => string) | undefined,
 * }} params
 * @returns {Promise<CheckResult[]>}
 */
export async function checkAgentGateway(params) {
  const { env } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = params.nowMs ?? Date.now;
  const nextUuid = params.randomUUID ?? defaultRandomUUID;
  const readFile = params.readFileSync ?? defaultReadFileSync;

  const urlRaw = trimmed(env.AGENT_GATEWAY_URL);
  const clientId = trimmed(env.AGENT_GATEWAY_CLIENT_ID);
  const keyId = trimmed(env.AGENT_GATEWAY_KEY_ID);
  const pemRaw = trimmed(env.AGENT_GATEWAY_PRIVATE_KEY_PEM);
  const keyFile = trimmed(env.AGENT_GATEWAY_PRIVATE_KEY_FILE);

  const hasAny = urlRaw !== '' || clientId !== '' || keyId !== '' || pemRaw !== '' || keyFile !== '';
  const explicitSampleGrantId = trimmed(params.sampleGrantId ?? env.PREFLIGHT_SAMPLE_GRANT_ID);
  if (!hasAny) {
    if (explicitSampleGrantId !== '') {
      return [
        {
          id: 'agent_gateway_company_grant',
          status: 'FAIL',
          detail: 'PREFLIGHT_SAMPLE_GRANT_ID/--sample-grant-id is set but AGENT_GATEWAY_URL is not configured',
        },
      ];
    }
    return [{ id: 'agent_gateway', status: 'WARN', detail: 'AGENT_GATEWAY_URL not configured (skipped)' }];
  }

  /** @param {string} msg */
  const configFail = (msg) => [{ id: 'agent_gateway_provision', status: 'FAIL', detail: msg }];

  if (urlRaw === '') return configFail('AGENT_GATEWAY_URL is missing while other AGENT_GATEWAY_* vars are set');
  const validatedUrl = validateHttpUrl(urlRaw, { requireHttpsUnlessLoopback: true, allowPath: true });
  if (!validatedUrl.ok) return configFail(`AGENT_GATEWAY_URL invalid: ${validatedUrl.error}`);
  if (clientId === '') return configFail('AGENT_GATEWAY_CLIENT_ID is required when AGENT_GATEWAY_URL is set');
  if (keyId === '') return configFail('AGENT_GATEWAY_KEY_ID is required when AGENT_GATEWAY_URL is set');
  if (pemRaw !== '' && keyFile !== '') {
    return configFail('Set either AGENT_GATEWAY_PRIVATE_KEY_PEM or AGENT_GATEWAY_PRIVATE_KEY_FILE, not both');
  }
  if (pemRaw === '' && keyFile === '') {
    return configFail('AGENT_GATEWAY_PRIVATE_KEY_PEM or AGENT_GATEWAY_PRIVATE_KEY_FILE is required');
  }

  let loadedPem = pemRaw;
  if (keyFile !== '') {
    try {
      loadedPem = readFile(keyFile, 'utf8');
    } catch {
      return configFail('Failed to read AGENT_GATEWAY_PRIVATE_KEY_FILE');
    }
  }

  /** @type {import('node:crypto').KeyObject} */
  let privateKey;
  try {
    privateKey = parseP256PrivateKey(loadedPem);
  } catch (error) {
    return configFail(error instanceof Error ? error.message : 'Invalid AGENT_GATEWAY private key');
  }

  const tokenEndpointUrl = `${validatedUrl.url}/v1/apps/oauth/token`;
  /** @type {CheckResult[]} */
  const results = [];

  const provisionRes = await verifyTokenExchange({
    tokenEndpointUrl,
    clientId,
    keyId,
    privateKey,
    scope: PROVISION_SCOPE,
    fetchImpl,
    timeoutMs,
    nowMs: now(),
    jti: nextUuid(),
  });
  results.push(
    provisionRes.ok
      ? { id: 'agent_gateway_provision', status: 'PASS', detail: 'HTTP 200, access_token issued for scope=agents:provision' }
      : { id: 'agent_gateway_provision', status: 'FAIL', detail: provisionRes.detail },
  );

  const sampleGrantId = trimmed(params.sampleGrantId ?? env.PREFLIGHT_SAMPLE_GRANT_ID);
  if (sampleGrantId === '') {
    results.push({
      id: 'agent_gateway_company_grant',
      status: 'WARN',
      detail: 'PREFLIGHT_SAMPLE_GRANT_ID not set (company-mode grant exchange skipped)',
    });
  } else if (hasControlChars(sampleGrantId)) {
    results.push({
      id: 'agent_gateway_company_grant',
      status: 'FAIL',
      detail: 'PREFLIGHT_SAMPLE_GRANT_ID contains control characters',
    });
  } else {
    const grantRes = await verifyTokenExchange({
      tokenEndpointUrl,
      clientId,
      keyId,
      privateKey,
      grantId: sampleGrantId,
      fetchImpl,
      timeoutMs,
      nowMs: now(),
      jti: nextUuid(),
    });
    results.push(
      grantRes.ok
        ? { id: 'agent_gateway_company_grant', status: 'PASS', detail: 'HTTP 200, company-mode access_token issued without member' }
        : { id: 'agent_gateway_company_grant', status: 'FAIL', detail: grantRes.detail },
    );
  }

  return results;
}

/**
 * Parses an allowlist string like "pinterest,zalo_oa" or "*" / "all" / "true".
 * @param {string | undefined} raw
 * @returns {{ allowAll: boolean, entries: Set<string> }}
 */
function parseDirectAllowlist(raw) {
  const cleaned = trimmed(raw);
  if (cleaned === '') return { allowAll: false, entries: new Set() };
  const tokens = cleaned
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.includes('*') || tokens.includes('all') || tokens.includes('true')) {
    return { allowAll: true, entries: new Set() };
  }
  return { allowAll: false, entries: new Set(tokens) };
}

/**
 * Checks CHANNEL_OAUTH_HUB_URL + CHANNEL_OAUTH_HUB_PROVIDERS consistency against enabled
 * CHANNEL_*_APP_ID / CLIENT_ID / CLIENT_KEY environment variables.
 * @param {{
 *   env: Readonly<Record<string, string | undefined>>,
 *   allowDirectOAuth?: string | undefined,
 * }} params
 * @returns {CheckResult[]}
 */
export function checkOAuthHubConsistency(params) {
  const { env } = params;
  const hubUrl = trimmed(env.CHANNEL_OAUTH_HUB_URL);
  const hubApiKey = trimmed(env.CHANNEL_OAUTH_HUB_API_KEY);
  const rawProviders = trimmed(env.CHANNEL_OAUTH_HUB_PROVIDERS);
  const hubProviders = rawProviders === ''
    ? []
    : rawProviders
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  const allowlist = parseDirectAllowlist(params.allowDirectOAuth ?? env.PREFLIGHT_ALLOW_DIRECT_OAUTH);
  const isAllowed = (/** @type {string} */ provider, /** @type {string} */ envKey) =>
    allowlist.allowAll || allowlist.entries.has(provider.toLowerCase()) || allowlist.entries.has(envKey.toLowerCase());

  /** @type {Array<{ envKey: string, provider: string }>} */
  const enabledDirect = [];
  const linkedinOrgsEnabled = trimmed(env.CHANNEL_LINKEDIN_ORGANIZATIONS).toLowerCase() === 'true';
  const googleBusinessEnabled = trimmed(env.CHANNEL_GOOGLE_BUSINESS).toLowerCase() === 'true';

  for (const [envKey, provider] of Object.entries(CHANNEL_DIRECT_ENV_MAP)) {
    if (trimmed(env[envKey]) === '') continue;
    // Kernel ignores CHANNEL_LINKEDIN_PAGE_CLIENT_ID unless CHANNEL_LINKEDIN_ORGANIZATIONS=true.
    if (envKey === 'CHANNEL_LINKEDIN_PAGE_CLIENT_ID' && !linkedinOrgsEnabled) continue;
    enabledDirect.push({ envKey, provider });
  }

  // Kernel fallback rules (apps/kernel/src/kernel.ts):
  // - instagramMetaApp() falls back to CHANNEL_META_APP_ID when CHANNEL_INSTAGRAM_APP_ID is unset.
  if (trimmed(env.CHANNEL_META_APP_ID) !== '' && trimmed(env.CHANNEL_INSTAGRAM_APP_ID) === '') {
    enabledDirect.push({ envKey: 'CHANNEL_META_APP_ID', provider: 'instagram' });
  }
  // - linkedinPagesApp() falls back to CHANNEL_LINKEDIN_CLIENT_ID when CHANNEL_LINKEDIN_ORGANIZATIONS=true
  //   and CHANNEL_LINKEDIN_PAGE_CLIENT_ID is unset.
  if (linkedinOrgsEnabled && trimmed(env.CHANNEL_LINKEDIN_CLIENT_ID) !== '' && trimmed(env.CHANNEL_LINKEDIN_PAGE_CLIENT_ID) === '') {
    enabledDirect.push({ envKey: 'CHANNEL_LINKEDIN_CLIENT_ID', provider: 'linkedin_page' });
  }
  // - CHANNEL_GOOGLE_CLIENT_ID also enables direct-only google_business when CHANNEL_GOOGLE_BUSINESS=true.
  if (googleBusinessEnabled && trimmed(env.CHANNEL_GOOGLE_CLIENT_ID) !== '') {
    enabledDirect.push({ envKey: 'CHANNEL_GOOGLE_CLIENT_ID', provider: 'google_business' });
  }

  if (hubUrl === '' && hubProviders.length > 0) {
    return [
      {
        id: 'oauth_hub_consistency',
        status: 'FAIL',
        detail: 'CHANNEL_OAUTH_HUB_PROVIDERS is set without CHANNEL_OAUTH_HUB_URL',
      },
    ];
  }

  if (hubUrl === '') {
    if (enabledDirect.length === 0) {
      return [
        {
          id: 'oauth_hub_consistency',
          status: 'PASS',
          detail: 'No OAuth Hub or direct channel OAuth credentials configured',
        },
      ];
    }
    const unallowlisted = enabledDirect.filter((d) => !isAllowed(d.provider, d.envKey));
    if (unallowlisted.length > 0) {
      const list = unallowlisted.map((d) => `${d.provider}(${d.envKey})`).join(', ');
      return [
        {
          id: 'oauth_hub_consistency',
          status: 'WARN',
          detail: `CHANNEL_OAUTH_HUB_URL unset; direct OAuth active for ${list} (set PREFLIGHT_ALLOW_DIRECT_OAUTH to allowlist)`,
        },
      ];
    }
    return [
      {
        id: 'oauth_hub_consistency',
        status: 'PASS',
        detail: `Direct OAuth explicitly allowlisted for ${enabledDirect.length} channel(s)`,
      },
    ];
  }

  const validatedHubUrl = validateHttpUrl(hubUrl, { requireHttpsUnlessLoopback: true, allowPath: true });
  if (!validatedHubUrl.ok) {
    return [{ id: 'oauth_hub_consistency', status: 'FAIL', detail: `CHANNEL_OAUTH_HUB_URL invalid: ${validatedHubUrl.error}` }];
  }
  if (hubApiKey === '') {
    return [{ id: 'oauth_hub_consistency', status: 'FAIL', detail: 'CHANNEL_OAUTH_HUB_API_KEY is required when CHANNEL_OAUTH_HUB_URL is set' }];
  }
  if (hubProviders.length === 0) {
    return [{ id: 'oauth_hub_consistency', status: 'FAIL', detail: 'CHANNEL_OAUTH_HUB_URL is set but CHANNEL_OAUTH_HUB_PROVIDERS is empty' }];
  }

  const unknown = hubProviders.filter((p) => !OAUTH_HUB_PROVIDER_SET.has(p));
  if (unknown.length > 0) {
    return [
      {
        id: 'oauth_hub_consistency',
        status: 'FAIL',
        detail: `CHANNEL_OAUTH_HUB_PROVIDERS contains unknown provider(s): ${unknown.join(', ')}`,
      },
    ];
  }

  const hubProviderSet = new Set(hubProviders);
  /** @type {Array<{ envKey: string, provider: string }>} */
  const unallowlistedFallback = [];
  /** @type {Array<{ envKey: string, provider: string }>} */
  const allowlistedFallback = [];
  /** @type {Array<{ envKey: string, provider: string }>} */
  const hybrid = [];

  for (const item of enabledDirect) {
    if (hubProviderSet.has(item.provider)) {
      hybrid.push(item);
    } else if (isAllowed(item.provider, item.envKey)) {
      allowlistedFallback.push(item);
    } else {
      unallowlistedFallback.push(item);
    }
  }

  if (unallowlistedFallback.length > 0) {
    const list = unallowlistedFallback.map((d) => `${d.provider}(${d.envKey})`).join(', ');
    return [
      {
        id: 'oauth_hub_consistency',
        status: 'FAIL',
        detail: `Direct OAuth fallback without allowlist: ${list} not in CHANNEL_OAUTH_HUB_PROVIDERS`,
      },
    ];
  }

  if (allowlistedFallback.length > 0 || hybrid.length > 0) {
    const parts = [];
    if (allowlistedFallback.length > 0) {
      parts.push(`allowlisted direct fallback: ${allowlistedFallback.map((d) => d.provider).join(', ')}`);
    }
    if (hybrid.length > 0) {
      parts.push(`hybrid direct+hub vars set: ${hybrid.map((d) => d.provider).join(', ')}`);
    }
    return [
      {
        id: 'oauth_hub_consistency',
        status: 'WARN',
        detail: `OAuth Hub active for ${hubProviderSet.size} provider(s); ${parts.join('; ')}`,
      },
    ];
  }

  return [
    {
      id: 'oauth_hub_consistency',
      status: 'PASS',
      detail: `OAuth Hub active for ${hubProviderSet.size} provider(s), zero unallowlisted direct OAuth fallbacks`,
    },
  ];
}

/**
 * Strips credentials, query params, and fragments from a URL before printing it in a diagnostic line.
 * @param {string} raw
 * @returns {string}
 */
function sanitizeUrlForDetail(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '<invalid-url>';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

/**
 * Audits effective OAuth callback URLs for Meta Ads (`meta_ads` and `metawrite_ads`) in both direct self-hosted
 * mode (ADR-0027) and OAuth Hub mode (#13206). When hub mode is active for a provider, performs a read-only
 * `redirect: 'manual'` probe of `<HUB_URL>/oauth/<slug>/connect` (without sending any API key) and verifies that
 * the returned Meta authorize `Location` header carries `redirect_uri=<HUB_URL>/oauth/<slug>/callback`.
 * Returns `[]` when neither `meta_ads` nor `metawrite_ads` is configured.
 * @param {{
 *   env: Readonly<Record<string, string | undefined>>,
 *   publicUrl?: string | undefined,
 *   appUrl?: string | undefined,
 *   fetchImpl?: typeof fetch | undefined,
 *   timeoutMs?: number | undefined,
 * }} params
 * @returns {Promise<CheckResult[]>}
 */
export async function auditMetaAdsOAuthCallbacks(params) {
  const { env } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const hubUrl = trimmed(env.CHANNEL_OAUTH_HUB_URL);
  const hubApiKey = trimmed(env.CHANNEL_OAUTH_HUB_API_KEY);
  const hubAppId = trimmed(env.CHANNEL_OAUTH_HUB_APP_ID) || DEFAULT_OAUTH_HUB_APP_ID;
  const rawHubProviders = trimmed(env.CHANNEL_OAUTH_HUB_PROVIDERS);
  const hubProviderSet = new Set(
    rawHubProviders === ''
      ? []
      : rawHubProviders
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
  );
  const rawAppBase = trimmed(params.appUrl) || trimmed(env.APP_URL) || trimmed(params.publicUrl) || trimmed(env.PUBLIC_URL);

  /** @type {CheckResult[]} */
  const results = [];

  for (const spec of META_ADS_OAUTH_PROVIDERS) {
    const inHub = hubProviderSet.has(spec.provider);
    const directId = trimmed(env[spec.appIdEnv]);
    const directSecret = trimmed(env[spec.appSecretEnv]);
    const directConfigured = directId !== '' || directSecret !== '';
    if (!inHub && !directConfigured) continue;

    const id = `oauth_callback_${spec.provider}`;
    const validatedAppBase = validateHttpUrl(rawAppBase, { requireHttpsUnlessLoopback: true, allowPath: true });
    if (!validatedAppBase.ok) {
      results.push({
        id,
        status: 'FAIL',
        detail: `APP_URL/PUBLIC_URL invalid (${validatedAppBase.error}); cannot derive /channels/oauth/${spec.provider}/callback`,
      });
      continue;
    }
    const appBase = validatedAppBase.url;
    const appBaseIsLoopback = LOOPBACK_HOSTS.has(new URL(appBase).hostname.toLowerCase());
    const appCallback = `${appBase}/channels/oauth/${spec.provider}/callback`;

    // Kernel startup (config.ts) always validates direct Meta App ID/Secret pairs when either var is set, even in hybrid hub mode.
    if (directConfigured) {
      if (directId === '' || directSecret === '') {
        results.push({
          id,
          status: 'FAIL',
          detail: `mode=${inHub ? 'hub' : 'direct'}; set both ${spec.appIdEnv} and ${spec.appSecretEnv}`,
        });
        continue;
      }
      if (!NUMERIC_APP_ID_RE.test(directId)) {
        results.push({
          id,
          status: 'FAIL',
          detail: `mode=${inHub ? 'hub' : 'direct'}; ${spec.appIdEnv} must be numeric digits`,
        });
        continue;
      }
    }

    if (inHub) {
      if (hubUrl === '') {
        results.push({
          id,
          status: 'FAIL',
          detail: `mode=hub; CHANNEL_OAUTH_HUB_URL is unset for ${spec.provider}`,
        });
        continue;
      }
      const validatedHubUrl = validateHttpUrl(hubUrl, { requireHttpsUnlessLoopback: true, allowPath: true });
      if (!validatedHubUrl.ok) {
        results.push({
          id,
          status: 'FAIL',
          detail: `mode=hub; CHANNEL_OAUTH_HUB_URL invalid (${validatedHubUrl.error})`,
        });
        continue;
      }
      const hubBase = validatedHubUrl.url;
      if (!appBaseIsLoopback && LOOPBACK_HOSTS.has(new URL(hubBase).hostname.toLowerCase())) {
        results.push({
          id,
          status: 'FAIL',
          detail: 'mode=hub; CHANNEL_OAUTH_HUB_URL must not target a loopback host on a public deployment',
        });
        continue;
      }
      if (hubApiKey === '') {
        results.push({
          id,
          status: 'FAIL',
          detail: `mode=hub; CHANNEL_OAUTH_HUB_API_KEY is unset for ${spec.provider}`,
        });
        continue;
      }
      if (!OAUTH_HUB_APP_ID_RE.test(hubAppId)) {
        results.push({
          id,
          status: 'FAIL',
          detail: 'mode=hub; CHANNEL_OAUTH_HUB_APP_ID has invalid format',
        });
        continue;
      }
      const hubCallback = `${hubBase}/oauth/${spec.hubSlug}/callback`;
      const connectUrl = new URL(`${hubBase}/oauth/${spec.hubSlug}/connect`);
      connectUrl.searchParams.set('app_id', hubAppId);
      connectUrl.searchParams.set('redirect_uri', appCallback);
      connectUrl.searchParams.set('state', 'ludy-preflight-audit');

      try {
        // Public browser redirect endpoint: never send CHANNEL_OAUTH_HUB_API_KEY or any auth header.
        const res = await fetchImpl(connectUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.body?.cancel().catch(() => {});
        if (!REDIRECT_STATUS_CODES.has(res.status)) {
          results.push({
            id,
            status: 'FAIL',
            detail: `mode=hub; hub /oauth/${spec.hubSlug}/connect returned HTTP ${res.status} (expected 3xx redirect); expected meta_callback=${hubCallback}`,
          });
          continue;
        }
        const location = res.headers.get('location');
        if (!location || hasControlChars(location)) {
          results.push({
            id,
            status: 'FAIL',
            detail: `mode=hub; hub /oauth/${spec.hubSlug}/connect missing valid Location header; expected meta_callback=${hubCallback}`,
          });
          continue;
        }
        let locationUrl;
        try {
          locationUrl = new URL(location);
        } catch {
          results.push({
            id,
            status: 'FAIL',
            detail: `mode=hub; hub /oauth/${spec.hubSlug}/connect returned unparseable Location header`,
          });
          continue;
        }
        if (
          locationUrl.protocol !== 'https:' ||
          locationUrl.port !== '' ||
          locationUrl.username !== '' ||
          locationUrl.password !== '' ||
          !META_OAUTH_HOSTS.has(locationUrl.hostname.toLowerCase()) ||
          !META_OAUTH_DIALOG_PATH_RE.test(locationUrl.pathname)
        ) {
          results.push({
            id,
            status: 'FAIL',
            detail: `mode=hub; hub /oauth/${spec.hubSlug}/connect Location target not allowed (${sanitizeUrlForDetail(location)})`,
          });
          continue;
        }
        const actualRedirectUri = locationUrl.searchParams.get('redirect_uri');
        if (actualRedirectUri !== hubCallback) {
          const reported = actualRedirectUri ? sanitizeUrlForDetail(actualRedirectUri) : '<missing>';
          results.push({
            id,
            status: 'FAIL',
            detail: `mode=hub; redirect_uri mismatch (expected ${hubCallback}, got ${reported}); app_callback=${appCallback}`,
          });
          continue;
        }
        results.push({
          id,
          status: 'PASS',
          detail: `mode=hub; meta_callback=${hubCallback}; app_callback=${appCallback}; location_redirect_uri=aligned`,
        });
      } catch (error) {
        results.push({
          id,
          status: 'FAIL',
          detail: `mode=hub; probe /oauth/${spec.hubSlug}/connect failed: ${describeNetworkError(error)}; expected meta_callback=${hubCallback}`,
        });
      }
      continue;
    }

    // Direct self-hosted mode (ADR-0027): no OAuth Hub dependency required.
    results.push({
      id,
      status: 'PASS',
      detail: `mode=direct; meta_callback=${appCallback}; app_callback=${appCallback}`,
    });
  }

  return results;
}

/**
 * Validates AUTH_POST_LOGOUT_URL HTTPS safety (no credentials, CRLF/control chars, fragment, or non-https)
 * and verifies HTTP 200, 301, or 302 with redirect: 'manual' and bounded timeout.
 * @param {{
 *   postLogoutUrl?: string | undefined,
 *   fetchImpl?: typeof fetch | undefined,
 *   timeoutMs?: number | undefined,
 *   allowLoopbackHttp?: boolean | undefined,
 * }} params
 * @returns {Promise<CheckResult>}
 */
export async function checkPostLogoutUrl(params) {
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const raw = params.postLogoutUrl ?? '';
  if (raw.trim() === '') {
    return { id: 'auth_post_logout_url', status: 'WARN', detail: 'AUTH_POST_LOGOUT_URL not set (skipped)' };
  }
  if (raw.length > 2048 || hasControlChars(raw)) {
    return {
      id: 'auth_post_logout_url',
      status: 'FAIL',
      detail: 'AUTH_POST_LOGOUT_URL contains control characters (CR/LF) or exceeds 2048 chars',
    };
  }
  const cleaned = raw.trim();
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { id: 'auth_post_logout_url', status: 'FAIL', detail: 'AUTH_POST_LOGOUT_URL is not a valid URL' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { id: 'auth_post_logout_url', status: 'FAIL', detail: 'AUTH_POST_LOGOUT_URL must not contain credentials' };
  }
  if (parsed.hash !== '' || cleaned.includes('#')) {
    return { id: 'auth_post_logout_url', status: 'FAIL', detail: 'AUTH_POST_LOGOUT_URL must not contain a fragment' };
  }
  const isHttps = parsed.protocol === 'https:';
  const isAllowedLoopback = params.allowLoopbackHttp === true && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isAllowedLoopback) {
    return { id: 'auth_post_logout_url', status: 'FAIL', detail: 'AUTH_POST_LOGOUT_URL must use https' };
  }

  try {
    const res = await fetchImpl(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 200 || res.status === 301 || res.status === 302) {
      return { id: 'auth_post_logout_url', status: 'PASS', detail: `HTTP ${res.status} (redirect: manual)` };
    }
    return { id: 'auth_post_logout_url', status: 'FAIL', detail: `HTTP ${res.status} (expected 200, 301, or 302)` };
  } catch (error) {
    return { id: 'auth_post_logout_url', status: 'FAIL', detail: describeNetworkError(error) };
  }
}

/**
 * Formats check results as a structured PASS/WARN/FAIL table with secret redaction.
 * @param {readonly CheckResult[]} results
 * @param {readonly string[]} [knownSecrets]
 * @returns {string}
 */
export function formatSummaryTable(results, knownSecrets = []) {
  const safeResults = results.map((r) => ({
    id: r.id,
    status: r.status,
    detail: redactSecrets(r.detail, knownSecrets),
  }));
  const checkWidth = Math.max('CHECK'.length, ...safeResults.map((r) => r.id.length));
  const detailWidth = Math.max('DETAIL'.length, ...safeResults.map((r) => r.detail.length));

  const lines = [
    `${'STATUS'.padEnd(6)} | ${'CHECK'.padEnd(checkWidth)} | DETAIL`,
    `${'-'.repeat(6)}-+-${'-'.repeat(checkWidth)}-+-${'-'.repeat(Math.min(detailWidth, 72))}`,
  ];
  let passed = 0;
  let warned = 0;
  let failed = 0;
  for (const r of safeResults) {
    if (r.status === 'PASS') passed += 1;
    else if (r.status === 'WARN') warned += 1;
    else failed += 1;
    lines.push(`${r.status.padEnd(6)} | ${r.id.padEnd(checkWidth)} | ${r.detail}`);
  }
  lines.push(`Summary: ${passed} passed, ${warned} warned, ${failed} failed`);
  return lines.join('\n');
}

/**
 * Runs the full read-only live preflight suite.
 * @param {{
 *   env: Readonly<Record<string, string | undefined>>,
 *   sampleGrantId?: string | undefined,
 *   publicUrl?: string | undefined,
 *   appUrl?: string | undefined,
 *   webUrl?: string | undefined,
 *   allowDirectOAuth?: string | undefined,
 *   timeoutMs?: number | undefined,
 *   fetchImpl?: typeof fetch | undefined,
 *   nowMs?: (() => number) | undefined,
 *   randomUUID?: (() => string) | undefined,
 *   readFileSync?: ((path: string, encoding: 'utf8') => string) | undefined,
 *   allowLoopbackPostLogout?: boolean | undefined,
 * }} options
 * @returns {Promise<{ ok: boolean, results: CheckResult[], output: string }>}
 */
export async function runPreflight(options) {
  const { env } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const readFile = options.readFileSync ?? defaultReadFileSync;

  const extraSecrets = [];
  const keyFile = trimmed(env.AGENT_GATEWAY_PRIVATE_KEY_FILE);
  if (keyFile !== '') {
    try {
      extraSecrets.push(readFile(keyFile, 'utf8'));
    } catch {
      // Handled by checkAgentGateway
    }
  }
  const knownSecrets = collectKnownSecrets(env, extraSecrets);

  const publicUrl = options.publicUrl ?? env.PUBLIC_URL;
  const appUrl = options.appUrl ?? env.APP_URL;
  const webUrl = options.webUrl ?? env.WEB_URL;

  const [readyVersion, frontends, agentGateway, metaAdsOAuth, postLogout] = await Promise.all([
    checkReadyzAndVersion({ publicUrl, fetchImpl, timeoutMs }),
    checkFrontendUrls({ appUrl, webUrl, fetchImpl, timeoutMs }),
    checkAgentGateway({
      env,
      sampleGrantId: options.sampleGrantId,
      fetchImpl,
      timeoutMs,
      nowMs: options.nowMs,
      randomUUID: options.randomUUID,
      readFileSync: readFile,
    }),
    auditMetaAdsOAuthCallbacks({
      env,
      publicUrl,
      appUrl,
      fetchImpl,
      timeoutMs,
    }),
    checkPostLogoutUrl({
      postLogoutUrl: env.AUTH_POST_LOGOUT_URL,
      fetchImpl,
      timeoutMs,
      allowLoopbackHttp: options.allowLoopbackPostLogout,
    }),
  ]);
  const oauthHub = checkOAuthHubConsistency({
    env,
    allowDirectOAuth: options.allowDirectOAuth,
  });

  const results = [...readyVersion, ...frontends, ...agentGateway, ...oauthHub, ...metaAdsOAuth, postLogout].map((r) => ({
    ...r,
    detail: redactSecrets(r.detail, knownSecrets),
  }));
  const ok = results.every((r) => r.status !== 'FAIL');
  const output = formatSummaryTable(results, knownSecrets);
  return { ok, results, output };
}

function usage() {
  return [
    'Usage: node tools/deploy/live-preflight.mjs [options]',
    '',
    'Read-only live preflight verification for Ludy deployments (beta / pilot).',
    'Never writes files and never prints secrets, private keys, assertions, or tokens.',
    '',
    'Options:',
    '  --env-file <path>              Read environment variables from a .env file',
    '  --public-url <url>             Override PUBLIC_URL',
    '  --app-url <url>                Override APP_URL',
    '  --web-url <url>                Override WEB_URL',
    '  --sample-grant-id <id>         Override PREFLIGHT_SAMPLE_GRANT_ID (company-mode grant test)',
    '  --allow-direct-oauth <list>    Override PREFLIGHT_ALLOW_DIRECT_OAUTH (comma-separated or *)',
    '  --timeout-ms <ms>              Per-request timeout in ms (500-60000, default 10000)',
    '  -h, --help                     Show this help message',
  ].join('\n');
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid arguments'}\n`);
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  /** @type {Record<string, string | undefined>} */
  let env = { ...process.env };
  if (args.envFile !== undefined) {
    try {
      const content = defaultReadFileSync(args.envFile, 'utf8');
      env = parseEnvFileContent(content);
    } catch {
      process.stderr.write('Failed to read --env-file\n');
      process.exitCode = 2;
      return;
    }
  }

  const { ok, output } = await runPreflight({
    env,
    sampleGrantId: args.sampleGrantId,
    publicUrl: args.publicUrl,
    appUrl: args.appUrl,
    webUrl: args.webUrl,
    allowDirectOAuth: args.allowDirectOAuth,
    timeoutMs: args.timeoutMs,
  });
  process.stdout.write(`${output}\n`);
  process.exitCode = ok ? 0 : 1;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await main();
}
