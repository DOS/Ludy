// SPDX-License-Identifier: AGPL-3.0-only
// The Content-Security-Policy of a web app served apart from its API (#2261). The kernel sends one header with the app when
// it serves it (`contentSecurityPolicy` in apps/kernel/src/http.ts); a static host cannot know the API's origin in a file of
// this repository, so the origin-dependent part is built from the build's environment and put in a <meta> tag, and the part
// that needs no origin stays a header (apps/app/vercel.json). A browser applies both policies, so the result is their
// intersection; a test keeps the two together equal to the kernel's policy for the same origins.
//
// Build environment (all public addresses, never secrets); with VITE_API_URL unset nothing is injected and the kernel's own
// header governs the page:
//   VITE_API_URL          the API's origin (also read by the app, src/lib/api-base.ts)
//   VITE_API_URL_ALIASES  optional comma-separated <appOrigin>=<apiOrigin> pairs for dual-domain builds (#11158)
//   VITE_AUTH_URL         Supabase Auth's URL when it is not the API's (the origin is allowed); default: the API's origin
//   VITE_HOSTED_LOGIN_ORIGIN the origin of the hosted login's token endpoint (AUTH_HOSTED_LOGIN_TOKEN_URL) the browser calls
//   VITE_STORAGE_ORIGIN   the bucket's public origin when files go to and from it by presigned URL (S3_PUBLIC_ENDPOINT)
//   VITE_USER_CONTENT_ORIGIN optional dedicated origin for sandboxed email template previews (#541)
//   VITE_TURNSTILE        true when the booking page shows Cloudflare Turnstile (TURNSTILE_SITE_KEY)
//   VITE_GOOGLE_PICKER    true when the meetings page lets a member pick a Google Meet recording in Google Picker (MEETINGS_GOOGLE_PICKER_API_KEY, ADR-0025 amendment of 2026-11-25)
import type { Plugin } from 'vite';

export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
// Google Picker and Google Identity Services (#3174): the same lists as the kernel's policy (a test keeps them equal).
export const GOOGLE_PICKER_SCRIPT_SRC = ['https://apis.google.com', 'https://accounts.google.com/gsi/client'] as const;
export const GOOGLE_PICKER_FRAME_SRC = ['https://docs.google.com', 'https://accounts.google.com/gsi/'] as const;
export const GOOGLE_PICKER_CONNECT_SRC = ['https://accounts.google.com/gsi/'] as const;
export const GOOGLE_PICKER_STYLE_SRC = ['https://accounts.google.com/gsi/style'] as const;
export const GOOGLE_PICKER_TRUSTED_TYPES = ['ludy-google', 'goog#html', 'gapi#gapi'] as const;

// Directives that name no origin: sent as a header by the static host. The trusted-types allowlist is in the meta policy
// (it depends on Turnstile); the header only turns the requirement on.
export const STATIC_CSP_DIRECTIVES: readonly string[] = [
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
];

export interface CspOrigins {
  apiOrigin: string;
  apiAliasOrigins?: readonly string[] | undefined;
  authOrigin?: string | undefined;
  storageOrigin?: string | undefined;
  hostedLoginOrigin?: string | undefined;
  userContentOrigin?: string | undefined;
  turnstile?: boolean | undefined;
  googlePicker?: boolean | undefined;
}

function originOf(name: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not a URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error(`${name} must be https (http only for localhost): ${raw}`);
  }
  return url.origin;
}

function strictOriginOf(name: string, raw: string): string {
  if (raw.includes('*')) {
    throw new Error(`${name} lists exact origins; a wildcard is not accepted: ${raw}`);
  }
  const origin = originOf(name, raw);
  if (origin !== raw) {
    throw new Error(`${name} must be an origin only (scheme, host, optional port; no path, query, fragment, userinfo or trailing slash): ${raw}`);
  }
  return origin;
}

function apiAliasOriginsFromEnv(raw: string | undefined): readonly string[] {
  const value = (raw ?? '').trim();
  if (value === '') return [];
  const seenApps = new Set<string>();
  const apiOrigins: string[] = [];
  for (const part of value.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    const eq = entry.indexOf('=');
    if (eq <= 0 || eq !== entry.lastIndexOf('=') || eq === entry.length - 1) {
      throw new Error(`VITE_API_URL_ALIASES entry "${entry}" must be <appOrigin>=<apiOrigin>`);
    }
    const appOrigin = strictOriginOf('VITE_API_URL_ALIASES', entry.slice(0, eq).trim());
    const apiOrigin = strictOriginOf('VITE_API_URL_ALIASES', entry.slice(eq + 1).trim());
    if (seenApps.has(appOrigin)) {
      throw new Error(`VITE_API_URL_ALIASES lists duplicate app origin ${appOrigin}`);
    }
    seenApps.add(appOrigin);
    if (!apiOrigins.includes(apiOrigin)) apiOrigins.push(apiOrigin);
  }
  return apiOrigins;
}

