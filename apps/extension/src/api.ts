// SPDX-License-Identifier: AGPL-3.0-only
// The extension's only network path (ADR-0047 point 10, plan section 5.7). Every request goes to the configured Ludy
// address, built by `ludyUrl`, which refuses any other origin before a request is made; none carries cookies. The one
// exception is the staged upload of a recording to the storage address the configured Ludy server itself granted (a
// single-use signed form, https only), the same step the app takes. The bearer token is the extension token.
import { isLocalhost, ludyUrl } from './ludy-address.ts';
import type { Me } from './features.ts';
import { readAgendaNext, readAgendaPrep, type AgendaNext, type AgendaPrep } from './agenda.ts';
import {
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
  normalizeSummaryTemplate,
  type BuiltInSummaryTemplate,
  type ConsentMethod,
  type MeetingLanguage,
  type MeetingVisibility,
} from './consent.ts';
import type { MeetingServerStatus } from './recent-meetings.ts';
import type { RecordingStopReason } from '@ludy/meeting-recorder';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const ERROR_CODE_MAX_CODE_POINTS = 100;
const ERROR_MESSAGE_MAX_CODE_POINTS = 300;
const MAX_UPLOAD_GRANT_FIELDS = 64;
const MAX_SCOPES = 64;
const MAX_FEATURES = 128;
const MAX_CONFIG_MODULES = 64;
const MAX_LENGTH_SECONDS = 86_400;
const LINK_TARGET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export interface ClientOptions {
  requestTimeoutMs?: number;
  uploadTimeoutMs?: number;
}

export class LudyError extends Error {
  code: string;
  status: number;
  // What the server added to the refusal (a DomainError's details), when it did: the kind and time of CAPTURE_ALREADY_RUNNING.
  details: unknown;
  // Parsed Retry-After delay in milliseconds when the server returned one (e.g. on 429 or 503), clamped to 60s.
  retryAfterMs?: number;
  constructor(code: string, status: number, message: string, details?: unknown, retryAfterMs?: number) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

export function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1000)));
  }
  // Reject non-date tokens like "-5" or "foo 1" that V8 Date.parse accepts; every HTTP-date includes a clock time.
  if (!trimmed.includes(':')) return undefined;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs) || !Number.isFinite(nowMs)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(parsedMs - nowMs)));
}

const STORAGE_UPLOAD_RETRIES = 2;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const delayMs =
    typeof ms === 'number' && Number.isFinite(ms) && ms > 0
      ? Math.min(MAX_TIMER_DELAY_MS, Math.ceil(ms))
      : 0;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal ? abortReason(signal) : new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function cancelBody(response: Response | null | undefined): Promise<void> {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Best-effort connection cleanup only; never fail a completed request or mask an upstream error.
  }
}

function composeTimeoutSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  if (callerSignal?.aborted) {
    return { signal: callerSignal, cleanup: () => undefined };
  }
  const hasTimeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
  const hasAny = typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function';
  if (hasTimeout && !callerSignal) {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => undefined };
  }
  if (hasTimeout && callerSignal && hasAny) {
    return { signal: AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]), cleanup: () => undefined };
  }
  const controller = new AbortController();
  const onCallerAbort = () => {
    clearTimeout(timer);
    controller.abort(callerSignal ? abortReason(callerSignal) : new DOMException('The operation was aborted.', 'AbortError'));
  };
  const timer = setTimeout(() => {
    callerSignal?.removeEventListener('abort', onCallerAbort);
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }, timeoutMs);
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

const BAD_RESPONSE_MESSAGE = 'Máy chủ trả lời không đúng dạng';

function badResponse(): LudyError {
  return new LudyError('BAD_RESPONSE', 502, BAD_RESPONSE_MESSAGE);
}

function invalidInput(message: string): LudyError {
  return new LudyError('INVALID_INPUT', 400, message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && LINK_TARGET_UUID_RE.test(value);
}

function assertCanonicalUuid(value: unknown, field: string): string {
  if (!isCanonicalUuid(value)) {
    throw invalidInput(`Invalid ${field}`);
  }
  return value;
}

function assertNonEmptyTitle(value: unknown): string {
  if (!isNonEmptyString(value)) {
    throw invalidInput('Title must be a non-empty string');
  }
  return value.trim();
}

function isFiniteTimestampString(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value !== value.trim() || CONTROL_CHAR_RE.test(value)) {
    return false;
  }
  return ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeBearerToken(token: string | null): string | null {
  if (typeof token !== 'string') return null;
  // Reject CR/LF, C0/DEL controls, and non-ASCII characters before trimming so edge line breaks fail closed.
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return null;
  }
  const trimmed = token.trim();
  if (trimmed === '' || trimmed.includes(' ')) return null;
  return trimmed;
}

