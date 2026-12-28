// SPDX-License-Identifier: AGPL-3.0-only
// Short-lived stateless HMAC ticket and strict CSP builder for Ludy Mail sandboxed HTML preview (#13416).
// Mirrors email-preview-ticket.ts and media-ticket.ts canonical v2 framing so each payload has one exact spelling.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAIL_PREVIEW_TICKET_KEY_LABEL = 'ludy.mail.v1|preview-ticket';
export const MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS = 600;
export const MAIL_PREVIEW_TICKET_SKEW_SECONDS = 5;
export const MAIL_PREVIEW_TICKET_PURPOSE = 'mail_preview';

export interface MailPreviewTicketPayload {
  orgId: string;
  userId: string;
  sessionId: string;
  aal: 'aal1' | 'aal2';
  mfaAt: number | null;
  messageId: string;
  allowRemoteImages: boolean;
  purpose: typeof MAIL_PREVIEW_TICKET_PURPOSE;
  iat: number;
  exp: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// v2, a payload of at most ~1 KiB of JSON (1400 base64url chars), and a 32-byte SHA-256 MAC (43 base64url chars).
const SHAPE = /^v2\.([A-Za-z0-9_-]{1,1400})\.([A-Za-z0-9_-]{43})$/;
// oxlint-disable-next-line no-control-regex
const CSP_FORBIDDEN_CHARS = /[\u0000-\u001f\u007f\s;,]/;

function validateFrameAncestor(ancestor: string): string {
  if (!ancestor || CSP_FORBIDDEN_CHARS.test(ancestor)) {
    throw new RangeError('Invalid frame-ancestors entry for mail preview CSP');
  }
  if (ancestor === "'self'" || ancestor === "'none'") return ancestor;
  let parsed: URL;
  try {
    parsed = new URL(ancestor);
  } catch {
    throw new RangeError('frame-ancestors entry must be a valid origin or keyword');
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.origin !== ancestor ||
    !parsed.hostname ||
    parsed.hostname.includes('*')
  ) {
    throw new RangeError('frame-ancestors origin must be an exact non-wildcard http(s) origin without path or query');
  }
  return parsed.origin;
}

/**
 * Builds the strict Content-Security-Policy header for /api/mail/message-preview (docs/plan/ludy-mail.md Section 7).
 * Blocks remote images and tracking pixels by default (img-src data:), relaxing to img-src https: data:
 * ONLY when allowRemoteImages is explicitly true. Keeps scripts, forms, same-origin access, and base-uri locked off.
 */
export function mailPreviewCsp(frameAncestors: readonly string[], allowRemoteImages = false): string {
  const ancestors = frameAncestors.length > 0 ? frameAncestors.map(validateFrameAncestor) : ["'none'"];
  if (ancestors.includes("'none'") && ancestors.length > 1) {
    throw new RangeError("frame-ancestors cannot combine 'none' with other origins");
  }
  const imgSrc = allowRemoteImages === true ? 'https: data:' : 'data:';
  return `sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}; base-uri 'none'; form-action 'none'; frame-ancestors ${ancestors.join(' ')}`;
}

/** Derives the domain-separated HMAC signing key for Ludy Mail preview tickets. */
export function mailPreviewTicketKey(secret: string): Buffer {
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new RangeError('Mail preview ticket secret must be a non-empty string');
  }
  return createHmac('sha256', secret).update('ludy-mail-preview-ticket-v1', 'utf8').digest();
}

/** Fast structural check on an untrusted ticket string before key derivation or verification. */
export function wellFormedMailPreviewTicket(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1500 && SHAPE.test(value);
}

const isCanonicalBase64Url = (text: string): boolean => Buffer.from(text, 'base64url').toString('base64url') === text;

function canonicalJson(p: MailPreviewTicketPayload): string {
  return JSON.stringify({
    orgId: p.orgId.toLowerCase(),
    userId: p.userId.toLowerCase(),
    sessionId: p.sessionId,
    aal: p.aal,
    mfaAt: p.mfaAt,
    messageId: p.messageId.toLowerCase(),
    allowRemoteImages: p.allowRemoteImages,
    purpose: p.purpose,
    iat: p.iat,
    exp: p.exp,
  });
}

function mac(key: Buffer, signed: string): Buffer {
  return createHmac('sha256', key).update(signed, 'utf8').digest();
}

export function signMailPreviewTicket(key: Buffer, payload: MailPreviewTicketPayload): string {
  if (!Buffer.isBuffer(key) || key.length === 0) {
    throw new RangeError('Mail preview ticket signing key must be non-empty');
  }
  const body = Buffer.from(canonicalJson(payload), 'utf8').toString('base64url');
  const signed = `v2.${body}`;
  return `${signed}.${mac(key, signed).toString('base64url')}`;
}

export function verifyMailPreviewTicket(
  token: string,
  key: Buffer,
  nowSeconds: number,
): MailPreviewTicketPayload | null {
  if (!Buffer.isBuffer(key) || key.length === 0) return null;
  if (!Number.isFinite(nowSeconds)) return null;
  const match = SHAPE.exec(token);
  if (!match) return null;
  const [, bodyB64, sigB64] = match;
  if (!bodyB64 || !sigB64) return null;
  if (!isCanonicalBase64Url(bodyB64) || !isCanonicalBase64Url(sigB64)) return null;

  const expected = mac(key, `v2.${bodyB64}`);
  const actualSig = Buffer.from(sigB64, 'base64url');
  if (actualSig.length !== expected.length || !timingSafeEqual(actualSig, expected)) return null;

  let text: string;
  let decoded: unknown;
  try {
    text = Buffer.from(bodyB64, 'base64url').toString('utf8');
    decoded = JSON.parse(text);
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
  const p = decoded as Record<string, unknown>;

  if (typeof p.orgId !== 'string' || !UUID.test(p.orgId)) return null;
  if (typeof p.userId !== 'string' || !UUID.test(p.userId)) return null;
  if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || p.sessionId.length > 256) return null;
  if (p.aal !== 'aal1' && p.aal !== 'aal2') return null;
  if (p.mfaAt !== null && (typeof p.mfaAt !== 'number' || !Number.isSafeInteger(p.mfaAt) || p.mfaAt < 0)) return null;
  if (typeof p.messageId !== 'string' || !UUID.test(p.messageId)) return null;
  if (typeof p.allowRemoteImages !== 'boolean') return null;
  if (p.purpose !== MAIL_PREVIEW_TICKET_PURPOSE) return null;
  if (typeof p.iat !== 'number' || !Number.isSafeInteger(p.iat) || p.iat <= 0) return null;
  if (typeof p.exp !== 'number' || !Number.isSafeInteger(p.exp) || p.exp <= p.iat) return null;

  const candidate: MailPreviewTicketPayload = {
    orgId: p.orgId,
    userId: p.userId,
    sessionId: p.sessionId,
    aal: p.aal,
    mfaAt: p.mfaAt,
    messageId: p.messageId,
    allowRemoteImages: p.allowRemoteImages,
    purpose: MAIL_PREVIEW_TICKET_PURPOSE,
    iat: p.iat,
    exp: p.exp,
  };
  if (canonicalJson(candidate) !== text) return null;
  if (candidate.exp <= nowSeconds) return null;
  if (candidate.exp > nowSeconds + MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS) return null;
  if (candidate.exp - candidate.iat > MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS) return null;
  if (candidate.iat > nowSeconds + MAIL_PREVIEW_TICKET_SKEW_SECONDS) return null;
  return candidate;
}
