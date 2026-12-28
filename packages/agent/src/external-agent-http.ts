// SPDX-License-Identifier: AGPL-3.0-only
// Env-configured RFC 7523 ES256 HTTP+SSE client implementing the external agent chat contract (#5681, #5673).
// Off by default when AGENT_GATEWAY_URL is unset; zero hardcoded external URLs or secrets.
import { createHash, createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import { readFileSync as defaultReadFileSync } from 'node:fs';
import {
  EXTERNAL_AGENT_CONNECTORS,
  EXTERNAL_AGENT_ENTITY_TYPES,
  EXTERNAL_AGENT_IDEMPOTENCY_KEY_RE,
  EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES,
  EXTERNAL_AGENT_SSE_MAX_BYTES,
  EXTERNAL_AGENT_TOOL_LABEL_MAX,
  EXTERNAL_AGENT_TOOL_REFS_MAX,
  EXTERNAL_AGENT_TOOL_SUMMARY_MAX,
  EXTERNAL_AGENT_VISION_MAX_IMAGES,
  EXTERNAL_AGENT_VISION_MAX_IMAGE_BYTES,
  EXTERNAL_AGENT_VISION_MIME_TYPES,
  EXTERNAL_AGENT_VISION_RESERVE_TOKENS_PER_IMAGE,
  ExternalAgentHttpError,
  ExternalAgentStreamError,
  ExternalAgentValidationError,
  gatewayRoleForCoworkerKey,
  type AgentProvisioningPort,
  type CreateExternalAgentSessionInput,
  type ExternalAgentChatPort,
  type ExternalAgentEntityRef,
  type ExternalAgentEventPage,
  type ExternalAgentImageAttachment,
  type ExternalAgentInterruptResult,
  type ExternalAgentScope,
  type ExternalAgentSession,
  type ExternalAgentStreamEvent,
  type ExternalAgentUsage,
  type GatewayProvisionRole,
  type InterruptExternalAgentRunInput,
  type ListExternalAgentEventsInput,
  type ProvisionOrgDefaultInput,
  type ProvisionOrgDefaultResult,
  type SendExternalAgentMessageInput,
  type SetEntitlementInput,
  type SetEntitlementResult,
} from './external-agent-port.ts';
import { stripStealthControls } from './injection-guards.ts';
import { metered } from './meter.ts';

const TOKEN_REFRESH_SKEW_MS = 30_000;
const ASSERTION_LIFETIME_SECONDS = 300;
const MAX_TOKEN_TTL_SECONDS = 86_400;
const MAX_TOKEN_CACHE_ENTRIES = 10_000;
const MAX_HTTP_ERROR_BODY_BYTES = 65_536;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_TIMEOUT_MS = 120_000;
const ES256_RAW_SIGNATURE_BYTES = 64;
const JWT_CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const VALID_ROLES = new Set(['assistant', 'user', 'system']);
// How a gateway that does not take image parts refuses the message before running it: the turn is then sent once more as text.
const IMAGE_PART_REFUSALS = new Set([400, 413, 415, 422]);
const P256_CURVES = new Set(['prime256v1', 'secp256r1', 'P-256']);

export interface ExternalAgentHttpConfig {
  gatewayUrl: string;
  clientId: string;
  keyId: string;
  privateKeyPem: string;
  requestTimeoutMs?: number | undefined;
  streamTimeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
  /** Forward images to the gateway (#13114 Phase 2). Off unless the operator turns it on. */
  visionEnabled?: boolean | undefined;
}

export interface ExternalAgentHttpDeps {
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  randomUUID?: (() => string) | undefined;
  maxTokenCacheEntries?: number | undefined;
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

function requirePositiveInt(value: number | undefined, fallback: number, field: string, max?: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ExternalAgentValidationError(`${field} must be a positive integer`, field);
  }
  if (max !== undefined && value > max) {
    throw new ExternalAgentValidationError(`${field} must be at most ${max}`, field);
  }
  return value;
}

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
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

function assertP256EcPrivateKey(key: KeyObject): void {
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ec') {
    throw new ExternalAgentValidationError('External agent private key must be an EC private key for ES256', 'privateKeyPem');
  }
  const namedCurve = key.asymmetricKeyDetails?.namedCurve;
  if (namedCurve === undefined || !P256_CURVES.has(namedCurve)) {
    throw new ExternalAgentValidationError('External agent EC private key must use the P-256 curve for ES256', 'privateKeyPem');
  }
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
  assertP256EcPrivateKey(key);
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
  const visionRaw = env.AGENT_GATEWAY_VISION_ENABLED?.trim() ?? '';
  if (visionRaw !== '' && visionRaw !== 'true' && visionRaw !== 'false') {
    throw new ExternalAgentValidationError('AGENT_GATEWAY_VISION_ENABLED must be true or false', 'AGENT_GATEWAY_VISION_ENABLED');
  }

  const hasAny = urlRaw !== '' || clientIdRaw !== '' || keyIdRaw !== '' || pemRaw !== '' || keyFileRaw !== '' || visionRaw === 'true';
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
    ...(visionRaw === 'true' ? { visionEnabled: true } : {}),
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
  assertP256EcPrivateKey(params.privateKey);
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

function extractMessageText(raw: Record<string, unknown>): string | undefined {
  if (typeof raw.text === 'string') return raw.text;
  if (typeof raw.content === 'string') return raw.content;
  if (Array.isArray(raw.content)) {
    let foundTextPart = false;
    const parts: string[] = [];
    for (const item of raw.content) {
      if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
        foundTextPart = true;
        if (item.text !== '') parts.push(item.text);
      }
    }
    if (foundTextPart) return parts.join('\n\n');
  }
  return undefined;
}

