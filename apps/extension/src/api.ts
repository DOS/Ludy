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
import { isRecordingStopReason, type RecordingStopReason } from '@ludy/meeting-recorder';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_HEADER_LENGTH = 128;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const ERROR_CODE_MAX_CODE_POINTS = 100;
const ERROR_MESSAGE_MAX_CODE_POINTS = 300;
const MAX_ORG_NAME_CODE_POINTS = 200;
const MAX_IDENTIFIER_LENGTH = 2048;
const MAX_TIMESTAMP_LENGTH = 64;
const MAX_GRANT_URL_LENGTH = 16_384;
const MIN_RAW_TEXT_SCAN_UNITS = 16_384;
const MAX_UPLOAD_GRANT_FIELDS = 64;
const MAX_SCOPES = 64;
const MAX_FEATURES = 128;
const MAX_CONFIG_MODULES = 64;
const MAX_LENGTH_SECONDS = 86_400;
const LINK_TARGET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;
// Strict disallow list for identifiers, URLs, timestamps, and field keys:
// controls (\p{Cc}), invisible/format/bidi (\p{Cf}), lone UTF-16 surrogates (\p{Cs}),
// variation selectors (\uFE00-\uFE0F, \u{E0100}-\u{E01EF}, \u180B-\u180F),
// invisible fillers (\u034F, \u115F, \u1160, \u2800, \u3164, \uFFA0),
// line/paragraph separators (\u2028, \u2029), interlinear annotations (\uFFF9-\uFFFB),
// and Unicode Tag characters (\u{E0000}-\u{E007F}).
const IDENTIFIER_DISALLOWED_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\p{Variation_Selector})/u;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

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
  if (
    typeof header !== 'string' ||
    header.length === 0 ||
    header.length > MAX_RETRY_AFTER_HEADER_LENGTH ||
    IDENTIFIER_DISALLOWED_RE.test(header)
  ) {
    return undefined;
  }
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1000)));
  }
  // Reject non-date tokens like "-5" or "foo 1" that V8 Date.parse accepts; every HTTP-date includes a clock time.
  if (!trimmed.includes(':')) return undefined;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return undefined;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(parsedMs - nowMs)));
}

const STORAGE_UPLOAD_RETRIES = 2;
const UPLOAD_STEP_TRANSIENT_RETRIES = 4;
const TRANSIENT_UPLOAD_HTTP_STATUSES: ReadonlySet<number> = new Set([0, 408, 429, 500, 502, 503, 504]);

function safeReadErrorName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  try {
    const name = (error as { name?: unknown }).name;
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  }
}

export function isAbortError(error: unknown): boolean {
  return safeReadErrorName(error) === 'AbortError';
}

export function isTimeoutError(error: unknown): boolean {
  return safeReadErrorName(error) === 'TimeoutError';
}

// Classifies errors that warrant an automatic retry with exponential backoff (network drops, 408/429/5xx, timeouts).
// Permanent 4xx rejections, malformed server payloads (BAD_RESPONSE), invalid inputs, auth errors, and caller aborts never retry.
export function isTransientUploadError(error: unknown): boolean {
  try {
    if (isAbortError(error)) return false;
    if (isTimeoutError(error)) return true;
    if (error instanceof LudyError) {
      if (error.code === 'BAD_RESPONSE' || error.code === 'INVALID_INPUT' || error.code === 'NOT_SIGNED_IN') {
        return false;
      }
      return TRANSIENT_UPLOAD_HTTP_STATUSES.has(error.status);
    }
    return error instanceof TypeError;
  } catch {
    return false;
  }
}

export function isAuthUploadError(error: unknown): boolean {
  try {
    return (
      error instanceof LudyError &&
      (error.status === 401 || error.status === 403 || error.code === 'NOT_SIGNED_IN')
    );
  } catch {
    return false;
  }
}

export function retryAfterMsFromError(error: unknown): number {
  try {
    if (
      error instanceof LudyError &&
      typeof error.retryAfterMs === 'number' &&
      Number.isFinite(error.retryAfterMs) &&
      error.retryAfterMs > 0
    ) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(error.retryAfterMs));
    }
    return 0;
  } catch {
    return 0;
  }
}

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

