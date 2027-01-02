// SPDX-License-Identifier: AGPL-3.0-only
// One URL per page in both languages (#2360): which language a request gets, and what the proxy does with an old /en
// link, the header toggle and a plain visit. The rendered result (the toggle on a real page, the cookie across pages)
// is checked in language.spec.ts.
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { config, proxy } from '../src/proxy';
import { chooseLanguage, englishRoute, languageFromAcceptHeader, publicPathOfLegacy } from '../src/lib/language';
import { APP_PAGES, LEGAL_PAGES } from '../src/content/site';

const visit = (path: string, headers: Record<string, string> = {}) => new NextRequest(`https://ludy.vn${path}`, { headers });
const rewrittenTo = (path: string, headers?: Record<string, string>) => proxy(visit(path, headers)).headers.get('x-middleware-rewrite');

describe('language of a request', () => {
  it('is Vietnamese with no signal, `*` or an empty header (crawlers)', () => {
    for (const header of [undefined, null, '', '*']) expect(languageFromAcceptHeader(header)).toBe('vi');
  });

  it('follows the browser order between the two languages of the site', () => {
    expect(languageFromAcceptHeader('vi-VN,vi;q=0.9,en;q=0.8')).toBe('vi');
    expect(languageFromAcceptHeader('en-US,en;q=0.9')).toBe('en');
    expect(languageFromAcceptHeader('en;q=0.5, vi;q=0.9')).toBe('vi');
    expect(languageFromAcceptHeader('fr-FR, vi;q=0.5')).toBe('vi');
    expect(languageFromAcceptHeader('ja, en;q=0.4')).toBe('en');
  });

  it('is English for a browser that names neither language', () => {
    expect(languageFromAcceptHeader('de-DE,de;q=0.9')).toBe('en');
    expect(languageFromAcceptHeader('fr, *;q=0.5')).toBe('en');
  });

  it('skips a language the browser refuses (q=0) or gives a broken weight', () => {
    expect(languageFromAcceptHeader('en;q=0, vi;q=0.5')).toBe('vi');
    expect(languageFromAcceptHeader('vi;q=abc, en')).toBe('en');
  });

  it('lets the cookie decide over the browser, and ignores a cookie it does not know', () => {
    expect(chooseLanguage('vi', 'en-US')).toBe('vi');
    expect(chooseLanguage('en', 'vi-VN')).toBe('en');
    expect(chooseLanguage('fr', 'en-US')).toBe('en');
    expect(chooseLanguage(undefined, undefined)).toBe('vi');
  });
});

describe('addresses', () => {
  it('maps every page of the site to its English route and back', () => {
    expect(englishRoute('/')).toBe('/en');
    for (const page of Object.values(APP_PAGES)) {
      expect(englishRoute(page.path)).toBe(page.enRoute);
      expect(publicPathOfLegacy(page.enRoute)).toBe(page.path);
    }
    for (const page of Object.values(LEGAL_PAGES)) {
      expect(englishRoute(page.path)).toBe(page.enRoute);
      expect(publicPathOfLegacy(page.enRoute)).toBe(page.path);
    }
    expect(publicPathOfLegacy('/en')).toBe('/');
    expect(publicPathOfLegacy('/en/')).toBe('/');
    expect(publicPathOfLegacy('/ke-toan')).toBeNull();
    expect(publicPathOfLegacy('/engineering')).toBeNull();
    expect(englishRoute('/nope')).toBeNull();
  });
});

