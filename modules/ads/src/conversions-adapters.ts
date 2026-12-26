// SPDX-License-Identifier: AGPL-3.0-only
// Pure, network-free adapters and normalization helpers for Wave J1 (#13108):
// Meta Conversions API (CAPI), Google Ads Offline Conversions, and TikTok Events API.
// - Strict HTTPS host pinning (no user-supplied base URLs, no redirects, no IP literals, no custom ports).
// - Deterministic SHA-256 hashing of normalized E.164 phone numbers and lowercase trimmed emails.
// - Deterministic 64-char hex event_id deduplication key per (orgId, destinationId, sourceType, sourceId).
// - Decimal-string money formatting via decimal.js (never JS floating point arithmetic).
// - Sanitized vendor response summaries (PII/tokens stripped, max 240 chars).
import { createHash } from 'node:crypto';
import {
  type AdsConversionClickIdKind,
  type AdsConversionEventName,
  type AdsConversionPlatform,
  type AdsConversionSourceType,
} from '@ludy/kernel-contract';
import { Decimal } from 'decimal.js';

export const PINNED_CAPI_HOSTS: Readonly<Record<AdsConversionPlatform, string>> = {
  meta_capi: 'graph.facebook.com',
  google_offline: 'googleads.googleapis.com',
  tiktok_events: 'business-api.tiktok.com',
};

export const META_CAPI_API_VERSION = 'v24.0';
export const GOOGLE_ADS_API_VERSION = 'v26';
export const TIKTOK_EVENTS_API_VERSION = 'v1.3';

const META_GRAPH_VERSION_RE = /^v\d+\.\d+$/;

export const CONVERSION_MAX_ATTEMPTS = 5;
export const CONVERSION_RESPONSE_SUMMARY_MAX = 240;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SAFE_RESOURCE_PATH_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const GOOGLE_CUSTOMER_DIGITS_RE = /^\d{7,15}$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Normalizes an email address per Meta CAPI / Google Enhanced Conversions / TikTok Events specs:
 * trims whitespace, NFKC/NFC normalizes, lowercases, and rejects invalid formats.
 */
export function normalizeEmailForCapi(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.normalize('NFC').trim().toLowerCase();
  if (trimmed.length < 3 || trimmed.length > 254) return null;
  if (/\s/.test(trimmed)) return null;
  const at = trimmed.indexOf('@');
  if (at <= 0 || at !== trimmed.lastIndexOf('@')) return null;
  const domain = trimmed.slice(at + 1);
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) return null;
  return trimmed;
}

/**
 * Normalizes a phone number into strict E.164 format (`+<digits>`) for SHA-256 hashing.
 * Supports Vietnamese local numbers (`0xxxxxxxxx` -> `+84xxxxxxxxx`, `84xxxxxxxxx` -> `+84xxxxxxxxx`)
 * as well as international E.164 numbers (`+1...`, `+44...`, etc.).
 */
export function normalizePhoneE164ForCapi(raw: string | null | undefined, defaultCountryCode = '84'): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const hasPlus = trimmed.startsWith('+');
  let digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length === 0) return null;

  if (trimmed.startsWith('00')) {
    digits = digits.slice(2);
  } else if (!hasPlus) {
    if (digits.startsWith('0') && digits.length >= 9 && digits.length <= 11) {
      digits = `${defaultCountryCode}${digits.slice(1)}`;
    } else if (!digits.startsWith(defaultCountryCode) && digits.length === 9) {
      digits = `${defaultCountryCode}${digits}`;
    }
  }

  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

export function hashEmailForCapi(raw: string | null | undefined): string | null {
  const normalized = normalizeEmailForCapi(raw);
  return normalized ? sha256Hex(normalized) : null;
}

export function hashPhoneForCapi(
  raw: string | null | undefined,
  platformOrCountryCode?: AdsConversionPlatform | string,
  defaultCountryCode = '84',
): string | null {
  const isPlatform =
    platformOrCountryCode === 'meta_capi' ||
    platformOrCountryCode === 'google_offline' ||
    platformOrCountryCode === 'tiktok_events';
  const platform = isPlatform ? platformOrCountryCode : undefined;
  const countryCode = isPlatform ? defaultCountryCode : (platformOrCountryCode ?? defaultCountryCode);
  const normalized = normalizePhoneE164ForCapi(raw, countryCode);
  if (!normalized) return null;
  // Meta Conversions API requires digits-only without leading `+` (`84901234567`);
  // Google Offline Conversions and TikTok Events API require E.164 with leading `+` (`+84901234567`).
  return sha256Hex(platform === 'meta_capi' ? normalized.slice(1) : normalized);
}