// The origin-dependent directives, as one policy string.
export function metaCsp(origins: CspOrigins): string {
  const apiOrigins = [...new Set([origins.apiOrigin, ...(origins.apiAliasOrigins ?? [])])];
  const connect = ["'self'", ...new Set([origins.authOrigin ?? origins.apiOrigin, ...apiOrigins, ...(origins.storageOrigin ? [origins.storageOrigin] : []), ...(origins.hostedLoginOrigin ? [origins.hostedLoginOrigin] : [])])];
  const frameSources = [
    ...(origins.turnstile ? [TURNSTILE_ORIGIN] : []),
    ...(origins.googlePicker ? GOOGLE_PICKER_FRAME_SRC : []),
    ...(origins.userContentOrigin ? [origins.userContentOrigin] : apiOrigins),
  ];
  return [
    "default-src 'self'",
    `script-src 'self'${origins.turnstile ? ` ${TURNSTILE_ORIGIN}` : ''}${origins.googlePicker ? ` ${GOOGLE_PICKER_SCRIPT_SRC.join(' ')}` : ''}`,
    origins.googlePicker ? `style-src 'self' ${GOOGLE_PICKER_STYLE_SRC.join(' ')}` : "style-src 'self'",
    "img-src 'self' blob: data:",
    // Audio plays from a blob URL, and a meeting's video from the API's stream route by ticket (#2703).
    `media-src 'self' blob: ${apiOrigins.join(' ')}`,
    `connect-src ${[...connect, ...(origins.googlePicker ? GOOGLE_PICKER_CONNECT_SRC : [])].join(' ')}`,
    `frame-src ${[...new Set(frameSources)].join(' ')}`,
    `trusted-types ludy-sw${origins.turnstile ? ' ludy-turnstile' : ''}${origins.googlePicker ? ` ${GOOGLE_PICKER_TRUSTED_TYPES.join(' ')}` : ''}`,
  ].join('; ');
}

// The origins from the build environment, or null when the app is not split from its API.
export function cspOriginsFromEnv(env: Record<string, string | undefined>): CspOrigins | null {
  const api = (env['VITE_API_URL'] ?? '').trim();
  const rawAliases = (env['VITE_API_URL_ALIASES'] ?? '').trim();
  if (api === '') {
    if (rawAliases !== '') {
      throw new Error('VITE_API_URL_ALIASES requires VITE_API_URL to be set as the fallback API origin');
    }
    return null;
  }
  const apiOrigin = originOf('VITE_API_URL', api);
  const apiAliasOrigins = apiAliasOriginsFromEnv(rawAliases).filter((origin) => origin !== apiOrigin);
  const auth = (env['VITE_AUTH_URL'] ?? '').trim();
  const storage = (env['VITE_STORAGE_ORIGIN'] ?? '').trim();
  const hosted = (env['VITE_HOSTED_LOGIN_ORIGIN'] ?? '').trim();
  const userContent = (env['VITE_USER_CONTENT_ORIGIN'] ?? '').trim();
  return {
    apiOrigin,
    ...(apiAliasOrigins.length === 0 ? {} : { apiAliasOrigins }),
    authOrigin: auth === '' ? undefined : originOf('VITE_AUTH_URL', auth),
    storageOrigin: storage === '' ? undefined : originOf('VITE_STORAGE_ORIGIN', storage),
    hostedLoginOrigin: hosted === '' ? undefined : originOf('VITE_HOSTED_LOGIN_ORIGIN', hosted),
    ...(userContent === '' ? {} : { userContentOrigin: originOf('VITE_USER_CONTENT_ORIGIN', userContent) }),
    turnstile: (env['VITE_TURNSTILE'] ?? '').trim() === 'true',
    googlePicker: (env['VITE_GOOGLE_PICKER'] ?? '').trim() === 'true',
  };
}

// Adds the policy as the first thing in <head> of the built page, so it applies before any script loads.
export function cspMeta(env: Record<string, string | undefined>): Plugin {
  const origins = cspOriginsFromEnv(env);
  return {
    name: 'ludy-csp-meta',
    apply: 'build',
    transformIndexHtml() {
      if (!origins) return undefined;
      return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: metaCsp(origins) }, injectTo: 'head-prepend' }];
    },
  };
}