export function clampNonNegativeInt(value: number, max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  const floored = Math.floor(value);
  return max !== undefined && Number.isFinite(max) && max >= 0 ? Math.min(Math.floor(max), floored) : floored;
}

export interface ExchangeCodeResponse {
  token: string;
  tokenId?: string;
  orgId: string;
  scopes: string[];
  expiresAt: string;
}

function readScopes(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_SCOPES) throw badResponse();
  const scopes: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const scope = raw[i];
    if (!isNonEmptyString(scope) || CONTROL_CHAR_RE.test(scope)) throw badResponse();
    scopes.push(scope);
  }
  return scopes;
}

export function readExchangeCodeResponse(raw: unknown): ExchangeCodeResponse {
  if (!isPlainRecord(raw)) throw badResponse();
  const { token, tokenId, orgId, scopes, expiresAt } = raw;
  const normalizedToken = typeof token === 'string' ? normalizeBearerToken(token) : null;
  if (
    normalizedToken === null ||
    normalizedToken !== token ||
    !isNonEmptyString(orgId) ||
    !isFiniteTimestampString(expiresAt) ||
    (tokenId !== undefined && !isNonEmptyString(tokenId))
  ) {
    throw badResponse();
  }
  return {
    token: normalizedToken,
    ...(tokenId !== undefined ? { tokenId } : {}),
    orgId,
    scopes: readScopes(scopes),
    expiresAt,
  };
}

export function readMeResponse(raw: unknown): Me {
  if (!isPlainRecord(raw)) throw badResponse();
  const { tokenId, orgId, orgName, scopes, expiresAt, features } = raw;
  if (
    !isNonEmptyString(tokenId) ||
    !isNonEmptyString(orgId) ||
    !isFiniteTimestampString(expiresAt) ||
    (orgName !== undefined && orgName !== null && typeof orgName !== 'string') ||
    !isPlainRecord(features)
  ) {
    throw badResponse();
  }
  const validatedScopes = readScopes(scopes);
  const featureEntries = Object.entries(features);
  if (featureEntries.length > MAX_FEATURES) throw badResponse();
  const validatedFeatures = Object.create(null) as Record<string, boolean>;
  for (const [key, value] of featureEntries) {
    if (typeof value !== 'boolean') throw badResponse();
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    validatedFeatures[key] = value;
  }
  return {
    tokenId,
    orgId,
    ...(orgName !== undefined ? { orgName } : {}),
    scopes: validatedScopes,
    expiresAt,
    features: validatedFeatures,
  };
}

export interface UploadGrant {
  uploadId: string;
  url: string;
  fields: Record<string, string>;
}

export function readUploadGrant(raw: unknown): UploadGrant {
  if (!isPlainRecord(raw)) throw badResponse();
  const { uploadId, url, fields } = raw;
  if (!isNonEmptyString(uploadId) || !isNonEmptyString(url) || !isPlainRecord(fields)) {
    throw badResponse();
  }
  try {
    new URL(url);
  } catch {
    throw badResponse();
  }
  const entries = Object.entries(fields);
  if (entries.length > MAX_UPLOAD_GRANT_FIELDS) throw badResponse();
  const validatedFields = Object.create(null) as Record<string, string>;
  for (let i = 0; i < entries.length; i += 1) {
    const [key, value] = entries[i]!;
    const trimmedKey = key.trim();
    if (
      typeof value !== 'string' ||
      trimmedKey === '' ||
      trimmedKey !== key ||
      CONTROL_CHAR_RE.test(key) ||
      UNSAFE_OBJECT_KEYS.has(trimmedKey) ||
      trimmedKey.toLowerCase() === 'file'
    ) {
      throw badResponse();
    }
    validatedFields[trimmedKey] = value;
  }
  return { uploadId, url, fields: validatedFields };
}

function readUploaded(raw: unknown): Uploaded {
  if (!isPlainRecord(raw)) throw badResponse();
  const { fileId } = raw;
  if (!isCanonicalUuid(fileId)) throw badResponse();
  return { fileId };
}

