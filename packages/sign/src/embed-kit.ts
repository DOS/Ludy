// SPDX-License-Identifier: AGPL-3.0-only
// Server-side HMAC Webhook Verification Kit for @ludy/sign (#11870, eSign Wave 38A, Slice 107).
// Provides constant-time (timingSafeEqual) HMAC-SHA256 verification for outbound eSign webhooks (#4440)
// matching postSigned headers (ludy-signature, Ludy-Timestamp, Ludy-Event-Id) with dual-secret rotation,
// Web Fetch Headers + Node IncomingHttpHeaders support, and configurable timestamp replay window.
// Browser-only embed & postMessage helpers live in ./embed.ts (zero node:* imports) and are re-exported here.
import { createHmac, timingSafeEqual } from 'node:crypto';

export {
  listenLudySignEmbedEvents,
  normalizeLudySignOrigin,
  verifyLudySignPostMessage,
  type ListenLudySignEmbedEventsOptions,
  type VerifyLudySignPostMessageOptions,
} from './embed.ts';

export const LUDY_SIGN_WEBHOOK_SIGNATURE_HEADER = 'ludy-signature';
export const LUDY_SIGN_WEBHOOK_TIMESTAMP_HEADER = 'ludy-timestamp';
export const LUDY_SIGN_WEBHOOK_EVENT_ID_HEADER = 'ludy-event-id';
export const LUDY_SIGN_WEBHOOK_LEGACY_SIGNATURE_HEADER = 'x-ludy-signature';
export const LUDY_SIGN_WEBHOOK_LEGACY_TIMESTAMP_HEADER = 'x-ludy-timestamp';
export const LUDY_SIGN_WEBHOOK_LEGACY_EVENT_ID_HEADER = 'x-ludy-event-id';
export const LUDY_SIGN_WEBHOOK_DEFAULT_TOLERANCE_SECONDS = 300;

export const LUDY_SIGN_WEBHOOK_EVENT_TYPES = [
  'sign.envelope.sent',
  'sign.signer.signed',
  'sign.envelope.completed',
  'sign.envelope.declined',
  'sign.envelope.expired',
  'ping',
] as const;

export type LudySignWebhookEventType = (typeof LUDY_SIGN_WEBHOOK_EVENT_TYPES)[number];

export interface LudySignWebhookHeadersGetter {
  get(name: string): string | null;
}

export type LudySignWebhookHeaders =
  | Readonly<Record<string, string | readonly string[] | undefined>>
  | LudySignWebhookHeadersGetter;

export type LudySignWebhookFailureReason =
  | 'missing_secret'
  | 'missing_timestamp'
  | 'invalid_timestamp'
  | 'timestamp_out_of_range'
  | 'missing_signature'
  | 'invalid_signature_format'
  | 'signature_mismatch'
  | 'event_id_mismatch';

export interface VerifyLudySignWebhookOptions {
  /** Exact raw request body bytes (string or Uint8Array) before JSON parsing. */
  rawBody: string | Uint8Array;
  /** Webhook signing secret (`whsec_...`) or list of secrets during rotation. */
  secret: string | readonly string[];
  /** Value of the `ludy-signature` header (`v1=<hex>` or comma-separated `v1=<hex>,v1=<hex>`). */
  signatureHeader?: string | undefined;
  /** Value of the `Ludy-Timestamp` header (Unix epoch seconds). */
  timestampHeader?: string | number | undefined;
  /** Optional `Ludy-Event-Id` header value. */
  eventIdHeader?: string | undefined;
  /** Optional request headers map or Web Fetch `Headers` instance (case-insensitive lookup). */
  headers?: LudySignWebhookHeaders | undefined;
  /** Allowed clock skew / replay window in seconds (default: 300). */
  toleranceSeconds?: number | undefined;
  /** Override current Unix time in seconds (for deterministic testing). */
  nowSeconds?: number | undefined;
}

export type VerifyLudySignWebhookResult =
  | {
      ok: true;
      timestamp: number;
      eventId: string | null;
      matchedSignature: string;
    }
  | {
      ok: false;
      reason: LudySignWebhookFailureReason;
    };

export interface ExtractedLudySignWebhookHeaders {
  signature: string | undefined;
  timestamp: string | undefined;
  eventId: string | undefined;
}

