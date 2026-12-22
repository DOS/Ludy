// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral RFC 7523 ES256 HTTP client for managing external agent connectors via AGENT_GATEWAY_URL (#11756).
// Off by default when AGENT_GATEWAY_URL is unset; zero hardcoded external URLs or secrets.
import { createPrivateKey, randomUUID, type KeyObject } from 'node:crypto';
import {
  buildClientAssertionJwt,
  type ExternalAgentHttpConfig,
  type ExternalAgentHttpDeps,
} from './external-agent-http.ts';
import {
  EXTERNAL_CONNECTOR_STATUSES,
  ExternalAgentHttpError,
  ExternalAgentValidationError,
  type DisconnectExternalConnectorInput,
  type DisconnectExternalConnectorResult,
  type ExternalAgentConnectorsPort,
  type ExternalConnectorStatus,
  type ExternalConnectorView,
  type ListExternalConnectorsInput,
  type StartExternalConnectorOAuthInput,
  type StartExternalConnectorOAuthResult,
} from './external-agent-port.ts';
import { stripStealthControls } from './injection-guards.ts';

const CONNECTORS_SCOPE = 'connectors:manage';
const JWT_CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const TOKEN_REFRESH_SKEW_MS = 30_000;
const MAX_TOKEN_TTL_SECONDS = 86_400;
const MAX_HTTP_ERROR_BODY_BYTES = 65_536;
const MAX_CONNECTORS_RESPONSE_BYTES = 524_288;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_CONNECTORS_LIST = 200;
const MAX_CONNECTORS_INPUT_ITEMS = 500;
const VALID_CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const P256_CURVES = new Set(['prime256v1', 'secp256r1', 'P-256']);
const VALID_STATUSES = new Set<string>(EXTERNAL_CONNECTOR_STATUSES);

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new ExternalAgentValidationError(`${field} must not be empty`, field);
  }
  return trimmed;
}

function encodePathSegment(value: string, field: string): string {
  const clean = requireNonEmptyString(value, field);
  if (
    clean.includes('/') ||
    clean.includes('\\') ||
    clean.includes('?') ||
    clean.includes('#') ||
    clean === '.' ||
    clean === '..' ||
    hasAsciiControlChars(clean)
  ) {
    throw new ExternalAgentValidationError(`${field} contains invalid path characters`, field);
  }
  return encodeURIComponent(clean);
}

function normalizeGatewayUrl(rawUrl: string): { url: string; isLocal: boolean } {
  const trimmed = rawUrl.trim();
  if (trimmed === '') {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_URL must not be empty', 'gatewayUrl');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_URL must be a valid URL', 'gatewayUrl');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_URL must not include credentials', 'gatewayUrl');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_URL must not include a query string or fragment', 'gatewayUrl');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLocalHttp) {
    throw new ExternalAgentValidationError(
      'AGENT_GATEWAY_URL must use https (or http only for localhost/127.0.0.1/[::1])',
      'gatewayUrl',
    );
  }
  return { url: trimTrailingSlashes(parsed.toString()), isLocal: isLocalHttp };
}

function parseEcPrivateKey(pem: string): KeyObject {
  const normalized = pem.trim().includes('\\n') && !pem.trim().includes('\n') ? pem.trim().replaceAll('\\n', '\n') : pem.trim();
  if (normalized === '') {
    throw new ExternalAgentValidationError('External agent private key PEM must not be empty', 'privateKeyPem');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(normalized);
  } catch {
    throw new ExternalAgentValidationError('External agent private key PEM is invalid', 'privateKeyPem');
  }
  const namedCurve = key.asymmetricKeyDetails?.namedCurve;
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ec' || !namedCurve || !P256_CURVES.has(namedCurve)) {
    throw new ExternalAgentValidationError('External agent EC private key must use the P-256 curve for ES256', 'privateKeyPem');
  }
  return key;
}

function validateOAuthUrl(rawUrl: string, allowLocalHttp: boolean, field: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === '' || trimmed.length > 2048 || hasAsciiControlChars(trimmed)) {
    throw new ExternalAgentValidationError(`${field} must be a valid URL`, field);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ExternalAgentValidationError(`${field} must be a valid URL`, field);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ExternalAgentValidationError(`${field} must not include credentials`, field);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = allowLocalHttp && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLocalHttp) {
    throw new ExternalAgentValidationError(`${field} must use https`, field);
  }
  return parsed.toString();
}

function readOptionalString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return undefined;
}

