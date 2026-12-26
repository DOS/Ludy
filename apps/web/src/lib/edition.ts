// SPDX-License-Identifier: AGPL-3.0-only
// Host-aware site edition (`vn` on ludy.vn / localhost vs `global` on ludy.so).
// Keeps both domains served from one Next.js app with distinct language defaults,
// canonical origins, primary app CTA origins, and regional positioning copy.

export type Edition = 'vn' | 'global';

export const VN_SITE_URL = 'https://ludy.vn';
export const GLOBAL_SITE_URL = 'https://ludy.so';
export const VN_APP_URL = 'https://app.ludy.vn';
export const GLOBAL_APP_URL = 'https://app.ludy.so';

const GLOBAL_HOSTS = new Set(['ludy.so', 'www.ludy.so']);

// Normalize a Host or X-Forwarded-Host header value to a lowercase hostname without port or trailing dot.
export function normalizeHost(raw: string | null | undefined): string {
  if (!raw) return '';
  const first = raw.split(',')[0]?.trim().toLowerCase() ?? '';
  if (!first) return '';
  // Strip IPv6 brackets and optional port: [::1]:3000 -> ::1, ludy.so:443 -> ludy.so
  const withoutPort = first.startsWith('[')
    ? first.slice(1, first.includes(']') ? first.indexOf(']') : first.length)
    : first.replace(/:\d+$/, '');
  return withoutPort.replace(/\.+$/, '');
}

export function editionFromHost(host: string | null | undefined): Edition {
  return GLOBAL_HOSTS.has(normalizeHost(host)) ? 'global' : 'vn';
}

export function editionFromHeaders(headers: Pick<Headers, 'get'>): Edition {
  const forwarded = headers.get('x-forwarded-host')?.trim();
  const host = forwarded || headers.get('host')?.trim();
  return editionFromHost(host);
}

export function editionFromRequest(request: { headers: Pick<Headers, 'get'>; nextUrl: { host: string } }): Edition {
  const forwarded = request.headers.get('x-forwarded-host')?.trim();
  const host = forwarded || request.headers.get('host')?.trim() || request.nextUrl.host;
  return editionFromHost(host);
}

export function siteUrlForEdition(edition: Edition): string {
  return edition === 'global' ? GLOBAL_SITE_URL : VN_SITE_URL;
}

export function appUrlForEdition(edition: Edition, envAppUrl: string | undefined = process.env.NEXT_PUBLIC_APP_URL): string {
  const override = envAppUrl?.trim().replace(/\/+$/, '');
  if (override && !(edition === 'global' && override === VN_APP_URL)) return override;
  return edition === 'global' ? GLOBAL_APP_URL : VN_APP_URL;
}

export function appUrlsForEdition(edition: Edition, envAppUrl?: string): {
  readonly appUrl: string;
  readonly signInUrl: string;
  readonly signUpUrl: string;
} {
  const appUrl = appUrlForEdition(edition, envAppUrl);
  return {
    appUrl,
    signInUrl: `${appUrl}/login?auto=1`,
    signUpUrl: `${appUrl}/login?mode=signup`,
  };
}
