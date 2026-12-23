// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency Embedded Signing SDK for @ludy/sign (#9930, eSign Wave 34B, Gap A7).
// Validates HTTPS baseUrl and orgSlug, mounts a sandboxed iframe for /-/sign?embed=1&org=<slug>#<token>
// (token strictly in the URL fragment, never in query parameters), and verifies event.origin + event.source
// on narrow non-PII postMessage lifecycle events.

export const LUDY_SIGN_EMBED_EVENT_TYPES = [
  'ludy:sign:ready',
  'ludy:sign:signed',
  'ludy:sign:declined',
  'ludy:sign:error',
] as const;

export type LudySignEmbedEventType = (typeof LUDY_SIGN_EMBED_EVENT_TYPES)[number];

export interface LudySignEmbedEvent {
  type: LudySignEmbedEventType;
  status?: string | undefined;
}

export interface LudySignEmbedMessageEventLike {
  origin: string;
  source: unknown;
  data: unknown;
}

export interface LudySignEmbedIframeStyleLike {
  width: string;
  height: string;
  border: string;
}

export interface LudySignEmbedIframeLike {
  src: string;
  title: string;
  referrerPolicy: string;
  allow: string;
  contentWindow: unknown;
  style: LudySignEmbedIframeStyleLike;
  setAttribute(name: string, value: string): void;
  remove(): void;
}

export interface LudySignEmbedContainerLike {
  appendChild(node: LudySignEmbedIframeLike): unknown;
}

export interface LudySignEmbedDocumentLike {
  createElement(tagName: 'iframe'): LudySignEmbedIframeLike;
}

export interface LudySignEmbedWindowLike {
  addEventListener(type: 'message', listener: (event: LudySignEmbedMessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: LudySignEmbedMessageEventLike) => void): void;
}

export interface BuildLudySignEmbedUrlOptions {
  baseUrl: string;
  orgSlug: string;
  token: string;
}

export interface CreateLudySignEmbedOptions extends BuildLudySignEmbedUrlOptions {
  container: LudySignEmbedContainerLike;
  title?: string | undefined;
  height?: string | undefined;
  onReady?: ((event: LudySignEmbedEvent) => void) | undefined;
  onSigned?: ((event: LudySignEmbedEvent) => void) | undefined;
  onDeclined?: ((event: LudySignEmbedEvent) => void) | undefined;
  onError?: ((event: LudySignEmbedEvent) => void) | undefined;
  onEvent?: ((event: LudySignEmbedEvent) => void) | undefined;
  /** Optional DOM overrides for testing in non-browser runtimes. */
  documentRef?: LudySignEmbedDocumentLike | undefined;
  windowRef?: LudySignEmbedWindowLike | undefined;
}

export interface LudySignEmbedInstance {
  iframe: LudySignEmbedIframeLike;
  src: string;
  origin: string;
  destroy: () => void;
}

export interface VerifyLudySignPostMessageOptions {
  /** Expected https:// origin of the Ludy eSign iframe (e.g. `https://app.ludy.vn`). */
  expectedOrigin: string;
  /** Optional iframe `contentWindow` reference for strict source window verification. */
  expectedSource?: unknown;
}

export interface ListenLudySignEmbedEventsOptions {
  /** Expected https:// origin of the Ludy eSign iframe (e.g. `https://app.ludy.vn`). */
  expectedOrigin: string;
  /** Optional iframe element whose `contentWindow` must match `event.source`. */
  iframe?: { readonly contentWindow: unknown } | null | undefined;
  onReady?: ((event: LudySignEmbedEvent) => void) | undefined;
  onSigned?: ((event: LudySignEmbedEvent) => void) | undefined;
  onDeclined?: ((event: LudySignEmbedEvent) => void) | undefined;
  onError?: ((event: LudySignEmbedEvent) => void) | undefined;
  onEvent?: ((event: LudySignEmbedEvent) => void) | undefined;
  /** Optional window override for testing in non-browser runtimes. */
  windowRef?: LudySignEmbedWindowLike | undefined;
}

export const LUDY_SIGN_EMBED_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads';

const ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SIGN_TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;
const EVENT_TYPE_SET: ReadonlySet<string> = new Set(LUDY_SIGN_EMBED_EVENT_TYPES);

/**
 * Validates HTTPS baseUrl, orgSlug, and signing token, returning the canonical embed URL
 * (`https://<host>/-/sign?embed=1&org=<orgSlug>#<token>`) and its exact expected postMessage origin.
 */
export function buildLudySignEmbedUrl(options: BuildLudySignEmbedUrlOptions): {
  url: string;
  origin: string;
} {
  const rawBase = options.baseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new Error('Ludy eSign embed baseUrl must be a valid https:// URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new Error('Ludy eSign embed baseUrl must use https:// without embedded credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('Ludy eSign embed baseUrl must not contain query parameters or fragments');
  }

  const orgSlug = options.orgSlug.trim().toLowerCase();
  if (!ORG_SLUG_RE.test(orgSlug)) {
    throw new Error('Ludy eSign embed orgSlug must be a valid organization slug');
  }

  const token = options.token.trim();
  if (!SIGN_TOKEN_RE.test(token)) {
    throw new Error('Ludy eSign embed token is invalid');
  }

  const origin = parsed.origin.toLowerCase();
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const url = `${origin}${basePath}/-/sign?embed=1&org=${encodeURIComponent(orgSlug)}#${token}`;
  return { url, origin };
}

/**
 * Parses and narrows a postMessage payload to a valid non-PII Ludy eSign lifecycle event.
 * Rejects unknown types or non-object payloads.
 */
