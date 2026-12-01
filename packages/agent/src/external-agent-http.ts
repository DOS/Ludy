// SPDX-License-Identifier: AGPL-3.0-only
// Env-configured RFC 7523 ES256 HTTP+SSE client implementing the external agent chat contract (#5681, #5673).
// Off by default when AGENT_GATEWAY_URL is unset; zero hardcoded external URLs or secrets.
import { createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import { readFileSync as defaultReadFileSync } from 'node:fs';
import {
  EXTERNAL_AGENT_IDEMPOTENCY_KEY_RE,
  EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES,
  EXTERNAL_AGENT_SSE_MAX_BYTES,
  ExternalAgentHttpError,
  ExternalAgentStreamError,
  ExternalAgentValidationError,
  type CreateExternalAgentSessionInput,
  type ExternalAgentChatPort,
  type ExternalAgentEventPage,
  type ExternalAgentInterruptResult,
  type ExternalAgentScope,
  type ExternalAgentSession,
  type ExternalAgentStreamEvent,
  type ExternalAgentUsage,
  type InterruptExternalAgentRunInput,
  type ListExternalAgentEventsInput,
  type SendExternalAgentMessageInput,
} from './external-agent-port.ts';
import { stripStealthControls } from './injection-guards.ts';
import { metered } from './meter.ts';

const TOKEN_REFRESH_SKEW_MS = 30_000;
const ASSERTION_LIFETIME_SECONDS = 300;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_TIMEOUT_MS = 120_000;
const ES256_RAW_SIGNATURE_BYTES = 64;
const JWT_CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const VALID_ROLES = new Set(['assistant', 'user', 'system']);

export interface ExternalAgentHttpConfig {
  gatewayUrl: string;
  clientId: string;
  keyId: string;
  privateKeyPem: string;
  requestTimeoutMs?: number | undefined;
  streamTimeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
}

export interface ExternalAgentHttpDeps {
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  randomUUID?: (() => string) | undefined;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function normalizeGatewayUrl(rawUrl: string): string {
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
    throw new ExternalAgentValidationError('AGENT_GATEWAY_URL must use https (or http only for localhost/127.0.0.1/[::1])', 'gatewayUrl');
  }
  return trimTrailingSlashes(parsed.toString());
}

function normalizePem(rawPem: string): string {
  const trimmed = rawPem.trim();
  if (trimmed.includes('\\n') && !trimmed.includes('\n')) {
    return trimmed.replaceAll('\\n', '\n');
  }
  return trimmed;
}

function parseEcPrivateKey(pem: string): KeyObject {
  const normalized = normalizePem(pem);
  if (normalized === '') {
    throw new ExternalAgentValidationError('External agent private key PEM must not be empty', 'privateKeyPem');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(normalized);
  } catch {
    throw new ExternalAgentValidationError('External agent private key PEM is invalid', 'privateKeyPem');
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ec') {
    throw new ExternalAgentValidationError('External agent private key must be an EC private key for ES256', 'privateKeyPem');
  }
  return key;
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
  if (clean.includes('/') || clean.includes('\\') || clean === '.' || clean === '..') {
    throw new ExternalAgentValidationError(`${field} contains invalid path characters`, field);
  }
  return encodeURIComponent(clean);
}

function validateScope(scope: ExternalAgentScope): { grantId: string; memberId?: string; subOrgId?: string } {
  const grantId = requireNonEmptyString(scope.grantId, 'scope.grantId');
  const memberId = scope.memberId !== undefined ? requireNonEmptyString(scope.memberId, 'scope.memberId') : undefined;
  const subOrgId = scope.subOrgId !== undefined ? requireNonEmptyString(scope.subOrgId, 'scope.subOrgId') : undefined;
  return {
    grantId,
    ...(memberId !== undefined ? { memberId } : {}),
    ...(subOrgId !== undefined ? { subOrgId } : {}),
  };
}

export function parseExternalAgentEnv(
  env: Readonly<Record<string, string | undefined>>,
  readFileSync: (path: string, encoding: 'utf8') => string = defaultReadFileSync,
): ExternalAgentHttpConfig | null {
  const urlRaw = env.AGENT_GATEWAY_URL?.trim() ?? '';
  const clientIdRaw = env.AGENT_GATEWAY_CLIENT_ID?.trim() ?? '';
  const keyIdRaw = env.AGENT_GATEWAY_KEY_ID?.trim() ?? '';
  const pemRaw = env.AGENT_GATEWAY_PRIVATE_KEY_PEM?.trim() ?? '';
  const keyFileRaw = env.AGENT_GATEWAY_PRIVATE_KEY_FILE?.trim() ?? '';

  const hasAny = urlRaw !== '' || clientIdRaw !== '' || keyIdRaw !== '' || pemRaw !== '' || keyFileRaw !== '';
  if (!hasAny) return null;

  if (urlRaw === '') {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_URL is required when other AGENT_GATEWAY_* variables are set', 'AGENT_GATEWAY_URL');
  }
  if (clientIdRaw === '') {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_CLIENT_ID is required when AGENT_GATEWAY_URL is set', 'AGENT_GATEWAY_CLIENT_ID');
  }
  if (keyIdRaw === '') {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_KEY_ID is required when AGENT_GATEWAY_URL is set', 'AGENT_GATEWAY_KEY_ID');
  }
  if (pemRaw !== '' && keyFileRaw !== '') {
    throw new ExternalAgentValidationError(
      'Set either AGENT_GATEWAY_PRIVATE_KEY_PEM or AGENT_GATEWAY_PRIVATE_KEY_FILE, not both',
      'AGENT_GATEWAY_PRIVATE_KEY_PEM',
    );
  }
  if (pemRaw === '' && keyFileRaw === '') {
    throw new ExternalAgentValidationError(
      'AGENT_GATEWAY_PRIVATE_KEY_PEM or AGENT_GATEWAY_PRIVATE_KEY_FILE is required when AGENT_GATEWAY_URL is set',
      'AGENT_GATEWAY_PRIVATE_KEY_PEM',
    );
  }

  let loadedPem = pemRaw;
  if (keyFileRaw !== '') {
    try {
      loadedPem = readFileSync(keyFileRaw, 'utf8');
    } catch {
      throw new ExternalAgentValidationError('Failed to read AGENT_GATEWAY_PRIVATE_KEY_FILE', 'AGENT_GATEWAY_PRIVATE_KEY_FILE');
    }
  }

  const gatewayUrl = normalizeGatewayUrl(urlRaw);
  const privateKeyPem = normalizePem(loadedPem);
  parseEcPrivateKey(privateKeyPem);

  return {
    gatewayUrl,
    clientId: clientIdRaw,
    keyId: keyIdRaw,
    privateKeyPem,
  };
}

export function buildClientAssertionJwt(params: {
  clientId: string;
  keyId: string;
  audience: string;
  privateKey: KeyObject;
  nowMs?: number | undefined;
  jti?: string | undefined;
}): string {
  const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: params.keyId }), 'utf8').toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: params.clientId,
      sub: params.clientId,
      aud: params.audience,
      iat: nowSeconds,
      exp: nowSeconds + ASSERTION_LIFETIME_SECONDS,
      jti: params.jti ?? randomUUID(),
    }),
    'utf8',
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: params.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  if (signature.length !== ES256_RAW_SIGNATURE_BYTES) {
    throw new ExternalAgentValidationError('ES256 signature must be 64 bytes (P-256 IEEE P1363)', 'privateKeyPem');
  }
  return `${signingInput}.${signature.toString('base64url')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val !== '') return val;
  }
  return undefined;
}

function readRequiredString(record: Record<string, unknown>, keys: readonly string[], label: string): string {
  const found = readOptionalString(record, ...keys);
  if (found === undefined) {
    throw new ExternalAgentStreamError('INVALID_PAYLOAD', `External agent payload missing string field ${label}`);
  }
  return found;
}

function readUsage(value: unknown): ExternalAgentUsage | undefined {
  if (!isRecord(value)) return undefined;
  const inputRaw = value.input_tokens ?? value.inputTokens;
  const outputRaw = value.output_tokens ?? value.outputTokens;
  const inputTokens = typeof inputRaw === 'number' && Number.isFinite(inputRaw) && inputRaw >= 0 ? inputRaw : undefined;
  const outputTokens = typeof outputRaw === 'number' && Number.isFinite(outputRaw) && outputRaw >= 0 ? outputRaw : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

export function parseExternalAgentStreamEvent(
  raw: unknown,
  fallbackEventName?: string,
  fallbackEventId?: string,
): ExternalAgentStreamEvent {
  if (!isRecord(raw)) {
    throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'External agent event data must be a JSON object');
  }
  const bodyType = readOptionalString(raw, 'type', 'event');
  if (bodyType !== undefined && fallbackEventName !== undefined && fallbackEventName !== '' && bodyType !== fallbackEventName) {
    throw new ExternalAgentStreamError('INVALID_EVENT', `SSE event type mismatch: ${fallbackEventName} vs ${bodyType}`);
  }
  const eventType = bodyType ?? fallbackEventName;
  if (eventType === undefined || eventType === '') {
    throw new ExternalAgentStreamError('INVALID_EVENT', 'External agent event missing event type');
  }
  const sessionId = readRequiredString(raw, ['session_id', 'sessionId'], 'session_id');
  const runId = readOptionalString(raw, 'run_id', 'runId');
  const eventId = readOptionalString(raw, 'event_id', 'eventId') ?? fallbackEventId;

  switch (eventType) {
    case 'session.status_running':
      return {
        type: 'session.status_running',
        sessionId,
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      };
    case 'agent.message_delta': {
      const deltaRaw = typeof raw.delta === 'string' ? raw.delta : typeof raw.text === 'string' ? raw.text : undefined;
      if (deltaRaw === undefined) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'agent.message_delta missing delta text');
      }
      const messageId = readOptionalString(raw, 'message_id', 'messageId');
      return {
        type: 'agent.message_delta',
        sessionId,
        delta: stripStealthControls(deltaRaw),
        ...(messageId !== undefined ? { messageId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      };
    }
    case 'agent.message_snapshot': {
      const textRaw = typeof raw.text === 'string' ? raw.text : undefined;
      if (textRaw === undefined) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'agent.message_snapshot missing text');
      }
      const messageId = readOptionalString(raw, 'message_id', 'messageId');
      return {
        type: 'agent.message_snapshot',
        sessionId,
        text: stripStealthControls(textRaw),
        ...(messageId !== undefined ? { messageId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      };
    }
    case 'agent.message': {
      const messageId = readRequiredString(raw, ['message_id', 'messageId', 'id'], 'message_id');
      const roleRaw = readOptionalString(raw, 'role') ?? 'assistant';
      if (!VALID_ROLES.has(roleRaw)) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', `agent.message has invalid role: ${roleRaw}`);
      }
      const role = roleRaw as 'assistant' | 'user' | 'system';
      const textRaw = typeof raw.text === 'string' ? raw.text : typeof raw.content === 'string' ? raw.content : undefined;
      if (textRaw === undefined) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'agent.message missing text');
      }
      const createdAt = readOptionalString(raw, 'created_at', 'createdAt');
      const usage = readUsage(raw.usage);
      return {
        type: 'agent.message',
        sessionId,
        messageId,
        role,
        text: stripStealthControls(textRaw),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    case 'session.status_idle': {
      const usage = readUsage(raw.usage);
      return {
        type: 'session.status_idle',
        sessionId,
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    case 'session.error': {
      const code = readOptionalString(raw, 'code', 'error_code') ?? 'EXTERNAL_AGENT_ERROR';
      const message = stripStealthControls(readOptionalString(raw, 'message', 'error') ?? 'External agent session failed');
      const retryable = typeof raw.retryable === 'boolean' ? raw.retryable : undefined;
      return {
        type: 'session.error',
        sessionId,
        code,
        message,
        ...(retryable !== undefined ? { retryable } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      };
    }
    default:
      throw new ExternalAgentStreamError('UNKNOWN_EVENT', `Unsupported external agent event type: ${eventType}`);
  }
}

const parseStreamEventObject = parseExternalAgentStreamEvent;

function parseRetryAfterMs(headers: Headers): number | null {
  const retryAfterMsRaw = headers.get('retry-after-ms');
  if (retryAfterMsRaw !== null) {
    const ms = Number.parseFloat(retryAfterMsRaw);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  const retryAfterRaw = headers.get('retry-after');
  if (retryAfterRaw !== null) {
    const sec = Number.parseFloat(retryAfterRaw);
    if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
  }
  return null;
}

async function readHttpError(response: Response): Promise<ExternalAgentHttpError> {
  const retryAfterMs = parseRetryAfterMs(response.headers);
  let errorCode: string | null = null;
  let message = `External agent gateway returned HTTP ${response.status}`;
  try {
    const text = await response.text();
    if (text !== '') {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const nested = isRecord(parsed.error) ? parsed.error : parsed;
        errorCode = readOptionalString(nested, 'code', 'error_code', 'error') ?? null;
        const msg = readOptionalString(nested, 'message', 'error_description');
        if (msg !== undefined) message = msg.slice(0, 500);
      }
    }
  } catch {
    // Non-JSON or unreadable error body: keep status-based message without leaking raw payload.
  }
  return new ExternalAgentHttpError(response.status, message, { errorCode, retryAfterMs });
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

// Standalone helper so packages/agent/test/meter-coverage.test.ts verifies every message call passes through metered().
async function streamExternalAgentTurn(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  maxOutputBytes: number,
  onEvent: (event: ExternalAgentStreamEvent) => void,
): Promise<{ usage: { inputTokens: number; outputTokens: number } }> {
  const response = await fetchImpl(url, init);
  if (!response.ok) {
    throw await readHttpError(response);
  }
  if (!response.body) {
    throw new ExternalAgentStreamError('EMPTY_BODY', 'External agent stream response did not include a body');
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for await (const event of parseSseStream(response.body, maxOutputBytes)) {
    if ((event.type === 'agent.message' || event.type === 'session.status_idle') && event.usage) {
      if (event.usage.inputTokens !== undefined) inputTokens = event.usage.inputTokens;
      if (event.usage.outputTokens !== undefined) outputTokens = event.usage.outputTokens;
    }
    onEvent(event);
  }
  return { usage: { inputTokens, outputTokens } };
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  maxOutputBytes: number,
): AsyncIterable<ExternalAgentStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let totalBytes = 0;
  let eventName = '';
  let eventId = '';
  let dataLines: string[] = [];

  const flushFrame = (): ExternalAgentStreamEvent | null => {
    const currentEvent = eventName;
    const currentId = eventId;
    const lines = dataLines;
    eventName = '';
    eventId = '';
    dataLines = [];
    if (lines.length === 0) return null;
    const rawData = lines.join('\n').trim();
    if (rawData === '' || rawData === '[DONE]') return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      throw new ExternalAgentStreamError('INVALID_JSON', 'External agent SSE frame contained invalid JSON');
    }
    return parseStreamEventObject(parsed, currentEvent || undefined, currentId || undefined);
  };

  const processLine = (rawLine: string): ExternalAgentStreamEvent | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return flushFrame();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id' && !value.includes('\0')) eventId = value;
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxOutputBytes) {
        await reader.cancel();
        throw new ExternalAgentStreamError('OUTPUT_LIMIT_EXCEEDED', `External agent SSE stream exceeded ${maxOutputBytes} byte cap`);
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const event = processLine(line);
        if (event !== null) yield event;
        newlineIdx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer !== '') {
      const tailLines = buffer.split('\n');
      for (const line of tailLines) {
        const event = processLine(line);
        if (event !== null) yield event;
      }
    }
    const trailing = flushFrame();
    if (trailing !== null) yield trailing;
  } finally {
    reader.releaseLock();
  }
}

export function createExternalAgentHttpClient(config: ExternalAgentHttpConfig, deps: ExternalAgentHttpDeps = {}): ExternalAgentChatPort {
  const gatewayUrl = normalizeGatewayUrl(config.gatewayUrl);
  const clientId = requireNonEmptyString(config.clientId, 'clientId');
  const keyId = requireNonEmptyString(config.keyId, 'keyId');
  const privateKey = parseEcPrivateKey(config.privateKeyPem);
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const streamTimeoutMs = config.streamTimeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
  const maxOutputBytes = config.maxOutputBytes ?? EXTERNAL_AGENT_SSE_MAX_BYTES;
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const nextUuid = deps.randomUUID ?? randomUUID;
  const tokenEndpointUrl = `${gatewayUrl}/v1/apps/oauth/token`;

  const tokenCache = new Map<string, CachedToken>();
  const inFlightTokens = new Map<string, Promise<string>>();

  async function exchangeToken(scope: { grantId: string; memberId?: string; subOrgId?: string }, signal?: AbortSignal): Promise<CachedToken> {
    const assertion = buildClientAssertionJwt({
      clientId,
      keyId,
      audience: tokenEndpointUrl,
      privateKey,
      nowMs: now(),
      jti: nextUuid(),
    });
    const form = new URLSearchParams();
    form.set('grant_type', 'client_credentials');
    form.set('client_assertion_type', JWT_CLIENT_ASSERTION_TYPE);
    form.set('client_assertion', assertion);
    form.set('grant_id', scope.grantId);
    form.set('client_id', clientId);
    if (scope.memberId !== undefined) form.set('member', scope.memberId);
    if (scope.subOrgId !== undefined) form.set('sub_org', scope.subOrgId);

    const response = await fetchImpl(tokenEndpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      signal: combineSignals(requestTimeoutMs, signal),
    });
    if (!response.ok) {
      throw await readHttpError(response);
    }
    const payload: unknown = await response.json();
    if (!isRecord(payload)) {
      throw new ExternalAgentHttpError(response.status, 'Token endpoint returned non-object JSON', { retryable: false });
    }
    const accessToken = readOptionalString(payload, 'access_token');
    if (accessToken === undefined) {
      throw new ExternalAgentHttpError(response.status, 'Token endpoint response missing access_token', { retryable: false });
    }
    const expiresInRaw = payload.expires_in;
    const expiresInSec = typeof expiresInRaw === 'number' && Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 300;
    return {
      accessToken,
      expiresAtMs: now() + expiresInSec * 1000,
    };
  }

  async function getAccessToken(scope: { grantId: string; memberId?: string; subOrgId?: string }, signal?: AbortSignal): Promise<string> {
    const cacheKey = JSON.stringify([scope.grantId, scope.memberId ?? null, scope.subOrgId ?? null]);
    const cached = tokenCache.get(cacheKey);
    if (cached && now() < cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
      return cached.accessToken;
    }
    const pending = inFlightTokens.get(cacheKey);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const fresh = await exchangeToken(scope, signal);
        tokenCache.set(cacheKey, fresh);
        return fresh.accessToken;
      } finally {
        inFlightTokens.delete(cacheKey);
      }
    })();
    inFlightTokens.set(cacheKey, promise);
    return promise;
  }

  function invalidateToken(scope: { grantId: string; memberId?: string; subOrgId?: string }): void {
    const cacheKey = JSON.stringify([scope.grantId, scope.memberId ?? null, scope.subOrgId ?? null]);
    tokenCache.delete(cacheKey);
  }

  async function requestJson(
    method: 'GET' | 'POST',
    path: string,
    scope: { grantId: string; memberId?: string; subOrgId?: string },
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const token = await getAccessToken(scope, signal);
    const response = await fetchImpl(`${gatewayUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combineSignals(requestTimeoutMs, signal),
    });
    if (!response.ok) {
      if (response.status === 401) invalidateToken(scope);
      throw await readHttpError(response);
    }
    const parsed: unknown = await response.json();
    if (!isRecord(parsed)) {
      throw new ExternalAgentHttpError(response.status, 'External agent endpoint returned non-object JSON', { retryable: false });
    }
    return parsed;
  }

  return {
    async createSession(input: CreateExternalAgentSessionInput): Promise<ExternalAgentSession> {
      const agentSegment = encodePathSegment(input.agentId, 'agentId');
      const scope = validateScope(input.scope);
      const body = {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      };
      const raw = await requestJson('POST', `/v1/apps/agents/${agentSegment}/sessions`, scope, body, input.signal);
      const sessionId = readRequiredString(raw, ['session_id', 'sessionId', 'id'], 'session_id');
      const agentId = readOptionalString(raw, 'agent_id', 'agentId') ?? input.agentId;
      const status = readOptionalString(raw, 'status') ?? 'active';
      const createdAt = readOptionalString(raw, 'created_at', 'createdAt');
      return {
        sessionId,
        agentId,
        status,
        ...(createdAt !== undefined ? { createdAt } : {}),
      };
    },

    sendMessage(input: SendExternalAgentMessageInput): AsyncIterable<ExternalAgentStreamEvent> {
      const agentSegment = encodePathSegment(input.agentId, 'agentId');
      const sessionSegment = encodePathSegment(input.sessionId, 'sessionId');
      const scope = validateScope(input.scope);
      if (!EXTERNAL_AGENT_IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
        throw new ExternalAgentValidationError(
          'Idempotency-Key must match ^[A-Za-z0-9._:-]{1,128}$',
          'idempotencyKey',
        );
      }
      const textBytes = Buffer.byteLength(input.text, 'utf8');
      if (textBytes < 1 || textBytes > EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES) {
        throw new ExternalAgentValidationError(
          `Message text must be between 1 and ${EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES} UTF-8 bytes`,
          'text',
        );
      }

      const url = `${gatewayUrl}/v1/apps/agents/${agentSegment}/sessions/${sessionSegment}/messages`;
      return (async function* () {
        const controller = new AbortController();
        const onAbort = () => controller.abort(input.signal?.reason);
        if (input.signal) {
          if (input.signal.aborted) controller.abort(input.signal.reason);
          else input.signal.addEventListener('abort', onAbort, { once: true });
        }

        const queue: ExternalAgentStreamEvent[] = [];
        let settled = false;
        let failure: unknown = null;
        let hasFailure = false;
        let notify: (() => void) | null = null;
        const wake = () => {
          const fn = notify;
          notify = null;
          fn?.();
        };

        const runTurn = async () => {
          const token = await getAccessToken(scope, controller.signal);
          const init: RequestInit = {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              accept: 'text/event-stream',
              'idempotency-key': input.idempotencyKey,
            },
            body: JSON.stringify({ text: input.text }),
            signal: combineSignals(streamTimeoutMs, controller.signal),
          };
          await metered('kernel.coworker_chat', () =>
            streamExternalAgentTurn(url, init, fetchImpl, maxOutputBytes, (event) => {
              queue.push(event);
              wake();
            }),
          );
        };

        const turnPromise = runTurn()
          .catch((error: unknown) => {
            if (error instanceof ExternalAgentHttpError && error.status === 401) {
              invalidateToken(scope);
            }
            failure = error;
            hasFailure = true;
          })
          .finally(() => {
            settled = true;
            wake();
          });

        try {
          while (true) {
            if (queue.length > 0) {
              yield queue.shift() as ExternalAgentStreamEvent;
              continue;
            }
            if (settled) {
              if (hasFailure) throw failure;
              return;
            }
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
        } finally {
          if (!settled) controller.abort();
          if (input.signal) input.signal.removeEventListener('abort', onAbort);
          await turnPromise;
        }
      })();
    },

    async listEvents(input: ListExternalAgentEventsInput): Promise<ExternalAgentEventPage> {
      const agentSegment = encodePathSegment(input.agentId, 'agentId');
      const sessionSegment = encodePathSegment(input.sessionId, 'sessionId');
      const scope = validateScope(input.scope);
      const query = new URLSearchParams();
      if (input.cursor !== undefined && input.cursor !== '') query.set('cursor', input.cursor);
      if (input.limit !== undefined) {
        if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) {
          throw new ExternalAgentValidationError('limit must be an integer between 1 and 200', 'limit');
        }
        query.set('limit', String(input.limit));
      }
      const qs = query.toString();
      const path = `/v1/apps/agents/${agentSegment}/sessions/${sessionSegment}/events${qs === '' ? '' : `?${qs}`}`;
      const raw = await requestJson('GET', path, scope, undefined, input.signal);
      const rawEvents = Array.isArray(raw.events) ? raw.events : [];
      const events = rawEvents.map((item) => parseStreamEventObject(item));
      const nextCursor = readOptionalString(raw, 'next_cursor', 'nextCursor') ?? null;
      return { events, nextCursor };
    },

    async interruptRun(input: InterruptExternalAgentRunInput): Promise<ExternalAgentInterruptResult> {
      const agentSegment = encodePathSegment(input.agentId, 'agentId');
      const sessionSegment = encodePathSegment(input.sessionId, 'sessionId');
      const scope = validateScope(input.scope);
      const body = input.runId !== undefined ? { run_id: input.runId } : {};
      const raw = await requestJson('POST', `/v1/apps/agents/${agentSegment}/sessions/${sessionSegment}/interrupt`, scope, body, input.signal);
      const sessionId = readOptionalString(raw, 'session_id', 'sessionId') ?? input.sessionId;
      const interrupted = typeof raw.interrupted === 'boolean' ? raw.interrupted : true;
      const runId = readOptionalString(raw, 'run_id', 'runId');
      return {
        sessionId,
        interrupted,
        ...(runId !== undefined ? { runId } : {}),
      };
    },

    close(): void {
      tokenCache.clear();
      inFlightTokens.clear();
    },
  };
}