function parseConnectorItem(raw: unknown): ExternalConnectorView | null {
  if (!isRecord(raw)) return null;
  const idRaw = readOptionalString(raw, 'id', 'connector_id', 'connectorId', 'slug');
  if (!idRaw || !VALID_CONNECTOR_ID_RE.test(idRaw)) return null;
  const id = idRaw;

  const slugRaw = readOptionalString(raw, 'slug');
  const slug = slugRaw && VALID_CONNECTOR_ID_RE.test(slugRaw) ? slugRaw : id;
  const name = stripStealthControls(readOptionalString(raw, 'name', 'display_name', 'displayName') ?? slug).slice(0, 120);
  const category = stripStealthControls(readOptionalString(raw, 'category') ?? 'general').slice(0, 64);
  const descriptionRaw = readOptionalString(raw, 'description');
  const description = descriptionRaw ? stripStealthControls(descriptionRaw).slice(0, 300) : undefined;
  const statusRaw = readOptionalString(raw, 'status') ?? 'disconnected';
  const status: ExternalConnectorStatus = VALID_STATUSES.has(statusRaw) ? (statusRaw as ExternalConnectorStatus) : 'disconnected';
  const accountLabelRaw = readOptionalString(raw, 'account_label', 'accountLabel', 'account');
  const accountLabel = accountLabelRaw ? stripStealthControls(accountLabelRaw).slice(0, 160) : null;
  const connectedAtRaw = readOptionalString(raw, 'connected_at', 'connectedAt');
  const connectedAt = connectedAtRaw ? stripStealthControls(connectedAtRaw).slice(0, 64) : null;
  const scopes = Array.isArray(raw.scopes)
    ? raw.scopes
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .slice(0, 32)
        .map((item) => stripStealthControls(item.trim()).slice(0, 128))
    : undefined;

  return {
    id,
    slug,
    name,
    category,
    ...(description !== undefined ? { description } : {}),
    status,
    accountLabel,
    connectedAt,
    ...(scopes !== undefined ? { scopes } : {}),
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return total === 0 ? '' : Buffer.concat(chunks, total).toString('utf8');
}

async function readHttpError(response: Response): Promise<ExternalAgentHttpError> {
  let errorCode: string | null = null;
  let message = `External agent connectors gateway returned HTTP ${response.status}`;
  try {
    const text = await readBoundedText(response, MAX_HTTP_ERROR_BODY_BYTES);
    if (text !== '') {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const nested = isRecord(parsed.error) ? parsed.error : parsed;
        const rawCode = readOptionalString(nested, 'code', 'error_code', 'error');
        if (rawCode) errorCode = stripStealthControls(rawCode).slice(0, 128) || null;
        const rawMsg = readOptionalString(nested, 'message', 'error_description');
        if (rawMsg) {
          const clean = stripStealthControls(rawMsg).slice(0, 500);
          if (clean !== '') message = clean;
        }
      }
    }
  } catch {
    // Non-JSON or truncated error body: keep status-based message.
  }
  return new ExternalAgentHttpError(response.status, message, { errorCode });
}