type PropReadResult =
  | { ok: true; present: true; value: unknown }
  | { ok: true; present: false; value: undefined }
  | { ok: false };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnProp(record: Record<string, unknown>, key: string): PropReadResult {
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function safeOwnKeys(record: Record<string, unknown>, maxKeys: number): string[] | null {
  try {
    const keys = Object.keys(record);
    return keys.length <= maxKeys ? keys : null;
  } catch {
    return null;
  }
}

function safeArrayLength(value: unknown): number | null {
  try {
    if (!Array.isArray(value)) return null;
    const len = value.length;
    return typeof len === 'number' && Number.isInteger(len) && len >= 0 && len <= 0xffff_ffff ? len : null;
  } catch {
    return null;
  }
}

function readOwnArrayElement(arr: readonly unknown[], index: number): PropReadResult {
  try {
    if (!Object.hasOwn(arr, index)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: arr[index] };
  } catch {
    return { ok: false };
  }
}

function readSafeStatus(response: Response | null | undefined): number {
  if (!response) return 0;
  try {
    const rawStatus: unknown = response.status;
    return typeof rawStatus === 'number' && Number.isSafeInteger(rawStatus) && rawStatus >= 0 ? rawStatus : 0;
  } catch {
    return 0;
  }
}

function readRetryAfterHeader(response: Response | null | undefined): number | undefined {
  if (!response) return undefined;
  let headerValue: unknown = null;
  try {
    headerValue = response.headers?.get?.('retry-after') ?? null;
  } catch {
    headerValue = null;
  }
  return parseRetryAfterMs(typeof headerValue === 'string' ? headerValue : null);
}

function readSignalOption(options: unknown): AbortSignal | undefined {
  if (!isPlainRecord(options)) return undefined;
  const prop = readOwnProp(options, 'signal');
  if (!prop.ok) return undefined;
  try {
    return prop.value instanceof AbortSignal ? prop.value : undefined;
  } catch {
    return undefined;
  }
}

function isSafeIdentifierString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IDENTIFIER_LENGTH &&
    value.trim() === value &&
    !IDENTIFIER_DISALLOWED_RE.test(value)
  );
}

