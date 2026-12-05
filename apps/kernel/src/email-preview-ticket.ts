// SPDX-License-Identifier: AGPL-3.0-only
// Short-lived stateless HMAC ticket for sandboxed email template HTML preview (#541, Email E4).
// Mirrors media-ticket.ts canonical v2 framing so each payload has one exact spelling.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { zEmailPreviewTicketInput, type EmailPreviewTicketInput } from '@ludy/kernel-contract';

export const EMAIL_PREVIEW_TICKET_KEY_LABEL = 'ludy.email.v1|preview-ticket';
export const EMAIL_PREVIEW_TICKET_MAX_TTL_SECONDS = 600;
export const EMAIL_PREVIEW_TICKET_SKEW_SECONDS = 5;
export const EMAIL_PREVIEW_TICKET_PURPOSE = 'email_preview';

// The CSP of the sandboxed preview page. A draft an AI app wrote (#6451 review N7) loads no remote image: a tracking pixel in it would tell a stranger's server who opened
// the preview and when; the person sees the images only in what is really sent, after they approved it.
export function emailPreviewCsp(frameAncestors: readonly string[], blockRemoteImages: boolean): string {
  return `sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src ${blockRemoteImages ? 'data:' : 'https: data:'}; base-uri 'none'; form-action 'none'; frame-ancestors ${frameAncestors.join(' ')}`;
}

export interface EmailPreviewTicketPayload {
  orgId: string;
  userId: string;
  sessionId: string;
  aal: 'aal1' | 'aal2';
  mfaAt: number | null;
  target: EmailPreviewTicketInput;
  purpose: typeof EMAIL_PREVIEW_TICKET_PURPOSE;
  iat: number;
  exp: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHAPE = /^v2\.([A-Za-z0-9_-]{1,1400})\.([A-Za-z0-9_-]{43})$/;

export function emailPreviewTicketKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('ludy-email-preview-ticket-v1', 'utf8').digest();
}

export function wellFormedEmailPreviewTicket(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1500 && SHAPE.test(value);
}

const isCanonicalBase64Url = (text: string): boolean => Buffer.from(text, 'base64url').toString('base64url') === text;

function canonicalJson(p: EmailPreviewTicketPayload): string {
  const target =
    p.target.source === 'builtin'
      ? { source: 'builtin' as const, slot: p.target.slot, locale: p.target.locale }
      : p.target.source === 'campaign'
        ? { source: 'campaign' as const, campaignId: p.target.campaignId.toLowerCase() }
        : {
            source: 'template' as const,
            templateId: p.target.templateId.toLowerCase(),
            ...(p.target.version !== undefined ? { version: p.target.version } : {}),
          };
  return JSON.stringify({
    orgId: p.orgId.toLowerCase(),
    userId: p.userId.toLowerCase(),
    sessionId: p.sessionId,
    aal: p.aal,
    mfaAt: p.mfaAt,
    target,
    purpose: p.purpose,
    iat: p.iat,
    exp: p.exp,
  });
}

function mac(key: Buffer, signed: string): Buffer {
  return createHmac('sha256', key).update(signed, 'utf8').digest();
}

export function signEmailPreviewTicket(key: Buffer, payload: EmailPreviewTicketPayload): string {
  const body = Buffer.from(canonicalJson(payload), 'utf8').toString('base64url');
  const signed = `v2.${body}`;
  return `${signed}.${mac(key, signed).toString('base64url')}`;
}

export function verifyEmailPreviewTicket(token: string, key: Buffer, nowSeconds: number): EmailPreviewTicketPayload | null {
  const match = SHAPE.exec(token);
  if (!match) return null;
  const [, bodyB64, sigB64] = match;
  if (!bodyB64 || !sigB64) return null;
  if (!isCanonicalBase64Url(bodyB64) || !isCanonicalBase64Url(sigB64)) return null;
  const expected = mac(key, `v2.${bodyB64}`);
  const actualSig = Buffer.from(sigB64, 'base64url');
  if (actualSig.length !== expected.length || !timingSafeEqual(actualSig, expected)) return null;

  let text: string;
  let parsed: unknown;
  try {
    text = Buffer.from(bodyB64, 'base64url').toString('utf8');
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;

  if (typeof p.orgId !== 'string' || !UUID.test(p.orgId)) return null;
  if (typeof p.userId !== 'string' || !UUID.test(p.userId)) return null;
  if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || p.sessionId.length > 256) return null;
  if (p.aal !== 'aal1' && p.aal !== 'aal2') return null;
  if (p.mfaAt !== null && (typeof p.mfaAt !== 'number' || !Number.isInteger(p.mfaAt) || p.mfaAt < 0)) return null;
  if (p.purpose !== EMAIL_PREVIEW_TICKET_PURPOSE) return null;
  if (typeof p.iat !== 'number' || !Number.isInteger(p.iat) || p.iat <= 0) return null;
  if (typeof p.exp !== 'number' || !Number.isInteger(p.exp) || p.exp <= p.iat) return null;

  const targetParsed = zEmailPreviewTicketInput.safeParse(p.target);
  if (!targetParsed.success) return null;

  const candidate: EmailPreviewTicketPayload = {
    orgId: p.orgId,
    userId: p.userId,
    sessionId: p.sessionId,
    aal: p.aal,
    mfaAt: p.mfaAt,
    target: targetParsed.data,
    purpose: EMAIL_PREVIEW_TICKET_PURPOSE,
    iat: p.iat,
    exp: p.exp,
  };
  if (canonicalJson(candidate) !== text) return null;
  if (candidate.exp <= nowSeconds) return null;
  if (candidate.exp > nowSeconds + EMAIL_PREVIEW_TICKET_MAX_TTL_SECONDS) return null;
  if (candidate.exp - candidate.iat > EMAIL_PREVIEW_TICKET_MAX_TTL_SECONDS) return null;
  if (candidate.iat > nowSeconds + EMAIL_PREVIEW_TICKET_SKEW_SECONDS) return null;
  return candidate;
}