export function parseLudySignEmbedEvent(data: unknown): LudySignEmbedEvent | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  if (typeof record.type !== 'string' || !EVENT_TYPE_SET.has(record.type)) {
    return null;
  }
  const type = record.type as LudySignEmbedEventType;
  if (record.status !== undefined && typeof record.status !== 'string') {
    return null;
  }
  const status = typeof record.status === 'string' ? record.status.slice(0, 64) : undefined;
  return status !== undefined ? { type, status } : { type };
}

declare const document: LudySignEmbedDocumentLike | undefined;
declare const window: LudySignEmbedWindowLike | undefined;

/**
 * Mounts a sandboxed Ludy eSign signing iframe inside `container` and subscribes to origin-verified
 * lifecycle events (`ludy:sign:ready`, `ludy:sign:signed`, `ludy:sign:declined`, `ludy:sign:error`).
 */
export function createLudySignEmbed(options: CreateLudySignEmbedOptions): LudySignEmbedInstance {
  const { url, origin } = buildLudySignEmbedUrl({
    baseUrl: options.baseUrl,
    orgSlug: options.orgSlug,
    token: options.token,
  });

  const doc = options.documentRef ?? (typeof document !== 'undefined' ? document : undefined);
  const win = options.windowRef ?? (typeof window !== 'undefined' ? window : undefined);

  if (!doc || !win) {
    throw new Error('createLudySignEmbed requires a browser DOM (window and document)');
  }

  const iframe = doc.createElement('iframe');
  iframe.setAttribute('sandbox', LUDY_SIGN_EMBED_SANDBOX);
  iframe.referrerPolicy = 'no-referrer';
  iframe.allow = 'clipboard-write';
  iframe.title = options.title?.trim() || 'Ludy eSign';
  iframe.style.width = '100%';
  iframe.style.height = options.height?.trim() || '720px';
  iframe.style.border = '0';
  iframe.src = url;

  options.container.appendChild(iframe);

  const onMessage = (messageEvent: LudySignEmbedMessageEventLike) => {
    if (messageEvent.origin.toLowerCase() !== origin) return;
    if (!iframe.contentWindow || messageEvent.source !== iframe.contentWindow) return;
    const parsed = parseLudySignEmbedEvent(messageEvent.data);
    if (!parsed) return;
    options.onEvent?.(parsed);
    switch (parsed.type) {
      case 'ludy:sign:ready':
        options.onReady?.(parsed);
        break;
      case 'ludy:sign:signed':
        options.onSigned?.(parsed);
        break;
      case 'ludy:sign:declined':
        options.onDeclined?.(parsed);
        break;
      case 'ludy:sign:error':
        options.onError?.(parsed);
        break;
    }
  };

  win.addEventListener('message', onMessage);

  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    win.removeEventListener('message', onMessage);
    iframe.remove();
  };

  return { iframe, src: url, origin, destroy };
}

/**
 * Normalizes a strict `https://` origin string (e.g. `https://app.ludy.vn`).
 * Rejects non-HTTPS protocols, embedded credentials, query strings, fragments, and non-root paths.
 */
export function normalizeLudySignOrigin(originOrUrl: string): string | null {
  const trimmed = originOrUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    return null;
  }
  return parsed.origin.toLowerCase();
}

/**
 * Verifies a browser `MessageEvent` against a strict HTTPS Ludy origin and optional iframe source window,
 * returning the narrowed non-PII `LudySignEmbedEvent` or `null` when invalid.
 */
export function verifyLudySignPostMessage(
  event: LudySignEmbedMessageEventLike,
  options: VerifyLudySignPostMessageOptions,
): LudySignEmbedEvent | null {
  const expectedOrigin = normalizeLudySignOrigin(options.expectedOrigin);
  if (!expectedOrigin) return null;
  if (typeof event.origin !== 'string' || event.origin.trim().toLowerCase() !== expectedOrigin) {
    return null;
  }
  if (options.expectedSource !== undefined) {
    if (!options.expectedSource || event.source !== options.expectedSource) {
      return null;
    }
  }
  return parseLudySignEmbedEvent(event.data);
}

/**
 * Subscribes to origin-verified Ludy eSign `postMessage` lifecycle events for custom-rendered iframes.
 * Returns an idempotent unsubscribe function that removes the window listener.
 */
export function listenLudySignEmbedEvents(options: ListenLudySignEmbedEventsOptions): () => void {
  const expectedOrigin = normalizeLudySignOrigin(options.expectedOrigin);
  if (!expectedOrigin) {
    throw new Error('listenLudySignEmbedEvents requires a valid https:// expectedOrigin');
  }
  const win = options.windowRef ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) {
    throw new Error('listenLudySignEmbedEvents requires a browser window (or windowRef)');
  }

  const onMessage = (messageEvent: LudySignEmbedMessageEventLike) => {
    const parsed = verifyLudySignPostMessage(messageEvent, {
      expectedOrigin,
      ...(options.iframe !== undefined
        ? { expectedSource: options.iframe?.contentWindow ?? null }
        : {}),
    });
    if (!parsed) return;
    options.onEvent?.(parsed);
    switch (parsed.type) {
      case 'ludy:sign:ready':
        options.onReady?.(parsed);
        break;
      case 'ludy:sign:signed':
        options.onSigned?.(parsed);
        break;
      case 'ludy:sign:declined':
        options.onDeclined?.(parsed);
        break;
      case 'ludy:sign:error':
        options.onError?.(parsed);
        break;
    }
  };

  win.addEventListener('message', onMessage);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    win.removeEventListener('message', onMessage);
  };
}
