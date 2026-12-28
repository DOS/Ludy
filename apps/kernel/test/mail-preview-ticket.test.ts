// SPDX-License-Identifier: AGPL-3.0-only
// Unit and security tests for Ludy Mail preview HMAC tickets and strict CSP builder (#13416).
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { emailPreviewTicketKey } from '../src/email-preview-ticket.ts';
import {
  MAIL_PREVIEW_TICKET_KEY_LABEL,
  MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS,
  MAIL_PREVIEW_TICKET_PURPOSE,
  MAIL_PREVIEW_TICKET_SKEW_SECONDS,
  mailPreviewCsp,
  mailPreviewTicketKey,
  signMailPreviewTicket,
  verifyMailPreviewTicket,
  wellFormedMailPreviewTicket,
  type MailPreviewTicketPayload,
} from '../src/mail-preview-ticket.ts';

const SECRET = 'test-mail-preview-root-secret-32-bytes';
const KEY = mailPreviewTicketKey(SECRET);
const NOW = 1_800_000_000;

function makePayload(over: Partial<MailPreviewTicketPayload> = {}): MailPreviewTicketPayload {
  return {
    orgId: randomUUID(),
    userId: randomUUID(),
    sessionId: randomUUID(),
    aal: 'aal1',
    mfaAt: null,
    messageId: randomUUID(),
    allowRemoteImages: false,
    purpose: MAIL_PREVIEW_TICKET_PURPOSE,
    iat: NOW,
    exp: NOW + MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS,
    ...over,
  };
}

