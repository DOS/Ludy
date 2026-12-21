// SPDX-License-Identifier: AGPL-3.0-only
// Where the API is (#2261, #11158): the same origin by default, the build's VITE_API_URL when the app is served apart,
// and optional per-origin overrides via VITE_API_URL_ALIASES for dual-domain deployments.
import { describe, expect, it, vi } from 'vitest';
import { apiUrl, normalizeApiBase, parseApiUrlAliases, resolveApiBase } from '../src/lib/api-base.ts';
import { isAllowedEmailPreviewOriginUrl } from '../src/lib/email-preview-url.ts';

describe('normalizeApiBase', () => {
  it('is the same origin (empty) when unset or blank', () => {
    expect(normalizeApiBase(undefined)).toBe('');
    expect(normalizeApiBase('')).toBe('');
    expect(normalizeApiBase('   ')).toBe('');
  });

  it('keeps an http(s) origin and drops trailing slashes', () => {
    expect(normalizeApiBase('https://api.example.com')).toBe('https://api.example.com');
    expect(normalizeApiBase(' https://api.example.com/ ')).toBe('https://api.example.com');
    expect(normalizeApiBase('http://localhost:8080')).toBe('http://localhost:8080');
  });

  it('refuses what is not an origin, so a build mistake stops the app instead of sending sessions elsewhere', () => {
    for (const bad of ['api.example.com', 'https://api.example.com/v1', 'https://api.example.com?x=1', 'ftp://api.example.com', 'javascript:alert(1)', 'https://user:pass@api.example.com']) {
      expect(() => normalizeApiBase(bad), bad).toThrow(/VITE_API_URL/);
    }
  });
});

describe('parseApiUrlAliases', () => {
  it('returns an empty map when unset, blank, or only separators', () => {
    expect([...parseApiUrlAliases(undefined).entries()]).toEqual([]);
    expect([...parseApiUrlAliases('').entries()]).toEqual([]);
    expect([...parseApiUrlAliases(' , ').entries()]).toEqual([]);
  });

  it('parses valid comma-separated <appOrigin>=<apiOrigin> pairs', () => {
    const parsed = parseApiUrlAliases(' https://app.ludy.so = https://api.ludy.so , http://localhost:5173=http://localhost:8080 ');
    expect(parsed.get('https://app.ludy.so')).toBe('https://api.ludy.so');
    expect(parsed.get('http://localhost:5173')).toBe('http://localhost:8080');
    expect(parsed.size).toBe(2);
  });

  it('fails fast on malformed pairs, non-origin URLs, non-http(s) schemes, or duplicate app origins', () => {
    const badEntries = [
      'https://app.ludy.so',
      '=https://api.ludy.so',
      'https://app.ludy.so=',
      'https://app.ludy.so=https://api.ludy.so=extra',
      'https://app.ludy.so/=https://api.ludy.so',
      'https://app.ludy.so=https://api.ludy.so/',
      'https://app.ludy.so/app=https://api.ludy.so',
      'https://app.ludy.so=https://api.ludy.so/v1',
      'https://app.ludy.so?x=1=https://api.ludy.so',
      'https://app.ludy.so=https://api.ludy.so#frag',
      'https://user:pass@app.ludy.so=https://api.ludy.so',
      'https://app.ludy.so=https://user:pass@api.ludy.so',
      'ftp://app.ludy.so=https://api.ludy.so',
      'https://app.ludy.so=javascript:alert(1)',
      'https://*.ludy.so=https://api.ludy.so',
      'https://app.ludy.so=https://*.ludy.so',
      'https://app.ludy.so=https://api.ludy.so,https://app.ludy.so=https://api.other.so',
    ];
    for (const bad of badEntries) {
      expect(() => parseApiUrlAliases(bad), bad).toThrow(/VITE_API_URL_ALIASES/);
    }
  });
});

describe('resolveApiBase', () => {
  it('routes matched page origins to their mapped API origin and falls back to VITE_API_URL otherwise', () => {
    const aliasMap = parseApiUrlAliases('https://app.ludy.so=https://api.ludy.so');
    expect(resolveApiBase('https://app.ludy.so', 'https://api.ludy.vn', aliasMap)).toBe('https://api.ludy.so');
    expect(resolveApiBase('https://app.ludy.vn', 'https://api.ludy.vn', aliasMap)).toBe('https://api.ludy.vn');
    expect(resolveApiBase('https://preview.ludy.vn', 'https://api.ludy.vn', aliasMap)).toBe('https://api.ludy.vn');
    expect(resolveApiBase(undefined, 'https://api.ludy.vn', aliasMap)).toBe('https://api.ludy.vn');
  });

  it('falls back cleanly when aliases are unset', () => {
    const empty = parseApiUrlAliases(undefined);
    expect(resolveApiBase('https://app.ludy.so', 'https://api.ludy.vn', empty)).toBe('https://api.ludy.vn');
    expect(resolveApiBase('https://app.ludy.so', '', empty)).toBe('');
  });
});

describe('apiUrl', () => {
  it('stays a same-origin path when no API origin is set', () => {
    expect(apiUrl('/api/config', '')).toBe('/api/config');
  });

  it('puts the API origin in front of a path', () => {
    expect(apiUrl('/api/stream?ticket=a%20b', 'https://api.example.com')).toBe('https://api.example.com/api/stream?ticket=a%20b');
    expect(apiUrl('/version', 'https://api.example.com')).toBe('https://api.example.com/version');
  });

  it('leaves an absolute URL (a presigned one) as it is', () => {
    expect(apiUrl('https://bucket.example.com/file?sig=1', 'https://api.example.com')).toBe('https://bucket.example.com/file?sig=1');
  });

  it('is the same-origin path in the test build, where VITE_API_URL is unset', () => {
    expect(apiUrl('/api/config')).toBe('/api/config');
  });
});

describe('dual-domain canonical serverOrigin vs alias live API origin (#11158)', () => {
  it('keeps serverOrigin() canonical for webhooks and long-lived links while serverOrigin(true) and apiUrl() route through VITE_API_URL_ALIASES', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_API_URL', 'https://api.ludy.vn');
    vi.stubEnv('VITE_API_URL_ALIASES', 'https://app.ludy.so=https://api.ludy.so');
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      value: { location: { origin: 'https://app.ludy.so' } },
      configurable: true,
    });
    try {
      const mod = await import('../src/lib/api-base.ts');
      expect(mod.serverOrigin()).toBe('https://api.ludy.vn');
      expect(mod.serverOrigin(true)).toBe('https://api.ludy.so');
      expect(mod.apiUrl('/api/config')).toBe('https://api.ludy.so/api/config');
      expect(
        isAllowedEmailPreviewOriginUrl('https://api.ludy.vn/api/email/preview?ticket=abc', {
          userContentUrl: null,
          serverOrigin: mod.serverOrigin(true),
          pageOrigin: 'https://app.ludy.so',
          extraAllowedOrigins: [mod.serverOrigin()],
        }),
      ).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
