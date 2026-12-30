// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for optional unified public org subdomain UI helpers (#13922):
// - VITE_PUBLIC_SUBDOMAIN_BASE / VITE_PUBLIC_SUBDOMAIN_MAP parsing and origin resolution
// - All 4 share-link generators (Roadmap, Bookings, Careers, Help Center) with configured subdomain vs unset fallback
// - ?embed=1 preservation, dual-domain split embed snippet resolution, reserved-slug fallback, and SSR empty origin.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parsePublicSubdomainBase,
  parsePublicSubdomainMap,
  publicPortalUrl,
  resolvePublicSubdomainBase,
} from '../src/lib/public-portal-url.ts';

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: { invalidateQueries: vi.fn() },
    errorMessage: String,
    takeOrgLeftNotice: () => null,
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('public-portal-url config parsers (#13922)', () => {
  it('returns null / empty map when unset or blank (self-host default)', () => {
    expect(parsePublicSubdomainBase(undefined)).toBeNull();
    expect(parsePublicSubdomainBase('')).toBeNull();
    expect(parsePublicSubdomainBase('   ')).toBeNull();
    expect([...parsePublicSubdomainMap(undefined).entries()]).toEqual([]);
    expect([...parsePublicSubdomainMap('').entries()]).toEqual([]);
    expect([...parsePublicSubdomainMap(' , ').entries()]).toEqual([]);
  });

  it('normalizes valid DNS suffixes and origin maps', () => {
    expect(parsePublicSubdomainBase(' LUDY.VN ')).toBe('ludy.vn');
    const map = parsePublicSubdomainMap(' https://app.ludy.vn = ludy.vn , https://app.ludy.so = LUDY.SO ');
    expect(map.get('https://app.ludy.vn')).toBe('ludy.vn');
    expect(map.get('https://app.ludy.so')).toBe('ludy.so');
    expect(map.size).toBe(2);
  });

  it('fails fast on malformed VITE_PUBLIC_SUBDOMAIN_BASE and VITE_PUBLIC_SUBDOMAIN_MAP values', () => {
    for (const bad of ['https://ludy.vn', '.ludy.vn', 'ludy.vn.', '*.ludy.vn', 'ludy.vn/path', 'ludy.vn:443', 'localhost', '127.0.0.1']) {
      expect(() => parsePublicSubdomainBase(bad), bad).toThrow(/VITE_PUBLIC_SUBDOMAIN_BASE/);
    }
    for (const bad of [
      'https://app.ludy.vn',
      '=ludy.vn',
      'https://app.ludy.vn=',
      'https://app.ludy.vn=ludy.vn=extra',
      'https://app.ludy.vn/=ludy.vn',
      'https://app.ludy.vn/app=ludy.vn',
      'https://*.ludy.vn=ludy.vn',
      'https://user:pass@app.ludy.vn=ludy.vn',
      'ftp://app.ludy.vn=ludy.vn',
      'https://app.ludy.vn=https://ludy.vn',
      'https://app.ludy.vn=*.ludy.vn',
      'https://app.ludy.vn=ludy.vn,https://app.ludy.vn=ludy.so',
    ]) {
      expect(() => parsePublicSubdomainMap(bad), bad).toThrow(/VITE_PUBLIC_SUBDOMAIN_MAP/);
    }
  });

  it('resolves exact origin override before fallback base and strips trailing slash on pageOrigin', () => {
    const map = parsePublicSubdomainMap('https://app.ludy.so=ludy.so');
    expect(resolvePublicSubdomainBase('https://app.ludy.so', 'ludy.vn', map)).toBe('ludy.so');
    expect(resolvePublicSubdomainBase('https://app.ludy.so/', 'ludy.vn', map)).toBe('ludy.so');
    expect(resolvePublicSubdomainBase('https://app.ludy.vn', 'ludy.vn', map)).toBe('ludy.vn');
    expect(resolvePublicSubdomainBase(undefined, null, map)).toBeNull();
  });

  it('falls back for reserved org slugs even when a subdomain base is configured', () => {
    expect(
      publicPortalUrl({
        origin: 'https://app.ludy.vn',
        orgSlug: 'billing',
        subdomainBase: 'ludy.vn',
        portalPath: '/help',
        fallbackPath: '/-/help/billing',
      }),
    ).toBe('https://app.ludy.vn/-/help/billing');
  });
});