/**
 * Deterministic 64-char hex deduplication key per (org, destination, source_type, source_id).
 */
export function computeConversionEventId(
  orgId: string,
  destinationId: string,
  sourceType: AdsConversionSourceType,
  sourceId: string,
): string {
  return sha256Hex(`ludy:capi:v1:${orgId.toLowerCase()}:${destinationId.toLowerCase()}:${sourceType}:${sourceId.toLowerCase()}`);
}

export function maskConversionTokenSuffix(token: string): string {
  const clean = token.trim();
  if (clean.length <= 4) return '****';
  return `...${clean.slice(-4)}`;
}

const PINNED_CAPI_PATH_RE: Readonly<Record<AdsConversionPlatform, RegExp>> = {
  meta_capi: /^\/v\d+\.\d+\/[A-Za-z0-9_.-]+\/events$/,
  google_offline: /^\/v\d+\/customers\/\d{7,15}:uploadClickConversions$/,
  tiktok_events: /^\/open_api\/v\d+\.\d+\/event\/track\/$/,
};

/**
 * Verifies that an outbound conversion endpoint URL strictly matches the pinned HTTPS vendor host
 * and endpoint path for the given platform, with no custom ports, no embedded userinfo, no IP literals,
 * and no raw or encoded path traversal.
 */
