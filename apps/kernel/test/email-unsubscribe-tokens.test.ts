// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Email E6 unsubscribe key ring, 12-month rotation overlap, config validation, and token codecs (#543).
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import {
  assertUnsubscribeKeySeparation,
  EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS,
  parseUnsubscribeKeyRing,
  signUnsubscribeMailtoToken,
  signUnsubscribeToken,
  unsubscribeMailtoAddress,
  unsubscribeTokenSha256,
  unsubscribeUrl,
  verifyUnsubscribeMailtoToken,
  verifyUnsubscribeToken,
} from '../src/email-unsubscribe-tokens.ts';

const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'ludy-auth',
};

const PUBLIC_ENV = {
  ...BASE_ENV,
  PUBLIC_URL: 'https://api.example.com',
  PUBLIC_AUTH_URL: 'https://auth.example.test/auth/v1',
};

describe('email unsubscribe key ring and token codec (#543)', () => {
  it('signs and verifies zero-PII URL and mailto tokens across 12-month key rotation overlap', () => {
    const oldKey = randomBytes(32).toString('base64');
    const newKey = randomBytes(32).toString('hex');
    const payload = {
      orgId: randomUUID(),
      contactPointId: randomUUID(),
      topicId: randomUUID(),
      mailId: randomUUID(),
    };
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const oldRing = parseUnsubscribeKeyRing(loadConfig({ ...BASE_ENV, EMAIL_UNSUBSCRIBE_KEY: oldKey }));
    const oldUrlTok = signUnsubscribeToken(payload, oldRing, t0)!;
    const oldMailtoTok = signUnsubscribeMailtoToken(payload.mailId, oldRing, t0)!;

    expect(oldUrlTok).toMatch(/^[A-Za-z0-9_-]{140}$/);
    expect(oldMailtoTok).toMatch(/^[a-z2-7]{52}$/);
    // RFC 5321 local-part limit (64 octets) holds for unsubscribe+<token>.
    expect(`unsubscribe+${oldMailtoTok}`.length).toBe(64);
    expect(EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS).toBeGreaterThanOrEqual(365 * 86_400);

    // Binary token layout is fixed-width (105 bytes: version + kid + exp + 4 UUIDs + 32-byte HMAC), no email/name PII.
    const rawUrlBytes = Buffer.from(oldUrlTok, 'base64url');
    expect(rawUrlBytes.byteLength).toBe(105);
    expect(rawUrlBytes[0]).toBe(1);

    // After key rotation with previous key kept for 12+ months, old tokens still verify after 365 days.
    const rotatedRing = parseUnsubscribeKeyRing(
      loadConfig({ ...BASE_ENV, EMAIL_UNSUBSCRIBE_KEY: newKey, EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: oldKey }),
    );
    const t365Days = t0 + 365 * 86_400_000;
    const verifiedUrl = verifyUnsubscribeToken(oldUrlTok, rotatedRing, t365Days);
    expect(verifiedUrl).toMatchObject({ ...payload, tokenSha256: unsubscribeTokenSha256(oldUrlTok) });

    // Mailto tokens survive case-folding by MTAs or acceptInboundEmail.
    const verifiedMailto = verifyUnsubscribeMailtoToken(oldMailtoTok.toUpperCase(), rotatedRing, t365Days);
    expect(verifiedMailto).toMatchObject({ mailId: payload.mailId, tokenSha256: unsubscribeTokenSha256(oldMailtoTok) });

    // Past TTL (> 400 days) and exactly at exp second (`nowMs === exp * 1000`), tokens are rejected.
    const tExpired = t0 + (EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS + 10) * 1000;
    expect(verifyUnsubscribeToken(oldUrlTok, rotatedRing, tExpired)).toBeNull();
    expect(verifyUnsubscribeMailtoToken(oldMailtoTok, rotatedRing, tExpired)).toBeNull();
    const shortUrlTok = signUnsubscribeToken(payload, rotatedRing, t0, 1)!;
    const shortMailtoTok = signUnsubscribeMailtoToken(payload.mailId, rotatedRing, t0, 1)!;
    const shortExpMs = (Math.floor(t0 / 1000) + 1) * 1000;
    expect(verifyUnsubscribeToken(shortUrlTok, rotatedRing, shortExpMs - 1)).not.toBeNull();
    expect(verifyUnsubscribeToken(shortUrlTok, rotatedRing, shortExpMs)).toBeNull();
    expect(verifyUnsubscribeMailtoToken(shortMailtoTok, rotatedRing, shortExpMs - 1)).not.toBeNull();
    expect(verifyUnsubscribeMailtoToken(shortMailtoTok, rotatedRing, shortExpMs)).toBeNull();

    // Tampered or forged tokens are rejected.
    const tamperedUrl = `${oldUrlTok.slice(0, -1)}${oldUrlTok.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyUnsubscribeToken(tamperedUrl, rotatedRing, t0)).toBeNull();
    expect(verifyUnsubscribeToken('not-a-valid-token', rotatedRing, t0)).toBeNull();
    const tamperedMailto = `${oldMailtoTok.slice(0, -1)}${oldMailtoTok.endsWith('a') ? 'b' : 'a'}`;
    expect(verifyUnsubscribeMailtoToken(tamperedMailto, rotatedRing, t0)).toBeNull();

    // URL and mailto address helpers normalize trailing slash and domain case.
    expect(unsubscribeUrl(oldUrlTok, 'https://api.example.com/')).toBe(`https://api.example.com/-/u/${oldUrlTok}`);
    expect(unsubscribeMailtoAddress(oldMailtoTok, 'IN.Example.COM')).toBe(`mailto:unsubscribe+${oldMailtoTok}@in.example.com`);
  });

  it('refuses invalid, sample, or reused secrets (including hex vs base64 of identical bytes) and supports key file fallback', () => {
    const keyBytes = randomBytes(32);
    const keyBase64 = keyBytes.toString('base64');
    const keyBase64UrlUnpadded = keyBytes.toString('base64url');
    const keyHex = keyBytes.toString('hex');
    expect(() => loadConfig({ ...BASE_ENV, EMAIL_UNSUBSCRIBE_KEY: 'too-short' })).toThrow(/32 random bytes/);
    expect(() => loadConfig({ ...BASE_ENV, EMAIL_UNSUBSCRIBE_KEY: 'change-me' })).toThrow(/32 random bytes|sample/);
    expect(() => loadConfig({ ...BASE_ENV, EXPORT_ENCRYPTION_KEY: keyBase64, EMAIL_UNSUBSCRIBE_KEY: keyBase64 })).toThrow(/separate from EXPORT_ENCRYPTION_KEY/);
    expect(() => loadConfig({ ...BASE_ENV, EXPORT_ENCRYPTION_KEY: keyHex, EMAIL_UNSUBSCRIBE_KEY: keyBase64 })).toThrow(/separate from EXPORT_ENCRYPTION_KEY/);
    expect(() => loadConfig({ ...BASE_ENV, CREDENTIAL_KEY: keyHex, EMAIL_UNSUBSCRIBE_KEY: keyBase64 })).toThrow(/separate from CREDENTIAL_KEY/);
    expect(() => loadConfig({ ...BASE_ENV, LUDY_CONTEXT_TOKEN_KEY: keyBase64UrlUnpadded, EMAIL_UNSUBSCRIBE_KEY: keyBase64 })).toThrow(/separate from LUDY_CONTEXT_TOKEN_KEY/);
    expect(() => loadConfig({ ...BASE_ENV, EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: keyBase64 })).toThrow(/without EMAIL_UNSUBSCRIBE_KEY/);
    expect(() => loadConfig({ ...BASE_ENV, EMAIL_UNSUBSCRIBE_KEY: keyBase64, EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: keyHex })).toThrow(/contains EMAIL_UNSUBSCRIBE_KEY/);

    // Local URL uses ephemeral per-process fallback when unconfigured; public URL disables signing until configured.
    expect(parseUnsubscribeKeyRing(loadConfig(BASE_ENV)).isLocalDevFallback).toBe(true);
    const pubUnconfigured = parseUnsubscribeKeyRing(loadConfig(PUBLIC_ENV));
    expect(pubUnconfigured.current).toBeNull();
    expect(signUnsubscribeToken({ orgId: randomUUID(), contactPointId: randomUUID(), topicId: randomUUID(), mailId: randomUUID() }, pubUnconfigured)).toBeNull();

    // EMAIL_UNSUBSCRIBE_KEY_FILE creates a persistent key file when absent and reloads the same key.
    const dir = mkdtempSync(join(tmpdir(), 'ludy-unsub-key-'));
    try {
      const keyFile = join(dir, 'unsub.key').replace(/\\/g, '/');
      const cfg = loadConfig({ ...PUBLIC_ENV, EMAIL_UNSUBSCRIBE_KEY_FILE: keyFile });
      const first = parseUnsubscribeKeyRing(cfg);
      const second = parseUnsubscribeKeyRing(cfg);
      expect(first.current).not.toBeNull();
      expect(second.current?.id).toBe(first.current?.id);

      // File-backed key separation catches reuse across CREDENTIAL_KEY_FILE / LUDY_CONTEXT_TOKEN_KEY_FILE.
      const credFile = join(dir, 'cred.key').replace(/\\/g, '/');
      const reusedBytes = randomBytes(32).toString('base64');
      writeFileSync(credFile, reusedBytes, 'utf8');
      const unsubReuseFile = join(dir, 'unsub-reuse.key').replace(/\\/g, '/');
      writeFileSync(unsubReuseFile, reusedBytes, 'utf8');
      const reuseCfg = loadConfig({
        ...PUBLIC_ENV,
        CREDENTIAL_KEY_FILE: credFile,
        EMAIL_UNSUBSCRIBE_KEY_FILE: unsubReuseFile,
      });
      const reuseRing = parseUnsubscribeKeyRing(reuseCfg);
      expect(() => assertUnsubscribeKeySeparation(reuseCfg, reuseRing)).toThrow(/separate from CREDENTIAL_KEY/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