describe('proxy', () => {
  it('serves Vietnamese at the page itself to a visit with no language, and says the answer varies', () => {
    const response = proxy(visit('/ke-toan'));
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('vary')).toMatch(/cookie/i);
    expect(response.headers.get('vary')).toMatch(/accept-language/i);
    expect(response.headers.get('vary')).toMatch(/\bhost\b/i);
    expect(response.headers.get('vary')).toMatch(/x-forwarded-host/i);
  });

  it('rewrites to the English route, keeping the address, for an English browser or cookie', () => {
    expect(rewrittenTo('/', { 'accept-language': 'en-US,en;q=0.9' })).toBe('https://ludy.vn/en');
    expect(rewrittenTo('/ke-toan', { 'accept-language': 'en' })).toBe('https://ludy.vn/en/accounting');
    expect(rewrittenTo('/crm', { cookie: 'ludy-lang=en' })).toBe('https://ludy.vn/en/crm');
    expect(rewrittenTo('/marketing', { cookie: 'ludy-lang=en' })).toBe('https://ludy.vn/en/marketing');
    expect(rewrittenTo('/nhan-su', { cookie: 'ludy-lang=en' })).toBe('https://ludy.vn/en/hrm');
    expect(rewrittenTo('/esign', { cookie: 'ludy-lang=en' })).toBe('https://ludy.vn/en/esign');
    expect(rewrittenTo('/cong-tac', { cookie: 'ludy-lang=en', 'accept-language': 'vi' })).toBe('https://ludy.vn/en/teamwork');
    expect(rewrittenTo('/privacy', { 'accept-language': 'en-US' })).toBe('https://ludy.vn/en/privacy');
    expect(rewrittenTo('/terms', { 'accept-language': 'en-US' })).toBe('https://ludy.vn/en/terms');
    expect(rewrittenTo('/support', { 'accept-language': 'en-US' })).toBe('https://ludy.vn/en/support');
    expect(proxy(visit('/', { cookie: 'ludy-lang=en' })).headers.get('vary')).toMatch(/cookie/i);
  });

  it('serves /privacy, /terms and /support on both ludy.vn and ludy.so with zero redirects away', () => {
    for (const path of ['/privacy', '/terms', '/support'] as const) {
      // On ludy.vn: Vietnamese in place by default, English by rewrite when requested.
      const vnDefault = proxy(new NextRequest(`https://ludy.vn${path}`));
      expect(vnDefault.status, `ludy.vn${path}`).toBe(200);
      expect(vnDefault.headers.get('x-middleware-rewrite'), `ludy.vn${path}`).toBeNull();
      expect(vnDefault.headers.get('location'), `ludy.vn${path}`).toBeNull();
      const vnEnglish = proxy(new NextRequest(`https://ludy.vn${path}`, { headers: { 'accept-language': 'en' } }));
      expect(vnEnglish.status, `ludy.vn${path} en`).toBe(200);
      expect(vnEnglish.headers.get('x-middleware-rewrite'), `ludy.vn${path} en`).toBe(`https://ludy.vn/en${path}`);
      expect(vnEnglish.headers.get('location'), `ludy.vn${path} en`).toBeNull();

      // On ludy.so and www.ludy.so: English by rewrite by default (never a redirect away), Vietnamese in place when cookie=vi.
      for (const host of ['https://ludy.so', 'https://www.ludy.so']) {
        const globalDefault = proxy(new NextRequest(`${host}${path}`));
        expect(globalDefault.status, `${host}${path}`).toBe(200);
        expect(globalDefault.headers.get('x-middleware-rewrite'), `${host}${path}`).toBe(`${host}/en${path}`);
        expect(globalDefault.headers.get('location'), `${host}${path}`).toBeNull();
        expect(globalDefault.headers.get('vary'), `${host}${path}`).toMatch(/\bhost\b/i);
        expect(globalDefault.headers.get('vary'), `${host}${path}`).toMatch(/x-forwarded-host/i);

        const globalVietnamese = proxy(new NextRequest(`${host}${path}`, { headers: { cookie: 'ludy-lang=vi' } }));
        expect(globalVietnamese.status, `${host}${path} vi`).toBe(200);
        expect(globalVietnamese.headers.get('x-middleware-rewrite'), `${host}${path} vi`).toBeNull();
        expect(globalVietnamese.headers.get('location'), `${host}${path} vi`).toBeNull();
      }

      // The old /en address goes to the public one, like any page.
      const legacy = proxy(visit(`/en${path}`));
      expect(legacy.status, path).toBe(301);
      expect(new URL(legacy.headers.get('location')!).pathname, path).toBe(path);
    }
  });

  it('defaults ludy.so and www.ludy.so to English even with Vietnamese Accept-Language, unless ludy-lang=vi is explicitly chosen', () => {
    for (const host of ['https://ludy.so', 'https://www.ludy.so']) {
      const home = proxy(new NextRequest(`${host}/`, { headers: { 'accept-language': 'vi-VN,vi;q=0.9' } }));
      expect(home.status, host).toBe(200);
      expect(home.headers.get('x-middleware-rewrite'), host).toBe(`${host}/en`);
      expect(home.headers.get('location'), host).toBeNull();
      expect(home.headers.get('vary'), host).toMatch(/\bhost\b/i);
      expect(home.headers.get('vary'), host).toMatch(/x-forwarded-host/i);

      const finance = proxy(new NextRequest(`${host}/ke-toan`));
      expect(finance.headers.get('x-middleware-rewrite'), `${host}/ke-toan`).toBe(`${host}/en/accounting`);

      // Explicit ?lang=vi sets the cookie and redirects cleanly back to the same host & path.
      const toggleVi = proxy(new NextRequest(`${host}/?lang=vi`));
      expect(toggleVi.status, `${host}/?lang=vi`).toBe(302);
      expect(toggleVi.headers.get('location'), `${host}/?lang=vi`).toBe(`${host}/`);
      expect(toggleVi.cookies.get('ludy-lang')?.value, `${host}/?lang=vi`).toBe('vi');

      // With cookie ludy-lang=vi, ludy.so serves Vietnamese in place.
      const withCookieVi = proxy(new NextRequest(`${host}/`, { headers: { cookie: 'ludy-lang=vi' } }));
      expect(withCookieVi.headers.get('x-middleware-rewrite'), `${host}/ vi`).toBeNull();
      expect(withCookieVi.headers.get('x-middleware-next'), `${host}/ vi`).toBe('1');
    }

    // X-Forwarded-Host: ludy.so behind a proxy also selects Global English default.
    const forwarded = proxy(new NextRequest('https://internal.local/', { headers: { 'x-forwarded-host': 'ludy.so', 'accept-language': 'vi-VN' } }));
    expect(forwarded.headers.get('x-middleware-rewrite')).toBe('https://internal.local/en');
  });

  it('keeps Vietnamese for a cookie that says so, whatever the browser asks for', () => {
    expect(rewrittenTo('/', { cookie: 'ludy-lang=vi', 'accept-language': 'en-US' })).toBeNull();
  });

  it('redirects an old /en link for good to the public address and remembers English', () => {
    for (const [from, to] of [['/en', '/'], ['/en/accounting', '/ke-toan'], ['/en/crm', '/crm'], ['/en/marketing', '/marketing'], ['/en/hrm', '/nhan-su'], ['/en/esign', '/esign'], ['/en/teamwork', '/cong-tac']] as const) {
      const response = proxy(visit(from));
      expect(response.status, from).toBe(301);
      expect(new URL(response.headers.get('location')!).pathname, from).toBe(to);
      expect(response.cookies.get('ludy-lang')?.value, from).toBe('en');
    }
  });

  it('redirects the retired /engage and /notes for good to /crm and /cong-tac, and so their old /en twins, keeping the query', () => {
    for (const [retired, replacement] of [['/engage', '/crm'], ['/notes', '/cong-tac']] as const) {
      const direct = proxy(visit(`${retired}?utm=x`, { cookie: 'ludy-lang=en' }));
      expect(direct.status, retired).toBe(301);
      expect(direct.headers.get('location'), retired).toBe(`https://ludy.vn${replacement}?utm=x`);
      expect(direct.headers.get('vary'), retired).toMatch(/cookie/i);
      expect(proxy(visit(`${retired}/`)).headers.get('location'), retired).toBe(`https://ludy.vn${replacement}`);
      const twin = proxy(visit(`/en${retired}`));
      expect(twin.status, `/en${retired}`).toBe(301);
      expect(new URL(twin.headers.get('location')!).pathname, `/en${retired}`).toBe(replacement);
      expect(twin.cookies.get('ludy-lang')?.value, `/en${retired}`).toBe('en');
      // The page it lands on is a page, not another redirect.
      expect(proxy(visit(replacement, { cookie: 'ludy-lang=en' })).headers.get('location'), replacement).toBeNull();
    }
  });

  it('turns the toggle into a cookie and the same address without the parameter', () => {
    const toEnglish = proxy(visit('/crm?lang=en'));
    expect(toEnglish.status).toBe(302);
    expect(toEnglish.headers.get('location')).toBe('https://ludy.vn/crm');
    expect(toEnglish.cookies.get('ludy-lang')).toMatchObject({ value: 'en', path: '/', sameSite: 'lax', secure: true });
    expect(toEnglish.cookies.get('ludy-lang')?.maxAge).toBeGreaterThan(60 * 60 * 24 * 300);
    // The choice is Vietnamese even when the browser is English, and other parameters survive.
    const toVietnamese = proxy(visit('/?lang=vi&utm=x', { 'accept-language': 'en' }));
    expect(toVietnamese.headers.get('location')).toBe('https://ludy.vn/?utm=x');
    expect(toVietnamese.cookies.get('ludy-lang')?.value).toBe('vi');
    // Extension 404 URLs with `?lang=vi|en` also set the cookie and redirect back without the parameter (#14363).
    const extToEnglish = proxy(visit('/missing.html?lang=en&utm=x'));
    expect(extToEnglish.status).toBe(302);
    expect(extToEnglish.headers.get('location')).toBe('https://ludy.vn/missing.html?utm=x');
    expect(extToEnglish.cookies.get('ludy-lang')?.value).toBe('en');
    expect(extToEnglish.headers.get('cache-control')).toBe('no-store');
    expect(extToEnglish.headers.get('vary')).toMatch(/cookie/i);
  });

  it('never redirects a redirect: the answer for the address it sends back to is a page, not another redirect', () => {
    for (const from of ['/en', '/en/accounting', '/crm?lang=en', '/marketing?lang=en']) {
      const to = new URL(proxy(visit(from)).headers.get('location')!, 'https://ludy.vn');
      expect(proxy(visit(`${to.pathname}${to.search}`, { cookie: 'ludy-lang=en' })).headers.get('location'), from).toBeNull();
    }
  });

  it('does not let a browser keep an old-link redirect, so the cookie is set again on a repeat visit', () => {
    expect(proxy(visit('/en')).headers.get('cache-control')).toBe('no-store');
  });

  it('ignores a language it does not know and leaves the social preview images alone', () => {
    expect(proxy(visit('/?lang=fr')).status).toBe(200);
    const image = proxy(visit('/en/opengraph-image-1abc', { 'accept-language': 'vi' }));
    expect(image.headers.get('x-middleware-next')).toBe('1');
    expect(image.headers.get('location')).toBeNull();
  });
});