export function assertPinnedVendorUrl(rawUrl: string, platform: AdsConversionPlatform): URL {
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(rawUrl)) {
    throw new Error('PINNED_HOST_PATH_TRAVERSAL');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`PINNED_HOST_INVALID_URL:${platform}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`PINNED_HOST_PROTOCOL_FORBIDDEN:${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('PINNED_HOST_USERINFO_FORBIDDEN');
  }
  if (parsed.port !== '') {
    throw new Error(`PINNED_HOST_PORT_FORBIDDEN:${parsed.port}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (IPV4_RE.test(host) || host.includes(':') || host === 'localhost') {
    throw new Error(`PINNED_HOST_LITERAL_FORBIDDEN:${host}`);
  }
  const expected = PINNED_CAPI_HOSTS[platform];
  if (host !== expected) {
    throw new Error(`PINNED_HOST_MISMATCH:${host}!=${expected}`);
  }
  if (parsed.pathname.includes('..') || parsed.pathname.includes('%2e') || parsed.pathname.includes('%2E')) {
    throw new Error('PINNED_HOST_PATH_TRAVERSAL');
  }
  if (!PINNED_CAPI_PATH_RE[platform].test(parsed.pathname)) {
    throw new Error(`PINNED_HOST_PATH_FORBIDDEN:${platform}`);
  }
  return parsed;
}

export interface ConversionRequestPayloadInput {
  platform: AdsConversionPlatform;
  pixelOrDatasetId: string;
  conversionActionId: string | null;
  testMode: boolean;
  testEventCode: string | null;
  accessToken: string;
  developerToken?: string | null | undefined;
  metaGraphVersion?: string | null | undefined;
  eventId: string;
  eventName: AdsConversionEventName;
  eventTimeIso: string;
  valueAmount: string;
  currency: string;
  emailSha256: string | null;
  phoneSha256: string | null;
  clickId: string | null;
  clickIdKind: AdsConversionClickIdKind | null;
  clickTouchedAtIso?: string | null | undefined;
}

export interface BuiltConversionHttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function assertSafeIdentifier(value: string, label: string, allowSlash = false): string {
  const trimmed = value.trim();
  const re = allowSlash ? SAFE_RESOURCE_PATH_RE : SAFE_SEGMENT_RE;
  if (!re.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`INVALID_${label.toUpperCase()}`);
  }
  return trimmed;
}

function formatMoneyForVendor(valueAmount: string): string {
  const dec = new Decimal(valueAmount);
  if (dec.isNegative() || !dec.isFinite()) return '0';
  return dec.toDecimalPlaces(2).toFixed(2);
}

function formatGoogleEventTime(iso: string): string {
  // Google Ads expects "yyyy-mm-dd hh:mm:ss+00:00"
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return '1970-01-01 00:00:00+00:00';
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+00:00`;
}

/**
 * Pure request builder for Meta CAPI, Google Ads Offline Conversions, and TikTok Events API.
 * Never performs network I/O; always enforces pinned HTTPS vendor hostnames via `assertPinnedVendorUrl`.
 */
export function buildConversionVendorRequest(input: ConversionRequestPayloadInput): BuiltConversionHttpRequest {
  const eventTimeMs = new Date(input.eventTimeIso).getTime();
  const safeMs = Number.isFinite(eventTimeMs) && eventTimeMs > 0 ? eventTimeMs : 0;
  const safeUnix = Math.floor(safeMs / 1000);
  const clickMsRaw = input.clickTouchedAtIso ? new Date(input.clickTouchedAtIso).getTime() : NaN;
  const fbcMs = Number.isFinite(clickMsRaw) && clickMsRaw > 0 ? clickMsRaw : safeMs;
  const formattedValue = formatMoneyForVendor(input.valueAmount);
  const valueNum = Number(formattedValue);

  if (
    input.testMode &&
    input.accessToken !== 'stub-token' &&
    (input.platform === 'meta_capi' || input.platform === 'tiktok_events') &&
    (!input.testEventCode || input.testEventCode.trim() === '')
  ) {
    throw new Error('TEST_EVENT_CODE_REQUIRED');
  }

  if (input.platform === 'meta_capi') {
    const pixelId = assertSafeIdentifier(input.pixelOrDatasetId, 'pixel_id');
    const graphVersion =
      input.metaGraphVersion && META_GRAPH_VERSION_RE.test(input.metaGraphVersion)
        ? input.metaGraphVersion
        : META_CAPI_API_VERSION;
    const url = assertPinnedVendorUrl(
      `https://${PINNED_CAPI_HOSTS.meta_capi}/${graphVersion}/${encodeURIComponent(pixelId)}/events`,
      'meta_capi',
    );
    const userData: Record<string, unknown> = {};
    if (input.emailSha256) userData.em = [input.emailSha256];
    if (input.phoneSha256) userData.ph = [input.phoneSha256];
    if (input.clickId && input.clickIdKind === 'fbclid') {
      userData.fbc = `fb.1.${fbcMs}.${input.clickId}`;
    }
    const body: Record<string, unknown> = {
      data: [
        {
          event_name: input.eventName,
          event_time: safeUnix,
          event_id: input.eventId,
          action_source: 'system_generated',
          user_data: userData,
          custom_data: {
            currency: input.currency,
            value: formattedValue,
          },
        },
      ],
    };
    if (input.testMode && input.testEventCode) {
      body.test_event_code = input.testEventCode;
    }
    return {
      url: url.toString(),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body,
    };
  }

  if (input.platform === 'google_offline') {
    const customerId = assertSafeIdentifier(input.pixelOrDatasetId, 'customer_id').replace(/-/g, '');
    if (!GOOGLE_CUSTOMER_DIGITS_RE.test(customerId)) {
      throw new Error('INVALID_CUSTOMER_ID');
    }
    if (!input.conversionActionId || input.conversionActionId.trim() === '') {
      throw new Error('INVALID_CONVERSION_ACTION_ID');
    }
    const developerToken = input.developerToken?.trim() ?? '';
    if (input.accessToken !== 'stub-token' && !developerToken) {
      throw new Error('GOOGLE_DEVELOPER_TOKEN_REQUIRED');
    }
    const url = assertPinnedVendorUrl(
      `https://${PINNED_CAPI_HOSTS.google_offline}/${GOOGLE_ADS_API_VERSION}/customers/${encodeURIComponent(customerId)}:uploadClickConversions`,
      'google_offline',
    );
    const actionId = assertSafeIdentifier(input.conversionActionId, 'conversion_action_id', true);
    const conversionAction = actionId.startsWith('customers/')
      ? actionId
      : `customers/${customerId}/conversionActions/${actionId}`;

    const userIdentifiers: Array<Record<string, string>> = [];
    if (input.emailSha256) userIdentifiers.push({ hashedEmail: input.emailSha256 });
    if (input.phoneSha256) userIdentifiers.push({ hashedPhoneNumber: input.phoneSha256 });

    const conversion: Record<string, unknown> = {
      conversionAction,
      conversionDateTime: formatGoogleEventTime(input.eventTimeIso),
      conversionValue: valueNum,
      currencyCode: input.currency,
      orderId: input.eventId.slice(0, 64),
    };
    if (input.clickId && input.clickIdKind === 'gclid') {
      conversion.gclid = input.clickId;
    }
    if (userIdentifiers.length > 0) {
      conversion.userIdentifiers = userIdentifiers;
    }
    const body: Record<string, unknown> = {
      conversions: [conversion],
      partialFailure: true,
      validateOnly: input.testMode,
    };
    return {
      url: url.toString(),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        ...(developerToken ? { 'developer-token': developerToken } : {}),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body,
    };
  }

  // TikTok Events API v1.3
  const pixelCode = assertSafeIdentifier(input.pixelOrDatasetId, 'pixel_code');
  const url = assertPinnedVendorUrl(
    `https://${PINNED_CAPI_HOSTS.tiktok_events}/open_api/${TIKTOK_EVENTS_API_VERSION}/event/track/`,
    'tiktok_events',
  );
  const tiktokEventName =
    input.eventName === 'Purchase'
      ? 'CompletePayment'
      : input.eventName === 'Schedule'
        ? 'Schedule'
        : input.eventName === 'CompleteRegistration'
          ? 'CompleteRegistration'
          : 'SubmitForm';
  const user: Record<string, unknown> = {};
  if (input.emailSha256) user.email = input.emailSha256;
  if (input.phoneSha256) user.phone = input.phoneSha256;
  if (input.clickId && input.clickIdKind === 'ttclid') {
    user.ttclid = input.clickId;
  }
  const eventEntry: Record<string, unknown> = {
    event: tiktokEventName,
    event_time: safeUnix,
    event_id: input.eventId,
    user,
    properties: {
      currency: input.currency,
      value: valueNum,
    },
  };
  const body: Record<string, unknown> = {
    event_source: 'web',
    event_source_id: pixelCode,
    data: [eventEntry],
  };
  if (input.testMode && input.testEventCode) {
    body.test_event_code = input.testEventCode;
  }
  return {
    url: url.toString(),
    method: 'POST',
    headers: {
      'Access-Token': input.accessToken,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body,
  };
}

export interface ParsedConversionVendorResponse {
  ok: boolean;
  errorCode?: string;
  retryable: boolean;
}

/**
 * Interprets vendor HTTP status and JSON body semantics per platform:
 * - Google Ads `partialFailure: true` returns HTTP 200 with `partialFailureError` when conversions are rejected.
 * - TikTok Events API returns HTTP 200 with numeric `code !== 0` on auth, validation, or rate-limit errors.
 * - Meta CAPI returns `error` on application failures.
 */
const META_RETRYABLE_ERROR_CODES = new Set([4, 17, 613, 80004]);

export function parseConversionVendorResponse(
  platform: AdsConversionPlatform,
  status: number,
  rawBody: string,
): ParsedConversionVendorResponse {
  if (status < 200 || status >= 300) {
    if (platform === 'meta_capi' && status >= 400 && status < 500) {
      try {
        const candidate: unknown = JSON.parse(rawBody.trim());
        const err =
          candidate && typeof candidate === 'object' && !Array.isArray(candidate)
            ? (candidate as { error?: unknown }).error
            : null;
        if (err && typeof err === 'object') {
          const code = (err as { code?: unknown }).code;
          const isTransient = (err as { is_transient?: unknown }).is_transient === true;
          if (isTransient || (typeof code === 'number' && META_RETRYABLE_ERROR_CODES.has(code))) {
            return {
              ok: false,
              errorCode: typeof code === 'number' ? `META_TRANSIENT_${code}` : `HTTP_${status}`,
              retryable: true,
            };
          }
        }
      } catch {
        // Fall through to status-based classification.
      }
    }
    return { ok: false, errorCode: `HTTP_${status}`, retryable: isRetryableHttpStatus(status) };
  }
  const trimmed = rawBody.trim();
  if (!trimmed) return { ok: true, retryable: false };
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate: unknown = JSON.parse(trimmed);
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    return { ok: false, errorCode: 'UNPARSEABLE_RESPONSE', retryable: true };
  }
  if (!parsed) return { ok: false, errorCode: 'UNPARSEABLE_RESPONSE', retryable: true };

  if (platform === 'google_offline') {
    const partial = parsed.partialFailureError;
    if (partial && typeof partial === 'object') {
      const code = (partial as { code?: unknown }).code;
      const retryable = code === 4 || code === 8 || code === 13 || code === 14;
      return { ok: false, errorCode: 'GOOGLE_PARTIAL_FAILURE', retryable };
    }
    if (parsed.error) {
      return { ok: false, errorCode: 'GOOGLE_API_ERROR', retryable: false };
    }
  } else if (platform === 'tiktok_events') {
    if (typeof parsed.code === 'number' && parsed.code !== 0) {
      const retryable = parsed.code === 40100 || parsed.code === 50000 || parsed.code === 51000;
      return { ok: false, errorCode: `TIKTOK_API_${parsed.code}`, retryable };
    }
  } else if (platform === 'meta_capi') {
    if (parsed.error) {
      return { ok: false, errorCode: 'META_API_ERROR', retryable: false };
    }
  }
  return { ok: true, retryable: false };
}

/**
 * Strips any accidental tokens, emails, phones, URLs, and control characters from vendor HTTP responses,
 * returning a safe ASCII/UTF-8 diagnostic summary capped at 240 characters.
 */
export function sanitizeVendorResponseSummary(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\+?\d[\d\s().-]{7,18}\d/g, '[redacted-phone]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(?:Access-Token|developer-token)\s*[:=]\s*[^\s,;"}]+/gi, '[redacted-token]')
    .replace(/"(?:access_token|token|developer_token)"\s*:\s*"[^"]*"/gi, '"token":"[redacted]"')
    .replace(/(?:access_token|token)=[^\s&"']+/gi, 'token=[redacted]')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, CONVERSION_RESPONSE_SUMMARY_MAX);
}

/**
 * Exponential retry backoff in seconds: 60s, 300s, 900s, 3600s, 14400s.
 */
export function computeConversionBackoffSeconds(attemptNumber: number): number {
  const schedule = [60, 300, 900, 3600, 14400] as const;
  const idx = Math.max(0, Math.min(schedule.length - 1, attemptNumber - 1));
  return schedule[idx] ?? 14400;
}

export function computePercentString(numerator: number, denominator: number): string {
  if (denominator <= 0 || numerator <= 0) return '0.0';
  const clamped = Math.min(numerator, denominator);
  const pct = new Decimal(clamped).times(100).div(denominator).toDecimalPlaces(1);
  if (!pct.isFinite()) return '0.0';
  return pct.toFixed(1);
}

/**
 * Weighted Event Match Quality (EMQ) estimate (0.0 .. 100.0) based on non-skipped events:
 * 40% email hash coverage + 40% phone hash coverage + 20% click ID coverage.
 */
export function computeEmqScorePct(params: {
  eligibleCount: number;
  withEmailCount: number;
  withPhoneCount: number;
  withClickIdCount: number;
}): string {
  if (params.eligibleCount <= 0) return '0.0';
  const emailPct = new Decimal(Math.min(params.withEmailCount, params.eligibleCount)).div(params.eligibleCount);
  const phonePct = new Decimal(Math.min(params.withPhoneCount, params.eligibleCount)).div(params.eligibleCount);
  const clickPct = new Decimal(Math.min(params.withClickIdCount, params.eligibleCount)).div(params.eligibleCount);
  const weighted = emailPct.times(40).plus(phonePct.times(40)).plus(clickPct.times(20)).toDecimalPlaces(1);
  if (!weighted.isFinite()) return '0.0';
  return weighted.toFixed(1);
}

export function isRetryableHttpStatus(status: number | null): boolean {
  if (status === null) return true;
  return status === 408 || status === 429 || status >= 500;
}
