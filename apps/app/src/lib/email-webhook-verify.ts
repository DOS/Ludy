// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side Web Crypto HMAC-SHA256 webhook signature verifier (#10874).
// Uses globalThis.crypto.subtle with zero network requests so signing secrets never leave the browser.
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

const TIMESTAMP_RE = /^\d{1,12}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

export type WebhookVerificationStatus =
  | 'valid'
  | 'invalid_signature'
  | 'stale_timestamp'
  | 'invalid_input';

export type WebhookVerificationErrorCode =
  | 'MISSING_SECRET'
  | 'MISSING_TIMESTAMP'
  | 'INVALID_TIMESTAMP'
  | 'MISSING_SIGNATURE'
  | 'NO_V1_SIGNATURES'
  | 'WEB_CRYPTO_UNAVAILABLE';

export interface VerifyEmailWebhookInput {
  rawBody: string;
  timestamp: string;
  signatureHeader: string;
  secret: string;
  nowSeconds?: number | undefined;
  toleranceSeconds?: number | undefined;
}

export interface VerifyEmailWebhookResult {
  valid: boolean;
  signatureMatch: boolean;
  timestampValid: boolean;
  status: WebhookVerificationStatus;
  matchedIndex: number | null;
  candidateCount: number;
  skewSeconds: number | null;
  toleranceSeconds: number;
  expectedHex: string | null;
  errorCode: WebhookVerificationErrorCode | null;
}

/** Extracts normalized lowercase 64-hex v1 signatures from a ludy-signature header (supports dual-secret rotation). */
export function parseLudySignatureHeader(header: string): string[] {
  const out: string[] = [];
  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('v1=')) continue;
    const digest = trimmed.slice(3).trim();
    if (HEX_64_RE.test(digest)) {
      out.push(digest.toLowerCase());
    }
  }
  return out;
}

/** Constant-time string comparison for fixed-length lowercase hex digests. */
export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

/** Computes lowercase hex HMAC-SHA256 over `${timestamp}.${rawBody}` using browser Web Crypto (zero network calls). */
export async function computeEmailWebhookHmacHex(
  secret: string,
  timestamp: string,
  rawBody: string,
): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WEB_CRYPTO_UNAVAILABLE');
  }
  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signatureBuffer = await subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${rawBody}`));
  return bytesToLowerHex(new Uint8Array(signatureBuffer));
}

/** Builds a synthetic PII-minimal email.delivered payload for local client-side HMAC verification demos. */
export function buildSampleEmailWebhookPayload(nowSeconds: number = Math.floor(Date.now() / 1000)): string {
  const occurredAt = new Date(nowSeconds * 1000).toISOString();
  return JSON.stringify({
    eventId: '01950000-0000-7000-8000-000000000901',
    eventType: 'email.delivered',
    occurredAt,
    orgId: '01950000-0000-7000-8000-000000000902',
    status: 'delivered',
    messageId: '01950000-0000-7000-8000-000000000903',
  });
}

/** Verifies ludy-timestamp (+/-300s default) and ludy-signature (single or dual-secret v1=...,v1=...) purely client-side. */
export async function verifyEmailWebhookClientSide(
  input: VerifyEmailWebhookInput,
): Promise<VerifyEmailWebhookResult> {
  const toleranceSeconds =
    typeof input.toleranceSeconds === 'number' && Number.isFinite(input.toleranceSeconds) && input.toleranceSeconds >= 0
      ? Math.floor(input.toleranceSeconds)
      : DEFAULT_WEBHOOK_TOLERANCE_SECONDS;

  const secret = input.secret;
  const timestamp = input.timestamp.trim();
  const signatureHeader = input.signatureHeader.trim();

  if (!secret) {
    return {
      valid: false,
      signatureMatch: false,
      timestampValid: false,
      status: 'invalid_input',
      matchedIndex: null,
      candidateCount: 0,
      skewSeconds: null,
      toleranceSeconds,
      expectedHex: null,
      errorCode: 'MISSING_SECRET',
    };
  }

  if (!timestamp) {
    return {
      valid: false,
      signatureMatch: false,
      timestampValid: false,
      status: 'invalid_input',
      matchedIndex: null,
      candidateCount: 0,
      skewSeconds: null,
      toleranceSeconds,
      expectedHex: null,
      errorCode: 'MISSING_TIMESTAMP',
    };
  }

  if (!TIMESTAMP_RE.test(timestamp)) {
    return {
      valid: false,
      signatureMatch: false,
      timestampValid: false,
      status: 'invalid_input',
      matchedIndex: null,
      candidateCount: 0,
      skewSeconds: null,
      toleranceSeconds,
      expectedHex: null,
      errorCode: 'INVALID_TIMESTAMP',
    };
  }

  const tsSeconds = Number.parseInt(timestamp, 10);
  const nowSeconds =
    typeof input.nowSeconds === 'number' && Number.isFinite(input.nowSeconds)
      ? Math.floor(input.nowSeconds)
      : Math.floor(Date.now() / 1000);
  const skewSeconds = nowSeconds - tsSeconds;
  const timestampValid = Math.abs(skewSeconds) <= toleranceSeconds;

  if (!signatureHeader) {
    return {
      valid: false,
      signatureMatch: false,
      timestampValid,
      status: 'invalid_input',
      matchedIndex: null,
      candidateCount: 0,
      skewSeconds,
      toleranceSeconds,
      expectedHex: null,
      errorCode: 'MISSING_SIGNATURE',
    };
  }

  const candidates = parseLudySignatureHeader(signatureHeader);
  if (candidates.length === 0) {
    return {
      valid: false,
      signatureMatch: false,
      timestampValid,
      status: 'invalid_input',
      matchedIndex: null,
      candidateCount: 0,
      skewSeconds,
      toleranceSeconds,
      expectedHex: null,
      errorCode: 'NO_V1_SIGNATURES',
    };
  }

  let expectedHex: string;
  try {
    expectedHex = await computeEmailWebhookHmacHex(secret, timestamp, input.rawBody);
  } catch {
    return {
      valid: false,
      signatureMatch: false,
      timestampValid,
      status: 'invalid_input',
      matchedIndex: null,
      candidateCount: candidates.length,
      skewSeconds,
      toleranceSeconds,
      expectedHex: null,
      errorCode: 'WEB_CRYPTO_UNAVAILABLE',
    };
  }

  let matchedIndex: number | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (candidate !== undefined && constantTimeEqualHex(candidate, expectedHex) && matchedIndex === null) {
      matchedIndex = i;
    }
  }

  const signatureMatch = matchedIndex !== null;
  const valid = signatureMatch && timestampValid;
  const status: WebhookVerificationStatus = valid
    ? 'valid'
    : signatureMatch
      ? 'stale_timestamp'
      : 'invalid_signature';

  return {
    valid,
    signatureMatch,
    timestampValid,
    status,
    matchedIndex,
    candidateCount: candidates.length,
    skewSeconds,
    toleranceSeconds,
    expectedHex,
    errorCode: null,
  };
}
