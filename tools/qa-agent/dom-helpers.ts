// SPDX-License-Identifier: AGPL-3.0-only
// Shared browser telemetry scripts, interactive element snapshot script, URL redaction,
// page readiness/error-state checks, and lazy Playwright loader (issue #14474).
import { createRequire } from 'node:module';
import type { Theme } from './rubric.ts';

export interface PlaywrightLocatorLike {
  first(): PlaywrightLocatorLike;
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  count(): Promise<number>;
}

export interface PlaywrightPageLike {
  on(event: 'console', handler: (msg: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', handler: (err: Error) => void): void;
  on(event: 'response', handler: (res: { status(): number; url(): string }) => void): void;
  on(event: 'requestfailed', handler: (req: { url(): string; failure(): { errorText?: string } | null }) => void): void;
  url(): string;
  title(): Promise<string>;
  goto(url: string, options: { waitUntil: 'networkidle' | 'domcontentloaded'; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<R>(expression: string): Promise<R>;
  screenshot(options: { path?: string; fullPage: boolean }): Promise<Uint8Array>;
  locator(selector: string): PlaywrightLocatorLike;
  mouse: {
    click(x: number, y: number): Promise<void>;
    move?(x: number, y: number): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  keyboard: {
    press(key: string): Promise<void>;
  };
}

export interface PlaywrightApiResponseLike {
  status(): number;
  url?(): string;
  headers(): Record<string, string>;
  headersArray?(): Array<{ name: string; value: string }>;
  dispose?(): Promise<void>;
}

export interface PlaywrightRouteFetchOptions {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  maxRedirects?: number;
}

export interface PlaywrightRouteFulfillOptions {
  response?: PlaywrightApiResponseLike;
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface PlaywrightRouteLike {
  request(): {
    url(): string;
    method?(): string;
    headers?(): Record<string, string>;
    isNavigationRequest(): boolean;
    resourceType(): string;
    frame?(): { parentFrame(): unknown } | null;
  };
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
  fetch?(options?: PlaywrightRouteFetchOptions): Promise<PlaywrightApiResponseLike>;
  fulfill?(options?: PlaywrightRouteFulfillOptions): Promise<void>;
}

export interface PlaywrightPopupPageLike {
  url(): string;
  close(): Promise<void>;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  addInitScript(script: string): Promise<void>;
  route?(url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void): Promise<void>;
  on?(event: 'page', handler: (page: PlaywrightPopupPageLike) => void): void;
  request?: {
    fetch(
      urlOrRequest: string,
      options?: {
        method?: string;
        headers?: Record<string, string>;
        maxRedirects?: number;
      },
    ): Promise<PlaywrightApiResponseLike>;
  };
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options: {
    viewport: { width: number; height: number };
    colorScheme: Theme;
    locale: string;
    storageState?: string;
  }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

export interface PlaywrightModuleLike {
  chromium: {
    launch(options: { headless: boolean }): Promise<PlaywrightBrowserLike>;
  };
}

export function loadPlaywright(): PlaywrightModuleLike {
  try {
    const reqFromE2e = createRequire(new URL('../../e2e/package.json', import.meta.url));
    return reqFromE2e('@playwright/test') as PlaywrightModuleLike;
  } catch {
    const reqLocal = createRequire(import.meta.url);
    return reqLocal('playwright') as PlaywrightModuleLike;
  }
}

export function stripUrlQuery(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return parsed.protocol;
  } catch {
    return rawUrl.split('?')[0]?.split('#')[0] ?? rawUrl;
  }
}

export function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => stripUrlQuery(match));
}

export function assertCaptureReady(state: { readonly ready: boolean; readonly textLen: number }, screenName: string): void {
  if (!state.ready) {
    throw new Error(`Screen "${screenName}" did not become ready within 15s (stuck loading, pending bar, or aria-busy)`);
  }
}

const NOT_MEMBER_PATTERNS = [
  /bạn không thuộc tổ chức này/i,
  /not a member of this organization/i,
  /không có quyền truy cập tổ chức/i,
] as const;

const NOT_FOUND_PATTERNS = [
  /không tìm thấy trang/i,
  /page not found/i,
  /\b404\b.*not found/i,
] as const;

export function detectErrorPageState(bodyText: string): string | null {
  for (const re of NOT_MEMBER_PATTERNS) {
    if (re.test(bodyText)) return 'not-member';
  }
  for (const re of NOT_FOUND_PATTERNS) {
    if (re.test(bodyText)) return 'not-found';
  }
  return null;
}

export interface RawDomMetrics {
  readonly horizontalOverflowPx: number;
  readonly nestedVerticalScrollbars: number;
  readonly clippedHeaderButtons: number;
  readonly brokenImages: number;
  readonly bodyTextLength: number;
  readonly bodyTextSample: string;
  readonly hasUnexpectedSidebarCollapse: boolean;
  readonly hasEmptyState?: boolean;
}

export const DOM_TELEMETRY_FN_SOURCE = `((opts) => {
  const docEl = document.documentElement;
  let horizontalOverflowPx = Math.max(0, docEl.scrollWidth - docEl.clientWidth);

  const shellScroller = document.querySelector('[data-app-shell-scroller]');
  const mainContent = document.querySelector('#main-content') || shellScroller;
  const clipContainer = shellScroller || mainContent;
  const xScrollCache = new Map();
  const hasHorizontalScrollAncestor = (el, stopAt) => {
    let cur = el.parentElement;
    while (cur && cur !== stopAt && cur !== document.body) {
      let cached = xScrollCache.get(cur);
      if (cached === undefined) {
        const ox = window.getComputedStyle(cur).overflowX;
        cached = ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip';
        xScrollCache.set(cur, cached);
      }
      if (cached) return true;
      cur = cur.parentElement;
    }
    return false;
  };
  if (clipContainer) {
    horizontalOverflowPx = Math.max(horizontalOverflowPx, clipContainer.scrollWidth - clipContainer.clientWidth);
    const cRect = clipContainer.getBoundingClientRect();
    if (cRect.width > 0) {
      const descendants = Array.from(clipContainer.querySelectorAll('*'));
      for (const el of descendants) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const delta = rect.right - cRect.right;
        if (delta > 2 && !hasHorizontalScrollAncestor(el, clipContainer)) {
          horizontalOverflowPx = Math.max(horizontalOverflowPx, delta);
        }
      }
    }
  }

  const scrollCache = new Map();
  const isVerticallyScrollable = (el) => {
    const cached = scrollCache.get(el);
    if (cached !== undefined) return cached;
    const style = window.getComputedStyle(el);
    const overflowY = style.overflowY;
    const scrollable = (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 4;
    scrollCache.set(el, scrollable);
    return scrollable;
  };

  const rootScroller = document.scrollingElement || docEl;
  const rootScrollable = rootScroller.scrollHeight > rootScroller.clientHeight + 4;

  let nestedVerticalScrollbars = 0;
  const allEls = Array.from(document.querySelectorAll('*'));
  for (const el of allEls) {
    if (el === docEl || el === document.body) continue;
    if (!isVerticallyScrollable(el)) continue;
    if (rootScrollable) {
      nestedVerticalScrollbars += 1;
      continue;
    }
    let parent = el.parentElement;
    while (parent && parent !== document.body) {
      if (isVerticallyScrollable(parent)) {
        nestedVerticalScrollbars += 1;
        break;
      }
      parent = parent.parentElement;
    }
  }

  let clippedHeaderButtons = 0;
  const viewportWidth = document.documentElement.clientWidth;
  const headers = Array.from(document.querySelectorAll('header, [role="banner"]'));
  for (const header of headers) {
    const hRect = header.getBoundingClientRect();
    if (hRect.width <= 0 || hRect.height <= 0) continue;
    const controls = Array.from(header.querySelectorAll('button, a'));
    for (const control of controls) {
      const cRect = control.getBoundingClientRect();
      if (cRect.width <= 0 || cRect.height <= 0) continue;
      const isOffscreen = cRect.left >= viewportWidth || cRect.right <= 0;
      if (!isOffscreen && (cRect.right > hRect.right + 2 || cRect.bottom > hRect.bottom + 2)) {
        clippedHeaderButtons += 1;
      }
    }
  }

  const imgs = Array.from(document.querySelectorAll('img'));
  let brokenImages = 0;
  for (const img of imgs) {
    if (img.complete && img.naturalWidth === 0) brokenImages += 1;
  }

  let hasUnexpectedSidebarCollapse = false;
  if (opts.isDesktop && !opts.allowSidebarCollapse) {
    const collapseCandidates = Array.from(
      document.querySelectorAll(
        'button[aria-label*="sidebar" i]:not([data-testid="sidebar-toggle-btn"]), button[aria-label*="thanh bên" i]:not([data-testid="sidebar-toggle-btn"])',
      ),
    );
    for (const btn of collapseCandidates) {
      const rect = btn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        hasUnexpectedSidebarCollapse = true;
        break;
      }
    }
  }

  const bodyText = document.body.innerText || '';
  const hasEmptyState = Boolean(
    document.querySelector('[data-testid="empty-state"], [data-testid="deals-empty-state"], [data-empty-state="true"]'),
  );
  return {
    horizontalOverflowPx,
    nestedVerticalScrollbars,
    clippedHeaderButtons,
    brokenImages,
    bodyTextLength: bodyText.length,
    bodyTextSample: bodyText.slice(0, 2000),
    hasUnexpectedSidebarCollapse,
    hasEmptyState,
  };
})`;

export const WAIT_FOR_READY_FN_SOURCE = `((timeoutMs) => new Promise((resolve) => {
  const started = Date.now();
  const check = () => {
    const main = document.querySelector('#main-content') || document.querySelector('main');
    const pendingBar = document.querySelector('[data-testid="route-pending-bar"]');
    const busy = document.querySelector('[aria-busy="true"]');
    const textLen = (document.body && document.body.innerText ? document.body.innerText.trim().length : 0);
    if ((main && !pendingBar && !busy && textLen >= 20) || Date.now() - started >= timeoutMs) {
      resolve({ ready: Boolean(main && !pendingBar && !busy), textLen });
      return;
    }
    setTimeout(check, 200);
  };
  check();
}))`;

export const COLLECT_INTERACTIVE_ELEMENTS_FN_SOURCE = `((maxElements) => {
  const prev = document.querySelectorAll('[data-ludy-qa-ref]');
  for (const el of prev) {
    el.removeAttribute('data-ludy-qa-ref');
  }
  const combineLabels = (el) => {
    const parts = [];
    const seen = new Set();
    const push = (val) => {
      if (!val) return;
      const cleaned = String(val).replace(/\\s+/g, ' ').trim();
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      parts.push(cleaned);
    };
    push(el.getAttribute('aria-label'));
    push(el.getAttribute('title'));
    push(el.getAttribute('placeholder'));
    push(el.innerText || el.textContent || '');
    return parts.join(' | ').slice(0, 200);
  };
  const selector = 'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="tab"], [role="menuitem"], [role="link"]';
  const candidates = Array.from(document.querySelectorAll(selector));
  const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
  const vh = window.innerHeight || document.documentElement.clientHeight || 900;
  const out = [];
  let counter = 0;
  for (const el of candidates) {
    if (out.length >= maxElements) break;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) continue;
    counter += 1;
    const ref = 'e' + counter;
    el.setAttribute('data-ludy-qa-ref', ref);
    const label = combineLabels(el);
    const anchor = el.tagName === 'A' ? el : (el.closest ? el.closest('a[href]') : null);
    const hrefAttr = anchor ? (anchor.getAttribute('href') || '') : '';
    const item = {
      ref,
      tag: el.tagName.toLowerCase(),
      label: label || el.tagName.toLowerCase(),
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      bbox: {
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
    const role = el.getAttribute('role');
    if (role) item.role = role.slice(0, 40);
    if (hrefAttr) item.href = hrefAttr.slice(0, 500);
    const testId = el.getAttribute('data-testid');
    if (testId) item.testId = testId.slice(0, 80);
    const typeAttr = el.getAttribute('type');
    if (typeAttr) item.type = typeAttr.slice(0, 40);
    if (el.closest && el.closest('form')) item.inForm = true;
    out.push(item);
  }
  return out;
})`;

export const FIND_SCROLL_TARGET_FN_SOURCE = `(() => {
  const scroller =
    document.querySelector('[data-app-shell-scroller]') ||
    document.querySelector('#main-content') ||
    document.querySelector('main') ||
    document.scrollingElement ||
    document.documentElement;
  const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
  const vh = window.innerHeight || document.documentElement.clientHeight || 900;
  if (!scroller || !scroller.getBoundingClientRect) {
    return { x: Math.round(vw / 2), y: Math.round(vh / 2), scrollTop: window.scrollY || 0, scrollLeft: window.scrollX || 0 };
  }
  const rect = scroller.getBoundingClientRect();
  const clampedLeft = Math.max(0, Math.min(vw - 2, rect.left));
  const clampedRight = Math.max(clampedLeft + 1, Math.min(vw - 1, rect.right));
  const clampedTop = Math.max(0, Math.min(vh - 2, rect.top));
  const clampedBottom = Math.max(clampedTop + 1, Math.min(vh - 1, rect.bottom));
  return {
    x: Math.round((clampedLeft + clampedRight) / 2),
    y: Math.round((clampedTop + clampedBottom) / 2),
    scrollTop: typeof scroller.scrollTop === 'number' ? scroller.scrollTop : (window.scrollY || 0),
    scrollLeft: typeof scroller.scrollLeft === 'number' ? scroller.scrollLeft : (window.scrollX || 0),
  };
})`;

export const INSPECT_LIVE_ELEMENT_FN_SOURCE = `((query) => {
  const INTERACTIVE_SELECTOR = 'a[href], button, input, textarea, select, [role="button"], [role="tab"], [role="menuitem"], [role="link"], [role="checkbox"], [role="switch"], [role="option"]';
  const combineLabels = (el) => {
    const parts = [];
    const seen = new Set();
    const push = (val) => {
      if (!val) return;
      const cleaned = String(val).replace(/\\s+/g, ' ').trim();
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      parts.push(cleaned);
    };
    push(el.getAttribute('aria-label'));
    push(el.getAttribute('title'));
    push(el.getAttribute('placeholder'));
    push(el.innerText || el.textContent || '');
    return parts.join(' | ').slice(0, 200);
  };
  let el = null;
  if (query.kind === 'ref') {
    el = document.querySelector('[data-ludy-qa-ref="' + query.ref + '"]');
  } else if (query.kind === 'point') {
    const hit = document.elementFromPoint(query.x, query.y);
    if (hit) {
      el = hit.closest ? (hit.closest(INTERACTIVE_SELECTOR) || null) : null;
    }
  } else if (query.kind === 'active') {
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) {
      el = active.closest ? (active.closest(INTERACTIVE_SELECTOR) || active) : active;
    }
  }
  if (!el) return null;
  const anchor = el.tagName === 'A' ? el : (el.closest ? el.closest('a[href]') : null);
  const hrefAttr = anchor ? (anchor.getAttribute('href') || '') : '';
  const form = el.closest ? el.closest('form') : null;
  const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  const out = {
    tag: (el.tagName || '').toLowerCase(),
    label: combineLabels(el) || (el.tagName || 'element').toLowerCase(),
    disabled: Boolean(el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')),
    inForm: Boolean(form),
    bbox: {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
  };
  const role = el.getAttribute && el.getAttribute('role');
  if (role) out.role = role.slice(0, 40);
  if (hrefAttr) out.href = hrefAttr.slice(0, 500);
  const testId = el.getAttribute && el.getAttribute('data-testid');
  if (testId) out.testId = testId.slice(0, 80);
  const typeAttr = el.getAttribute && el.getAttribute('type');
  if (typeAttr) out.type = typeAttr.slice(0, 40);
  const refAttr = el.getAttribute && el.getAttribute('data-ludy-qa-ref');
  if (refAttr) out.ref = refAttr.slice(0, 32);
  return out;
})`;