// A 200 that is not a JSON object (a captive portal's HTML, a proxy's error page) is a bad reply, never a raw SyntaxError.
async function readJsonBody(response: Response): Promise<unknown> {
  const raw = await response.json().catch(() => null);
  if (!isPlainRecord(raw)) throw badResponse();
  return raw;
}

// The body of a refusal: the route's own `{code, message}`, or the RPC wire form `{json: {code, message, data}}` that the app's procedures answer in.
async function failure(response: Response): Promise<LudyError> {
  const raw = await response.json().catch(() => null);
  const rawRecord = isPlainRecord(raw) ? raw : null;
  const body =
    rawRecord && Object.hasOwn(rawRecord, 'json') && isPlainRecord(rawRecord.json)
      ? rawRecord.json
      : rawRecord;
  const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
  const sanitizedCode =
    body && Object.hasOwn(body, 'code') && typeof body.code === 'string'
      ? sanitizeText(body.code, ERROR_CODE_MAX_CODE_POINTS)
      : '';
  const code = sanitizedCode !== '' ? sanitizedCode : 'HTTP_ERROR';
  const sanitizedMessage =
    body && Object.hasOwn(body, 'message') && typeof body.message === 'string'
      ? sanitizeText(body.message, ERROR_MESSAGE_MAX_CODE_POINTS)
      : '';
  const details = body && Object.hasOwn(body, 'data') ? body.data : undefined;
  return new LudyError(
    code,
    response.status,
    sanitizedMessage !== '' ? sanitizedMessage : `HTTP ${response.status}`,
    details,
    retryAfterMs,
  );
}

// A signed form's address: https, no credentials. Plain http is accepted only when the configured Ludy address is itself
// plain http on localhost (a stack on the member's own machine), and then only for localhost.
export function assertGrantUrl(value: string, address: string): URL {
  let url: URL;
  let base: URL;
  try {
    url = new URL(value);
    base = new URL(address);
  } catch {
    throw new Error('Refused: the upload address is not a plain https address');
  }
  const local = isLocalhost(url.hostname) && isLocalhost(base.hostname) && base.protocol === 'http:';
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username !== '' || url.password !== '') {
    throw new Error('Refused: the upload address is not a plain https address');
  }
  return url;
}

export interface Uploaded {
  fileId: string;
}

export interface NoteClipInput {
  title: string;
  body?: string;
  tags?: readonly string[];
  sourceUrl?: string | null;
}

export interface NoteWritten {
  noteId: string;
  revision: number;
}

export interface TodoQuickCaptureInput {
  title: string;
  details?: string;
  dueOn?: string | null;
  sourceUrl?: string | null;
}

export interface TodoWritten {
  todoId: string;
  revision: number;
}

export interface LinkTargetOption {
  id: string;
  name: string;
}

export interface MeetingLinkTargets {
  projects: LinkTargetOption[];
  parties: LinkTargetOption[];
}

const MAX_LINK_TARGETS = 20;
const LINK_TARGET_NAME_MAX_CODE_POINTS = 200;
// Replace tab/newline/Unicode line separators with a space before stripping other C0/C1 controls and bidi controls.
const TEXT_BREAK_RE = /[\t\n\r\u2028\u2029]+/gu;
const TEXT_DISALLOWED_RE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;

function sanitizeText(raw: string, maxCodePoints: number): string {
  const wellFormed = typeof raw.toWellFormed === 'function' ? raw.toWellFormed() : raw;
  const cleaned = wellFormed
    .replace(TEXT_BREAK_RE, ' ')
    .replace(TEXT_DISALLOWED_RE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (cleaned === '') return '';
  let out = '';
  let count = 0;
  for (const ch of cleaned) {
    if (count >= maxCodePoints) break;
    out += ch;
    count += 1;
  }
  return out.trim();
}

export function sanitizeLinkTargetName(raw: string): string {
  return sanitizeText(raw, LINK_TARGET_NAME_MAX_CODE_POINTS);
}

function readLinkTargetList(raw: unknown): LinkTargetOption[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LINK_TARGETS) return null;
  const out: LinkTargetOption[] = [];
  const seen = new Set<string>();
  for (const row of raw) {
    if (!isPlainRecord(row)) return null;
    const { id, name } = row;
    if (typeof id !== 'string' || !LINK_TARGET_UUID_RE.test(id)) return null;
    if (typeof name !== 'string') return null;
    const trimmed = sanitizeLinkTargetName(name);
    const seenKey = id.toLowerCase();
    if (trimmed === '' || seen.has(seenKey)) continue;
    seen.add(seenKey);
    out.push({ id, name: trimmed });
  }
  return out;
}