const TIMESTAMP_DIGITS_RE = /^\d{1,12}$/;
const V1_SIGNATURE_RE = /^v1=([0-9a-fA-F]{64})$/;
const MAX_SIGNATURE_PARTS = 16;
const MAX_SECRETS = 8;

function toRawBodyBuffer(rawBody: string | Uint8Array): Buffer {
  if (typeof rawBody === 'string') {
    return Buffer.from(rawBody, 'utf8');
  }
  return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
}

function firstHeaderString(value: string | readonly string[] | null | undefined): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed.length > 0) return trimmed;
      }
    }
  }
  return undefined;
}

function isHeadersGetter(headers: LudySignWebhookHeaders): headers is LudySignWebhookHeadersGetter {
  return typeof (headers as LudySignWebhookHeadersGetter).get === 'function';
}

/**
 * Extracts `ludy-signature`, `Ludy-Timestamp`, and `Ludy-Event-Id` headers case-insensitively
 * from Node `IncomingHttpHeaders` or Web Fetch `Headers` instances
 * (falling back to `X-Ludy-*` aliases when canonical headers are absent).
 */
export function extractLudySignWebhookHeaders(
  headers: LudySignWebhookHeaders,
): ExtractedLudySignWebhookHeaders {
  if (isHeadersGetter(headers)) {
    return {
      signature:
        firstHeaderString(headers.get(LUDY_SIGN_WEBHOOK_SIGNATURE_HEADER)) ??
        firstHeaderString(headers.get(LUDY_SIGN_WEBHOOK_LEGACY_SIGNATURE_HEADER)),
      timestamp:
        firstHeaderString(headers.get(LUDY_SIGN_WEBHOOK_TIMESTAMP_HEADER)) ??
        firstHeaderString(headers.get(LUDY_SIGN_WEBHOOK_LEGACY_TIMESTAMP_HEADER)),
      eventId:
        firstHeaderString(headers.get(LUDY_SIGN_WEBHOOK_EVENT_ID_HEADER)) ??
        firstHeaderString(headers.get(LUDY_SIGN_WEBHOOK_LEGACY_EVENT_ID_HEADER)),
    };
  }

  const lowered = new Map<string, string | readonly string[] | undefined>();
  for (const [key, value] of Object.entries(headers)) {
    lowered.set(key.toLowerCase(), value);
  }
  return {
    signature:
      firstHeaderString(lowered.get(LUDY_SIGN_WEBHOOK_SIGNATURE_HEADER)) ??
      firstHeaderString(lowered.get(LUDY_SIGN_WEBHOOK_LEGACY_SIGNATURE_HEADER)),
    timestamp:
      firstHeaderString(lowered.get(LUDY_SIGN_WEBHOOK_TIMESTAMP_HEADER)) ??
      firstHeaderString(lowered.get(LUDY_SIGN_WEBHOOK_LEGACY_TIMESTAMP_HEADER)),
    eventId:
      firstHeaderString(lowered.get(LUDY_SIGN_WEBHOOK_EVENT_ID_HEADER)) ??
      firstHeaderString(lowered.get(LUDY_SIGN_WEBHOOK_LEGACY_EVENT_ID_HEADER)),
  };
}

/**
 * Computes the canonical `v1=<hex>` HMAC-SHA256 signature over `${timestamp}.${rawBody}`
 * matching Ludy's outbound `postSigned` webhook wire format.
 */
export function computeLudySignWebhookSignature(
  secret: string,
  timestamp: string | number,
  rawBody: string | Uint8Array,
): string {
  const ts = typeof timestamp === 'number' ? String(Math.trunc(timestamp)) : timestamp.trim();
  const digest = createHmac('sha256', secret)
    .update(`${ts}.`)
    .update(toRawBodyBuffer(rawBody))
    .digest('hex');
  return `v1=${digest}`;
}

/**
 * Parses a comma-separated `ludy-signature` header into normalized lowercase `v1=<64-hex>` entries.
 * Supports dual-secret rotation headers (`v1=<new_hex>,v1=<previous_hex>`).
 */