describe('proxy matcher', () => {
  // The pattern is a regular expression anchored at the start of the path, as Next.js reads it.
  const firstMatcher = config.matcher[0];
  if (typeof firstMatcher !== 'string') throw new Error('expected config.matcher[0] to be a string');
  const matcher = new RegExp(`^${firstMatcher}$`);
  const matches = (path: string) => matcher.test(path);

  it('runs on pages and on the social preview routes', () => {
    for (const path of ['/', '/cong-tac', '/ke-toan', '/crm', '/marketing', '/engage', '/nhan-su', '/esign', '/notes', '/en', '/en/accounting', '/en/teamwork', '/en/crm', '/en/marketing', '/en/hrm', '/en/esign', '/opengraph-image-35znhg', '/en/crm/opengraph-image-1gjxt2', '/en/marketing/opengraph-image-1abc', '/en/hrm/opengraph-image-1abc', '/en/esign/opengraph-image-1abc']) expect(matches(path), path).toBe(true);
  });

  it('skips Next.js internals and every file with an extension', () => {
    for (const path of ['/_next/static/chunks/main.js', '/_next/image', '/robots.txt', '/sitemap.xml', '/favicon.svg', '/brand/favicon-32.png']) expect(matches(path), path).toBe(false);
  });

  it('adds a second matcher for extension paths only when ?lang=vi|en is present (#14363)', () => {
    const extMatcher = config.matcher[1];
    if (typeof extMatcher === 'string') throw new Error('expected config.matcher[1] to be a matcher object');
    const extSource = new RegExp(`^${extMatcher.source}$`);
    for (const path of ['/missing.html', '/dir/missing.html', '/robots.txt', '/favicon.svg']) {
      expect(extSource.test(path), path).toBe(true);
    }
    for (const path of ['/_next/static/chunks/main.js', '/_next/image']) {
      expect(extSource.test(path), path).toBe(false);
    }
    expect(extMatcher.has).toEqual([{ type: 'query', key: 'lang', value: '(?:vi|en)' }]);
    const langPattern = new RegExp(`^${extMatcher.has[0].value}$`);
    expect(langPattern.test('vi')).toBe(true);
    expect(langPattern.test('en')).toBe(true);
    for (const bad of ['', 'fr', 'vi2', 'english', 'VI', 'EN']) {
      expect(langPattern.test(bad), bad).toBe(false);
    }
  });
});