const ENTITY_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DEFAULT_TOOL_LABEL = 'tool';

// One short line for the tool trace. Cut before the regexes run, so a huge field costs nothing.
function toolText(raw: string | undefined, max: number): string | undefined {
  if (raw === undefined) return undefined;
  const text = stripStealthControls(raw.slice(0, max * 8)).replace(/\s+/g, ' ').trim();
  return text === '' ? undefined : [...text].slice(0, max).join('').trim();
}

function readEntityRefs(value: unknown): ExternalAgentEntityRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs: ExternalAgentEntityRef[] = [];
  for (const item of value.slice(0, EXTERNAL_AGENT_TOOL_REFS_MAX * 4)) {
    if (refs.length >= EXTERNAL_AGENT_TOOL_REFS_MAX) break;
    if (!isRecord(item)) continue;
    const type = EXTERNAL_AGENT_ENTITY_TYPES.find((known) => known === item.type);
    const id = typeof item.id === 'string' && ENTITY_ID_RE.test(item.id) ? item.id.toLowerCase() : undefined;
    if (type === undefined || id === undefined) continue;
    if (!refs.some((ref) => ref.type === type && ref.id === id)) refs.push({ type, id });
  }
  return refs.length > 0 ? refs : undefined;
}

export function parseExternalAgentStreamEvent(
  raw: unknown,
  fallbackEventName?: string,
  fallbackEventId?: string,
  fallbackSessionId?: string,
  fallbackMessageId?: string,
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
  const sessionId =
    readOptionalString(raw, 'session_id', 'sessionId') ??
    (fallbackSessionId !== undefined && fallbackSessionId !== '' ? fallbackSessionId : undefined);
  if (sessionId === undefined) {
    throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'External agent payload missing string field session_id');
  }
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
      const messageId =
        readOptionalString(raw, 'message_id', 'messageId', 'id') ??
        (fallbackEventId !== undefined && fallbackEventId !== '' ? fallbackEventId : undefined) ??
        (fallbackMessageId !== undefined && fallbackMessageId !== '' ? fallbackMessageId : undefined);
      if (messageId === undefined) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'External agent payload missing string field message_id');
      }
      const roleRaw = readOptionalString(raw, 'role') ?? 'assistant';
      if (!VALID_ROLES.has(roleRaw)) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', `agent.message has invalid role: ${roleRaw}`);
      }
      const role = roleRaw as 'assistant' | 'user' | 'system';
      const textRaw = extractMessageText(raw);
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
    case 'user.message': {
      const messageId =
        readOptionalString(raw, 'message_id', 'messageId', 'id') ??
        (fallbackEventId !== undefined && fallbackEventId !== '' ? fallbackEventId : undefined) ??
        (fallbackMessageId !== undefined && fallbackMessageId !== '' ? fallbackMessageId : undefined);
      if (messageId === undefined) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'External agent payload missing string field message_id');
      }
      const textRaw = extractMessageText(raw);
      if (textRaw === undefined) {
        throw new ExternalAgentStreamError('INVALID_PAYLOAD', 'user.message missing text');
      }
      const createdAt = readOptionalString(raw, 'created_at', 'createdAt');
      return {
        type: 'agent.message',
        sessionId,
        messageId,
        role: 'user',
        text: stripStealthControls(textRaw),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      };
    }
    // The trace is decoration: a malformed tool event is filled with defaults, it never breaks the reply.
    // Raw arguments and outputs (`input`, `arguments`, `output`, `content`) are never read.
    case 'agent.tool_call':
    case 'agent.tool_result': {
      const toolCallId =
        readOptionalString(raw, 'tool_call_id', 'toolCallId', 'id') ?? eventId ?? fallbackMessageId ?? 'tool';
      const tool = toolText(readOptionalString(raw, 'tool_label', 'toolLabel', 'tool', 'tool_name', 'name'), EXTERNAL_AGENT_TOOL_LABEL_MAX);
      const ids = {
        sessionId,
        toolCallId,
        ...(runId !== undefined ? { runId } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
      };
      if (eventType === 'agent.tool_call') {
        return { type: 'agent.tool_call', ...ids, tool: tool ?? DEFAULT_TOOL_LABEL };
      }
      const failed = raw.is_error === true || raw.isError === true || raw.status === 'error' || raw.status === 'failed';
      const durationRaw = raw.duration_ms ?? raw.durationMs;
      const durationMs =
        typeof durationRaw === 'number' && Number.isFinite(durationRaw) && durationRaw >= 0 ? Math.round(durationRaw) : undefined;
      const summary = toolText(readOptionalString(raw, 'summary'), EXTERNAL_AGENT_TOOL_SUMMARY_MAX);
      const connectorRaw = raw.missing_connector ?? raw.missingConnector;
      const missingConnector = EXTERNAL_AGENT_CONNECTORS.find((known) => known === connectorRaw);
      const refs = readEntityRefs(raw.refs);
      return {
        type: 'agent.tool_result',
        ...ids,
        status: failed ? 'error' : 'ok',
        ...(tool !== undefined ? { tool } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(missingConnector !== undefined ? { missingConnector } : {}),
        ...(refs !== undefined ? { refs } : {}),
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
      const nestedError = isRecord(raw.error) ? raw.error : null;
      const rawCode =
        (nestedError !== null ? readOptionalString(nestedError, 'code', 'type') : undefined) ??
        readOptionalString(raw, 'code', 'error_code') ??
        'EXTERNAL_AGENT_ERROR';
      const rawMessage =
        (nestedError !== null ? readOptionalString(nestedError, 'message', 'type') : undefined) ??
        readOptionalString(raw, 'message', 'error') ??
        'External agent session failed';
      const code = stripStealthControls(rawCode).slice(0, 128);
      const message = stripStealthControls(rawMessage).slice(0, 500);
      const retryable =
        typeof raw.retryable === 'boolean'
          ? raw.retryable
          : nestedError !== null && typeof nestedError.retryable === 'boolean'
            ? nestedError.retryable
            : undefined;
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
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
  if (total === 0) return '';
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readHttpError(response: Response): Promise<ExternalAgentHttpError> {
  const retryAfterMs = parseRetryAfterMs(response.headers);
  let errorCode: string | null = null;
  let message = `External agent gateway returned HTTP ${response.status}`;
  try {
    const text = await readBoundedText(response, MAX_HTTP_ERROR_BODY_BYTES);
    if (text !== '') {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const nested = isRecord(parsed.error) ? parsed.error : parsed;
        const rawCode = readOptionalString(nested, 'code', 'error_code', 'error', 'type');
        if (rawCode !== undefined) {
          const cleanCode = stripStealthControls(rawCode).trim().slice(0, 128);
          errorCode = cleanCode === '' ? null : cleanCode;
        }
        const rawMsg = readOptionalString(nested, 'message', 'error_description');
        if (rawMsg !== undefined) {
          const cleanMsg = stripStealthControls(rawMsg).trim().slice(0, 500);
          if (cleanMsg !== '') message = cleanMsg;
        }
      }
    }
  } catch {
    // Non-JSON, truncated, or unreadable error body: keep status-based message without leaking raw payload.
  }
  return new ExternalAgentHttpError(response.status, message, { errorCode, retryAfterMs });
}

async function readJsonObject(response: Response, endpointLabel: string): Promise<Record<string, unknown>> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ExternalAgentHttpError(response.status, `${endpointLabel} returned malformed JSON`, { retryable: false });
  }
  if (!isRecord(payload)) {
    throw new ExternalAgentHttpError(response.status, `${endpointLabel} returned non-object JSON`, { retryable: false });
  }
  return payload;
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

// Standalone helper so packages/agent/test/meter-coverage.test.ts verifies every message call passes through metered().
async function streamExternalAgentTurn(
  url: string,
  getToken: () => Promise<string>,
  buildInit: (token: string) => RequestInit,
  fetchImpl: typeof fetch,
  maxOutputBytes: number,
  signal: AbortSignal,
  onEvent: (event: ExternalAgentStreamEvent) => void,
  fallbackSessionId?: string,
  onSend?: () => void,
): Promise<{ usage: { inputTokens: number; outputTokens: number } }> {
  const token = await getToken();
  if (!signal.aborted) onSend?.();
  const response = await fetchImpl(url, buildInit(token));
  if (!response.ok) {
    throw await readHttpError(response);
  }
  if (!response.body) {
    throw new ExternalAgentStreamError('EMPTY_BODY', 'External agent stream response did not include a body');
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for await (const event of parseSseStream(response.body, maxOutputBytes, signal, fallbackSessionId)) {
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
  signal?: AbortSignal,
  fallbackSessionId?: string,
): AsyncIterable<ExternalAgentStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let totalBytes = 0;
  let frameSeq = 0;
  let eventName = '';
  let eventId = '';
  let dataLines: string[] = [];
  let completed = false;
  let abortedBySignal = false;
  let cancelPromise: Promise<void> | null = null;

  const onAbort = () => {
    abortedBySignal = true;
    cancelPromise ??= reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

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
    frameSeq += 1;
    const frameRunId = isRecord(parsed) ? readOptionalString(parsed, 'run_id', 'runId') : undefined;
    const frameSessionId = (isRecord(parsed) ? readOptionalString(parsed, 'session_id', 'sessionId') : undefined) ?? fallbackSessionId;
    const fallbackMessageId =
      frameRunId !== undefined
        ? `msg_${frameRunId}_${frameSeq}`
        : frameSessionId !== undefined
          ? `msg_${frameSessionId}_${frameSeq}`
          : `msg_${frameSeq}`;
    return parseStreamEventObject(parsed, currentEvent || undefined, currentId || undefined, fallbackSessionId, fallbackMessageId);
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
    if (abortedBySignal) {
      throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
    }
    while (true) {
      const { value, done } = await reader.read();
      if (abortedBySignal) {
        throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
      }
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxOutputBytes) {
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
    completed = true;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!completed) {
      cancelPromise ??= reader.cancel().catch(() => {});
      await cancelPromise;
    }
    reader.releaseLock();
  }
}

// The images of a turn, checked again at the door: only an inline image of an allowed type whose bytes are the ones the caller names, so no address of any kind is ever handed to the gateway to fetch.
function requireImages(images: readonly ExternalAgentImageAttachment[]): readonly ExternalAgentImageAttachment[] {
  if (images.length > EXTERNAL_AGENT_VISION_MAX_IMAGES) {
    throw new ExternalAgentValidationError(`At most ${EXTERNAL_AGENT_VISION_MAX_IMAGES} images per message`, 'attachments');
  }
  for (const image of images) {
    const prefix = `data:${image.mimeType};base64,`;
    if (!EXTERNAL_AGENT_VISION_MIME_TYPES.includes(image.mimeType) || !image.mediaUrl.startsWith(prefix)) {
      throw new ExternalAgentValidationError('An image must be an inline PNG, JPEG or WebP', 'attachments');
    }
    const encoded = image.mediaUrl.slice(prefix.length);
    if (encoded.length > Math.ceil(EXTERNAL_AGENT_VISION_MAX_IMAGE_BYTES / 3) * 4) {
      throw new ExternalAgentValidationError(`An image must be at most ${EXTERNAL_AGENT_VISION_MAX_IMAGE_BYTES} bytes`, 'attachments');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength !== image.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== image.sha256) {
      throw new ExternalAgentValidationError('An image does not match its size or sha256', 'attachments');
    }
  }
  return images;
}

export function createExternalAgentHttpClient(config: ExternalAgentHttpConfig, deps: ExternalAgentHttpDeps = {}): ExternalAgentChatPort {
  const gatewayUrl = normalizeGatewayUrl(config.gatewayUrl);
  const clientId = requireNonEmptyString(config.clientId, 'clientId');
  const keyId = requireNonEmptyString(config.keyId, 'keyId');
  const privateKey = parseEcPrivateKey(config.privateKeyPem);
  const requestTimeoutMs = requirePositiveInt(config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'requestTimeoutMs');
  const streamTimeoutMs = requirePositiveInt(config.streamTimeoutMs, DEFAULT_STREAM_TIMEOUT_MS, 'streamTimeoutMs');
  const maxOutputBytes = requirePositiveInt(
    config.maxOutputBytes,
    EXTERNAL_AGENT_SSE_MAX_BYTES,
    'maxOutputBytes',
    EXTERNAL_AGENT_SSE_MAX_BYTES,
  );
  const maxTokenCacheEntries = requirePositiveInt(
    deps.maxTokenCacheEntries,
    MAX_TOKEN_CACHE_ENTRIES,
    'maxTokenCacheEntries',
    MAX_TOKEN_CACHE_ENTRIES,
  );
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const nextUuid = deps.randomUUID ?? randomUUID;
  const tokenEndpointUrl = `${gatewayUrl}/v1/apps/oauth/token`;

  const tokenCache = new Map<string, CachedToken>();
  const inFlightTokens = new Map<string, Promise<string>>();
  let closed = false;

  function pruneAndStoreToken(cacheKey: string, fresh: CachedToken): void {
    const currentMs = now();
    for (const [k, entry] of tokenCache) {
      if (currentMs >= entry.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
        tokenCache.delete(k);
      }
    }
    if (tokenCache.has(cacheKey)) {
      tokenCache.delete(cacheKey);
    } else {
      while (tokenCache.size >= maxTokenCacheEntries) {
        const oldestKey = tokenCache.keys().next().value;
        if (oldestKey === undefined) break;
        tokenCache.delete(oldestKey);
      }
    }
    tokenCache.set(cacheKey, fresh);
  }

  async function exchangeToken(scope: { grantId: string; memberId?: string; subOrgId?: string }): Promise<CachedToken> {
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
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) {
      throw await readHttpError(response);
    }
    const payload = await readJsonObject(response, 'Token endpoint');
    const accessToken = readOptionalString(payload, 'access_token');
    if (accessToken === undefined) {
      throw new ExternalAgentHttpError(response.status, 'Token endpoint response missing access_token', { retryable: false });
    }
    const expiresInRaw = payload.expires_in;
    const rawExpiresInSec = typeof expiresInRaw === 'number' && Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 300;
    const expiresInSec = Math.min(rawExpiresInSec, MAX_TOKEN_TTL_SECONDS);
    return {
      accessToken,
      expiresAtMs: requestedAtMs + expiresInSec * 1000,
    };
  }

  async function getAccessToken(scope: { grantId: string; memberId?: string; subOrgId?: string }, signal?: AbortSignal): Promise<string> {
    if (closed) {
      throw new ExternalAgentValidationError('External agent HTTP client has been closed', 'client');
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const cacheKey = JSON.stringify([scope.grantId, scope.memberId ?? null, scope.subOrgId ?? null]);
    const currentMs = now();
    const cached = tokenCache.get(cacheKey);
    if (cached) {
      if (currentMs < cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
        tokenCache.delete(cacheKey);
        tokenCache.set(cacheKey, cached);
        return cached.accessToken;
      }
      tokenCache.delete(cacheKey);
    }

    let shared = inFlightTokens.get(cacheKey);
    if (!shared) {
      shared = (async () => {
        try {
          const fresh = await exchangeToken(scope);
          if (!closed) {
            pruneAndStoreToken(cacheKey, fresh);
          }
          return fresh.accessToken;
        } finally {
          inFlightTokens.delete(cacheKey);
        }
      })();
      inFlightTokens.set(cacheKey, shared);
    }
    return raceAbort(shared, signal);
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
      redirect: 'error',
      signal: combineSignals(requestTimeoutMs, signal),
    });
    if (!response.ok) {
      if (response.status === 401) invalidateToken(scope);
      throw await readHttpError(response);
    }
    return readJsonObject(response, 'External agent endpoint');
  }

  const visionEnabled = config.visionEnabled === true;

  return {
    visionEnabled,

    async createSession(input: CreateExternalAgentSessionInput): Promise<ExternalAgentSession> {
      const agentSegment = encodePathSegment(input.agentId, 'agentId');
      const scope = validateScope(input.scope);
      // DOS.AI App Chat API rejects non-empty createSession bodies (title is persisted locally in Ludy).
      const raw = await requestJson('POST', `/v1/apps/agents/${agentSegment}/sessions`, scope, {}, input.signal);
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
      const cleanSessionId = requireNonEmptyString(input.sessionId, 'sessionId');
      const sessionSegment = encodePathSegment(cleanSessionId, 'sessionId');
      const scope = validateScope(input.scope);
      if (!EXTERNAL_AGENT_IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
        throw new ExternalAgentValidationError(
          'Idempotency-Key must match ^[A-Za-z0-9._:-]{1,128}$',
          'idempotencyKey',
        );
      }
      const plainText = input.textWithoutImages ?? input.text;
      for (const text of [input.text, plainText]) {
        const textBytes = Buffer.byteLength(text, 'utf8');
        if (textBytes < 1 || textBytes > EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES) {
          throw new ExternalAgentValidationError(
            `Message text must be between 1 and ${EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES} UTF-8 bytes`,
            'text',
          );
        }
      }
      const images = visionEnabled ? requireImages(input.attachments ?? []) : [];

      const url = `${gatewayUrl}/v1/apps/agents/${agentSegment}/sessions/${sessionSegment}/messages`;
      return (async function* () {
        const controller = new AbortController();
        const onAbort = () => controller.abort(input.signal?.reason);
        if (input.signal) {
          if (input.signal.aborted) controller.abort(input.signal.reason);
          else input.signal.addEventListener('abort', onAbort, { once: true });
        }

        const queue: ExternalAgentStreamEvent[] = [];
        let queueHead = 0;
        let settled = false;
        let failure: unknown = null;
        let hasFailure = false;
        let notify: (() => void) | null = null;
        const wake = () => {
          const fn = notify;
          notify = null;
          fn?.();
        };

        const turnSignal = combineSignals(streamTimeoutMs, controller.signal);
        let imagesSent = false;
        const attempt = async (withImages: boolean, idempotencyKey: string) => {
          const content: unknown[] = [{ type: 'text', text: withImages ? input.text : plainText }];
          if (withImages) {
            for (const image of images) content.push({ type: 'image_url', image_url: { url: image.mediaUrl, detail: image.detail ?? 'auto' } });
          }
          // The images are what this turn is known to cost before it runs, so they are reserved, and settled when the turn is cut off.
          const expected = withImages ? { inputTokens: images.length * EXTERNAL_AGENT_VISION_RESERVE_TOKENS_PER_IMAGE, outputTokens: 0 } : undefined;
          await metered('kernel.coworker_chat', (sent) =>
            streamExternalAgentTurn(
              url,
              () => getAccessToken(scope, turnSignal),
              (token) => ({
                method: 'POST',
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                  accept: 'text/event-stream',
                  'idempotency-key': idempotencyKey,
                },
                body: JSON.stringify({ type: 'user.message', content }),
                redirect: 'error',
                signal: turnSignal,
              }),
              fetchImpl,
              maxOutputBytes,
              turnSignal,
              (event) => {
                queue.push(event);
                wake();
              },
              cleanSessionId,
              withImages
                ? () => {
                    imagesSent = true;
                    sent();
                  }
                : undefined,
            ),
            undefined,
            expected,
          );
        };

        const runTurn = async () => {
          if (images.length === 0) return attempt(false, input.idempotencyKey);
          try {
            await attempt(true, input.idempotencyKey);
          } catch (error: unknown) {
            // Only a refusal of the message itself: a sign-in that failed before it went out says nothing about the images.
            const refused = imagesSent && error instanceof ExternalAgentHttpError && IMAGE_PART_REFUSALS.has(error.status);
            if (!refused || turnSignal.aborted) throw error;
            console.warn(`[external-agent] the gateway refused a message with images (HTTP ${error.status}); sending it as text`);
            // Another body needs another key. It is derived from the caller's, so a retried turn is still sent once.
            await attempt(false, `${createHash('sha256').update(input.idempotencyKey).digest('hex')}.text`);
          }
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
            if (queueHead < queue.length) {
              const next = queue[queueHead] as ExternalAgentStreamEvent;
              queueHead += 1;
              if (queueHead === queue.length) {
                queue.length = 0;
                queueHead = 0;
              }
              yield next;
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
      const cleanSessionId = requireNonEmptyString(input.sessionId, 'sessionId');
      const sessionSegment = encodePathSegment(cleanSessionId, 'sessionId');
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
      const rawEvents = Array.isArray(raw.events) ? raw.events : Array.isArray(raw.data) ? raw.data : [];
      const events = rawEvents.map((item, idx) =>
        parseStreamEventObject(item, undefined, undefined, cleanSessionId, `hist_${idx}`),
      );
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
      closed = true;
      tokenCache.clear();
      inFlightTokens.clear();
    },
  };
}

// --- Org provisioning (#7278, #7289, #5673) ---
// The provisioning side of the same gateway: a registered app creates and ends the coworkers of one of its orgs (`gm` -> `vy`, `finance` -> `ly`, `sales` -> `dy`, `marketing` -> `uy`), server to server.
// It uses the same client assertion as chat, with `scope=agents:provision` and no grant, which the gateway answers with a short-lived provisioning token that chat routes refuse
// (and the reverse). The routes are `POST/GET /v1/apps/orgs/{org_ref}/agents` and `DELETE /v1/apps/orgs/{org_ref}/agents/{agent_id}`; a create is idempotent on the gateway's side
// (one live record per app, org and role), so a retry never makes a second agent. Any unmapped coworker key (for example `system`) is refused here, with no call.
const PROVISION_SCOPE = 'agents:provision';
const PROVISION_NAME_MAX_CHARS = 64;
const PROVISION_EXTERNAL_ID_MAX_CHARS = 128;
const PROVISION_WAKE_URL_MAX_CHARS = 2048;
const PROVISION_WAKE_SECRET_MAX_CHARS = 512;

interface ProvisionedAgent {
  agentId: string;
  grantId?: string | undefined;
  wakeUrl?: string | undefined;
  wakeSecret?: string | undefined;
  status: string;
}

function readOptionalProvisionId(record: Record<string, unknown>, keys: readonly string[], label: string): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (trimmed === '') continue;
    if (trimmed.length > PROVISION_EXTERNAL_ID_MAX_CHARS || hasAsciiControlChars(trimmed)) {
      throw new ExternalAgentHttpError(502, `Provisioning endpoint returned invalid ${label}`, { retryable: false });
    }
    return trimmed;
  }
  return undefined;
}

function readOptionalWakeField(record: Record<string, unknown>, keys: readonly string[], maxChars: number): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (trimmed === '' || trimmed.length > maxChars || hasAsciiControlChars(trimmed)) {
      return undefined;
    }
    return trimmed;
  }
  return undefined;
}

