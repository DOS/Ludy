// SPDX-License-Identifier: AGPL-3.0-only
// Reusable Web Share API helper with safe URL validation and clipboard fallback (#14121).
// Mirrors apps/mobile/src/platform/share.ts semantics for Web and PWA share surfaces.
import { copyText } from './minutes-link.ts';

export interface SharePayloadInput {
  title?: string | undefined;
  text?: string | undefined;
  url?: string | undefined;
}

export interface SharePayload {
  title?: string;
  text?: string;
  url?: string;
}

export interface ShareNavigator {
  share?: ((data: SharePayload) => Promise<void>) | undefined;
  canShare?: ((data?: SharePayload) => boolean) | undefined;
  clipboard?: { writeText(text: string): Promise<void> } | undefined;
}

export type ShareOutcome =
  | { ok: true; outcome: 'shared' | 'copied' }
  | { ok: false; outcome: 'cancelled' | 'invalid' | 'failed' };

export interface ShareDeps {
  navigator?: ShareNavigator | undefined;
  isSecureContext?: boolean | undefined;
  copyText?: ((text: string) => Promise<boolean>) | undefined;
  isStale?: (() => boolean) | undefined;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CONTROL_OR_WHITESPACE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\s]/u;
const HTTP_SCHEME_RE = /^https?:\/\//i;

function trimOptional(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isAllowedShareUrl(rawUrl: string): boolean {
  if (!HTTP_SCHEME_RE.test(rawUrl) || rawUrl.includes('\\') || CONTROL_OR_WHITESPACE_RE.test(rawUrl)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const afterScheme = rawUrl.slice(parsed.protocol.length + 2);
  const authority = afterScheme.split(/[/?#\\]/, 1)[0] ?? '';
  if (parsed.username !== '' || parsed.password !== '' || authority.includes('@')) {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return parsed.hostname.length > 0;
  }
  if (parsed.protocol === 'http:') {
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}

function checkIsStale(isStale: ShareDeps['isStale']): boolean {
  if (!isStale) return false;
  try {
    return Boolean(isStale());
  } catch {
    return true;
  }
}

async function runCopyFallback(
  text: string,
  nav: ShareNavigator | undefined,
  customCopy: ShareDeps['copyText'],
): Promise<boolean> {
  if (customCopy) {
    try {
      return Boolean(await customCopy(text));
    } catch {
      return false;
    }
  }
  return copyText(text, { clipboard: nav?.clipboard });
}

/**
 * Validates and trims a Web Share payload.
 * Rejects payloads with neither `text` nor `url`, and rejects URLs that are not HTTPS
 * (or HTTP on localhost / 127.0.0.1 / [::1]) or that embed credentials.
 */
export function validateSharePayload(input: SharePayloadInput | null | undefined): SharePayload | null {
  if (!input || typeof input !== 'object') return null;
  const title = trimOptional(input.title);
  const text = trimOptional(input.text);
  const url = trimOptional(input.url);

  if (!text && !url) return null;
  if (url !== undefined && !isAllowedShareUrl(url)) return null;

  const payload: SharePayload = {};
  if (title !== undefined) payload.title = title;
  if (text !== undefined) payload.text = text;
  if (url !== undefined) payload.url = url;
  return payload;
}

/**
 * Checks whether the native OS/browser share sheet can be invoked for `data`.
 * Requires a secure context, `navigator.share`, a valid payload (when provided),
 * and a passing `navigator.canShare(payload)` call when supported.
 */
export function canNativeShare(
  data?: SharePayloadInput | undefined,
  nav?: ShareNavigator | undefined,
  isSecureContext?: boolean | undefined,
): boolean {
  const secure = isSecureContext ?? (typeof window !== 'undefined' && Boolean(window.isSecureContext));
  if (!secure) return false;
  const resolvedNav = nav ?? (typeof navigator === 'undefined' ? undefined : navigator);
  if (!resolvedNav || typeof resolvedNav.share !== 'function') return false;
  if (data !== undefined) {
    const validated = validateSharePayload(data);
    if (!validated) return false;
    if (typeof resolvedNav.canShare === 'function') {
      try {
        return Boolean(resolvedNav.canShare(validated));
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Shares validated content via `navigator.share` when supported, falling back to copying
 * `url` (or `text` when no `url` is present) via the existing clipboard helper.
 * User cancellation (`AbortError`) returns `{ ok: false, outcome: 'cancelled' }` without
 * touching the clipboard.
 */
export async function shareOrCopy(input: SharePayloadInput, deps: ShareDeps = {}): Promise<ShareOutcome> {
  const payload = validateSharePayload(input);
  if (!payload) {
    return { ok: false, outcome: 'invalid' };
  }

  const nav = 'navigator' in deps ? deps.navigator : typeof navigator === 'undefined' ? undefined : navigator;
  const isSecureContext =
    deps.isSecureContext ?? (typeof window !== 'undefined' && Boolean(window.isSecureContext));

  if (checkIsStale(deps.isStale)) {
    return { ok: false, outcome: 'cancelled' };
  }

  if (nav && canNativeShare(payload, nav, isSecureContext) && typeof nav.share === 'function') {
    try {
      await nav.share(payload);
      return { ok: true, outcome: 'shared' };
    } catch (error) {
      if (isAbortError(error)) {
        return { ok: false, outcome: 'cancelled' };
      }
      // Non-abort share error falls through to clipboard fallback.
    }
  }

  const fallbackText = payload.url ?? payload.text ?? '';
  if (!fallbackText) {
    return { ok: false, outcome: 'invalid' };
  }

  if (checkIsStale(deps.isStale)) {
    return { ok: false, outcome: 'cancelled' };
  }

  const copied = await runCopyFallback(fallbackText, nav, deps.copyText);
  return copied ? { ok: true, outcome: 'copied' } : { ok: false, outcome: 'failed' };
}