export function parseLudySignWebhookSignatures(headerValue: string): string[] {
  const parts = headerValue.split(',', MAX_SIGNATURE_PARTS);
  const out: string[] = [];
  for (const part of parts) {
    const match = V1_SIGNATURE_RE.exec(part.trim());
    if (match?.[1]) {
      out.push(`v1=${match[1].toLowerCase()}`);
    }
  }
  return out;
}

/**
 * Verifies an inbound Ludy eSign HMAC-SHA256 webhook request using constant-time `timingSafeEqual`
 * comparison and a replay-protection timestamp window (default +/-300 seconds).
 */
export function verifyLudySignWebhookSignature(
  options: VerifyLudySignWebhookOptions,
): VerifyLudySignWebhookResult {
  const secretList = (Array.isArray(options.secret) ? options.secret : [options.secret])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, MAX_SECRETS);
  if (secretList.length === 0) {
    return { ok: false, reason: 'missing_secret' };
  }

  const extracted = options.headers ? extractLudySignWebhookHeaders(options.headers) : null;
  const rawTimestamp =
    options.timestampHeader !== undefined
      ? typeof options.timestampHeader === 'number'
        ? Number.isInteger(options.timestampHeader) && options.timestampHeader >= 0
          ? String(options.timestampHeader)
          : 'invalid'
        : options.timestampHeader.trim()
      : extracted?.timestamp;

  if (!rawTimestamp) {
    return { ok: false, reason: 'missing_timestamp' };
  }
  if (!TIMESTAMP_DIGITS_RE.test(rawTimestamp)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const parsedTimestamp = Number(rawTimestamp);
  if (!Number.isSafeInteger(parsedTimestamp)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  const tolerance =
    options.toleranceSeconds !== undefined &&
    Number.isFinite(options.toleranceSeconds) &&
    options.toleranceSeconds >= 0
      ? options.toleranceSeconds
      : LUDY_SIGN_WEBHOOK_DEFAULT_TOLERANCE_SECONDS;

  const nowSeconds =
    options.nowSeconds !== undefined && Number.isFinite(options.nowSeconds)
      ? Math.trunc(options.nowSeconds)
      : Math.floor(Date.now() / 1000);

  if (Math.abs(nowSeconds - parsedTimestamp) > tolerance) {
    return { ok: false, reason: 'timestamp_out_of_range' };
  }

  const rawSignature =
    options.signatureHeader !== undefined
      ? options.signatureHeader.trim()
      : extracted?.signature;
  if (!rawSignature) {
    return { ok: false, reason: 'missing_signature' };
  }

  const candidates = parseLudySignWebhookSignatures(rawSignature);
  if (candidates.length === 0) {
    return { ok: false, reason: 'invalid_signature_format' };
  }

  const bodyBuffer = toRawBodyBuffer(options.rawBody);
  const prefix = `${rawTimestamp}.`;
  let matchedSignature: string | null = null;

  for (const secret of secretList) {
    const expectedDigest = createHmac('sha256', secret)
      .update(prefix)
      .update(bodyBuffer)
      .digest();
    for (const candidate of candidates) {
      const candidateHex = candidate.slice(3);
      const candidateDigest = Buffer.from(candidateHex, 'hex');
      if (
        candidateDigest.length === expectedDigest.length &&
        timingSafeEqual(expectedDigest, candidateDigest) &&
        matchedSignature === null
      ) {
        matchedSignature = candidate;
      }
    }
  }

  if (matchedSignature === null) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  let signedEventId: string | null = null;
  try {
    const parsedBody = JSON.parse(bodyBuffer.toString('utf8')) as unknown;
    if (
      typeof parsedBody === 'object' &&
      parsedBody !== null &&
      typeof (parsedBody as Record<string, unknown>).eventId === 'string'
    ) {
      const candidateId = ((parsedBody as Record<string, unknown>).eventId as string).trim();
      if (candidateId.length > 0) {
        signedEventId = candidateId;
      }
    }
  } catch {
    // Non-JSON raw bodies are still HMAC-verified, with no authenticated body eventId.
  }

  const headerEventId = options.eventIdHeader?.trim() || extracted?.eventId || null;
  if (signedEventId !== null && headerEventId !== null && headerEventId !== signedEventId) {
    return { ok: false, reason: 'event_id_mismatch' };
  }

  return {
    ok: true,
    timestamp: parsedTimestamp,
    eventId: signedEventId,
    matchedSignature,
  };
}
