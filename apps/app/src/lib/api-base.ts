// SPDX-License-Identifier: AGPL-3.0-only
// Where the API is (#2261, #11158). Served by the kernel (self-host, `docker compose up`) the app and the API share an
// origin and every call is a same-origin path. Served from another origin (Vercel at app.<domain>, the API at
// api.<domain>) the build is given the API's origin in VITE_API_URL and every call goes there; the kernel answers CORS
// for the app's origin (CORS_ALLOWED_ORIGINS). A single build can also serve dual-domain aliases (for example
// https://app.ludy.so=https://api.ludy.so) via VITE_API_URL_ALIASES, falling back to VITE_API_URL for any other host.
// Both values are public addresses baked into the bundle, never secrets.

import { resolveActiveOrgSubdomain } from './public-portal-url.ts';

// The origin in VITE_API_URL, without a trailing slash; '' (same origin) when unset or empty. Anything but an http(s)
// origin is a build mistake and stops the app at load rather than sending sessions to a surprise address.
export function normalizeApiBase(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (value === '') return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('VITE_API_URL is not a URL; set it to the API origin such as https://api.example.com');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== value.replace(/\/+$/, '')) {
    throw new Error(`VITE_API_URL must be an origin only (scheme, host, optional port), not ${value}`);
  }
  return url.origin;
}

function parseStrictOrigin(raw: string, label: string): string {
  if (raw.includes('*')) {
    throw new Error(`VITE_API_URL_ALIASES ${label} lists exact origins; a wildcard is not accepted`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`VITE_API_URL_ALIASES ${label} "${raw}" is not a valid http(s) origin`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== raw || url.username !== '' || url.password !== '') {
    throw new Error(`VITE_API_URL_ALIASES ${label} must be an origin only (scheme, host, optional port; no path, query, fragment, userinfo or trailing slash), not ${raw}`);
  }
  return url.origin;
}

// Comma-separated `<appOrigin>=<apiOrigin>` pairs (e.g. `https://app.ludy.so=https://api.ludy.so`).
// Every key and value must be an exact http(s) origin; malformed or duplicate entries fail fast at load.
export function parseApiUrlAliases(raw: string | undefined): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  const value = (raw ?? '').trim();
  if (value === '') return aliases;
  for (const part of value.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    const eq = entry.indexOf('=');
    if (eq <= 0 || eq !== entry.lastIndexOf('=') || eq === entry.length - 1) {
      throw new Error(`VITE_API_URL_ALIASES entry "${entry}" must be <appOrigin>=<apiOrigin>`);
    }
    const appOrigin = parseStrictOrigin(entry.slice(0, eq).trim(), 'app origin');
    const apiOrigin = parseStrictOrigin(entry.slice(eq + 1).trim(), 'API origin');
    if (aliases.has(appOrigin)) {
      throw new Error(`VITE_API_URL_ALIASES lists duplicate app origin ${appOrigin}`);
    }
    aliases.set(appOrigin, apiOrigin);
  }
  return aliases;
}

const base = normalizeApiBase(import.meta.env['VITE_API_URL'] as string | undefined);
const aliases = parseApiUrlAliases(import.meta.env['VITE_API_URL_ALIASES'] as string | undefined);

export function resolveApiBase(
  pageOrigin: string | undefined = typeof window !== 'undefined' ? window.location?.origin : undefined,
  defaultBase: string = base,
  aliasMap: ReadonlyMap<string, string> = aliases,
): string {
  if (pageOrigin !== undefined) {
    // Explicit app-to-API aliases (for example app.ludy.so, beta-app.ludy.vn) always take precedence so a live app
    // origin can never be mistaken for a customer org subdomain (#13922).
    const mapped = aliasMap.get(pageOrigin);
    if (mapped !== undefined) return mapped;
    // Public org subdomains (<orgSlug>.<base>, #13922) proxy allowlisted public API routes (and /api/config)
    // through the edge Worker same-origin so no wildcard CORS is needed on api.<domain>.
    if (resolveActiveOrgSubdomain(pageOrigin) !== null) return '';
  }
  return defaultBase;
}

// A path of the API ("/api/config") as a URL to fetch. An absolute URL (a presigned one) passes unchanged.
export function apiUrl(path: string, origin: string = resolveApiBase()): string {
  if (/^https?:\/\//i.test(path)) return path;
  return `${origin}${path}`;
}

// The canonical origin of what the kernel itself serves to external callers and long-lived links: webhooks (Tingee,
// bank feeds, social listening), link-in-bio pages, calendar feeds, signup embeds, general API keys quickstart,
// handover verification links, and the status page. Always resolves to VITE_API_URL (PUBLIC_URL) by default, never a
// per-domain alias, so rollback of an alias domain never breaks registered webhooks or distributed links (#11158).
// Pass `useAlias = true` for live browser API/RPC/auth calls and for host-aware Email API Playground snippets & OpenAPI
// guidance (#11196) where Global (`app.ludy.so` -> `api.ludy.so`) and Vietnam (`app.ludy.vn` -> `api.ludy.vn`) users
// copy ready-to-run commands for their active cloud domain (covered by the deprecation notice window in deploy.md).
export function serverOrigin(useAlias = false): string {
  return (useAlias ? resolveApiBase() : base) || window.location.origin;
}