export function readLinkTargets(raw: unknown): MeetingLinkTargets | null {
  if (!isPlainRecord(raw)) return null;
  const body = Object.hasOwn(raw, 'json') ? raw.json : raw;
  if (!isPlainRecord(body)) return null;
  const { projects, parties } = body;
  const parsedProjects = readLinkTargetList(projects);
  const parsedParties = readLinkTargetList(parties);
  if (!parsedProjects || !parsedParties) return null;
  return { projects: parsedProjects, parties: parsedParties };
}

export interface MeetingCreate {
  title: string;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  keepVideo: boolean;
  consentMethod: ConsentMethod;
  // The version of the recording notice text this popup showed; the server stores it on the meeting (A1, #3159).
  consentNoticeVersion?: string;
  // Live notes (ADR-0052 L4a): the server defaults to off.
  liveNotes: boolean;
  // Built-in Vietnamese minutes template code (#8979); only the 5 built-in codes are accepted.
  summaryTemplate?: BuiltInSummaryTemplate;
  // The address of the tab being recorded, when the browser gave it (ADR-0055 slice 1, #4123): the server reads which call it names, so a second capture of the same call is refused. Never stored.
  joinUrl?: string;
  // Optional pre-tag links selected by the member before starting (#8723).
  projectId?: string;
  partyId?: string;
}

// The server's answer to a heartbeat: whether this capture still holds its call. False never stops the recording.
export interface CaptureBeat {
  open: boolean;
}

export interface NotesAppendInput {
  meetingId: string;
  elapsedSeconds: number;
  text?: string;
}

export interface NotesAppended {
  meetingId: string;
  saved: true;
  updatedAt: string;
}

export type ExtensionMeetingStatusResult =
  | {
      state: 'found';
      meetingId: string;
      status: MeetingServerStatus;
      keepVideo: boolean;
      liveNotes: boolean;
      hasAudio: boolean;
      hasVideo: boolean;
      lengthSeconds: number | null;
    }
  | { state: 'not_found' }
  | { state: 'unauthorized' }
  | { state: 'unknown' };

const VALID_MEETING_SERVER_STATUSES: ReadonlySet<string> = new Set<MeetingServerStatus>([
  'ready',
  'processing',
  'completed',
  'error',
]);

export interface Client {
  config(options?: { signal?: AbortSignal }): Promise<{ uploads: 'presigned' | 'direct'; modules?: readonly string[] }>;
  exchangeCode(code: string, codeVerifier: string): Promise<ExchangeCodeResponse>;
  me(options?: { signal?: AbortSignal }): Promise<Me>;
  // The member's next calendar meetings (B2, the agenda scope): null when the answer is not the expected shape. Throws LudyError with the HTTP status (403 when the token lacks the scope).
  agendaNext(): Promise<AgendaNext | null>;
  // Pre-meeting prep summary for the member's upcoming calendar meetings (#8914, agenda scope): up to 3 prior published decisions and 3 open actions per event.
  agendaPrep(): Promise<AgendaPrep | null>;
  // Active projects and recently linked customers the member may pre-tag a recording with (#8723). Returns null gracefully on older servers or errors.
  linkTargets(options?: { signal?: AbortSignal }): Promise<MeetingLinkTargets | null>;
  clipNote(input: NoteClipInput): Promise<NoteWritten>;
  quickCaptureTodo(input: TodoQuickCaptureInput): Promise<TodoWritten>;
  createMeeting(input: MeetingCreate): Promise<{ meetingId: string }>;
  // One piece of the audio of a live-notes meeting; throws LudyError with the HTTP status (the live sender retries or gives up by it).
  sendLiveChunk(input: { meetingId: string; seq: number; lengthSeconds: number; blob: Blob }): Promise<void>;
  // The capture is alive (every 30 seconds), or over when `end` is set because the member stopped (ADR-0055 slice 1, #4123). Callers never fail on it.
  captureHeartbeat(input: { meetingId: string; end?: boolean }): Promise<CaptureBeat>;
  // Reads the live server processing status of a meeting recorded by this extension token (#8684).
  extensionMeetingStatus(meetingId: string, options?: { signal?: AbortSignal }): Promise<ExtensionMeetingStatusResult>;
  // Verifies whether the active token owns an unscoped legacy meeting before showing local pending media (#4725).
  extensionMeetingOwned(meetingId: string, options?: { signal?: AbortSignal }): Promise<'owned' | 'not_owned' | 'unknown'>;
  // `stopReason`: the recording stopped without the member's click (A1, #3159); the server keeps the code on the meeting.
  // The recording ended and no media will reach the server (nothing saved, the upload failed, the capture failed to start): the meeting gets its end time
  // and the code, once, so the app's recording chip lets go (#3196). The server ignores it when the meeting already has a recording; callers never fail on it.
  recordingStopped(input: { meetingId: string; reason?: RecordingStopReason; lengthSeconds?: number }): Promise<void>;
  // Appends one timestamped quick note or bookmark line to the recorder's private notes of an active meeting this token created; write-only (#8827).
  appendMeetingNote(input: NotesAppendInput, options?: { signal?: AbortSignal }): Promise<NotesAppended>;
  uploadMedia(input: { meetingId: string; kind: 'audio' | 'video'; file: File; lengthSeconds: number; uploads: 'presigned' | 'direct'; stopReason?: RecordingStopReason; signal?: AbortSignal }): Promise<Uploaded>;
}

function resolveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(MAX_TIMER_DELAY_MS, Math.ceil(value))
    : fallback;
}

export function createClient(
  apiAddress: string,
  token: string | null,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  clientOptions?: ClientOptions,
): Client {
  const normalizedToken = normalizeBearerToken(token);
  const requestTimeoutMs = resolveTimeout(clientOptions?.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const uploadTimeoutMs = resolveTimeout(clientOptions?.uploadTimeoutMs, DEFAULT_UPLOAD_TIMEOUT_MS);
  const call = async (path: string, init: RequestInit = {}, auth = true, timeoutMs = requestTimeoutMs): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (auth) {
      if (normalizedToken === null) throw new LudyError('NOT_SIGNED_IN', 401, 'Chưa đăng nhập');
      headers.set('authorization', `Bearer ${normalizedToken}`);
    }
    const url = ludyUrl(apiAddress, path);
    const composed = composeTimeoutSignal(init.signal, timeoutMs);
    try {
      // `redirect: 'error'`: a proxy that answers with a redirect must not send the token (or the request) to another
      // origin; older Chromium within minimum_chrome_version may forward Authorization across origins.
      const response = await fetchImpl(url, {
        ...init,
        headers,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: composed.signal,
      });
      if (!response.ok) throw await failure(response);
      return response;
    } finally {
      composed.cleanup();
    }
  };
  const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  // A busy server answers 429 or 503 with Retry-After: the same request is made again, a few times.
  const retryWhileBusy = async <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) throw abortReason(signal);
      try {
        return await run();
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal);
        if (!(error instanceof LudyError) || (error.status !== 429 && error.status !== 503) || attempt >= 4) throw error;
        const backoffMs = 1000 * 2 ** attempt;
        const retryAfterMs =
          typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
            ? Math.min(MAX_RETRY_AFTER_MS, Math.round(error.retryAfterMs))
            : 0;
        const waitMs = Math.max(backoffMs, retryAfterMs);
        await sleepWithSignal(waitMs, signal);
      }
    }
  };
  const readExtensionMeetingStatus = async (
    meetingId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ExtensionMeetingStatusResult> => {
    if (!isCanonicalUuid(meetingId)) {
      return { state: 'unknown' };
    }
    try {
      const res = await call('/api/rpc/meetings/extensionStatus', {
        ...json({ json: { meetingId } }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const raw = await res.json().catch(() => null);
      const status = isPlainRecord(raw) && isPlainRecord(raw.json) ? raw.json : null;
      if (
        !status ||
        !isCanonicalUuid(status.meetingId) ||
        status.meetingId.toLowerCase() !== meetingId.toLowerCase() ||
        typeof status.status !== 'string' ||
        !VALID_MEETING_SERVER_STATUSES.has(status.status) ||
        typeof status.keepVideo !== 'boolean' ||
        typeof status.liveNotes !== 'boolean' ||
        typeof status.hasAudio !== 'boolean' ||
        typeof status.hasVideo !== 'boolean'
      ) {
        return { state: 'unknown' };
      }
      const lengthSeconds =
        typeof status.lengthSeconds === 'number' && Number.isFinite(status.lengthSeconds) && status.lengthSeconds >= 0
          ? Math.min(MAX_LENGTH_SECONDS, Math.round(status.lengthSeconds))
          : null;
      return {
        state: 'found',
        meetingId,
        status: status.status as MeetingServerStatus,
        keepVideo: status.keepVideo,
        liveNotes: status.liveNotes,
        hasAudio: status.hasAudio,
        hasVideo: status.hasVideo,
        lengthSeconds,
      };
    } catch (error) {
      if (error instanceof LudyError) {
        if (error.status === 404) return { state: 'not_found' };
        if (error.status === 401) return { state: 'unauthorized' };
      }
      return { state: 'unknown' };
    }
  };
  return {
    async config(options) {
      const body = (await readJsonBody(await call('/api/config', options?.signal ? { signal: options.signal } : {}, false))) as { uploads?: unknown; modules?: unknown };
      const uploads = body.uploads === 'presigned' ? 'presigned' : 'direct';
      if (!Array.isArray(body.modules)) return { uploads };
      const modules: string[] = [];
      const scanLimit = Math.min(body.modules.length, MAX_CONFIG_MODULES * 4);
      for (let i = 0; i < scanLimit && modules.length < MAX_CONFIG_MODULES; i += 1) {
        const entry = body.modules[i];
        if (typeof entry !== 'string') continue;
        const trimmed = entry.trim();
        if (trimmed === '' || CONTROL_CHAR_RE.test(trimmed)) continue;
        modules.push(trimmed);
      }
      return { uploads, modules };
    },
    async exchangeCode(code, codeVerifier) {
      return readExchangeCodeResponse(await readJsonBody(await call('/api/extension/token', json({ code, codeVerifier }), false)));
    },
    async me(options) {
      return readMeResponse(await readJsonBody(await call('/api/extension/me', options?.signal ? { signal: options.signal } : {})));
    },
    async agendaNext() {
      return readAgendaNext(await readJsonBody(await call('/api/rpc/meetings/agenda/next', json({ json: {} }))));
    },
    async agendaPrep() {
      return readAgendaPrep(await readJsonBody(await call('/api/rpc/meetings/agenda/prep', json({ json: {} }))));
    },
    async linkTargets(options) {
      try {
        const res = await call('/api/rpc/meetings/linkTargets', {
          ...json({ json: {} }),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        return readLinkTargets(await res.json().catch(() => null));
      } catch {
        return null;
      }
    },
    async clipNote(input) {
      const title = assertNonEmptyTitle(input?.title);
      const payload = {
        json: {
          title,
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
          ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
        },
      };
      const out = (await readJsonBody(await call('/api/rpc/notes/clip', json(payload)))) as { json?: unknown };
      const body = isPlainRecord(out.json) ? out.json : null;
      if (!body || !isCanonicalUuid(body.noteId) || !isNonNegativeSafeInt(body.revision)) {
        throw badResponse();
      }
      return { noteId: body.noteId, revision: body.revision };
    },
    async quickCaptureTodo(input) {
      const title = assertNonEmptyTitle(input?.title);
      const payload = {
        json: {
          title,
          ...(input.details !== undefined ? { details: input.details } : {}),
          ...(input.dueOn ? { dueOn: input.dueOn } : {}),
          ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
        },
      };
      const out = (await readJsonBody(await call('/api/rpc/notes/todos/quickCapture', json(payload)))) as { json?: unknown };
      const body = isPlainRecord(out.json) ? out.json : null;
      if (!body || !isCanonicalUuid(body.todoId) || !isNonNegativeSafeInt(body.revision)) {
        throw badResponse();
      }
      return { todoId: body.todoId, revision: body.revision };
    },
    async createMeeting(input) {
      const title = assertNonEmptyTitle(input?.title);
      const projectId = input.projectId !== undefined ? assertCanonicalUuid(input.projectId, 'projectId') : undefined;
      const partyId = input.partyId !== undefined ? assertCanonicalUuid(input.partyId, 'partyId') : undefined;
      // oRPC's wire format: the input in `json`. Language and visibility default to Vietnamese and attendees-only when omitted.
      const body = {
        json: {
          title,
          language: normalizeMeetingLanguage(input.language),
          visibility: normalizeMeetingVisibility(input.visibility),
          keepVideo: input.keepVideo,
          consentMethod: input.consentMethod,
          ...(input.consentNoticeVersion ? { consentNoticeVersion: input.consentNoticeVersion } : {}),
          liveNotes: input.liveNotes,
          ...(input.summaryTemplate !== undefined ? { summaryTemplate: normalizeSummaryTemplate(input.summaryTemplate) } : {}),
          ...(input.joinUrl ? { capture: { joinUrl: input.joinUrl } } : {}),
          ...(projectId !== undefined ? { projectId } : {}),
          ...(partyId !== undefined ? { partyId } : {}),
        },
      };
      const out = (await readJsonBody(await call('/api/rpc/meetings/create', json(body)))) as { json?: unknown };
      const result = isPlainRecord(out.json) ? out.json : null;
      if (!result || !isCanonicalUuid(result.meetingId)) throw badResponse();
      return { meetingId: result.meetingId };
    },
    async sendLiveChunk({ meetingId, seq, lengthSeconds, blob }) {
      const safeMeetingId = assertCanonicalUuid(meetingId, 'meetingId');
      if (!blob || typeof blob.size !== 'number' || !Number.isFinite(blob.size) || blob.size <= 0) {
        throw invalidInput('Media chunk must not be empty');
      }
      const query = new URLSearchParams({
        seq: String(clampNonNegativeInt(seq)),
        lengthSeconds: String(clampNonNegativeInt(lengthSeconds, MAX_LENGTH_SECONDS)),
      });
      // The recorder's type carries codecs ("audio/webm;codecs=opus"): the route wants the plain audio type.
      const base = (blob.type ?? '').split(';')[0]!.trim().toLowerCase();
      const type = /^audio\/[\w.+-]+$/.test(base) ? base : 'application/octet-stream';
      const res = await call(`/api/meetings/${encodeURIComponent(safeMeetingId)}/live-chunk?${query.toString()}`, { method: 'POST', headers: { 'content-type': type }, body: blob });
      await cancelBody(res);
    },
    async captureHeartbeat({ meetingId, end }) {
      const safeMeetingId = assertCanonicalUuid(meetingId, 'meetingId');
      const out = (await readJsonBody(await call('/api/rpc/meetings/captureHeartbeat', json({ json: { meetingId: safeMeetingId, ...(end ? { end: true } : {}) } })))) as { json?: { open?: unknown } };
      return { open: out.json?.open === true };
    },
    extensionMeetingStatus: readExtensionMeetingStatus,
    async extensionMeetingOwned(meetingId, options) {
      const result = await readExtensionMeetingStatus(meetingId, options);
      if (result.state === 'found') return 'owned';
      if (result.state === 'not_found') return 'not_owned';
      return 'unknown';
    },
    async recordingStopped({ meetingId, reason, lengthSeconds }) {
      const safeMeetingId = assertCanonicalUuid(meetingId, 'meetingId');
      const res = await call(
        '/api/rpc/meetings/recordingStopped',
        json({
          json: {
            meetingId: safeMeetingId,
            ...(reason ? { reason } : {}),
            ...(lengthSeconds !== undefined ? { lengthSeconds: clampNonNegativeInt(lengthSeconds, MAX_LENGTH_SECONDS) } : {}),
          },
        }),
      );
      await cancelBody(res);
    },
    async appendMeetingNote({ meetingId, elapsedSeconds, text }, options) {
      const safeMeetingId = assertCanonicalUuid(meetingId, 'meetingId');
      const clampedSeconds = clampNonNegativeInt(elapsedSeconds, MAX_LENGTH_SECONDS);
      const payload = {
        json: {
          meetingId: safeMeetingId,
          elapsedSeconds: clampedSeconds,
          ...(text !== undefined ? { text } : {}),
        },
      };
      const signal = options?.signal;
      const res = await retryWhileBusy(
        () => call('/api/rpc/meetings/notesAppend', { ...json(payload), ...(signal ? { signal } : {}) }),
        signal,
      );
      const out = (await readJsonBody(res)) as { json?: unknown };
      const body = isPlainRecord(out.json) ? out.json : null;
      if (
        !body ||
        !isCanonicalUuid(body.meetingId) ||
        body.meetingId.toLowerCase() !== safeMeetingId.toLowerCase() ||
        body.saved !== true ||
        !isNonEmptyString(body.updatedAt)
      ) {
        throw badResponse();
      }
      return { meetingId: safeMeetingId, saved: true, updatedAt: body.updatedAt };
    },
    async uploadMedia({ meetingId, kind, file, lengthSeconds, uploads, stopReason, signal }) {
      const safeMeetingId = assertCanonicalUuid(meetingId, 'meetingId');
      if (kind !== 'audio' && kind !== 'video') {
        throw invalidInput('Invalid media kind');
      }
      if (!file || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) {
        throw invalidInput('Media file must not be empty');
      }
      const purpose = kind === 'audio' ? 'meeting_audio' : 'meeting_video';
      const safeLengthSeconds = clampNonNegativeInt(lengthSeconds, MAX_LENGTH_SECONDS);
      if (uploads === 'presigned') {
        const grantRes = await retryWhileBusy(
          () => call('/api/files/uploads', { ...json({ purpose }), ...(signal ? { signal } : {}) }),
          signal,
        );
        const grant = readUploadGrant(await readJsonBody(grantRes));
        const target = assertGrantUrl(grant.url, apiAddress);
        if (signal?.aborted) throw abortReason(signal);
        // A transient storage blip (429, 5xx, network) is tried again a few times with a fresh form and timeout per attempt;
        // a permanent refusal (other 4xx), an abort or a timeout ends at once.
        let stored: Response | null = null;
        for (let attempt = 0; ; attempt += 1) {
          const form = new FormData();
          for (const [name, value] of Object.entries(grant.fields)) form.append(name, value);
          // The file goes last: S3 ignores fields after it.
          form.append('file', file);
          const composed = composeTimeoutSignal(signal, uploadTimeoutMs);
          try {
            stored = await fetchImpl(target.toString(), {
              method: 'POST',
              body: form,
              credentials: 'omit',
              redirect: 'error',
              signal: composed.signal,
            }).catch((error: unknown) => {
              if (composed.signal.aborted) throw error;
              return null;
            });
          } finally {
            composed.cleanup();
          }
          if (stored?.ok) {
            await cancelBody(stored);
            break;
          }
          const status = stored?.status ?? 0;
          const retryAfterMs = stored ? parseRetryAfterMs(stored.headers?.get?.('retry-after') ?? null) : undefined;
          await cancelBody(stored);
          const transient = status === 0 || status === 429 || status >= 500;
          if (!transient || attempt >= STORAGE_UPLOAD_RETRIES) break;
          const safeRetryAfter =
            retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
              ? Math.min(MAX_RETRY_AFTER_MS, Math.round(retryAfterMs))
              : 0;
          await sleepWithSignal(Math.max(1000 * 2 ** attempt, safeRetryAfter), signal);
        }
        if (!stored?.ok) throw new LudyError('STORAGE_UPLOAD_FAILED', stored?.status ?? 0, 'Không tải được tệp lên kho lưu trữ');
        const doneRes = await retryWhileBusy(
          () =>
            call(
              `/api/meetings/${encodeURIComponent(safeMeetingId)}/media`,
              {
                ...json({ uploadId: grant.uploadId, kind, lengthSeconds: safeLengthSeconds, ...(stopReason ? { stopReason } : {}) }),
                ...(signal ? { signal } : {}),
              },
              true,
              uploadTimeoutMs,
            ),
          signal,
        );
        return readUploaded(await readJsonBody(doneRes));
      }
      // The file itself as the body (#2780), sealed by the server as it arrives; the kind and length are in the query.
      const query = new URLSearchParams({ kind, lengthSeconds: String(safeLengthSeconds) });
      if (stopReason) query.set('stopReason', stopReason);
      const baseType = (file.type ?? '').split(';')[0]!.trim().toLowerCase();
      const type = /^(?:audio|video)\/[\w.+-]+$/.test(baseType) ? baseType : 'application/octet-stream';
      const doneRes = await retryWhileBusy(
        () =>
          call(
            `/api/meetings/${encodeURIComponent(safeMeetingId)}/media?${query.toString()}`,
            {
              method: 'POST',
              headers: { 'content-type': type },
              body: file,
              ...(signal ? { signal } : {}),
            },
            true,
            uploadTimeoutMs,
          ),
        signal,
      );
      return readUploaded(await readJsonBody(doneRes));
    },
  };
}
