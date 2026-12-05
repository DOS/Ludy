// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Projects Client Portals Slice 1 contracts & edge guard (Refs #5893, ADR-0062).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  PORTAL_SESSION_HEADER,
  PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
  PROJECT_PORTAL_PAGE_PREFIX,
  PROJECT_PORTAL_TOKEN_PATTERN,
  zProjectPortalFeedbackSubmitInput,
  zProjectPortalLinkCreateInput,
  zProjectPortalOtpRequestInput,
  zProjectPortalOtpVerifyInput,
  zProjectPortalOtpVerifyResult,
  zProjectPortalPublicView,
  zProjectPortalTaskAddInput,
  zProjectPortalUpdateSaveDraftInput,
} from '@ludy/kernel-contract';
import { sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import {
  derivePortalSessionKey,
  mintPortalSessionCookie,
  PORTAL_SESSION_COOKIE_NAME,
  portalView,
  verifyPortalSessionCookie,
  verifyPortalSessionForBody,
} from '../src/projects-portal.ts';
import { RateLimiter } from '../src/rate-limit.ts';

const VALID_UUID = '00000000-0000-4000-8000-000000000001';
const VALID_TOKEN = 'A'.repeat(43);

describe('Projects Client Portals Slice 1 contracts & edge guard (#5893)', () => {
  it('validates 43-char base64url token shape and rejects malformed tokens before DB queries', async () => {
    expect(PROJECT_PORTAL_TOKEN_PATTERN.test(VALID_TOKEN)).toBe(true);
    expect(PROJECT_PORTAL_TOKEN_PATTERN.test('short')).toBe(false);
    expect(PROJECT_PORTAL_TOKEN_PATTERN.test(`${'A'.repeat(42)}=`)).toBe(false);

    const orgless = vi.fn();
    const fakeRuntime = { orgless } as unknown as Runtime;

    expect(await portalView(fakeRuntime, null)).toBeNull();
    expect(await portalView(fakeRuntime, {})).toBeNull();
    expect(await portalView(fakeRuntime, { token: 'too-short' })).toBeNull();
    expect(await portalView(fakeRuntime, { token: VALID_TOKEN, extra: 'field' })).toBeNull();
    expect(orgless).not.toHaveBeenCalled();
  });

  it('rejects NUL bytes, oversized email lists, and out-of-range expiry days', () => {
    expect(
      zProjectPortalLinkCreateInput.parse({
        projectId: VALID_UUID,
        label: '  Acme Q4  ',
      }),
    ).toMatchObject({
      label: 'Acme Q4',
      expiresInDays: PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
      showDueDate: true,
      allowClientFeedback: false,
    });

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Bad\u0000Label',
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Acme',
        expiresInDays: 0,
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Acme',
        expiresInDays: 366,
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Acme',
        allowedEmails: Array.from({ length: 11 }, (_, i) => `u${i}@example.com`),
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalTaskAddInput.safeParse({
        portalLinkId: VALID_UUID,
        taskId: VALID_UUID,
        clientTitle: 'Deliverable\u00001',
      }).success,
    ).toBe(false);
  });

  it('enforces strict output schemas on public portal view responses', () => {
    const otpRequired = zProjectPortalPublicView.safeParse({
      requiresEmailOtp: true,
      org: 'Acme Co',
      brand: null,
      expiresAt: '2026-12-31T00:00:00.000Z',
    });
    expect(otpRequired.success).toBe(true);

    const leakedOtpTasks = zProjectPortalPublicView.safeParse({
      requiresEmailOtp: true,
      org: 'Acme Co',
      brand: null,
      expiresAt: '2026-12-31T00:00:00.000Z',
      tasks: [],
    });
    expect(leakedOtpTasks.success).toBe(false);

    const openWithExtraField = zProjectPortalPublicView.safeParse({
      requiresEmailOtp: false,
      org: 'Acme Co',
      brand: null,
      portalLabel: 'Acme Q4',
      expiresAt: '2026-12-31T00:00:00.000Z',
      showDueDate: true,
      allowClientFeedback: false,
      tasks: [
        {
          id: VALID_UUID,
          title: 'Design homepage',
          summary: null,
          status: 'in_progress',
          due: '2026-12-15T00:00:00.000Z',
          internalNotes: 'secret',
        },
      ],
    });
    expect(openWithExtraField.success).toBe(false);
  });

  it('serves /-/portal/:token and /-/portal (#<token>) SPA shells with signCsp, no-store, no-referrer, nosniff, and noindex', async () => {
    const webDist = mkdtempSync(join(tmpdir(), 'ludy-portal-spa-'));
    try {
      writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Ludy</title>');
      const config = loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'x'.repeat(32),
        AUTH_ISSUER: 'ludy-auth',
        AUTH_SESSION_CHECK: 'off',
        PUBLIC_URL: 'http://localhost:8080/',
        STATUS_FILE: join(webDist, 'status.json').replace(/^[A-Za-z]:[\\/]/, '/').replace(/\\/g, '/'),
        WEB_DIST: webDist,
        TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
        TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',
      });
      const fakeRuntime = {
        installed: () => true,
        modules: () => ['kernel', 'projects'],
      } as unknown as Runtime;
      const app = createHttpApp({
        config,
        runtime: fakeRuntime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('unused');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });

      for (const path of [`${PROJECT_PORTAL_PAGE_PREFIX}/${VALID_TOKEN}`, PROJECT_PORTAL_PAGE_PREFIX]) {
        const portalRes = await app.request(path);
        expect(portalRes.status, path).toBe(200);
        expect(portalRes.headers.get('cache-control'), path).toBe('no-store');
        expect(portalRes.headers.get('referrer-policy'), path).toBe('no-referrer');
        expect(portalRes.headers.get('x-content-type-options'), path).toBe('nosniff');
        expect(portalRes.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
        expect(portalRes.headers.get('content-security-policy'), path).not.toContain('challenges.cloudflare.com');
      }

      const rootRes = await app.request('/');
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-security-policy')).toContain('challenges.cloudflare.com');
      expect(rootRes.headers.get('cache-control')).not.toBe('no-store');
      expect(rootRes.headers.get('x-robots-tag')).toBeNull();
    } finally {
      rmSync(webDist, { recursive: true, force: true });
    }
  });

  it('validates Slice 2 contracts, HMAC cookie binding, query-token rejection, and HTTP rate/body caps (#5894)', async () => {
    expect(
      zProjectPortalOtpRequestInput.safeParse({
        token: VALID_TOKEN,
        email: '  Client@Acme.Test ',
      }).data,
    ).toEqual({
      token: VALID_TOKEN,
      email: 'client@acme.test',
    });

    expect(
      zProjectPortalOtpVerifyInput.safeParse({
        token: VALID_TOKEN,
        email: 'client@acme.test',
        code: '12345',
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalFeedbackSubmitInput.safeParse({
        token: VALID_TOKEN,
        verdict: 'comment',
        authorName: 'Minh',
        body: '   ',
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalFeedbackSubmitInput.safeParse({
        token: VALID_TOKEN,
        verdict: 'approved',
        authorName: 'Minh',
        body: null,
      }).success,
    ).toBe(true);

    expect(
      zProjectPortalUpdateSaveDraftInput.safeParse({
        portalLinkId: VALID_UUID,
        title: 'Bad\u0000Title',
        bodyMd: 'Body',
      }).success,
    ).toBe(false);

    const key = derivePortalSessionKey(undefined, 'test-portal-secret-0123456789abcdef');
    const tokenHashA = sha256Hex(VALID_TOKEN);
    const tokenHashB = sha256Hex('B'.repeat(43));
    const emailHash = sha256Hex('client@acme.test');
    const minted = mintPortalSessionCookie(key, {
      orgId: VALID_UUID,
      portalLinkId: VALID_UUID,
      tokenHash: tokenHashA,
      emailHash,
      linkExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(
      verifyPortalSessionCookie(`${PORTAL_SESSION_COOKIE_NAME}=${minted.value}`, key, tokenHashA),
    ).toEqual({ orgId: VALID_UUID, portalLinkId: VALID_UUID, emailHash });
    // Cookie minted for link token A must fail verification for link token B (cross-link & post-rotate binding).
    expect(
      verifyPortalSessionCookie(`${PORTAL_SESSION_COOKIE_NAME}=${minted.value}`, key, tokenHashB),
    ).toBeNull();
    expect(
      verifyPortalSessionForBody({ token: VALID_TOKEN }, minted.value, undefined, key),
    ).toEqual({ orgId: VALID_UUID, portalLinkId: VALID_UUID, emailHash });
    expect(
      verifyPortalSessionForBody({ token: VALID_TOKEN }, 'invalid-token', `${PORTAL_SESSION_COOKIE_NAME}=${minted.value}`, key),
    ).toEqual({ orgId: VALID_UUID, portalLinkId: VALID_UUID, emailHash });
    expect(
      verifyPortalSessionForBody({ token: 'B'.repeat(43) }, minted.value, undefined, key),
    ).toBeNull();
    expect(
      zProjectPortalOtpVerifyResult.safeParse({ verified: true, sessionToken: minted.value }).success,
    ).toBe(true);

    const webDist = mkdtempSync(join(tmpdir(), 'ludy-portal-edge-'));
    try {
      writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Ludy</title>');
      const config = loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'x'.repeat(32),
        AUTH_ISSUER: 'ludy-auth',
        AUTH_SESSION_CHECK: 'off',
        PUBLIC_URL: 'http://localhost:8080/',
        CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn',
        STATUS_FILE: join(webDist, 'status.json').replace(/^[A-Za-z]:[\\/]/, '/').replace(/\\/g, '/'),
        WEB_DIST: webDist,
      });
      const orgless = vi.fn(async () => [{ allowed: true }]);
      const fakeRuntime = {
        installed: () => true,
        modules: () => ['kernel', 'projects'],
        orgless,
        appEntitled: async () => true,
      } as unknown as Runtime;
      const app = createHttpApp({
        config,
        runtime: fakeRuntime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('unused');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
        portalLimits: {
          otpRequest: new RateLimiter({ perMinute: 3 }),
          otpVerify: new RateLimiter({ perMinute: 100 }),
          emailOtpVerify: new RateLimiter({ perMinute: 2 }),
        },
      });

      // CORS preflight permits PORTAL_SESSION_HEADER for split-origin portal requests (#6305).
      const preflightRes = await app.request('/api/projects/portal/view', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://app.ludy.vn',
          'access-control-request-method': 'POST',
          'access-control-request-headers': `content-type, ${PORTAL_SESSION_HEADER}`,
        },
      });
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get('access-control-allow-origin')).toBe('https://app.ludy.vn');
      expect(preflightRes.headers.get('access-control-allow-headers')).toContain(PORTAL_SESSION_HEADER);

      // Pre-allowlist per-(tokenHash, emailHash) verify rate limiter returns 429 before DB OTP lookup.
      let verifyDbCalls = 0;
      let orglessCalls = 0;
      const verifyApp = createHttpApp({
        config,
        runtime: {
          installed: () => true,
          modules: () => ['kernel', 'projects'],
          orgless: async () => {
            orglessCalls += 1;
            if (orglessCalls % 2 === 1) return VALID_UUID;
            verifyDbCalls += 1;
            return { orgId: VALID_UUID, verified: false, reason: 'invalid' };
          },
          appEntitled: async () => true,
        } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('unused');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
        portalLimits: {
          otpVerify: new RateLimiter({ perMinute: 100 }),
          emailOtpVerify: new RateLimiter({ perMinute: 2 }),
        },
      });
      // First 2 hits pass limiter (401 from stubbed DB), 3rd hits 429 before DB OTP lookup.
      for (const expectedStatus of [401, 401, 429]) {
        const res = await verifyApp.request('/api/projects/portal/otp/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: VALID_TOKEN, email: 'probe@acme.test', code: '123456' }),
        });
        expect(res.status).toBe(expectedStatus);
      }
      expect(verifyDbCalls).toBe(2);

      const queryTokenRes = await app.request('/api/projects/portal/otp/request?token=secret', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: VALID_TOKEN, email: 'client@acme.test' }),
      });
      expect(queryTokenRes.status).toBe(400);
      expect(queryTokenRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(queryTokenRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');

      const oversizedRes = await app.request('/api/projects/portal/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: VALID_TOKEN, email: `${'a'.repeat(3000)}@acme.test` }),
      });
      expect(oversizedRes.status).toBe(413);
      expect(oversizedRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(oversizedRes.headers.get('cache-control')).toBe('no-store');
      expect(oversizedRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(oversizedRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(oversizedRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // roadmapBodyLimit 413 also emits x-robots-tag: noindex, nofollow alongside no-referrer/no-store/nosniff (#6284).
      const roadmapOversizedRes = await app.request('/api/projects/public-roadmap/acme/main/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'client@acme.test', pad: 'x'.repeat(3000) }),
      });
      expect(roadmapOversizedRes.status).toBe(413);
      expect(roadmapOversizedRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(roadmapOversizedRes.headers.get('cache-control')).toBe('no-store');
      expect(roadmapOversizedRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(roadmapOversizedRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');

      // Cookie Secure flag derives from configured PUBLIC_URL rather than client-spoofed x-forwarded-proto (#6284).
      const makeCookieRuntime = () => {
        let calls = 0;
        return {
          installed: () => true,
          modules: () => ['kernel', 'projects'],
          orgless: async () => {
            calls += 1;
            if (calls % 2 === 1) return VALID_UUID;
            return {
              orgId: VALID_UUID,
              portalLinkId: VALID_UUID,
              verified: true,
              emailHash,
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            };
          },
          appEntitled: async () => true,
        } as unknown as Runtime;
      };
      const httpAppForCookie = createHttpApp({
        config,
        runtime: makeCookieRuntime(),
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('unused');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
      const spoofedHttpsCookieRes = await httpAppForCookie.request('/api/projects/portal/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
        body: JSON.stringify({ token: VALID_TOKEN, email: 'client@acme.test', code: '123456' }),
      });
      expect(spoofedHttpsCookieRes.status).toBe(200);
      const httpSetCookie = spoofedHttpsCookieRes.headers.get('set-cookie') ?? '';
      expect(httpSetCookie).toContain(`${PORTAL_SESSION_COOKIE_NAME}=`);
      expect(httpSetCookie).toContain('HttpOnly');
      expect(httpSetCookie).not.toContain('Secure');

      const httpsConfig = loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'x'.repeat(32),
        AUTH_ISSUER: 'ludy-auth',
        AUTH_SESSION_CHECK: 'off',
        PUBLIC_URL: 'https://localhost:8443/',
        STATUS_FILE: join(webDist, 'status.json').replace(/^[A-Za-z]:[\\/]/, '/').replace(/\\/g, '/'),
        WEB_DIST: webDist,
      });
      const httpsAppForCookie = createHttpApp({
        config: httpsConfig,
        runtime: makeCookieRuntime(),
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('unused');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
      const spoofedHttpVerifyRes = await httpsAppForCookie.request('/api/projects/portal/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'http' },
        body: JSON.stringify({ token: VALID_TOKEN, email: 'client@acme.test', code: '123456' }),
      });
      expect(spoofedHttpVerifyRes.status).toBe(200);
      const httpsSetCookie = spoofedHttpVerifyRes.headers.get('set-cookie') ?? '';
      expect(httpsSetCookie).toContain('; Secure');
      const httpsCookiePair = httpsSetCookie.split(';')[0] ?? '';
      expect(httpsCookiePair).toContain(`${PORTAL_SESSION_COOKIE_NAME}=`);

      // Clearing a stale session cookie on an HTTPS deployment also keeps Secure despite x-forwarded-proto: http.
      let clearCalls = 0;
      const httpsClearApp = createHttpApp({
        config: httpsConfig,
        runtime: {
          installed: () => true,
          modules: () => ['kernel', 'projects'],
          orgless: async () => {
            clearCalls += 1;
            return clearCalls === 1 ? VALID_UUID : null;
          },
          appEntitled: async () => true,
        } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('unused');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
      const clearVerifyRes = await httpsClearApp.request('/api/projects/portal/view', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-proto': 'http',
          cookie: httpsCookiePair,
        },
        body: JSON.stringify({ token: VALID_TOKEN }),
      });
      expect(clearVerifyRes.status).toBe(404);
      const clearedCookie = clearVerifyRes.headers.get('set-cookie') ?? '';
      expect(clearedCookie).toContain('Max-Age=0');
      expect(clearedCookie).toContain('; Secure');

      const badRes1 = await app.request('/api/projects/portal/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'bad', email: 'client@acme.test' }),
      });
      const badRes2 = await app.request('/api/projects/portal/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'bad', email: 'client@acme.test' }),
      });
      const rateRes = await app.request('/api/projects/portal/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'bad', email: 'client@acme.test' }),
      });
      expect(badRes1.status).toBe(422);
      expect(badRes2.status).toBe(422);
      expect(rateRes.status).toBe(429);
      expect(rateRes.headers.get('retry-after')).toBeTruthy();
    } finally {
      rmSync(webDist, { recursive: true, force: true });
    }
  });
});
