// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency Developer Embed & Webhook Verification Kit for @ludy/sign (#11870, eSign Wave 38A, Slice 107).
// Provides:
//   1. Strict origin-checked postMessage listeners for embedded /-/sign?embed=1&org=<slug> iframes (#9930).
//   2. Constant-time (timingSafeEqual) HMAC-SHA256 verification for outbound eSign webhooks (#4440)
//      matching postSigned headers (Ludy-Signature, Ludy-Timestamp, Ludy-Event-Id) with dual-secret rotation
//      and configurable timestamp replay window.
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  parseLudySignEmbedEvent,
  type LudySignEmbedEvent,
  type LudySignEmbedMessageEventLike,
  type LudySignEmbedWindowLike,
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

export type LudySignWebhookHeaders = Readonly<
  Record<string, string | readonly string[] | undefined>
>;

export type LudySignWebhookFailureReason =
  | 'missing_secret'
  | 'missing_timestamp'
  | 'invalid_timestamp'
  | 'timestamp_out_of_range'
  | 'missing_signature'
  | 'invalid_signature_format'
  | 'signature_mismatch';

export interface VerifyLudySignWebhookOptions {
  /** Exact raw request body bytes (string or Uint8Array) before JSON parsing. */
  rawBody: string | Uint8Array;
  /** Webhook signing secret (`whsec_...`) or list of secrets during rotation. */
  secret: string | readonly string[];
  /** Value of the `Ludy-Signature` header (`v1=<hex>` or comma-separated `v1=<hex>,v1=<hex>`). */
  signatureHeader?: string | undefined;
  /** Value of the `Ludy-Timestamp` header (Unix epoch seconds). */
  timestampHeader?: string | number | undefined;
  /** Optional `Ludy-Event-Id` header value. */
  eventIdHeader?: string | undefined;
  /** Optional request headers map (case-insensitive lookup for Ludy-* and X-Ludy-* headers). */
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

export interface VerifyLudySignPostMessageOptions {
  /** Expected https:// origin of the Ludy eSign iframe (e.g. `https://app.ludy.vn`). */
  expectedOrigin: string;
  /** Optional iframe `contentWindow` reference for strict source window verification. */
  expectedSource?: unknown;
}

export interface ListenLudySignEmbedEventsOptions {
  /** Expected https:// origin of the Ludy eSign iframe (e.g. `https://app.ludy.vn`). */
  expectedOrigin: string;
  /** Optional iframe element whose `contentWindow` must match `event.source`. */
  iframe?: { readonly contentWindow: unknown } | null | undefined;
  onReady?: ((event: LudySignEmbedEvent) => void) | undefined;
  onSigned?: ((event: LudySignEmbedEvent) => void) | undefined;
  onDeclined?: ((event: LudySignEmbedEvent) => void) | undefined;
  onError?: ((event: LudySignEmbedEvent) => void) | undefined;
  onEvent?: ((event: LudySignEmbedEvent) => void) | undefined;
  /** Optional window override for testing in non-browser runtimes. */
  windowRef?: LudySignEmbedWindowLike | undefined;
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

function firstHeaderString(value: string | readonly string[] | undefined): string | undefined {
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

/**
 * Normalizes a strict `https://` origin string (e.g. `https://app.ludy.vn`).
 * Rejects non-HTTPS protocols, embedded credentials, query strings, fragments, and non-root paths.
 */
export function normalizeLudySignOrigin(originOrUrl: string): string | null {
  const trimmed = originOrUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    return null;
  }
  return parsed.origin.toLowerCase();
}

/**
 * Verifies a browser `MessageEvent` against a strict HTTPS Ludy origin and optional iframe source window,
 * returning the narrowed non-PII `LudySignEmbedEvent` or `null` when invalid.
 */
export function verifyLudySignPostMessage(
  event: LudySignEmbedMessageEventLike,
  options: VerifyLudySignPostMessageOptions,
): LudySignEmbedEvent | null {
  const expectedOrigin = normalizeLudySignOrigin(options.expectedOrigin);
  if (!expectedOrigin) return null;
  if (typeof event.origin !== 'string' || event.origin.trim().toLowerCase() !== expectedOrigin) {
    return null;
  }
  if (options.expectedSource !== undefined) {
    if (!options.expectedSource || event.source !== options.expectedSource) {
      return null;
    }
  }
  return parseLudySignEmbedEvent(event.data);
}

declare const window: LudySignEmbedWindowLike | undefined;

/**
 * Subscribes to origin-verified Ludy eSign `postMessage` lifecycle events for custom-rendered iframes.
 * Returns an idempotent unsubscribe function that removes the window listener.
 */
export function listenLudySignEmbedEvents(options: ListenLudySignEmbedEventsOptions): () => void {
  const expectedOrigin = normalizeLudySignOrigin(options.expectedOrigin);
  if (!expectedOrigin) {
    throw new Error('listenLudySignEmbedEvents requires a valid https:// expectedOrigin');
  }
  const win = options.windowRef ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) {
    throw new Error('listenLudySignEmbedEvents requires a browser window (or windowRef)');
  }

  const onMessage = (messageEvent: LudySignEmbedMessageEventLike) => {
    const parsed = verifyLudySignPostMessage(messageEvent, {
      expectedOrigin,
      ...(options.iframe !== undefined
        ? { expectedSource: options.iframe?.contentWindow ?? null }
        : {}),
    });
    if (!parsed) return;
    options.onEvent?.(parsed);
    switch (parsed.type) {
      case 'ludy:sign:ready':
        options.onReady?.(parsed);
        break;
      case 'ludy:sign:signed':
        options.onSigned?.(parsed);
        break;
      case 'ludy:sign:declined':
        options.onDeclined?.(parsed);
        break;
      case 'ludy:sign:error':
        options.onError?.(parsed);
        break;
    }
  };

  win.addEventListener('message', onMessage);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    win.removeEventListener('message', onMessage);
  };
}

/**
 * Extracts `Ludy-Signature`, `Ludy-Timestamp`, and `Ludy-Event-Id` headers case-insensitively
 * (falling back to `X-Ludy-*` aliases when canonical headers are absent).
 */
export function extractLudySignWebhookHeaders(
  headers: LudySignWebhookHeaders,
): ExtractedLudySignWebhookHeaders {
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
 * Parses a comma-separated `Ludy-Signature` header into normalized lowercase `v1=<64-hex>` entries.
 * Supports dual-secret rotation headers (`v1=<new_hex>,v1=<previous_hex>`).
 */
export function parseLudySignWebhookSignatures(headerValue: string): string[] {
  const parts = headerValue.split(',').slice(0, MAX_SIGNATURE_PARTS);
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

  const rawSignature = options.signatureHeader?.trim() || extracted?.signature;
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

  const eventId = options.eventIdHeader?.trim() || extracted?.eventId || null;
  return {
    ok: true,
    timestamp: parsedTimestamp,
    eventId,
    matchedSignature,
  };
}
