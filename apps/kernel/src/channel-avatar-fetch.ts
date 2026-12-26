// SPDX-License-Identifier: AGPL-3.0-only
// SSRF-safe channel avatar downloader (#9013): fetches remote CDN images strictly over HTTPS via the
// @ludy/kernel-runtime egress guard (zero cookies/auth headers, DNS-pinned public IPs, strict CDN host allowlist,
// bounded redirects/bytes), verifies real PNG/JPEG/WebP magic bytes (rejecting SVG/HTML/oversize), and re-encodes as
// an inline raster data URL matching the channel policy avatar CHECK constraint.
import { EgressError, guardedFetch, type EgressOptions } from '@ludy/kernel-runtime';

export const AVATAR_FETCH_TIMEOUT_MS = 5_000;
export const AVATAR_FETCH_MAX_BYTES = 98_304;
export const AVATAR_MAX_REDIRECTS = 2;
export const AVATAR_DATA_URL_MAX_BYTES = 131_072;
// Largest raw byte length whose base64 encoding plus the longest allowed prefix (`data:image/jpeg;base64,`, 23 bytes) fits within AVATAR_DATA_URL_MAX_BYTES.
export const AVATAR_RAW_DATA_URL_FIT_BYTES = Math.floor((AVATAR_DATA_URL_MAX_BYTES - 24) / 4) * 3;
export const AVATAR_URL_MAX_LENGTH = 2048;

export type AvatarMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export type FetchChannelAvatarResult = { kind: 'ok'; dataUrl: string } | { kind: 'transient' } | { kind: 'invalid' };

const EXACT_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'graph.facebook.com',
  'yt3.ggpht.com',
]);

const SUFFIX_ALLOWED_HOSTS: readonly string[] = [
  'fbcdn.net',
  'cdninstagram.com',
  'fbsbx.com',
  'yt3.ggpht.com',
  'googleusercontent.com',
  'tiktokcdn.com',
  'twimg.com',
  'licdn.com',
  'zdn.vn',
  'zadn.vn',
  'zalocdn.com',
];

export function isAllowedAvatarHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (EXACT_ALLOWED_HOSTS.has(host)) return true;
  return SUFFIX_ALLOWED_HOSTS.some((suffix) => host.length > suffix.length + 1 && host.endsWith(`.${suffix}`));
}

const startsWithBytes = (bytes: Uint8Array, sig: readonly number[], offset = 0): boolean =>
  bytes.byteLength >= offset + sig.length && sig.every((b, idx) => bytes[offset + idx] === b);

/** Sniffs real binary raster magic bytes (PNG, JPEG, WebP). Rejects SVG, HTML, GIF, and arbitrary bytes. */
export function sniffAvatarMime(bytes: Uint8Array): AvatarMimeType | null {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (bytes.byteLength >= 12 && startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46], 0) && startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  return null;
}

function parseAvatarUrl(
  raw: string,
  opts: { allowHttp?: boolean; allowCustomPort?: boolean; hostAllowed?: (hostname: string) => boolean } = {},
): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > AVATAR_URL_MAX_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const protocolOk = parsed.protocol === 'https:' || (opts.allowHttp === true && parsed.protocol === 'http:');
  const portOk = parsed.port === '' || opts.allowCustomPort === true;
  if (!protocolOk || !portOk || !parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  const hostCheck = opts.hostAllowed ?? isAllowedAvatarHost;
  if (!hostCheck(parsed.hostname)) return null;
  return parsed;
}

export interface FetchAvatarDeps {
  // Uses guardedFetch (cookie/auth-free GET enforcing httpsOnly, hostAllowed, DNS public IP pinning, and maxRedirects: 2 across hops).
  fetch?: typeof guardedFetch;
  // Tests only: override local resolver/address checks when pointing at an in-process test server.
  egress?: Pick<EgressOptions, 'resolve' | 'allowed' | 'anyPort' | 'httpsOnly' | 'hostAllowed'>;
}

/** Validates raw raster avatar bytes (magic-byte sniff + raw/encoded byte caps) and encodes as an inline data URL. */
export function encodeVerifiedAvatarBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12 || bytes.byteLength > AVATAR_FETCH_MAX_BYTES) return null;
  const mime = sniffAvatarMime(bytes);
  if (!mime) return null;
  const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
  if (Buffer.byteLength(dataUrl, 'utf8') > AVATAR_DATA_URL_MAX_BYTES) return null;
  return dataUrl;
}

/** The bytes and type of a data URL made by encodeVerifiedAvatarBytes, checked again: null for anything else. */
export function decodeAvatarDataUrl(dataUrl: string): { bytes: Uint8Array; contentType: AvatarMimeType } | null {
  const match = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match?.[1]) return null;
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.byteLength > AVATAR_FETCH_MAX_BYTES) return null;
  // The type answered is the one the bytes have, never the one the label says.
  const contentType = sniffAvatarMime(bytes);
  return contentType ? { bytes, contentType } : null;
}

export async function fetchChannelAvatarResult(rawUrl: string, deps: FetchAvatarDeps = {}): Promise<FetchChannelAvatarResult> {
  const checkOpts = {
    allowHttp: deps.egress?.httpsOnly === false,
    allowCustomPort: deps.egress?.anyPort === true,
    hostAllowed: deps.egress?.hostAllowed ?? isAllowedAvatarHost,
  };
  const url = parseAvatarUrl(rawUrl, checkOpts);
  if (!url) return { kind: 'invalid' };

  const fetcher = deps.fetch ?? guardedFetch;
  let answer;
  try {
    answer = await fetcher(url.toString(), {
      httpsOnly: true,
      maxRedirects: AVATAR_MAX_REDIRECTS,
      timeoutMs: AVATAR_FETCH_TIMEOUT_MS,
      maxBytes: AVATAR_FETCH_MAX_BYTES,
      overLimit: 'fail',
      accept: 'image/png, image/jpeg, image/webp',
      hostAllowed: isAllowedAvatarHost,
      ...deps.egress,
    });
  } catch (error) {
    if (error instanceof EgressError) {
      return error.code === 'dns' || error.code === 'timeout' || error.code === 'network'
        ? { kind: 'transient' }
        : { kind: 'invalid' };
    }
    return { kind: 'transient' };
  }

  if (answer.status === 408 || answer.status === 429 || answer.status >= 500) return { kind: 'transient' };
  if (answer.status < 200 || answer.status >= 300 || answer.truncated) return { kind: 'invalid' };
  if (!parseAvatarUrl(answer.url, checkOpts)) return { kind: 'invalid' };

  const dataUrl = encodeVerifiedAvatarBytes(answer.body);
  return dataUrl ? { kind: 'ok', dataUrl } : { kind: 'invalid' };
}

export async function fetchChannelAvatarDataUrl(rawUrl: string, deps: FetchAvatarDeps = {}): Promise<string | null> {
  const res = await fetchChannelAvatarResult(rawUrl, deps);
  return res.kind === 'ok' ? res.dataUrl : null;
}
