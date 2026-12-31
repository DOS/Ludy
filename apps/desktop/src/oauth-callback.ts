// SPDX-License-Identifier: AGPL-3.0-only
// RFC 8252 custom URL scheme callback parsing for Ludy Desktop native system browser OAuth (#14141).
// Validates vn.ludy.desktop://oauth-login/callback deep links and converts them into safe same-origin
// workspace callback URLs carrying only allowlisted OAuth parameters.
import { parseLudyUrl } from './config.ts';

export const DESKTOP_OAUTH_SCHEME = 'vn.ludy.desktop';
export const DESKTOP_OAUTH_REDIRECT_URI = `${DESKTOP_OAUTH_SCHEME}://oauth-login/callback`;

const WORKSPACE_OAUTH_CALLBACK_PATH = '/oauth-login/callback';
const MAX_CALLBACK_URL_LENGTH = 2048;
const MAX_PARAM_VALUE_LENGTH = 512;
const ALLOWED_CALLBACK_PARAMS = ['code', 'state', 'error', 'error_description'] as const;

// Matches workspace-window.ts URL hygiene: reject control, format, line/paragraph separators,
// default-ignorable code points, Braille blank U+2800, and unpaired UTF-16 surrogates.
const UNSAFE_URL_CHAR_RE = /[\p{Cc}\p{Cf}\u2028\u2029\p{DI}\u2800]/u;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function hasUnsafeChars(value: string): boolean {
  return UNSAFE_URL_CHAR_RE.test(value) || LONE_SURROGATE_RE.test(value);
}

/**
 * Validates a `vn.ludy.desktop://oauth-login/callback?...` deep link and maps it onto
 * `${ludyUrl}/oauth-login/callback?...` with only allowlisted OAuth parameters.
 * Returns null if the URL, configuration, or parameters fail validation.
 */
export function parseDesktopOauthCallbackUrl(rawUrl: unknown, ludyUrl: string | null): string | null {
  if (typeof ludyUrl !== 'string' || ludyUrl.length === 0) return null;
  const checkedLudy = parseLudyUrl(ludyUrl);
  if (!checkedLudy.ok) return null;

  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_CALLBACK_URL_LENGTH) return null;
  if (hasUnsafeChars(rawUrl)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.href.length > MAX_CALLBACK_URL_LENGTH || hasUnsafeChars(parsed.href)) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.protocol !== `${DESKTOP_OAUTH_SCHEME}:`) return null;
  if (parsed.hostname.toLowerCase() !== 'oauth-login') return null;
  if (parsed.pathname !== '/callback') return null;

  const filteredParams = new URLSearchParams();
  for (const key of ALLOWED_CALLBACK_PARAMS) {
    const values = parsed.searchParams.getAll(key);
    if (values.length === 0) continue;
    // Reject duplicate OAuth parameters to prevent parameter pollution.
    if (values.length > 1) return null;
    const value = values[0];
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PARAM_VALUE_LENGTH) return null;
    if (hasUnsafeChars(value)) return null;
    filteredParams.set(key, value);
  }

  const hasCodeAndState = filteredParams.has('code') && filteredParams.has('state');
  const hasError = filteredParams.has('error');
  if (!hasCodeAndState && !hasError) return null;

  const targetUrl = `${checkedLudy.url}${WORKSPACE_OAUTH_CALLBACK_PATH}?${filteredParams.toString()}`;
  if (targetUrl.length > MAX_CALLBACK_URL_LENGTH || hasUnsafeChars(targetUrl)) return null;
  return targetUrl;
}

/**
 * Finds the first argv entry matching `vn.ludy.desktop://oauth-login/callback` (used for
 * Windows/Linux second-instance and cold-launch deep-link delivery).
 */
export function extractDesktopOauthUrlFromArgv(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > MAX_CALLBACK_URL_LENGTH) continue;
    const lower = arg.toLowerCase();
    if (
      lower === DESKTOP_OAUTH_REDIRECT_URI ||
      lower.startsWith(`${DESKTOP_OAUTH_REDIRECT_URI}?`) ||
      lower.startsWith(`${DESKTOP_OAUTH_REDIRECT_URI}#`)
    ) {
      return arg;
    }
  }
  return null;
}