async function readJsonObject(
  response: Response,
  label: string,
  callerSignal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readBoundedText(response, MAX_CONNECTORS_RESPONSE_BYTES + 1);
  } catch (error) {
    if (callerSignal?.aborted) throw error;
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new ExternalAgentHttpError(
      isTimeout ? 504 : 503,
      isTimeout ? `${label} body read timed out` : `${label} connection reset while reading body`,
      { retryable: true },
    );
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_CONNECTORS_RESPONSE_BYTES) {
    throw new ExternalAgentHttpError(502, `${label} response exceeded ${MAX_CONNECTORS_RESPONSE_BYTES} byte limit`, {
      retryable: false,
    });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new ExternalAgentHttpError(response.status, `${label} returned malformed JSON`, { retryable: false });
  }
  if (!isRecord(payload)) {
    throw new ExternalAgentHttpError(response.status, `${label} returned non-object JSON`, { retryable: false });
  }
  return payload;
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export function createExternalAgentConnectorsHttpClient(
  config: ExternalAgentHttpConfig,
  deps: ExternalAgentHttpDeps = {},
): ExternalAgentConnectorsPort & { close(): void } {
  const normalized = normalizeGatewayUrl(config.gatewayUrl);
  const gatewayUrl = normalized.url;
  const allowLocalHttp = normalized.isLocal;
  const clientId = requireNonEmptyString(config.clientId, 'clientId');
  const keyId = requireNonEmptyString(config.keyId, 'keyId');
  const privateKey = parseEcPrivateKey(config.privateKeyPem);
  const requestTimeoutMs =
    config.requestTimeoutMs !== undefined && Number.isSafeInteger(config.requestTimeoutMs) && config.requestTimeoutMs > 0
      ? config.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const nextUuid = deps.randomUUID ?? randomUUID;
  const tokenEndpointUrl = `${gatewayUrl}/v1/apps/oauth/token`;

  let cached: CachedToken | null = null;
  let inFlight: Promise<string> | null = null;
  let closed = false;

  async function safeFetch(url: string, init: RequestInit, callerSignal?: AbortSignal): Promise<Response> {
    try {
      return await fetchImpl(url, init);
    } catch (error) {
      if (callerSignal?.aborted) throw error;
      if (error instanceof ExternalAgentHttpError || error instanceof ExternalAgentValidationError) throw error;
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new ExternalAgentHttpError(
        isTimeout ? 504 : 503,
        isTimeout ? 'External agent connectors gateway request timed out' : 'External agent connectors gateway is unreachable',
        { retryable: true },
      );
    }
  }

  async function exchangeToken(): Promise<CachedToken> {
    const requestedAtMs = now();
    const assertion = buildClientAssertionJwt({
      clientId,
      keyId,
      audience: tokenEndpointUrl,
      privateKey,
      nowMs: requestedAtMs,
      jti: nextUuid(),
    });
    const form = new URLSearchParams();
    form.set('grant_type', 'client_credentials');
    form.set('client_assertion_type', JWT_CLIENT_ASSERTION_TYPE);
    form.set('client_assertion', assertion);
    form.set('client_id', clientId);
    form.set('scope', CONNECTORS_SCOPE);
    const response = await safeFetch(tokenEndpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) {
      throw await readHttpError(response);
    }
    const payload = await readJsonObject(response, 'Token endpoint');
    const accessToken = readOptionalString(payload, 'access_token');
    if (!accessToken) {
      throw new ExternalAgentHttpError(response.status, 'Token endpoint response missing access_token', { retryable: false });
    }
    const expiresInRaw = payload.expires_in;
    const rawExpiresInSec = typeof expiresInRaw === 'number' && Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 300;
    return {
      accessToken,
      expiresAtMs: requestedAtMs + Math.min(rawExpiresInSec, MAX_TOKEN_TTL_SECONDS) * 1000,
    };
  }

  async function getAccessToken(signal?: AbortSignal): Promise<string> {
    if (closed) throw new ExternalAgentValidationError('External agent connectors HTTP client has been closed', 'client');
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (cached && now() < cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS) return cached.accessToken;
    cached = null;
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const fresh = await exchangeToken();
          if (!closed) cached = fresh;
          return fresh.accessToken;
        } finally {
          inFlight = null;
        }
      })();
    }
    return inFlight;
  }

  async function requestJson(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    allowStatus?: number,
    allowEmptySuccess = false,
  ): Promise<Record<string, unknown> | null> {
    const token = await getAccessToken(signal);
    const response = await safeFetch(
      `${gatewayUrl}${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: combineSignals(requestTimeoutMs, signal),
      },
      signal,
    );
    if (allowStatus !== undefined && response.status === allowStatus) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) {
      if (response.status === 401) cached = null;
      throw await readHttpError(response);
    }
    if (allowEmptySuccess && (response.status === 204 || response.status === 205)) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return readJsonObject(response, 'Connectors endpoint', signal);
  }

  return {
    async listConnectors(input: ListExternalConnectorsInput): Promise<ExternalConnectorView[]> {
      const orgSegment = encodePathSegment(input.orgId, 'orgId');
      const raw = await requestJson('GET', `/v1/apps/orgs/${orgSegment}/connectors`, undefined, input.signal);
      const listRaw = Array.isArray(raw?.connectors)
        ? raw.connectors
        : Array.isArray(raw?.data)
          ? raw.data
          : [];
      const items: ExternalConnectorView[] = [];
      const scanLimit = Math.min(listRaw.length, MAX_CONNECTORS_INPUT_ITEMS);
      for (let i = 0; i < scanLimit; i += 1) {
        if (items.length >= MAX_CONNECTORS_LIST) break;
        const parsed = parseConnectorItem(listRaw[i]);
        if (parsed) items.push(parsed);
      }
      return items;
    },

    async startConnect(input: StartExternalConnectorOAuthInput): Promise<StartExternalConnectorOAuthResult> {
      const orgSegment = encodePathSegment(input.orgId, 'orgId');
      const connectorSegment = encodePathSegment(input.connectorId, 'connectorId');
      const redirectUri = validateOAuthUrl(input.redirectUri, allowLocalHttp, 'redirectUri');
      const raw = await requestJson(
        'POST',
        `/v1/apps/orgs/${orgSegment}/connectors/${connectorSegment}/oauth/start`,
        { redirect_uri: redirectUri },
        input.signal,
      );
      const authUrlRaw = readOptionalString(raw ?? {}, 'authorization_url', 'authorizationUrl', 'url');
      if (!authUrlRaw) {
        throw new ExternalAgentHttpError(502, 'Connectors endpoint response missing authorization_url', { retryable: false });
      }
      const authorizationUrl = validateOAuthUrl(authUrlRaw, allowLocalHttp, 'authorizationUrl');
      const stateRaw = readOptionalString(raw ?? {}, 'state');
      return {
        authorizationUrl,
        ...(stateRaw ? { state: stripStealthControls(stateRaw).slice(0, 256) } : {}),
      };
    },

    async disconnect(input: DisconnectExternalConnectorInput): Promise<DisconnectExternalConnectorResult> {
      const orgSegment = encodePathSegment(input.orgId, 'orgId');
      const connectorSegment = encodePathSegment(input.connectorId, 'connectorId');
      await requestJson('DELETE', `/v1/apps/orgs/${orgSegment}/connectors/${connectorSegment}`, undefined, input.signal, 404, true);
      return { connectorId: input.connectorId.trim(), disconnected: true };
    },

    close(): void {
      closed = true;
      cached = null;
      inFlight = null;
    },
  };
}