function canonicalText(p: MailPreviewTicketPayload): string {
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

function signRawText(text: string, key = KEY, version = 'v2'): string {
  const body = Buffer.from(text, 'utf8').toString('base64url');
  const signed = `${version}.${body}`;
  const sig = createHmac('sha256', key).update(signed, 'utf8').digest().toString('base64url');
  return `${signed}.${sig}`;
}

function tamperPayload(ticket: string, mutate: (p: Record<string, unknown>) => void): string {
  const [version, body, sig] = ticket.split('.') as [string, string, string];
  const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
  mutate(parsed);
  return `${version}.${Buffer.from(JSON.stringify(parsed), 'utf8').toString('base64url')}.${sig}`;
}

describe('mailPreviewTicket signing and verification', () => {
  it('round-trips a valid v2 ticket with allowRemoteImages false and true', () => {
    expect(MAIL_PREVIEW_TICKET_KEY_LABEL).toBe('ludy.mail.v1|preview-ticket');

    const pDefault = makePayload({ allowRemoteImages: false });
    const tDefault = signMailPreviewTicket(KEY, pDefault);
    expect(wellFormedMailPreviewTicket(tDefault)).toBe(true);
    expect(verifyMailPreviewTicket(tDefault, KEY, NOW)).toEqual(pDefault);

    const pRemote = makePayload({ aal: 'aal2', mfaAt: NOW - 45, allowRemoteImages: true });
    const tRemote = signMailPreviewTicket(KEY, pRemote);
    expect(wellFormedMailPreviewTicket(tRemote)).toBe(true);
    expect(verifyMailPreviewTicket(tRemote, KEY, NOW)).toEqual(pRemote);
  });

  it('derives a domain-separated key distinct from emailPreviewTicketKey', () => {
    const emailKey = emailPreviewTicketKey(SECRET);
    expect(KEY.equals(emailKey)).toBe(false);

    const p = makePayload();
    const signedWithEmailKey = signMailPreviewTicket(emailKey, p);
    expect(verifyMailPreviewTicket(signedWithEmailKey, KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(signMailPreviewTicket(KEY, p), randomBytes(32), NOW)).toBeNull();
  });

  it('refuses tampering with orgId, userId, sessionId, aal, mfaAt, messageId, allowRemoteImages, or signature', () => {
    const p = makePayload({ aal: 'aal2', mfaAt: NOW - 10, allowRemoteImages: false });
    const ticket = signMailPreviewTicket(KEY, p);

    expect(verifyMailPreviewTicket(tamperPayload(ticket, (o) => (o.orgId = randomUUID())), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(tamperPayload(ticket, (o) => (o.userId = randomUUID())), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(tamperPayload(ticket, (o) => (o.sessionId = randomUUID())), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(tamperPayload(ticket, (o) => (o.aal = 'aal1')), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(tamperPayload(ticket, (o) => (o.mfaAt = NOW)), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(tamperPayload(ticket, (o) => (o.messageId = randomUUID())), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(tamperPayload(ticket, (o) => (o.allowRemoteImages = true)), KEY, NOW)).toBeNull();

    const parts = ticket.split('.') as [string, string, string];
    const flippedSig = `${parts[2].startsWith('A') ? 'B' : 'A'}${parts[2].slice(1)}`;
    expect(verifyMailPreviewTicket(`${parts[0]}.${parts[1]}.${flippedSig}`, KEY, NOW)).toBeNull();
  });

  it('enforces TTL <= 600s, expiry, and clock skew rules even on validly signed tickets', () => {
    const ok = (over: Partial<MailPreviewTicketPayload>, now = NOW) =>
      verifyMailPreviewTicket(signMailPreviewTicket(KEY, makePayload(over)), KEY, now) !== null;

    expect(ok({})).toBe(true);
    expect(ok({ exp: NOW - 1 })).toBe(false);
    expect(ok({ exp: NOW })).toBe(false);
    expect(ok({ iat: NOW - MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS + 1, exp: NOW + 1 })).toBe(true);
    // Exceeding exp - iat > 600s is refused even if exp <= now + 600s.
    expect(ok({ iat: NOW - 10, exp: NOW + MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS })).toBe(false);
    // Exceeding now + 600s is refused.
    expect(ok({ iat: NOW, exp: NOW + MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS + 1 })).toBe(false);
    // Skew tolerance (<= 5s) allowed; beyond skew refused.
    expect(ok({ iat: NOW + MAIL_PREVIEW_TICKET_SKEW_SECONDS, exp: NOW + 60 })).toBe(true);
    expect(ok({ iat: NOW + MAIL_PREVIEW_TICKET_SKEW_SECONDS + 1, exp: NOW + 60 })).toBe(false);
    // exp <= iat refused.
    expect(ok({ iat: NOW, exp: NOW })).toBe(false);
    // Non-finite nowSeconds refused.
    expect(verifyMailPreviewTicket(signMailPreviewTicket(KEY, makePayload()), KEY, Number.NaN)).toBeNull();
  });

  it('refuses invalid field types, wrong purpose, and malformed shapes even when validly signed', () => {
    for (const bad of [
      { purpose: 'email_preview' },
      { orgId: 'not-a-uuid' },
      { userId: 'not-a-uuid' },
      { messageId: 'not-a-uuid' },
      { sessionId: '' },
      { sessionId: 's'.repeat(257) },
      { aal: 'aal3' },
      { mfaAt: -1 },
      { mfaAt: 1.5 },
      { mfaAt: 'now' },
      { allowRemoteImages: 'true' },
      { allowRemoteImages: 1 },
      { iat: 0 },
      { exp: 1.5 },
    ]) {
      const p = { ...makePayload(), ...bad };
      expect(verifyMailPreviewTicket(signRawText(JSON.stringify(p)), KEY, NOW), JSON.stringify(bad)).toBeNull();
    }

    for (const raw of [null, 42, 'str', [], {}]) {
      expect(verifyMailPreviewTicket(signRawText(JSON.stringify(raw)), KEY, NOW)).toBeNull();
    }

    const good = signMailPreviewTicket(KEY, makePayload());
    const [, body, sig] = good.split('.') as [string, string, string];
    for (const malformed of [
      '',
      'v1',
      `v1.${body}.${sig}`,
      `v2.${body}`,
      `v2.${body}.${sig}.extra`,
      `v2.${body}.${sig.slice(1)}`,
      `v2.${'A'.repeat(1501)}.${sig}`,
    ]) {
      expect(verifyMailPreviewTicket(malformed, KEY, NOW)).toBeNull();
    }
    for (const badShape of [undefined, null, 123, '', 'v1.a.b', 'x'.repeat(1600)]) {
      expect(wellFormedMailPreviewTicket(badShape)).toBe(false);
    }
  });

  it('enforces one canonical spelling (JSON field order, whitespace, escapes, lowercase UUIDs, canonical base64url)', () => {
    const p = makePayload();
    const canonical = canonicalText(p);
    expect(verifyMailPreviewTicket(signRawText(canonical), KEY, NOW)).toEqual(p);

    // Uppercase UUIDs are normalized on sign and rejected if raw-signed in uppercase.
    const upper: MailPreviewTicketPayload = {
      ...p,
      orgId: p.orgId.toUpperCase(),
      userId: p.userId.toUpperCase(),
      messageId: p.messageId.toUpperCase(),
    };
    expect(signMailPreviewTicket(KEY, upper)).toBe(signMailPreviewTicket(KEY, p));
    expect(verifyMailPreviewTicket(signRawText(JSON.stringify(upper)), KEY, NOW)).toBeNull();

    // Non-canonical JSON variants are refused even with valid MAC.
    const variants: Record<string, string> = {
      extraField: canonical.replace(/}$/, ',"extra":1}'),
      reorderedFields: JSON.stringify({ exp: p.exp, ...JSON.parse(canonical) }),
      extraSpace: canonical.replace(',', ', '),
      trailingNewline: `${canonical}\n`,
      escapedKey: canonical.replace('"orgId"', '"\\u006frgId"'),
    };
    for (const [name, text] of Object.entries(variants)) {
      expect(verifyMailPreviewTicket(signRawText(text), KEY, NOW), name).toBeNull();
    }

    // Non-canonical base64url low bits on signature are refused.
    const good = signMailPreviewTicket(KEY, p);
    const [version, body, mac] = good.split('.') as [string, string, string];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = alphabet.indexOf(mac.slice(-1));
    const sameByteChars = [0, 1, 2, 3].map((low) => alphabet[(lastIdx & ~3) | low]!);
    for (const ch of sameByteChars) {
      const candidate = `${version}.${body}.${mac.slice(0, -1)}${ch}`;
      expect(verifyMailPreviewTicket(candidate, KEY, NOW) !== null, ch).toBe(ch === mac.slice(-1));
    }
  });
});

describe('mailPreviewCsp strict CSP header builder', () => {
  it('blocks remote images by default and matches docs/plan/ludy-mail.md Section 7 exactly', () => {
    const expectedDefault =
      "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors https://app.ludy.vn";
    expect(mailPreviewCsp(['https://app.ludy.vn'])).toBe(expectedDefault);
    expect(mailPreviewCsp(['https://app.ludy.vn'], false)).toBe(expectedDefault);
  });

  it('relaxes img-src to https: data: ONLY when allowRemoteImages is true while keeping sandbox and script/form locks intact', () => {
    const csp = mailPreviewCsp(["'self'", 'https://app.ludy.vn'], true);
    expect(csp).toBe(
      "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://app.ludy.vn",
    );
    expect(csp).not.toContain('allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).not.toContain('allow-forms');
    expect(csp).not.toContain('script-src');
  });

  it('defaults empty frameAncestors to none and rejects CSP injection attempts in frameAncestors', () => {
    expect(mailPreviewCsp([], false)).toContain("frame-ancestors 'none'");
    for (const bad of [
      '*',
      'https://*',
      'https://*.example.test',
      ' https://app.ludy.vn',
      'https://app.ludy.vn\r\n',
      'https://app.ludy.vn; script-src *',
      'https://app.ludy.vn/path',
      'https://app.ludy.vn\r\nX-Injected: 1',
      'javascript:alert(1)',
      '',
    ]) {
      expect(() => mailPreviewCsp([bad], false), bad).toThrow(RangeError);
    }
    expect(() => mailPreviewCsp(["'none'", 'https://app.ludy.vn'], false)).toThrow(RangeError);
    expect(verifyMailPreviewTicket(signMailPreviewTicket(KEY, makePayload({ mfaAt: 1e20 })), KEY, NOW)).toBeNull();
  });
});
