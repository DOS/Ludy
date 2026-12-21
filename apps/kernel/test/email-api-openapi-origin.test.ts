// SPDX-License-Identifier: AGPL-3.0-only
// Security and unit tests for host-aware External Email API OpenAPI 3.1 servers and
// validated API origin allowlists (#11196).
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { apiOrigins, loadConfig, resolveAllowedApiOrigin } from '../src/config.ts';
import type { EmailApiOpenApiDocument } from '../src/email-api-v1-openapi.ts';
import { createHttpApp } from '../src/http.ts';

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
  APP_URL_ALIASES: 'https://app.ludy.so',
  CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn,https://app.ludy.so',
  AUTH_UPSTREAM_URL: 'http://auth:9999',
};

function makeApp(
  env: Record<string, string | undefined>,
  opts: { emailInstalled?: boolean; authenticated?: boolean; extension?: boolean } = {},
) {
  const config = loadConfig(env);
  const emailInstalled = opts.emailInstalled ?? true;
  const authenticated = opts.authenticated ?? true;
  const extension = opts.extension ?? false;
  return createHttpApp({
    config,
    runtime: {
      installed: (mod: string) => (mod === 'email' ? emailInstalled : mod === 'kernel'),
      modules: () => (emailInstalled ? ['kernel', 'email'] : ['kernel']),
    } as unknown as Runtime,
    store: {} as BlobStore,
    authenticate: async () => {
      if (!authenticated) {
        throw new DomainError('UNAUTHENTICATED', 401, 'no session');
      }
      return {
        userId: '01950000-0000-7000-8000-000000000001',
        email: 'owner@acme.example',
        name: 'Owner',
        sessionId: '01950000-0000-7000-8000-000000000002',
        aal: 'aal2' as const,
        mfaAt: Math.floor(Date.now() / 1000),
        tokenExp: Math.floor(Date.now() / 1000) + 3600,
        ...(extension
          ? {
              extension: {
                tokenId: '01950000-0000-7000-8000-000000000099',
                orgId: '01950000-0000-7000-8000-000000000010',
                userId: '01950000-0000-7000-8000-000000000001',
                scopes: ['meetings' as const],
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                client: 'extension' as const,
              },
            }
          : {}),
      };
    },
    pool: {} as pg.Pool,
    aiEnabled: false,
  });
}

describe('PUBLIC_URL_ALIASES and apiOrigins allowlist (#11196)', () => {
  it('fails boot closed on malformed or insecure PUBLIC_URL_ALIASES entries', () => {
    const malformed = [
      '*',
      'https://*.ludy.so',
      'https://api.ludy.so/',
      'https://api.ludy.so/api',
      'https://api.ludy.so?x=1',
      'https://api.ludy.so#frag',
      'https://user:pass@api.example.com',
      'javascript:alert(1)',
      'ftp://api.ludy.so',
      'api.ludy.so',
    ];
    for (const bad of malformed) {
      expect(() => loadConfig({ ...PUBLIC_SPLIT, PUBLIC_URL_ALIASES: bad }), bad).toThrow(/PUBLIC_URL_ALIASES/);
    }

    expect(() => loadConfig({ ...PUBLIC_SPLIT, PUBLIC_URL_ALIASES: 'http://api.ludy.so' })).toThrow(
      /PUBLIC_URL_ALIASES lists an http origin on a public deployment/,
    );
  });

  it('derives paired api.<alias> origin from APP_URL_ALIASES and merges explicit PUBLIC_URL_ALIASES cleanly', () => {
    const derivedOnly = loadConfig(PUBLIC_SPLIT);
    expect(apiOrigins(derivedOnly)).toEqual(['https://api.ludy.vn', 'https://api.ludy.so']);

    const withExplicit = loadConfig({
      ...PUBLIC_SPLIT,
      PUBLIC_URL_ALIASES: 'https://api.ludy.so,https://mail-api.acme.example',
    });
    expect(apiOrigins(withExplicit)).toEqual([
      'https://api.ludy.vn',
      'https://api.ludy.so',
      'https://mail-api.acme.example',
    ]);

    const singleDomain = loadConfig({
      ...BASE,
      PUBLIC_URL: 'https://api.ludy.vn',
      APP_URL: 'https://app.ludy.vn',
      CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn',
      AUTH_UPSTREAM_URL: 'http://auth:9999',
    });
    expect(apiOrigins(singleDomain)).toEqual(['https://api.ludy.vn']);
  });

  it('resolves allowlisted hosts and rejects spoofed Host / X-Forwarded-Host headers', () => {
    const behindProxy = loadConfig({ ...PUBLIC_SPLIT, TRUSTED_PROXY_HOPS: '1' });
    expect(resolveAllowedApiOrigin(behindProxy, { host: 'api.ludy.so' })).toBe('https://api.ludy.so');
    expect(resolveAllowedApiOrigin(behindProxy, { host: 'API.LUDY.SO:443' })).toBe('https://api.ludy.so');
    expect(resolveAllowedApiOrigin(behindProxy, { host: 'api.ludy.vn' })).toBe('https://api.ludy.vn');
    expect(resolveAllowedApiOrigin(behindProxy, { host: '127.0.0.1:8080', xForwardedHost: 'api.ludy.so' })).toBe(
      'https://api.ludy.so',
    );
    expect(
      resolveAllowedApiOrigin(behindProxy, {
        host: '127.0.0.1:8080',
        xForwardedHost: 'evil.example.com, api.ludy.so',
      }),
    ).toBe('https://api.ludy.so');

    // Spoofed or malformed hosts always fall back to canonical PUBLIC_URL.
    const spoofed = [
      { host: 'evil.example.com' },
      { host: 'api.ludy.so.evil.com' },
      { host: 'api.ludy.so:8443' },
      { host: 'user@api.example.com' },
      { host: '@api.ludy.so' },
      { host: 'api.ludy.so/evil' },
      { host: 'api.ludy.so?x=1' },
      { host: 'api.ludy.so\r\nX-Injected: 1' },
      { host: 'api.ludy.so', xForwardedHost: 'evil.example.com' },
    ];
    for (const headers of spoofed) {
      expect(resolveAllowedApiOrigin(behindProxy, headers), JSON.stringify(headers)).toBe('https://api.ludy.vn');
    }

    // With TRUSTED_PROXY_HOPS=0, X-Forwarded-Host is never trusted even if it names an allowlisted host.
    const direct = loadConfig({ ...PUBLIC_SPLIT, TRUSTED_PROXY_HOPS: '0' });
    expect(resolveAllowedApiOrigin(direct, { host: '127.0.0.1:8080', xForwardedHost: 'api.ludy.so' })).toBe(
      'https://api.ludy.vn',
    );
    expect(resolveAllowedApiOrigin(direct, { host: 'api.ludy.vn', xForwardedHost: 'api.ludy.so' })).toBe(
      'https://api.ludy.vn',
    );
    expect(resolveAllowedApiOrigin(direct, { host: 'api.ludy.so' })).toBe('https://api.ludy.so');
  });
});