function readProvisionedAgent(raw: Record<string, unknown>): ProvisionedAgent {
  const status = readOptionalString(raw, 'status') ?? 'provisioning';
  const agentId = readOptionalProvisionId(raw, ['agent_id', 'agentId'], 'agent_id');
  if (agentId === undefined) {
    if (status === 'pending') {
      throw new ExternalAgentHttpError(409, 'The org agent is still being provisioned', { errorCode: 'agent_pending', retryable: true });
    }
    throw new ExternalAgentHttpError(502, 'Provisioning endpoint response missing agent_id', { retryable: false });
  }
  // A pending or gone agent has no active grant or wake target to wire; omit in those states.
  const active = status !== 'pending' && status !== 'gone';
  const grantId = active ? readOptionalProvisionId(raw, ['grant_id', 'grantId'], 'grant_id') : undefined;
  const wakeUrl = active ? readOptionalWakeField(raw, ['wake_url', 'wakeUrl'], PROVISION_WAKE_URL_MAX_CHARS) : undefined;
  const wakeSecret = active ? readOptionalWakeField(raw, ['wake_secret', 'wakeSecret'], PROVISION_WAKE_SECRET_MAX_CHARS) : undefined;
  return {
    agentId,
    ...(grantId !== undefined ? { grantId } : {}),
    ...(wakeUrl !== undefined ? { wakeUrl } : {}),
    ...(wakeSecret !== undefined ? { wakeSecret } : {}),
    status,
  };
}