describe('share-link helpers with VITE_PUBLIC_SUBDOMAIN_* (#13922)', () => {
  it('keeps self-host fallback paths across all 4 portals when env is unset', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', '');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', '');
    vi.stubEnv('VITE_API_URL', '');
    vi.stubGlobal('window', { location: { origin: 'https://selfhost.example' } });
    vi.resetModules();

    const [{ bookingLinkOf }, { publicBoardShareUrl, publicBoardEmbedSnippet }, { publicCareersShareUrl }, help] = await Promise.all([
      import('../src/lib/booking.ts'),
      import('../src/components/project-roadmap-panel.tsx'),
      import('../src/components/hr-recruiting-stage7f.tsx'),
      import('../src/lib/help-center-public.ts'),
    ]);

    expect(publicBoardShareUrl('acme-vn', 'product')).toBe('https://selfhost.example/-/roadmap/acme-vn/product');
    expect(publicBoardEmbedSnippet('acme-vn', 'product', 'Roadmap')).toContain(
      'src="https://selfhost.example/-/roadmap/acme-vn/product?embed=1"',
    );
    expect(bookingLinkOf('https://selfhost.example', 'acme-vn', 'tu-van', 'deal-1')).toBe(
      'https://selfhost.example/-/b/acme-vn/tu-van?deal=deal-1',
    );
    expect(publicCareersShareUrl('acme-vn')).toBe('https://selfhost.example/careers/acme-vn');
    expect(help.publicHelpCenterUrl('https://selfhost.example', 'acme-vn')).toBe('https://selfhost.example/-/help/acme-vn');
    expect(help.publicHelpArticleUrl('https://selfhost.example', 'acme-vn', 'bao-hanh')).toBe(
      'https://selfhost.example/-/help/acme-vn/bao-hanh',
    );
    expect(help.publicHelpCenterEmbedUrl('https://selfhost.example', 'acme-vn')).toBe(
      'https://selfhost.example/-/help/acme-vn?embed=1',
    );
    expect(help.buildHelpCenterEmbedSnippet('https://selfhost.example', 'acme-vn', 'Help')).toContain(
      'src="https://selfhost.example/-/help/acme-vn?embed=1"',
    );
  });

  it('switches all 4 share-link generators to https://<orgSlug>.<base>/... and preserves ?embed=1 when configured', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', 'ludy.vn');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', 'https://app.ludy.so=ludy.so');
    vi.stubEnv('VITE_API_URL', 'https://api.ludy.vn');
    vi.stubGlobal('window', { location: { origin: 'https://app.ludy.so' } });
    vi.resetModules();

    const [{ bookingLinkOf }, { publicBoardShareUrl, publicBoardEmbedSnippet }, { publicCareersShareUrl }, help] = await Promise.all([
      import('../src/lib/booking.ts'),
      import('../src/components/project-roadmap-panel.tsx'),
      import('../src/components/hr-recruiting-stage7f.tsx'),
      import('../src/lib/help-center-public.ts'),
    ]);

    // Active page origin is app.ludy.so -> mapped to ludy.so
    expect(publicBoardShareUrl('Acme-VN', 'product')).toBe('https://acme-vn.ludy.so/roadmap/product');
    expect(publicBoardEmbedSnippet('acme-vn', 'product', 'Roadmap')).toContain(
      'src="https://acme-vn.ludy.so/roadmap/product?embed=1"',
    );
    expect(bookingLinkOf('https://app.ludy.so', 'acme-vn', 'tu-van')).toBe('https://acme-vn.ludy.so/book/tu-van');
    expect(bookingLinkOf('https://app.ludy.so', 'acme-vn', 'tu-van', 'd1.abc.def')).toBe(
      'https://acme-vn.ludy.so/book/tu-van?deal=d1.abc.def',
    );
    expect(publicCareersShareUrl('acme-vn')).toBe('https://acme-vn.ludy.so/careers');
    expect(help.publicHelpCenterUrl('https://app.ludy.so', 'acme-vn')).toBe('https://acme-vn.ludy.so/help');
    expect(help.publicHelpArticleUrl('https://app.ludy.so', 'acme-vn', 'bao-hanh')).toBe(
      'https://acme-vn.ludy.so/help/bao-hanh',
    );
    expect(help.publicHelpCenterEmbedUrl('https://app.ludy.so', 'acme-vn')).toBe('https://acme-vn.ludy.so/help?embed=1');
    expect(help.buildHelpCenterEmbedSnippet('https://app.ludy.so', 'acme-vn', 'Help')).toContain(
      'src="https://acme-vn.ludy.so/help?embed=1"',
    );
    // Split deployment embed helper uses window.location.origin (app.ludy.so) for subdomain map lookup, not serverOrigin (api.ludy.vn).
    expect(help.helpCenterEmbedSnippet('acme-vn', 'Help')).toContain('src="https://acme-vn.ludy.so/help?embed=1"');

    // Unmapped origin falls back to VITE_PUBLIC_SUBDOMAIN_BASE (ludy.vn).
    expect(bookingLinkOf('https://app.ludy.vn', 'acme-vn', 'tu-van')).toBe('https://acme-vn.ludy.vn/book/tu-van');
    expect(help.publicHelpCenterUrl('https://app.ludy.vn', 'acme-vn')).toBe('https://acme-vn.ludy.vn/help');
  });

  it('keeps relative fallback paths during SSR when window is undefined and env is unset', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', '');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', '');
    vi.stubGlobal('window', undefined);
    vi.resetModules();

    const [{ bookingLinkOf }, { publicBoardShareUrl }, { publicCareersShareUrl }, help] = await Promise.all([
      import('../src/lib/booking.ts'),
      import('../src/components/project-roadmap-panel.tsx'),
      import('../src/components/hr-recruiting-stage7f.tsx'),
      import('../src/lib/help-center-public.ts'),
    ]);

    expect(publicBoardShareUrl('acme-vn', 'product')).toBe('/-/roadmap/acme-vn/product');
    expect(bookingLinkOf('', 'acme-vn', 'tu-van')).toBe('/-/b/acme-vn/tu-van');
    expect(publicCareersShareUrl('acme-vn')).toBe('/careers/acme-vn');
    expect(help.publicHelpCenterUrl('', 'acme-vn')).toBe('/-/help/acme-vn');
  });
});
