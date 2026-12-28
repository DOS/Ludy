// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail sandboxed HTML preview HMAC ticket and strict CSP (#13416).
// Self-contained under apps/kernel/test/invariant/ so future protected-path PRs run this locked against base.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { emailPreviewTicketKey } from '../../src/email-preview-ticket.ts';
import {
  MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS,
  MAIL_PREVIEW_TICKET_PURPOSE,
  mailPreviewCsp,
  mailPreviewTicketKey,
  signMailPreviewTicket,
  verifyMailPreviewTicket,
  type MailPreviewTicketPayload,
} from '../../src/mail-preview-ticket.ts';

const SECRET = 'mail-preview-invariant-secret-0123456789abcdef';
const KEY = mailPreviewTicketKey(SECRET);
const NOW = 1_800_000_000;

function payload(overrides: Partial<MailPreviewTicketPayload> = {}): MailPreviewTicketPayload {
  return {
    orgId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    sessionId: 'sess-invariant-01',
    aal: 'aal2',
    mfaAt: NOW - 30,
    messageId: '33333333-3333-4333-8333-333333333333',
    allowRemoteImages: false,
    purpose: MAIL_PREVIEW_TICKET_PURPOSE,
    iat: NOW,
    exp: NOW + 600,
    ...overrides,
  };
}

function tamperField(token: string, patch: Record<string, unknown>): string {
  const [version, bodyB64, sigB64] = token.split('.') as [string, string, string];
  const obj = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8')) as Record<string, unknown>;
  const nextBody = Buffer.from(JSON.stringify({ ...obj, ...patch }), 'utf8').toString('base64url');
  return `${version}.${nextBody}.${sigB64}`;
}

describe('mail-preview-ticket security invariants (#13416)', () => {
  it('pins TTL cap <= 600s and enforces domain-separated HMAC keys distinct from email-preview-ticket', () => {
    expect(MAIL_PREVIEW_TICKET_MAX_TTL_SECONDS).toBeLessThanOrEqual(600);
    expect(KEY.equals(emailPreviewTicketKey(SECRET))).toBe(false);
    const token = signMailPreviewTicket(KEY, payload());
    expect(verifyMailPreviewTicket(token, emailPreviewTicketKey(SECRET), NOW)).toBeNull();
  });

  it('refuses tampering on every security-bound claim (orgId, userId, sessionId, aal, mfaAt, messageId, allowRemoteImages, purpose, exp)', () => {
    const token = signMailPreviewTicket(KEY, payload());
    expect(verifyMailPreviewTicket(token, KEY, NOW)?.allowRemoteImages).toBe(false);

    const mutations: Array<Record<string, unknown>> = [
      { orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      { sessionId: 'other-session' },
      { aal: 'aal1' },
      { mfaAt: NOW },
      { messageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      { allowRemoteImages: true },
      { purpose: 'email_preview' },
      { exp: NOW + 601 },
    ];
    for (const patch of mutations) {
      expect(verifyMailPreviewTicket(tamperField(token, patch), KEY, NOW)).toBeNull();
    }

    // Even a freshly signed ticket with TTL > 600s or expired exp must fail verification.
    expect(verifyMailPreviewTicket(signMailPreviewTicket(KEY, payload({ exp: NOW + 601 })), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(signMailPreviewTicket(KEY, payload({ exp: NOW })), KEY, NOW)).toBeNull();
    expect(verifyMailPreviewTicket(signMailPreviewTicket(KEY, payload({ mfaAt: 1e20 })), KEY, NOW)).toBeNull();

    // Re-signed non-canonical JSON (extra field) must also be refused.
    const extraBody = Buffer.from(JSON.stringify({ ...payload(), extra: 1 }), 'utf8').toString('base64url');
    const signed = `v2.${extraBody}`;
    const mac = createHmac('sha256', KEY).update(signed, 'utf8').digest().toString('base64url');
    expect(verifyMailPreviewTicket(`${signed}.${mac}`, KEY, NOW)).toBeNull();
  });

  it('enforces exact strict CSP policy and rejects wildcards and injection in frame-ancestors', () => {
    expect(mailPreviewCsp(['https://app.ludy.vn'], false)).toBe(
      "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors https://app.ludy.vn",
    );
    expect(mailPreviewCsp(['https://app.ludy.vn'], true)).toBe(
      "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors https://app.ludy.vn",
    );

    for (const bad of [
      '*',
      'https://*',
      'https://*.ludy.vn',
      'https://app.ludy.vn; script-src *',
      'https://app.ludy.vn\r\n',
      ' https://app.ludy.vn',
      'https://app.ludy.vn/path',
    ]) {
      expect(() => mailPreviewCsp([bad], false), bad).toThrow(RangeError);
    }
    expect(() => mailPreviewCsp(["'none'", 'https://app.ludy.vn'], false)).toThrow(RangeError);
  });

  it('refuses empty HMAC secrets and empty key buffers (#13487)', () => {
    expect(() => mailPreviewTicketKey('')).toThrow(RangeError);
    expect(() => mailPreviewTicketKey('   ')).toThrow(RangeError);
    expect(() => signMailPreviewTicket(Buffer.alloc(0), payload())).toThrow(RangeError);
    const token = signMailPreviewTicket(KEY, payload());
    expect(verifyMailPreviewTicket(token, Buffer.alloc(0), NOW)).toBeNull();
  });
});