describe('GET /api/email/openapi.json host-aware servers & security gates (#11196)', () => {
  it('serves api.ludy.so or api.ludy.vn dynamically based on validated host while rejecting spoofed headers', async () => {
    const http = makeApp({ ...PUBLIC_SPLIT, TRUSTED_PROXY_HOPS: '1' });

    const soRes = await http.request('https://api.ludy.so/api/email/openapi.json', {
      headers: {
        authorization: 'Bearer session-token',
        host: 'api.ludy.so',
        origin: 'https://app.ludy.so',
      },
    });
    expect(soRes.status).toBe(200);
    expect(soRes.headers.get('cache-control')).toBe('no-store');
    expect(soRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(soRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(soRes.headers.get('vary')?.toLowerCase()).toContain('host');
    expect(soRes.headers.get('access-control-allow-origin')).toBe('https://app.ludy.so');
    const soSpec = (await soRes.json()) as EmailApiOpenApiDocument;
    expect(soSpec.openapi).toBe('3.1.0');
    expect(soSpec.servers[0]?.url).toBe('https://api.ludy.so');
    expect(soSpec.servers.map((s) => s.url)).toEqual(['https://api.ludy.so', 'https://api.ludy.vn']);

    const vnRes = await http.request('https://api.ludy.vn/api/email/openapi.json', {
      headers: {
        authorization: 'Bearer session-token',
        host: 'api.ludy.vn',
        origin: 'https://app.ludy.vn',
      },
    });
    expect(vnRes.status).toBe(200);
    const vnSpec = (await vnRes.json()) as EmailApiOpenApiDocument;
    expect(vnSpec.servers[0]?.url).toBe('https://api.ludy.vn');
    expect(vnSpec.servers.map((s) => s.url)).toEqual(['https://api.ludy.vn', 'https://api.ludy.so']);

    // Spoofed Host header must never appear in OpenAPI servers.
    const spoofHostRes = await http.request('http://127.0.0.1:8080/api/email/openapi.json', {
      headers: {
        authorization: 'Bearer session-token',
        host: 'evil.example.com',
      },
    });
    expect(spoofHostRes.status).toBe(200);
    const spoofHostSpec = (await spoofHostRes.json()) as EmailApiOpenApiDocument;
    expect(spoofHostSpec.servers[0]?.url).toBe('https://api.ludy.vn');
    expect(JSON.stringify(spoofHostSpec)).not.toContain('evil.example.com');

    // Spoofed X-Forwarded-Host header must never appear in OpenAPI servers.
    const spoofXfhRes = await http.request('http://127.0.0.1:8080/api/email/openapi.json', {
      headers: {
        authorization: 'Bearer session-token',
        host: 'api.ludy.so',
        'x-forwarded-host': 'attacker.example.com',
      },
    });
    expect(spoofXfhRes.status).toBe(200);
    const spoofXfhSpec = (await spoofXfhRes.json()) as EmailApiOpenApiDocument;
    expect(spoofXfhSpec.servers[0]?.url).toBe('https://api.ludy.vn');
    expect(JSON.stringify(spoofXfhSpec)).not.toContain('attacker.example.com');
  });

  it('enforces authentication, refuses extension tokens, and returns 404 when email module is not installed', async () => {
    const unauthApp = makeApp(PUBLIC_SPLIT, { authenticated: false });
    const unauthRes = await unauthApp.request('/api/email/openapi.json');
    expect(unauthRes.status).toBe(401);

    const extApp = makeApp(PUBLIC_SPLIT, { authenticated: true, extension: true });
    const extRes = await extApp.request('/api/email/openapi.json', {
      headers: { authorization: 'Bearer crx_test_token' },
    });
    expect(extRes.status).toBe(403);

    const noEmailApp = makeApp(PUBLIC_SPLIT, { emailInstalled: false });
    const noEmailRes = await noEmailApp.request('/api/email/openapi.json', {
      headers: { authorization: 'Bearer session-token' },
    });
    expect(noEmailRes.status).toBe(404);
  });
});