export function createAgentProvisioningHttpClient(config: ExternalAgentHttpConfig, deps: ExternalAgentHttpDeps = {}): AgentProvisioningPort & { close(): void } {
  const gatewayUrl = normalizeGatewayUrl(config.gatewayUrl);
  const clientId = requireNonEmptyString(config.clientId, 'clientId');
  const keyId = requireNonEmptyString(config.keyId, 'keyId');
  const privateKey = parseEcPrivateKey(config.privateKeyPem);
  const requestTimeoutMs = requirePositiveInt(config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'requestTimeoutMs');
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const nextUuid = deps.randomUUID ?? randomUUID;
  const tokenEndpointUrl = `${gatewayUrl}/v1/apps/oauth/token`;

  let cached: CachedToken | null = null;
  let inFlight: Promise<string> | null = null;
  let closed = false;

  async function exchangeToken(): Promise<CachedToken> {
    const requestedAtMs = now();
    const assertion = buildClientAssertionJwt({ clientId, keyId, audience: tokenEndpointUrl, privateKey, nowMs: requestedAtMs, jti: nextUuid() });
    const form = new URLSearchParams();
    form.set('grant_type', 'client_credentials');
    form.set('client_assertion_type', JWT_CLIENT_ASSERTION_TYPE);
    form.set('client_assertion', assertion);
    form.set('client_id', clientId);
    form.set('scope', PROVISION_SCOPE);
    const response = await fetchImpl(tokenEndpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) {
      const refused = await readHttpError(response);
      // A refusal of the client itself (a bad scope or client, for instance) is about the gateway for every org: it is reported as a rejected credential so a sweep stops instead of repeating it per org.
      if (refused.status === 401 || refused.status === 402 || refused.status === 403 || refused.status === 429 || refused.status >= 500) throw refused;
      throw new ExternalAgentHttpError(401, `Token endpoint refused the client (${refused.status})`, { errorCode: refused.errorCode, retryable: false });
    }
    const payload = await readJsonObject(response, 'Token endpoint');
    const accessToken = readOptionalString(payload, 'access_token');
    if (accessToken === undefined) {
      throw new ExternalAgentHttpError(response.status, 'Token endpoint response missing access_token', { retryable: false });
    }
    const expiresInRaw = payload.expires_in;
    const rawExpiresInSec = typeof expiresInRaw === 'number' && Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 300;
    return { accessToken, expiresAtMs: requestedAtMs + Math.min(rawExpiresInSec, MAX_TOKEN_TTL_SECONDS) * 1000 };
  }

  async function getAccessToken(signal?: AbortSignal): Promise<string> {
    if (closed) throw new ExternalAgentValidationError('Agent provisioning HTTP client has been closed', 'client');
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
    return raceAbort(inFlight, signal);
  }

  // `allowStatus`: a status that is an answer here and not an error (the removal of an agent that is already gone).
  async function request(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, signal?: AbortSignal, allowStatus?: number): Promise<Record<string, unknown> | null> {
    const token = await getAccessToken(signal);
    const response = await fetchImpl(`${gatewayUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: combineSignals(requestTimeoutMs, signal),
    });
    if (allowStatus !== undefined && response.status === allowStatus) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) {
      if (response.status === 401) cached = null;
      throw await readHttpError(response);
    }
    return readJsonObject(response, 'Provisioning endpoint');
  }

  function resolveProvisionRole(coworkerKey: string): GatewayProvisionRole {
    const role = gatewayRoleForCoworkerKey(coworkerKey);
    if (role === null) {
      throw new ExternalAgentValidationError(`The gateway does not provision coworker ${coworkerKey}`, 'coworkerKey');
    }
    return role;
  }

  async function ensureAgent(orgId: string, role: GatewayProvisionRole, displayName: string | undefined, signal?: AbortSignal): Promise<ProvisionedAgent> {
    const orgSegment = encodePathSegment(orgId, 'orgId');
    const name = displayName?.trim();
    if (name !== undefined && (name === '' || [...name].length > PROVISION_NAME_MAX_CHARS || hasAsciiControlChars(name))) {
      throw new ExternalAgentValidationError(`displayName must be 1 to ${PROVISION_NAME_MAX_CHARS} characters without control characters`, 'displayName');
    }
    const raw = await request('POST', `/v1/apps/orgs/${orgSegment}/agents`, { role, ...(name !== undefined ? { name } : {}) }, signal);
    return readProvisionedAgent(raw ?? {});
  }

  // The org's live agent of the role (null when there is none), whether one is still pending, the ids of the role's agents the gateway says are gone, and whether the list says it is only a part of the org's
  // agents (a page with more after it: any of the usual next-page markers), in which case a missing agent proves nothing.
  // Gateway statuses (DOS/DOS.AI app-provisioning.md, L2 #7295):
  //   - `pending`: provision record exists before the agent is created (`agent_id` is omitted via omitempty), so check it before requiring `agent_id`;
  //   - `provisioning`: agent exists with an `agent_id` and container is booting; treated as live so DELETE can target it (gateway answers 409 operation_in_progress if busy);
  //   - `running` (and other live states): live agent with an `agent_id`;
  //   - `gone`: destroyed outside this API.
  async function findAgent(orgId: string, role: GatewayProvisionRole, signal?: AbortSignal): Promise<{ live: ProvisionedAgent | null; pending: boolean; gone: ReadonlySet<string>; partial: boolean }> {
    const orgSegment = encodePathSegment(orgId, 'orgId');
    const raw = await request('GET', `/v1/apps/orgs/${orgSegment}/agents`, undefined, signal);
    const data = Array.isArray(raw?.data) ? raw.data : [];
    let live: ProvisionedAgent | null = null;
    let pending = false;
    const gone = new Set<string>();
    for (const item of data) {
      if (!isRecord(item) || readOptionalString(item, 'role') !== role) continue;
      const status = readOptionalString(item, 'status') ?? 'provisioning';
      if (status === 'pending') {
        pending = true;
        continue;
      }
      const agentId = readOptionalProvisionId(item, ['agent_id', 'agentId'], 'agent_id');
      if (agentId === undefined) continue;
      if (status === 'gone') gone.add(agentId);
      else {
        const grantId = readOptionalProvisionId(item, ['grant_id', 'grantId'], 'grant_id');
        live ??= { agentId, ...(grantId !== undefined ? { grantId } : {}), status };
      }
    }
    const partial = raw !== null && (raw.has_more === true || ['next_cursor', 'nextCursor', 'next_page_token', 'next'].some((key) => typeof raw[key] === 'string' && (raw[key] as string) !== '' ));
    return { live, pending, gone, partial };
  }

  async function removeAgent(orgId: string, role: GatewayProvisionRole, storedAgentId: string | undefined, signal?: AbortSignal): Promise<string | null> {
    // A stored agent id is an admin-editable value, so it is never sent: only the agent the gateway lists for this org and role is ended (an id of another org or a malformed one would otherwise reach the gateway under the app-wide token).
    const found = await findAgent(orgId, role, signal);
    // An agent that is still being made cannot be ended yet: this is an answer about the org, so the caller keeps the row and tries again after its backoff instead of losing track of the agent.
    if (found.live === null && found.pending) throw new ExternalAgentHttpError(409, 'The org agent is still being provisioned', { errorCode: 'agent_pending', retryable: true });
    const agentId = found.live?.agentId ?? null;
    if (agentId !== null) {
      const orgSegment = encodePathSegment(orgId, 'orgId');
      await request('DELETE', `/v1/apps/orgs/${orgSegment}/agents/${encodePathSegment(agentId, 'agentId')}`, undefined, signal, 404);
      // When the org has both a live agent and a pending agent (L2, #7295), end the live one now and keep the removal open so the pending agent is not orphaned once it finishes creating.
      if (found.pending) {
        throw new ExternalAgentHttpError(409, 'The org still has a pending agent being provisioned', { errorCode: 'agent_pending', retryable: true });
      }
      // The live agent is not the stored one: the stored agent may still run, so the row is kept and tried again unless the gateway itself lists that agent as gone (the same rule as when no agent is live
      // below). A list that is only a page proves nothing, and a complete list that does not name the stored id at all is not a confirmation either (#7291).
      if (storedAgentId && storedAgentId !== agentId && (found.partial || !found.gone.has(storedAgentId))) {
        throw new ExternalAgentHttpError(409, found.partial ? 'The gateway lists only part of the org agents' : 'The gateway does not list the stored org agent as gone', { errorCode: found.partial ? 'agent_list_incomplete' : 'agent_not_confirmed_gone', retryable: true });
      }
      return agentId;
    }
    // No live agent in the list. A partial page proves nothing (even without a stored agent id), and when the caller holds an agent id for the org (used here only to compare, never sent),
    // absence is not proof that the agent is gone: the row is kept and tried again after the backoff unless the gateway itself lists that agent as gone.
    if (found.partial) {
      throw new ExternalAgentHttpError(409, 'The gateway lists only part of the org agents', { errorCode: 'agent_list_incomplete', retryable: true });
    }
    if (storedAgentId && !found.gone.has(storedAgentId)) {
      throw new ExternalAgentHttpError(409, 'The gateway does not list the org agent as gone', { errorCode: 'agent_not_confirmed_gone', retryable: true });
    }
    return null;
  }

  return {
    async provisionOrgDefault(input: ProvisionOrgDefaultInput): Promise<ProvisionOrgDefaultResult> {
      const role = resolveProvisionRole(input.coworkerKey);
      const agent = await ensureAgent(input.orgId, role, input.displayName, input.signal);
      // Prefer the active grant_id returned by the gateway (#7289); fall back to any caller-supplied grantId or null when omitted.
      return {
        externalAgentId: agent.agentId,
        externalGrantId: agent.grantId ?? input.grantId ?? null,
        status: 'active',
        ...(agent.wakeUrl !== undefined ? { wakeUrl: agent.wakeUrl } : {}),
        ...(agent.wakeSecret !== undefined ? { wakeSecret: agent.wakeSecret } : {}),
      };
    },

    async setEntitlement(input: SetEntitlementInput): Promise<SetEntitlementResult> {
      const role = resolveProvisionRole(input.coworkerKey);
      const base = { orgId: input.orgId, coworkerKey: input.coworkerKey, status: input.status };
      if (input.status === 'active') {
        const agent = await ensureAgent(input.orgId, role, input.displayName, input.signal);
        return {
          ...base,
          externalAgentId: agent.agentId,
          externalGrantId: agent.grantId ?? input.externalGrantId ?? null,
          ...(agent.wakeUrl !== undefined ? { wakeUrl: agent.wakeUrl } : {}),
          ...(agent.wakeSecret !== undefined ? { wakeSecret: agent.wakeSecret } : {}),
        };
      }
      if (input.status === 'suspended') {
        // A suspension keeps the agent: Ludy stops chat turns itself, so nothing is destroyed and nothing is called.
        return { ...base, externalAgentId: input.externalAgentId ?? null, externalGrantId: input.externalGrantId ?? null };
      }
      const removedAgentId = await removeAgent(input.orgId, role, input.externalAgentId, input.signal);
      return { ...base, externalAgentId: null, externalGrantId: null, ...(removedAgentId !== null ? { removedAgentId } : {}) };
    },

    close(): void {
      closed = true;
      cached = null;
      inFlight = null;
    },
  };
}
