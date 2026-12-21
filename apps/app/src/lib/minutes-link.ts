// SPDX-License-Identifier: AGPL-3.0-only
// The browser-side parts of the shared minutes link (#4822), kept apart from the components so they can be tested without a DOM: the public page's request, the robots tag the page carries while it is
// open, the full address of a new link and the copy to the clipboard.
import { MINUTES_TOKEN_PATTERN, zMinutesPage, type MinutesPage } from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

// 32 random bytes, base64url without padding (43 characters).
const MINUTES_TOKEN_LENGTH = 43;

// Reject C0/C1 control chars, Unicode bidi/format overrides (\p{Cf}), lone surrogates (\p{Cs}), and Unicode line/paragraph separators.
const UNSAFE_SHARE_URL_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const HTTP_ORIGIN_SCHEME = /^https?:\/\//i;

const noop = (): void => {};

function hasUnsafeShareUrlChars(value: string): boolean {
  return UNSAFE_SHARE_URL_CHARS.test(value);
}

// The page of a token. The token goes in a JSON body and never in the address; no cookie goes out, no Referer, and no browser cache. null is the one answer for an invalid token, a 404, or a malformed payload.
export async function loadMinutesPage(
  token: string,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<MinutesPage | null> {
  if (typeof token !== 'string' || token.length !== MINUTES_TOKEN_LENGTH || !MINUTES_TOKEN_PATTERN.test(token)) {
    return null;
  }
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  };
  if (signal !== undefined) {
    init.signal = signal;
  }
  const res = await doFetch(apiUrl('/api/minutes/view'), init);
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  let raw: unknown;
  try {
    raw = await res.json();
  } catch (err) {
    if (err instanceof SyntaxError && !signal?.aborted) {
      return null;
    }
    throw err;
  }
  const parsed = zMinutesPage.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// The part of a document the robots tag needs.
export interface RobotsDocument {
  createElement?(tag: 'meta'): { name: string; content: string; remove?(): void };
  head?: { appendChild?(node: unknown): unknown } | null | undefined;
}

// Adds <meta name="robots" content="noindex,nofollow"> and returns an idempotent cleanup (the server also says it in a header, this covers a page opened from a cached shell).
export function addNoindexMeta(doc: RobotsDocument | null | undefined): () => void {
  if (!doc || typeof doc !== 'object') return noop;
  let createElement: RobotsDocument['createElement'];
  let head: RobotsDocument['head'];
  try {
    createElement = doc.createElement;
    head = doc.head;
  } catch {
    return noop;
  }
  if (typeof createElement !== 'function' || !head || typeof head !== 'object') return noop;
  let appendChild: NonNullable<RobotsDocument['head']>['appendChild'];
  try {
    appendChild = head.appendChild;
  } catch {
    return noop;
  }
  if (typeof appendChild !== 'function') return noop;

  let meta: { name: string; content: string; remove?(): void };
  try {
    const created = createElement.call(doc, 'meta');
    if (!created || typeof created !== 'object') return noop;
    meta = created;
    meta.name = 'robots';
    meta.content = 'noindex,nofollow';
    appendChild.call(head, meta);
  } catch {
    return noop;
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      const remove = meta.remove;
      if (typeof remove === 'function') {
        remove.call(meta);
      }
    } catch {
      // Ignore cleanup failures on already-detached or synthetic nodes.
    }
  };
}

// The address a person sends: where the app is served plus the root-relative path the command answered (it holds the token after the #).
// Intentionally throws RangeError on invalid origins or paths (#10983) so malformed or authority-spoofing links are never built or shared.
export function minutesShareUrl(origin: string, path: string): string {
  if (typeof origin !== 'string' || typeof path !== 'string') {
    throw new RangeError('Minutes share URL origin and path must be strings');
  }
  if (origin.length === 0 || path.length === 0) {
    throw new RangeError('Minutes share URL origin and path must be non-empty');
  }
  if (hasUnsafeShareUrlChars(origin) || hasUnsafeShareUrlChars(path)) {
    throw new RangeError('Minutes share URL contains forbidden control, format, or surrogate characters');
  }
  if (!HTTP_ORIGIN_SCHEME.test(origin) || /[\s\\?#@]/.test(origin)) {
    throw new RangeError('Minutes share URL origin must be a plain http(s) origin without credentials, query, or hash');
  }
  const schemeEnd = origin.indexOf('://') + 3;
  const rawAuthority = origin.slice(schemeEnd);
  const strippedAuthority = rawAuthority.endsWith('/') ? rawAuthority.slice(0, -1) : rawAuthority;
  if (strippedAuthority.length === 0 || strippedAuthority.includes('/')) {
    throw new RangeError('Minutes share URL origin must not include a path');
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new RangeError('Minutes share URL origin is not a valid URL');
  }
  if (
    (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
    parsedOrigin.origin === 'null' ||
    parsedOrigin.hostname.length === 0 ||
    parsedOrigin.username !== '' ||
    parsedOrigin.password !== '' ||
    parsedOrigin.pathname !== '/' ||
    parsedOrigin.search !== '' ||
    parsedOrigin.hash !== ''
  ) {
    throw new RangeError('Minutes share URL origin must be an http(s) origin only');
  }

  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /\s/.test(path)) {
    throw new RangeError('Minutes share URL path must be root-relative starting with a single /');
  }

  const candidate = `${parsedOrigin.origin}${path}`;
  let resolved: URL;
  try {
    resolved = new URL(candidate);
  } catch {
    throw new RangeError('Minutes share URL is not a valid URL');
  }
  if (
    resolved.origin !== parsedOrigin.origin ||
    resolved.username !== '' ||
    resolved.password !== ''
  ) {
    throw new RangeError('Minutes share URL resolved outside the expected origin');
  }
  return candidate;
}

export interface CopyEnv {
  clipboard?: { writeText(text: string): Promise<void> } | undefined;
  // The old way, for a browser or a frame that has no clipboard API: copies what an input has selected.
  execCopy?: (() => boolean) | undefined;
}

// Copies non-empty `text`; true when it worked. The clipboard API first, then the selected text of the field, and false (the person copies by hand) when neither does.
export async function copyText(text: string, env?: CopyEnv | null): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (!env || typeof env !== 'object') return false;

  try {
    const clipboard = env.clipboard;
    if (clipboard && typeof clipboard === 'object') {
      const writeText = clipboard.writeText;
      if (typeof writeText === 'function') {
        await writeText.call(clipboard, text);
        return true;
      }
    }
  } catch {
    // Fall through to execCopy when clipboard access or writeText fails.
  }

  try {
    const execCopy = env.execCopy;
    if (typeof execCopy !== 'function') return false;
    return execCopy.call(env) === true;
  } catch {
    return false;
  }
}
