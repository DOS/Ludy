// SPDX-License-Identifier: AGPL-3.0-only
// One URL per page in both languages (#2360, DESIGN.md 6.4 and 8), host-aware for ludy.vn and ludy.so (#11157).
// Each language has its own route tree ((vi) at the public paths, (en) under /en); this proxy picks the tree for each request:
//   - an old `/en...` link is redirected (301) to the public address and the English choice is remembered;
//   - the address of a retired page (/engage, split into /crm and /marketing) is redirected (301) to the page that replaced it;
//   - `?lang=vi|en`, the header toggle, remembers the choice in a cookie and goes back to the same address (302);
//   - otherwise the cookie, else the browser's language, decides, and English is a rewrite to the page's /en route.
// The answer depends on the Cookie, Accept-Language and Host headers, so every response says so in `Vary`.
import { NextResponse, type NextRequest } from 'next/server';
import { editionFromRequest } from './lib/edition';
import { chooseLanguage, englishRoute, isLang, LANG_COOKIE, LANG_COOKIE_MAX_AGE, LANG_PARAM, publicPathOfLegacy, retiredTarget, type Lang } from './lib/language';

function remember(response: NextResponse, request: NextRequest, lang: Lang): NextResponse {
  response.cookies.set(LANG_COOKIE, lang, {
    path: '/',
    maxAge: LANG_COOKIE_MAX_AGE,
    sameSite: 'lax',
    secure: request.nextUrl.protocol === 'https:',
  });
  return response;
}

function varied(response: NextResponse): NextResponse {
  response.headers.append('Vary', 'Cookie, Accept-Language, Host, X-Forwarded-Host');
  return response;
}

export function proxy(request: NextRequest): NextResponse {
  const { pathname, searchParams } = request.nextUrl;
  // The social preview images are routes of their own that each tree names in its meta tags: serve them as asked.
  if (pathname.includes('opengraph-image')) return NextResponse.next();

  // A retired page (/engage -> /crm, /notes -> /cong-tac): a permanent redirect, keeping the query; the visitor's language
  // choice is the cookie's, as for any page.
  const retired = retiredTarget(pathname);
  if (retired !== null) {
    return varied(NextResponse.redirect(new URL(`${retired}${request.nextUrl.search}`, request.nextUrl.origin), 301));
  }

  const asked = searchParams.get(LANG_PARAM);
  const legacy = publicPathOfLegacy(pathname);
  if (legacy !== null || isLang(asked)) {
    const target = request.nextUrl.clone();
    target.pathname = legacy ?? pathname;
    target.searchParams.delete(LANG_PARAM);
    const lang: Lang = isLang(asked) ? asked : 'en';
    // An old link is permanent for search engines, but no browser should keep it: a repeat visit with the cookie
    // cleared must still pass through here to set it. A toggle is a choice that can change.
    const response = remember(NextResponse.redirect(target, legacy !== null ? 301 : 302), request, lang);
    response.headers.set('Cache-Control', 'no-store');
    return varied(response);
  }

  const edition = editionFromRequest(request);
  const lang = chooseLanguage(request.cookies.get(LANG_COOKIE)?.value, request.headers.get('accept-language'), edition);
  const route = lang === 'en' ? englishRoute(pathname) : null;
  if (route === null) return varied(NextResponse.next());
  const target = request.nextUrl.clone();
  target.pathname = route;
  return varied(NextResponse.rewrite(target));
}

// Pages only: no Next.js internals and no file with an extension (fonts, favicon.svg, sitemap.xml, robots.txt),
// except extension paths carrying `?lang=vi|en` so the language toggle works on 404 URLs like `/missing.html` (#14363).
export const config = {
  matcher: [
    '/((?!_next/|.*\\.[a-zA-Z0-9]+$).*)',
    {
      source: '/((?!_next/).*\\.[a-zA-Z0-9]+)',
      has: [{ type: 'query', key: 'lang', value: '(?:vi|en)' }],
    },
  ] as const,
};
