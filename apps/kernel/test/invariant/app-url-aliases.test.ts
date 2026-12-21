// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for dual-domain frontend aliases (APP_URL_ALIASES, #11158):
// - Malformed or non-CORS aliases fail boot closed.
// - Public deployments refuse plain http aliases.
// - Unlisted origins remain rejected for CORS and browser origin checks.
// - PUBLIC_URL remains the single canonical OAuth/MCP issuer and auth proxy origin.
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { appOrigins, isAllowedAppOrigin, loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';

const BASE = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  AUTH_ISSUER: 'ludy-auth',
  WEB_DIST: '/nonexistent',
};

const PUBLIC_SPLIT = {
  ...BASE,
  PUBLIC_URL: 'https://api.ludy.vn',
  APP_URL: 'https://app.ludy.vn',
  AUTH_UPSTREAM_URL: 'http://auth:9999',
};

describe('APP_URL_ALIASES security invariants (#11158)', () => {
  it('fails boot closed on malformed APP_URL_ALIASES entries', () => {
    const malformed = [
      '*',
      'https://*.ludy.so',
      'https://app.ludy.so/',
      'https://app.ludy.so/app',
      'https://app.ludy.so?next=/',
      'https://app.ludy.so#frag',
      'https://user:pass@app.ludy.so',
      'javascript:alert(1)',
      'ftp://app.ludy.so',
      'app.ludy.so',
    ];
    for (const bad of malformed) {
      expect(
        () => loadConfig({ ...PUBLIC_SPLIT, APP_URL_ALIASES: bad, CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn' }),
        bad,
      ).toThrow(/APP_URL_ALIASES/);
    }
  });

  it('fails boot closed when any cross-origin APP_URL_ALIASES entry is missing from CORS_ALLOWED_ORIGINS', () => {
    expect(() =>
      loadConfig({
        ...PUBLIC_SPLIT,
        APP_URL_ALIASES: 'https://app.ludy.so',
        CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn',
      }),
    ).toThrow(/APP_URL_ALIASES lists https:\/\/app\.ludy\.so.*CORS_ALLOWED_ORIGINS/);
  });

  it('fails boot closed on plain http APP_URL_ALIASES on a public deployment', () => {
    expect(() =>
      loadConfig({
        ...PUBLIC_SPLIT,
        APP_URL_ALIASES: 'http://app.ludy.so',
        CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn',
      }),
    ).toThrow(/APP_URL_ALIASES/);
    expect(() =>
      loadConfig({
        ...PUBLIC_SPLIT,
        APP_URL_ALIASES: 'http://localhost:5173',
        CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn,http://localhost:5173',
      }),
    ).toThrow(/http origin on a public deployment/);
  });

  it('accepts allowlisted dual-domain origins while rejecting unlisted and lookalike origins, keeping PUBLIC_URL canonical', async () => {
    const config = loadConfig({
      ...PUBLIC_SPLIT,
      APP_URL_ALIASES: 'https://app.ludy.so',
      CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn,https://app.ludy.so',
    });

    expect(config.PUBLIC_URL).toBe('https://api.ludy.vn');
    expect(appOrigins(config)).toEqual(['https://app.ludy.vn', 'https://app.ludy.so']);
    expect(isAllowedAppOrigin('https://app.ludy.vn', config)).toBe(true);
    expect(isAllowedAppOrigin('https://app.ludy.so', config)).toBe(true);
    expect(isAllowedAppOrigin('https://api.ludy.vn', config)).toBe(true);

    for (const stranger of [
      'https://app.ludy.so.evil.com',
      'https://evil.ludy.so',
      'http://app.ludy.so',
      'https://evil.example.com',
      'null',
    ]) {
      expect(isAllowedAppOrigin(stranger, config), stranger).toBe(false);
    }

    const http = createHttpApp({
      config,
      runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'no session');
      },
      pool: {} as pg.Pool,
      aiEnabled: false,
    });

    for (const allowedOrigin of ['https://app.ludy.vn', 'https://app.ludy.so']) {
      const preflight = await http.request('/api/rpc/me/get', {
        method: 'OPTIONS',
        headers: {
          origin: allowedOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization,content-type',
        },
      });
      expect(preflight.status, allowedOrigin).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin'), allowedOrigin).toBe(allowedOrigin);
      expect(preflight.headers.get('access-control-allow-credentials'), allowedOrigin).toBeNull();
    }

    const blocked = await http.request('/api/rpc/me/get', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.ludy.so.evil.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    expect(blocked.status).toBe(204);
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();

    // Canonical PUBLIC_URL stays unchanged for authUrl and issuer metadata.
    const cfgRes = await http.request('/api/config', { headers: { origin: 'https://app.ludy.so' } });
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.headers.get('access-control-allow-origin')).toBe('https://app.ludy.so');
    const body = (await cfgRes.json()) as { authUrl: string };
    expect(body.authUrl).toBe('https://api.ludy.vn/auth/v1');
  });
});