function hasUnsafeUrlInput(value: unknown): boolean {
  return (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_GRANT_URL_LENGTH ||
    value !== value.trim() ||
    IDENTIFIER_DISALLOWED_RE.test(value)
  );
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
  if (typeof value !== 'string') {
    throw invalidInput('Title must be a non-empty string');
  }
  if (stripDisallowedText(value) === '') {
    throw invalidInput('Title must be a non-empty string');
  }
  return value.trim().normalize('NFC');
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInGregorianMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function isFiniteTimestampString(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_TIMESTAMP_LENGTH ||
    value !== value.trim() ||
    IDENTIFIER_DISALLOWED_RE.test(value)
  ) {
    return false;
  }
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInGregorianMonth(year, month)) {
    return false;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (match[8] !== undefined && match[9] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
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
  const len = safeArrayLength(raw);
  if (len === null || len > MAX_SCOPES) throw badResponse();
  const arr = raw as readonly unknown[];
  const scopes: string[] = [];
  for (let i = 0; i < len; i += 1) {
    const item = readOwnArrayElement(arr, i);
    if (!item.ok || !item.present || !isSafeIdentifierString(item.value)) throw badResponse();
    scopes.push(item.value);
  }
  return scopes;
}

export function readExchangeCodeResponse(raw: unknown): ExchangeCodeResponse {
  if (!isPlainRecord(raw)) throw badResponse();
  const tokenProp = readOwnProp(raw, 'token');
  const tokenIdProp = readOwnProp(raw, 'tokenId');
  const orgIdProp = readOwnProp(raw, 'orgId');
  const scopesProp = readOwnProp(raw, 'scopes');
  const expiresAtProp = readOwnProp(raw, 'expiresAt');
  if (!tokenProp.ok || !tokenIdProp.ok || !orgIdProp.ok || !scopesProp.ok || !expiresAtProp.ok) {
    throw badResponse();
  }
  const token = tokenProp.value;
  const tokenId = tokenIdProp.value;
  const orgId = orgIdProp.value;
  const scopes = scopesProp.value;
  const expiresAt = expiresAtProp.value;
  const normalizedToken = typeof token === 'string' ? normalizeBearerToken(token) : null;
  if (
    normalizedToken === null ||
    normalizedToken !== token ||
    !isSafeIdentifierString(orgId) ||
    !isFiniteTimestampString(expiresAt) ||
    (tokenId !== undefined && !isSafeIdentifierString(tokenId))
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
  const tokenIdProp = readOwnProp(raw, 'tokenId');
  const orgIdProp = readOwnProp(raw, 'orgId');
  const orgNameProp = readOwnProp(raw, 'orgName');
  const scopesProp = readOwnProp(raw, 'scopes');
  const expiresAtProp = readOwnProp(raw, 'expiresAt');
  const featuresProp = readOwnProp(raw, 'features');
  if (!tokenIdProp.ok || !orgIdProp.ok || !orgNameProp.ok || !scopesProp.ok || !expiresAtProp.ok || !featuresProp.ok) {
    throw badResponse();
  }
  const tokenId = tokenIdProp.value;
  const orgId = orgIdProp.value;
  const orgName = orgNameProp.value;
  const scopes = scopesProp.value;
  const expiresAt = expiresAtProp.value;
  const features = featuresProp.value;
  if (
    !isSafeIdentifierString(tokenId) ||
    !isSafeIdentifierString(orgId) ||
    !isFiniteTimestampString(expiresAt) ||
    (orgName !== undefined && orgName !== null && typeof orgName !== 'string') ||
    !isPlainRecord(features)
  ) {
    throw badResponse();
  }
  const validatedScopes = readScopes(scopes);
  const featureKeys = safeOwnKeys(features, MAX_FEATURES);
  if (featureKeys === null) throw badResponse();
  const validatedFeatures = Object.create(null) as Record<string, boolean>;
  for (let i = 0; i < featureKeys.length; i += 1) {
    const key = featureKeys[i]!;
    const valueProp = readOwnProp(features, key);
    if (!valueProp.ok || typeof valueProp.value !== 'boolean') throw badResponse();
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    validatedFeatures[key] = valueProp.value;
  }
  let normalizedOrgName: string | null | undefined;
  if (orgName === undefined) {
    normalizedOrgName = undefined;
  } else if (orgName === null) {
    normalizedOrgName = null;
  } else {
    const cleanedOrgName = sanitizeText(orgName, MAX_ORG_NAME_CODE_POINTS);
    normalizedOrgName = cleanedOrgName !== '' ? cleanedOrgName : null;
  }
  return {
    tokenId,
    orgId,
    ...(normalizedOrgName !== undefined ? { orgName: normalizedOrgName } : {}),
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
  const uploadIdProp = readOwnProp(raw, 'uploadId');
  const urlProp = readOwnProp(raw, 'url');
  const fieldsProp = readOwnProp(raw, 'fields');
  if (!uploadIdProp.ok || !urlProp.ok || !fieldsProp.ok) throw badResponse();
  const uploadId = uploadIdProp.value;
  const url = urlProp.value;
  const fields = fieldsProp.value;
  if (!isSafeIdentifierString(uploadId) || hasUnsafeUrlInput(url) || !isPlainRecord(fields)) {
    throw badResponse();
  }
  const safeUrl = url as string;
  try {
    new URL(safeUrl);
  } catch {
    throw badResponse();
  }
  const fieldKeys = safeOwnKeys(fields, MAX_UPLOAD_GRANT_FIELDS);
  if (fieldKeys === null) throw badResponse();
  const validatedFields = Object.create(null) as Record<string, string>;
  for (let i = 0; i < fieldKeys.length; i += 1) {
    const key = fieldKeys[i]!;
    const trimmedKey = key.trim();
    if (
      trimmedKey === '' ||
      trimmedKey !== key ||
      IDENTIFIER_DISALLOWED_RE.test(key) ||
      UNSAFE_OBJECT_KEYS.has(trimmedKey) ||
      trimmedKey.toLowerCase() === 'file'
    ) {
      throw badResponse();
    }
    const valueProp = readOwnProp(fields, key);
    if (!valueProp.ok || typeof valueProp.value !== 'string') {
      throw badResponse();
    }
    validatedFields[trimmedKey] = valueProp.value;
  }
  return { uploadId, url: safeUrl, fields: validatedFields };
}

function readUploaded(raw: unknown): Uploaded {
  if (!isPlainRecord(raw)) throw badResponse();
  const fileIdProp = readOwnProp(raw, 'fileId');
  if (!fileIdProp.ok || !isCanonicalUuid(fileIdProp.value)) throw badResponse();
  return { fileId: fileIdProp.value };
}

// A 200 that is not a JSON object (a captive portal's HTML, a proxy's error page) is a bad reply, never a raw SyntaxError.
async function readJsonBody(response: Response): Promise<Record<string, unknown>> {
  let raw: unknown = null;
  try {
    raw = await response.json();
  } catch {
    raw = null;
  }
  if (!isPlainRecord(raw)) throw badResponse();
  return raw;
}

// The body of a refusal: the route's own `{code, message}`, or the RPC wire form `{json: {code, message, data}}` that the app's procedures answer in.
async function failure(response: Response): Promise<LudyError> {
  const status = readSafeStatus(response);
  let raw: unknown = null;
  try {
    raw = await response.json();
  } catch {
    raw = null;
  }
  const rawRecord = isPlainRecord(raw) ? raw : null;
  const jsonProp = rawRecord ? readOwnProp(rawRecord, 'json') : null;
  const body =
    jsonProp && !jsonProp.ok
      ? null
      : jsonProp && jsonProp.present && isPlainRecord(jsonProp.value)
        ? jsonProp.value
        : rawRecord;
  const retryAfterMs = readRetryAfterHeader(response);
  const codeProp = body ? readOwnProp(body, 'code') : null;
  const sanitizedCode =
    codeProp && codeProp.ok && typeof codeProp.value === 'string'
      ? sanitizeText(codeProp.value, ERROR_CODE_MAX_CODE_POINTS)
      : '';
  const code = sanitizedCode !== '' ? sanitizedCode : 'HTTP_ERROR';
  const messageProp = body ? readOwnProp(body, 'message') : null;
  const sanitizedMessage =
    messageProp && messageProp.ok && typeof messageProp.value === 'string'
      ? sanitizeText(messageProp.value, ERROR_MESSAGE_MAX_CODE_POINTS)
      : '';
  const dataProp = body ? readOwnProp(body, 'data') : null;
  const details = dataProp && dataProp.ok && dataProp.present ? dataProp.value : undefined;
  return new LudyError(
    code,
    status,
    sanitizedMessage !== '' ? sanitizedMessage : `HTTP ${status}`,
    details,
    retryAfterMs,
  );
}

// A signed form's address: https, no credentials. Plain http is accepted only when the configured Ludy address is itself
// plain http on localhost (a stack on the member's own machine), and then only for localhost.
export function assertGrantUrl(value: string, address: string): URL {
  if (hasUnsafeUrlInput(value) || hasUnsafeUrlInput(address)) {
    throw new Error('Refused: the upload address is not a plain https address');
  }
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

export interface LiveAssembled {
  meetingId: string;
  fileId: string;
  pieces: number;
  missing: number[];
  lengthSeconds: number;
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
// Replace tab/newline/Unicode line separators with a space before stripping controls, bidi/format chars,
// lone UTF-16 surrogates, variation selectors, Hangul/Braille fillers, and Unicode Tags.
const TEXT_BREAK_RE = /[\t\n\r\u2028\u2029]+/gu;
// Strips all disallowed characters except U+200D (ZWJ), which is filtered next so interior emoji ZWJ sequences stay intact.
const TEXT_DISALLOWED_NON_ZWJ_RE =
  /(?:[\p{Cc}\p{Cs}\u034F\u115F\u1160\u180E\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\p{Variation_Selector}|(?!\u200D)\p{Cf})+/gu;
const NON_EMOJI_ZWJ_RE =
  /(?<!(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}))\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    count += 1;
  }
  return count;
}

function boundRawText(raw: string, maxRawUnits: number): string {
  if (raw.length <= maxRawUnits) return raw;
  let end = maxRawUnits;
  const prev = raw.charCodeAt(end - 1);
  const next = raw.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function stripDisallowedText(raw: string): string {
  return raw
    .replace(TEXT_BREAK_RE, ' ')
    .replace(TEXT_DISALLOWED_NON_ZWJ_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizeText(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string' || !Number.isFinite(maxCodePoints) || maxCodePoints <= 0) return '';
  const maxRawUnits = Math.max(Math.floor(maxCodePoints) * 16, MIN_RAW_TEXT_SCAN_UNITS);
  const cleaned = stripDisallowedText(boundRawText(raw, maxRawUnits));
  if (cleaned === '') return '';
  let out = '';
  let usedCodePoints = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(cleaned)) {
    const segCodePoints = countCodePoints(segment);
    if (usedCodePoints + segCodePoints > maxCodePoints) break;
    out += segment;
    usedCodePoints += segCodePoints;
  }
  return out.trim();
}

export function sanitizeLinkTargetName(raw: string): string {
  return sanitizeText(raw, LINK_TARGET_NAME_MAX_CODE_POINTS);
}

function readLinkTargetList(raw: unknown): LinkTargetOption[] | null {
  const len = safeArrayLength(raw);
  if (len === null || len > MAX_LINK_TARGETS) return null;
  const arr = raw as readonly unknown[];
  const out: LinkTargetOption[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < len; i += 1) {
    const item = readOwnArrayElement(arr, i);
    if (!item.ok || !item.present || !isPlainRecord(item.value)) return null;
    const idProp = readOwnProp(item.value, 'id');
    const nameProp = readOwnProp(item.value, 'name');
    if (!idProp.ok || !nameProp.ok) return null;
    const id = idProp.value;
    const name = nameProp.value;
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
  const jsonProp = readOwnProp(raw, 'json');
  if (!jsonProp.ok) return null;
  const body = jsonProp.present ? jsonProp.value : raw;
  if (!isPlainRecord(body)) return null;
  const projectsProp = readOwnProp(body, 'projects');
  const partiesProp = readOwnProp(body, 'parties');
  if (!projectsProp.ok || !partiesProp.ok) return null;
  const parsedProjects = readLinkTargetList(projectsProp.value);
  const parsedParties = readLinkTargetList(partiesProp.value);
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
  // Finalizes streamed live audio pieces on the server into the meeting's sealed recording without re-uploading a full blob (#13450).
  assembleLive?(input: { meetingId: string; finalize?: boolean; stopReason?: RecordingStopReason; expectedLengthSeconds?: number; signal?: AbortSignal }): Promise<LiveAssembled>;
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
  const optionsRecord = isPlainRecord(clientOptions) ? clientOptions : null;
  const reqTimeoutProp = optionsRecord ? readOwnProp(optionsRecord, 'requestTimeoutMs') : null;
  const uploadTimeoutProp = optionsRecord ? readOwnProp(optionsRecord, 'uploadTimeoutMs') : null;
  const requestTimeoutMs = resolveTimeout(
    reqTimeoutProp && reqTimeoutProp.ok && typeof reqTimeoutProp.value === 'number'
      ? reqTimeoutProp.value
      : undefined,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const uploadTimeoutMs = resolveTimeout(
    uploadTimeoutProp && uploadTimeoutProp.ok && typeof uploadTimeoutProp.value === 'number'
      ? uploadTimeoutProp.value
      : undefined,
    DEFAULT_UPLOAD_TIMEOUT_MS,
  );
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
        const retryAfterMs = retryAfterMsFromError(error);
        const waitMs = Math.max(backoffMs, retryAfterMs);
        await sleepWithSignal(waitMs, signal);
      }
    }
  };
  // Upload steps retry bounded transient network blips and 408/429/5xx responses (never BAD_RESPONSE, non-retryable 4xx,
  // caller aborts, or per-attempt upload timeouts which are left to outer upload retry / pending queue).
  const retryUploadStep = async <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) throw abortReason(signal);
      try {
        return await run();
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal);
        if (isTimeoutError(error) || !isTransientUploadError(error) || attempt >= UPLOAD_STEP_TRANSIENT_RETRIES) {
          throw error;
        }
        const backoffMs = 1000 * 2 ** attempt;
        const retryAfterMs = retryAfterMsFromError(error);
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
      const signal = readSignalOption(options);
      const res = await call('/api/rpc/meetings/extensionStatus', {
        ...json({ json: { meetingId } }),
        ...(signal ? { signal } : {}),
      });
      let raw: unknown = null;
      try {
        raw = await res.json();
      } catch {
        raw = null;
      }
      const rawJsonProp = isPlainRecord(raw) ? readOwnProp(raw, 'json') : null;
      const status =
        rawJsonProp && rawJsonProp.ok && isPlainRecord(rawJsonProp.value) ? rawJsonProp.value : null;
      if (!status) {
        return { state: 'unknown' };
      }
      const meetingIdProp = readOwnProp(status, 'meetingId');
      const statusProp = readOwnProp(status, 'status');
      const keepVideoProp = readOwnProp(status, 'keepVideo');
      const liveNotesProp = readOwnProp(status, 'liveNotes');
      const hasAudioProp = readOwnProp(status, 'hasAudio');
      const hasVideoProp = readOwnProp(status, 'hasVideo');
      const lengthSecondsProp = readOwnProp(status, 'lengthSeconds');
      if (
        !meetingIdProp.ok ||
        !statusProp.ok ||
        !keepVideoProp.ok ||
        !liveNotesProp.ok ||
        !hasAudioProp.ok ||
        !hasVideoProp.ok ||
        !lengthSecondsProp.ok ||
        !isCanonicalUuid(meetingIdProp.value) ||
        meetingIdProp.value.toLowerCase() !== meetingId.toLowerCase() ||
        typeof statusProp.value !== 'string' ||
        !VALID_MEETING_SERVER_STATUSES.has(statusProp.value) ||
        typeof keepVideoProp.value !== 'boolean' ||
        typeof liveNotesProp.value !== 'boolean' ||
        typeof hasAudioProp.value !== 'boolean' ||
        typeof hasVideoProp.value !== 'boolean'
      ) {
        return { state: 'unknown' };
      }
      const lengthSeconds =
        typeof lengthSecondsProp.value === 'number' &&
        Number.isFinite(lengthSecondsProp.value) &&
        lengthSecondsProp.value >= 0
          ? Math.min(MAX_LENGTH_SECONDS, Math.round(lengthSecondsProp.value))
          : null;
      return {
        state: 'found',
        meetingId,
        status: statusProp.value as MeetingServerStatus,
        keepVideo: keepVideoProp.value,
        liveNotes: liveNotesProp.value,
        hasAudio: hasAudioProp.value,
        hasVideo: hasVideoProp.value,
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
      const signal = readSignalOption(options);
      const body = await readJsonBody(await call('/api/config', signal ? { signal } : {}, false));
      const uploadsProp = readOwnProp(body, 'uploads');
      const modulesProp = readOwnProp(body, 'modules');
      if (!uploadsProp.ok || !modulesProp.ok) throw badResponse();
      const uploads = uploadsProp.value === 'presigned' ? 'presigned' : 'direct';
      const modulesLen = safeArrayLength(modulesProp.value);
      if (modulesLen === null) return { uploads };
      const rawModules = modulesProp.value as readonly unknown[];
      const modules: string[] = [];
      const scanLimit = Math.min(modulesLen, MAX_CONFIG_MODULES * 4);
      for (let i = 0; i < scanLimit && modules.length < MAX_CONFIG_MODULES; i += 1) {
        const entryProp = readOwnArrayElement(rawModules, i);
        if (!entryProp.ok || !entryProp.present || typeof entryProp.value !== 'string') continue;
        const trimmed = entryProp.value.trim();
        if (trimmed === '' || IDENTIFIER_DISALLOWED_RE.test(trimmed)) continue;
        modules.push(trimmed);
      }
      return { uploads, modules };
    },
    async exchangeCode(code, codeVerifier) {
      return readExchangeCodeResponse(await readJsonBody(await call('/api/extension/token', json({ code, codeVerifier }), false)));
    },
    async me(options) {
      const signal = readSignalOption(options);
      return readMeResponse(await readJsonBody(await call('/api/extension/me', signal ? { signal } : {})));
    },
    async agendaNext() {
      return readAgendaNext(await readJsonBody(await call('/api/rpc/meetings/agenda/next', json({ json: {} }))));
    },
    async agendaPrep() {
      return readAgendaPrep(await readJsonBody(await call('/api/rpc/meetings/agenda/prep', json({ json: {} }))));
    },
    async linkTargets(options) {
      try {
        const signal = readSignalOption(options);
        const res = await call('/api/rpc/meetings/linkTargets', {
          ...json({ json: {} }),
          ...(signal ? { signal } : {}),
        });
        let raw: unknown = null;
        try {
          raw = await res.json();
        } catch {
          raw = null;
        }
        return readLinkTargets(raw);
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
      const out = await readJsonBody(await call('/api/rpc/notes/clip', json(payload)));
      const outJson = readOwnProp(out, 'json');
      const body = outJson.ok && isPlainRecord(outJson.value) ? outJson.value : null;
      const noteIdProp = body ? readOwnProp(body, 'noteId') : null;
      const revisionProp = body ? readOwnProp(body, 'revision') : null;
      if (
        !noteIdProp ||
        !revisionProp ||
        !noteIdProp.ok ||
        !revisionProp.ok ||
        !isCanonicalUuid(noteIdProp.value) ||
        !isNonNegativeSafeInt(revisionProp.value)
      ) {
        throw badResponse();
      }
      return { noteId: noteIdProp.value, revision: revisionProp.value };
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
      const out = await readJsonBody(await call('/api/rpc/notes/todos/quickCapture', json(payload)));
      const outJson = readOwnProp(out, 'json');
      const body = outJson.ok && isPlainRecord(outJson.value) ? outJson.value : null;
      const todoIdProp = body ? readOwnProp(body, 'todoId') : null;
      const revisionProp = body ? readOwnProp(body, 'revision') : null;
      if (
        !todoIdProp ||
        !revisionProp ||
        !todoIdProp.ok ||
        !revisionProp.ok ||
        !isCanonicalUuid(todoIdProp.value) ||
        !isNonNegativeSafeInt(revisionProp.value)
      ) {
        throw badResponse();
      }
      return { todoId: todoIdProp.value, revision: revisionProp.value };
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
      const out = await readJsonBody(await call('/api/rpc/meetings/create', json(body)));
      const outJson = readOwnProp(out, 'json');
      const result = outJson.ok && isPlainRecord(outJson.value) ? outJson.value : null;
      const meetingIdProp = result ? readOwnProp(result, 'meetingId') : null;
      if (!meetingIdProp || !meetingIdProp.ok || !isCanonicalUuid(meetingIdProp.value)) throw badResponse();
      return { meetingId: meetingIdProp.value };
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
    async assembleLive({ meetingId, finalize, stopReason, expectedLengthSeconds, signal }) {
      const safeMeetingId = assertCanonicalUuid(meetingId, 'meetingId');
      if (stopReason !== undefined && !isRecordingStopReason(stopReason)) {
        throw invalidInput('Invalid stopReason');
      }
      const clampedExpected =
        expectedLengthSeconds !== undefined ? clampNonNegativeInt(expectedLengthSeconds, MAX_LENGTH_SECONDS) : undefined;
      const payload = {
        ...(finalize === true ? { finalize: true } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(clampedExpected !== undefined ? { expectedLengthSeconds: clampedExpected } : {}),
      };
      const doneRes = await retryUploadStep(
        () =>
          call(
            `/api/meetings/${encodeURIComponent(safeMeetingId)}/live-assemble`,
            {
              ...json(payload),
              ...(signal ? { signal } : {}),
            },
            true,
            uploadTimeoutMs,
          ),
        signal,
      );
      const raw = await readJsonBody(doneRes);
      const outMeetingIdProp = readOwnProp(raw, 'meetingId');
      const fileIdProp = readOwnProp(raw, 'fileId');
      const piecesProp = readOwnProp(raw, 'pieces');
      const missingProp = readOwnProp(raw, 'missing');
      const lengthSecondsProp = readOwnProp(raw, 'lengthSeconds');
      if (
        !outMeetingIdProp.ok ||
        !fileIdProp.ok ||
        !piecesProp.ok ||
        !missingProp.ok ||
        !lengthSecondsProp.ok ||
        !isCanonicalUuid(outMeetingIdProp.value) ||
        outMeetingIdProp.value.toLowerCase() !== safeMeetingId.toLowerCase() ||
        !isCanonicalUuid(fileIdProp.value) ||
        !isNonNegativeSafeInt(piecesProp.value) ||
        !isNonNegativeSafeInt(lengthSecondsProp.value)
      ) {
        throw badResponse();
      }
      const missingLen = safeArrayLength(missingProp.value);
      if (missingLen === null || missingLen > 1000) throw badResponse();
      const rawMissing = missingProp.value as readonly unknown[];
      const missing: number[] = [];
      for (let i = 0; i < missingLen; i += 1) {
        const item = readOwnArrayElement(rawMissing, i);
        if (!item.ok || !item.present || !isNonNegativeSafeInt(item.value)) throw badResponse();
        missing.push(item.value);
      }
      return {
        meetingId: safeMeetingId,
        fileId: fileIdProp.value,
        pieces: piecesProp.value,
        missing,
        lengthSeconds: lengthSecondsProp.value,
      };
    },
    async captureHeartbeat({ meetingId, end }) {
      const safeMeetingId = assertCanonicalUuid(meetingId, 'meetingId');
      const out = await readJsonBody(await call('/api/rpc/meetings/captureHeartbeat', json({ json: { meetingId: safeMeetingId, ...(end ? { end: true } : {}) } })));
      const outJson = readOwnProp(out, 'json');
      const body = outJson.ok && isPlainRecord(outJson.value) ? outJson.value : null;
      const openProp = body ? readOwnProp(body, 'open') : null;
      return { open: openProp !== null && openProp.ok && openProp.value === true };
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
      const signal = readSignalOption(options);
      const res = await retryWhileBusy(
        () => call('/api/rpc/meetings/notesAppend', { ...json(payload), ...(signal ? { signal } : {}) }),
        signal,
      );
      const out = await readJsonBody(res);
      const outJson = readOwnProp(out, 'json');
      const body = outJson.ok && isPlainRecord(outJson.value) ? outJson.value : null;
      const meetingIdProp = body ? readOwnProp(body, 'meetingId') : null;
      const savedProp = body ? readOwnProp(body, 'saved') : null;
      const updatedAtProp = body ? readOwnProp(body, 'updatedAt') : null;
      if (
        !meetingIdProp ||
        !savedProp ||
        !updatedAtProp ||
        !meetingIdProp.ok ||
        !savedProp.ok ||
        !updatedAtProp.ok ||
        !isCanonicalUuid(meetingIdProp.value) ||
        meetingIdProp.value.toLowerCase() !== safeMeetingId.toLowerCase() ||
        savedProp.value !== true ||
        !isFiniteTimestampString(updatedAtProp.value)
      ) {
        throw badResponse();
      }
      return { meetingId: safeMeetingId, saved: true, updatedAt: updatedAtProp.value };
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
        for (let finalizeAttempt = 0; ; finalizeAttempt += 1) {
          const grantRes = await retryUploadStep(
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
            const status = readSafeStatus(stored);
            const retryAfterMs = readRetryAfterHeader(stored);
            await cancelBody(stored);
            const transient = status === 0 || status === 408 || status === 429 || status >= 500;
            if (!transient || attempt >= STORAGE_UPLOAD_RETRIES) break;
            const safeRetryAfter =
              retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
                ? Math.min(MAX_RETRY_AFTER_MS, Math.round(retryAfterMs))
                : 0;
            await sleepWithSignal(Math.max(1000 * 2 ** attempt, safeRetryAfter), signal);
          }
          if (!stored?.ok) throw new LudyError('STORAGE_UPLOAD_FAILED', readSafeStatus(stored), 'Không tải được tệp lên kho lưu trữ');
          try {
            const doneRes = await call(
              `/api/meetings/${encodeURIComponent(safeMeetingId)}/media`,
              {
                ...json({ uploadId: grant.uploadId, kind, lengthSeconds: safeLengthSeconds, ...(stopReason ? { stopReason } : {}) }),
                ...(signal ? { signal } : {}),
              },
              true,
              uploadTimeoutMs,
            );
            return readUploaded(await readJsonBody(doneRes));
          } catch (error) {
            // POST /api/meetings/:id/media claims grant.uploadId up front, so retrying finalize alone with the same
            // uploadId after a transient 5xx/network error can fail permanently with 409 UPLOAD_USED. Retry from a
            // fresh grant instead.
            if (signal?.aborted) throw abortReason(signal);
            if (isTimeoutError(error) || !isTransientUploadError(error) || finalizeAttempt >= STORAGE_UPLOAD_RETRIES) {
              throw error;
            }
            const backoffMs = 1000 * 2 ** finalizeAttempt;
            const retryAfterMs = retryAfterMsFromError(error);
            await sleepWithSignal(Math.max(backoffMs, retryAfterMs), signal);
          }
        }
      }
      // The file itself as the body (#2780), sealed by the server as it arrives; the kind and length are in the query.
      const query = new URLSearchParams({ kind, lengthSeconds: String(safeLengthSeconds) });
      if (stopReason) query.set('stopReason', stopReason);
      const baseType = (file.type ?? '').split(';')[0]!.trim().toLowerCase();
      const type = /^(?:audio|video)\/[\w.+-]+$/.test(baseType) ? baseType : 'application/octet-stream';
      const doneRes = await retryUploadStep(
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
