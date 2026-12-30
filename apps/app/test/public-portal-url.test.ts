// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for optional unified public org subdomain UI helpers (#13922):
// - VITE_PUBLIC_SUBDOMAIN_BASE / VITE_PUBLIC_SUBDOMAIN_MAP parsing and origin resolution
// - Explicit empty origin handling (never leaking window.location.origin)
// - All 4 share-link generators (Roadmap, Bookings, Careers, Help Center) with configured subdomain vs unset fallback
// - Same-origin resolveApiBase() override on org subdomains (even with VITE_API_URL set)
// - TanStack Router rewrite adapter (inbound + outbound round-trip preserving query & hash)
// - ?embed=1 preservation, dual-domain split embed snippet resolution, reserved-slug fallback, and SSR empty origin.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialChunksForPath } from '../src/i18n/chunk-manifest.ts';
import { buildSigningUrl } from '../src/lib/sign-hash.ts';
import {
  createPublicSubdomainRewrite,
  parsePublicSubdomainBase,
  parsePublicSubdomainMap,
  publicPortalUrl,
  resolveActiveOrgSubdomain,
  resolveAppOriginForOrgSubdomain,
  resolvePublicSubdomainBase,
  resolveSubdomainInternalPathname,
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
    expect(resolvePublicSubdomainBase('', null, map)).toBeNull();
    expect(resolvePublicSubdomainBase(undefined, null, map)).toBeNull();
  });

  it('resolves active org subdomains strictly and rejects reserved, nested, port, and foreign hosts', () => {
    const map = parsePublicSubdomainMap('https://app.ludy.so=ludy.so');
    expect(resolveActiveOrgSubdomain('https://acme-vn.ludy.vn', 'ludy.vn', map)).toEqual({
      orgSlug: 'acme-vn',
      base: 'ludy.vn',
    });
    expect(resolveActiveOrgSubdomain('https://acme-vn.ludy.so', 'ludy.vn', map)).toEqual({
      orgSlug: 'acme-vn',
      base: 'ludy.so',
    });
    expect(resolveActiveOrgSubdomain('https://app.ludy.vn', 'ludy.vn', map)).toBeNull();
    expect(resolveActiveOrgSubdomain('https://beta-app.ludy.vn', 'ludy.vn', parsePublicSubdomainMap('https://beta-app.ludy.vn=ludy.vn'))).toBeNull();
    expect(resolveActiveOrgSubdomain('https://billing.ludy.so', 'ludy.vn', map)).toBeNull();
    expect(resolveActiveOrgSubdomain('https://a.b.ludy.vn', 'ludy.vn', map)).toBeNull();
    expect(resolveActiveOrgSubdomain('https://acme-vn.ludy.vn:8443', 'ludy.vn', map)).toBeNull();
    expect(resolveActiveOrgSubdomain('https://acme-vn.evil.test', 'ludy.vn', map)).toBeNull();
    expect(resolveActiveOrgSubdomain('https://acme-vn.ludy.vn', null, new Map())).toBeNull();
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

describe('createPublicSubdomainRewrite (#13922)', () => {
  const map = parsePublicSubdomainMap('https://app.ludy.vn=ludy.vn,https://app.ludy.so=ludy.so');
  const rewrite = createPublicSubdomainRewrite('ludy.vn', map);

  it('rewrites all 6 portal SPA paths inbound and outbound while preserving query and hash', () => {
    const cases: Array<[string, string]> = [
      ['https://acme.ludy.vn/roadmap/product?embed=1#unsubscribe=tok', '/-/roadmap/acme/product?embed=1#unsubscribe=tok'],
      ['https://acme.ludy.so/book/tu-van?deal=d1.abc.def#m=xyz', '/-/b/acme/tu-van?deal=d1.abc.def#m=xyz'],
      ['https://acme.ludy.vn/careers?dept=eng#openings', '/careers/acme?dept=eng#openings'],
      ['https://acme.ludy.vn/help?embed=1&q=doi-tra', '/-/help/acme?embed=1&q=doi-tra'],
      ['https://acme.ludy.vn/help/bao-hanh?embed=1', '/-/help/acme/bao-hanh?embed=1'],
      ['https://acme.ludy.vn/sign', '/-/sign/p/acme'],
    ];
    for (const [prettyHref, internalPathAndQuery] of cases) {
      const incoming = new URL(prettyHref);
      const rewrittenIn = rewrite.input({ url: incoming });
      expect(rewrittenIn, prettyHref).toBeDefined();
      expect(`${rewrittenIn!.pathname}${rewrittenIn!.search}${rewrittenIn!.hash}`, prettyHref).toBe(internalPathAndQuery);

      const rewrittenOut = rewrite.output({ url: rewrittenIn! });
      expect(rewrittenOut?.href, prettyHref).toBe(incoming.href);
    }
  });

  it('resolves APP_URL for eSign handoff and skips /sign rewrite when no exact map entry exists', () => {
    expect(resolveAppOriginForOrgSubdomain('https://acme.ludy.so', 'ludy.vn', map)).toBe('https://app.ludy.so');
    expect(buildSigningUrl('tok_123', resolveAppOriginForOrgSubdomain('https://acme.ludy.so', 'ludy.vn', map)!)).toBe(
      'https://app.ludy.so/-/sign#tok_123',
    );
    const unmappedRewrite = createPublicSubdomainRewrite('ludy.vn', new Map());
    expect(resolveAppOriginForOrgSubdomain('https://acme.ludy.vn', 'ludy.vn', new Map())).toBeNull();
    expect(unmappedRewrite.input({ url: new URL('https://acme.ludy.vn/sign') })).toBeUndefined();
    expect(unmappedRewrite.output({ url: new URL('https://acme.ludy.vn/-/sign/p/acme') })).toBeUndefined();
  });

  it('maps pretty subdomain pathnames before initialChunksForPath so public pages never load core', () => {
    for (const pathname of ['/help', '/help/bao-hanh', '/book/tu-van', '/roadmap', '/roadmap/product', '/careers', '/sign']) {
      const internal = resolveSubdomainInternalPathname(pathname, 'https://acme.ludy.vn', 'ludy.vn', map);
      const chunks = initialChunksForPath(internal);
      expect(chunks, `${pathname} -> ${internal}`).not.toContain('core');
      expect(chunks[0], `${pathname} -> ${internal}`).toBe('public-core');
    }
    expect(resolveSubdomainInternalPathname('/help', 'https://app.ludy.vn', 'ludy.vn', map)).toBe('/help');
  });

  it('ignores non-subdomain hosts, default-board /roadmap, /api/*, and cross-org internal paths', () => {
    expect(rewrite.input({ url: new URL('https://app.ludy.vn/roadmap/product') })).toBeUndefined();
    expect(rewrite.input({ url: new URL('https://acme.ludy.vn/roadmap') })).toBeUndefined();
    expect(rewrite.input({ url: new URL('https://acme.ludy.vn/api/config') })).toBeUndefined();
    expect(rewrite.input({ url: new URL('https://acme.ludy.vn/login') })).toBeUndefined();
    expect(rewrite.output({ url: new URL('https://acme.ludy.vn/-/help/other-org/bao-hanh') })).toBeUndefined();
    expect(rewrite.output({ url: new URL('https://app.ludy.vn/-/help/acme/bao-hanh') })).toBeUndefined();
  });
});

describe('share-link helpers and api-base with VITE_PUBLIC_SUBDOMAIN_* (#13922)', () => {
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
    expect(publicBoardShareUrl('beta-app', 'product')).toBe('https://selfhost.example/-/roadmap/beta-app/product');
    expect(publicBoardShareUrl('beta-api', 'product')).toBe('https://selfhost.example/-/roadmap/beta-api/product');
    expect(publicBoardShareUrl('preview', 'product')).toBe('https://selfhost.example/-/roadmap/preview/product');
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

  it('switches all 4 share-link generators to https://<orgSlug>.<base>/... and routes api-base same-origin on subdomains', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', 'ludy.vn');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', 'https://app.ludy.so=ludy.so');
    vi.stubEnv('VITE_API_URL', 'https://api.ludy.vn');
    vi.stubEnv('VITE_API_URL_ALIASES', 'https://app.ludy.so=https://api.ludy.so');
    vi.stubGlobal('window', { location: { origin: 'https://app.ludy.so' } });
    vi.resetModules();

    const [{ resolveApiBase }, { bookingLinkOf }, { publicBoardShareUrl, publicBoardEmbedSnippet }, { publicCareersShareUrl }, help] = await Promise.all([
      import('../src/lib/api-base.ts'),
      import('../src/lib/booking.ts'),
      import('../src/components/project-roadmap-panel.tsx'),
      import('../src/components/hr-recruiting-stage7f.tsx'),
      import('../src/lib/help-center-public.ts'),
    ]);

    // Same-origin API override on valid org subdomains; app origins keep split API routing.
    expect(resolveApiBase('https://acme-vn.ludy.vn')).toBe('');
    expect(resolveApiBase('https://acme-vn.ludy.so')).toBe('');
    expect(resolveApiBase('https://app.ludy.vn')).toBe('https://api.ludy.vn');
    expect(resolveApiBase('https://app.ludy.so')).toBe('https://api.ludy.so');
    expect(resolveApiBase('https://billing.ludy.vn')).toBe('https://api.ludy.vn');
    expect(resolveApiBase('https://a.b.ludy.vn')).toBe('https://api.ludy.vn');

    // Active page origin is app.ludy.so -> mapped to ludy.so
    expect(publicBoardShareUrl('Acme-VN', 'product')).toBe('https://acme-vn.ludy.so/roadmap/product');
    expect(publicBoardEmbedSnippet('acme-vn', 'product', 'Roadmap')).toContain(
      'src="https://acme-vn.ludy.so/roadmap/product?embed=1"',
    );
    expect(bookingLinkOf('https://app.ludy.so', 'acme-vn', 'tu-van')).toBe('https://acme-vn.ludy.so/book/tu-van');
    expect(bookingLinkOf('https://app.ludy.so', 'acme-vn', 'tu-van', 'd1.abc.def')).toBe(
      'https://acme-vn.ludy.so/book/tu-van?deal=d1.abc.def',
    );
    expect(publicCareersShareUrl('  Acme-VN  ')).toBe('https://acme-vn.ludy.so/careers');
    expect(publicCareersShareUrl('billing')).toBe('https://app.ludy.so/careers/billing');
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

  it('aligns publicBoardEmbedSnippet fallback origin with serverOrigin() on split deployments when subdomain env is unset (#13954)', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', '');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', '');
    vi.stubEnv('VITE_API_URL', 'https://api.ludy.vn');
    vi.stubEnv('VITE_API_URL_ALIASES', 'https://app.ludy.so=https://api.ludy.so');
    vi.stubGlobal('window', { location: { origin: 'https://app.ludy.so' } });
    vi.resetModules();

    const [{ publicBoardEmbedSnippet }, help] = await Promise.all([
      import('../src/components/project-roadmap-panel.tsx'),
      import('../src/lib/help-center-public.ts'),
    ]);

    expect(publicBoardEmbedSnippet('acme-vn', 'product', 'Roadmap')).toContain(
      'src="https://api.ludy.vn/-/roadmap/acme-vn/product?embed=1"',
    );
    expect(help.helpCenterEmbedSnippet('acme-vn', 'Help')).toContain(
      'src="https://api.ludy.vn/-/help/acme-vn?embed=1"',
    );
  });

  it('respects explicit options.origin when resolving subdomain map inside publicBoardEmbedSnippet (#13954)', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', '');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', 'https://app.ludy.so=ludy.so');
    vi.stubEnv('VITE_API_URL', 'https://api.ludy.vn');
    vi.stubGlobal('window', { location: { origin: 'https://app.ludy.so' } });
    vi.resetModules();

    const { publicBoardEmbedSnippet } = await import('../src/components/project-roadmap-panel.tsx');
    expect(publicBoardEmbedSnippet('acme-vn', 'product', 'Roadmap')).toContain(
      'src="https://acme-vn.ludy.so/roadmap/product?embed=1"',
    );
    expect(publicBoardEmbedSnippet('acme-vn', 'product', 'Roadmap', { origin: 'https://app.ludy.vn' })).toContain(
      'src="https://app.ludy.vn/-/roadmap/acme-vn/product?embed=1"',
    );
    expect(publicBoardEmbedSnippet('acme-vn', 'product', 'Roadmap', { origin: '' })).toContain(
      'src="/-/roadmap/acme-vn/product?embed=1"',
    );
  });

  it('never treats beta-app.ludy.vn as a customer org subdomain when listed in VITE_PUBLIC_SUBDOMAIN_MAP or VITE_API_URL_ALIASES', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', 'ludy.vn');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', 'https://beta-app.ludy.vn=ludy.vn');
    vi.stubEnv('VITE_API_URL', 'https://beta-api.ludy.vn');
    vi.stubEnv('VITE_API_URL_ALIASES', 'https://beta-app.ludy.vn=https://beta-api.ludy.vn');
    vi.stubGlobal('window', { location: { origin: 'https://beta-app.ludy.vn' } });
    vi.resetModules();

    const [{ resolveApiBase }, { createPublicSubdomainRewrite: createRewrite, resolveActiveOrgSubdomain: resolveActive }] = await Promise.all([
      import('../src/lib/api-base.ts'),
      import('../src/lib/public-portal-url.ts'),
    ]);

    expect(resolveActive('https://beta-app.ludy.vn')).toBeNull();
    expect(resolveApiBase('https://beta-app.ludy.vn')).toBe('https://beta-api.ludy.vn');
    expect(createRewrite().input({ url: new URL('https://beta-app.ludy.vn/roadmap/product') })).toBeUndefined();
    expect(resolveApiBase('https://acme-vn.ludy.vn')).toBe('');
  });

  it('respects explicit empty origin even when window is defined and VITE_PUBLIC_SUBDOMAIN_MAP is set', async () => {
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', '');
    vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', 'https://app.ludy.so=ludy.so');
    vi.stubGlobal('window', { location: { origin: 'https://app.ludy.so' } });
    vi.resetModules();

    const [{ bookingLinkOf }, help] = await Promise.all([
      import('../src/lib/booking.ts'),
      import('../src/lib/help-center-public.ts'),
    ]);

    expect(bookingLinkOf('', 'acme-vn', 'tu-van')).toBe('/-/b/acme-vn/tu-van');
    expect(help.publicHelpCenterUrl('', 'acme-vn')).toBe('/-/help/acme-vn');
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
