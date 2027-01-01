// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit, SSR, and mounted interactive tests for #14200: What's New helpers (fail-safe localStorage),
// bilingual WhatsNewPopover rendering/state transitions, and non-overlapping NotificationCenterPopover badge layout.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, createElement, isValidElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  WHATS_NEW_ENTRIES,
  WHATS_NEW_SEEN_KEY,
  getLatestWhatsNewId,
  hasUnseenWhatsNew,
  markWhatsNewSeen,
  readSeenWhatsNewId,
  type StorageLike,
} from '../src/lib/whats-new.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  lastPopoverOnOpenChange: null as ((nextOpen: boolean) => void) | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'finance', 'notes', 'projects'], supportUrl: 'mailto:support@example.com' }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: { to: string; params?: Record<string, string>; children?: ReactNode } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, hash: _h, ...anchor } = rest;
    return createElement('a', { href: to.replace('$slug', params?.slug ?? ''), ...anchor }, children);
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/acme/overview' }),
  useNavigate: () => () => Promise.resolve(),
}));

vi.mock('@ludy/ui/components/popover', () => ({
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (nextOpen: boolean) => void;
    children?: ReactNode;
  }) => {
    state.lastPopoverOnOpenChange = onOpenChange ?? null;
    return createElement('div', { 'data-slot': 'popover', 'data-open': String(Boolean(open)) }, children);
  },
  PopoverTrigger: ({
    render,
    children,
    ...rest
  }: {
    render?: ReactNode;
    children?: ReactNode;
    [k: string]: unknown;
  }) => {
    if (isValidElement(render)) {
      return cloneElement(render, rest, children ?? (render.props as { children?: ReactNode }).children);
    }
    return createElement('button', { type: 'button', ...rest }, children);
  },
  PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-slot': 'popover-content', ...rest }, children),
  PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('h2', { 'data-slot': 'popover-title', ...rest }, children),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), clientForOrg: () => node([]), queryClient: state.qc, errorMessage: String };
});

const { WhatsNewPopover, WhatsNewPopoverContent } = await import('../src/components/whats-new-popover.tsx');
const { NotificationCenterPopover } = await import('../src/components/notification-center-popover.tsx');

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function createThrowingStorage(): StorageLike {
  return {
    getItem: () => {
      throw new Error('storage blocked');
    },
    setItem: () => {
      throw new Error('storage full');
    },
  };
}

function render(locale: 'vi' | 'en', node: ReactNode): string {
  state.qc.clear();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      createElement(QueryClientProvider, { client: state.qc }, createElement(I18nProvider, null, node)),
    );
  } finally {
    setActiveLocale('vi');
  }
}

describe('whats-new helpers', () => {
  it('defines bilingual release entries starting with v0.3.115, v0.3.114, and v0.3.113 without em dashes', () => {
    expect(WHATS_NEW_ENTRIES.length).toBeGreaterThanOrEqual(3);
    expect(WHATS_NEW_ENTRIES[0]?.version).toBe('v0.3.115');
    expect(WHATS_NEW_ENTRIES[1]?.version).toBe('v0.3.114');
    expect(WHATS_NEW_ENTRIES[2]?.version).toBe('v0.3.113');

    const ids = new Set<string>();
    for (const entry of WHATS_NEW_ENTRIES) {
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      expect(entry.title.vi.trim().length).toBeGreaterThan(0);
      expect(entry.title.en.trim().length).toBeGreaterThan(0);
      expect(entry.highlights.length).toBeGreaterThan(0);
      expect(entry.title.vi).not.toContain('\u2014');
      expect(entry.title.en).not.toContain('\u2014');
      const enHighlights = new Set<string>();
      for (const item of entry.highlights) {
        expect(item.vi.trim().length).toBeGreaterThan(0);
        expect(item.en.trim().length).toBeGreaterThan(0);
        expect(item.vi).not.toContain('\u2014');
        expect(item.en).not.toContain('\u2014');
        expect(enHighlights.has(item.en)).toBe(false);
        enHighlights.add(item.en);
      }
    }

    const v115 = WHATS_NEW_ENTRIES[0];
    expect(v115?.highlights.some((h) => h.en.includes('Ludy Desktop') && h.en.includes("What's New & Help"))).toBe(true);
    expect(v115?.highlights.some((h) => h.en.includes('Telegram') && h.en.includes('Zalo Bot'))).toBe(true);
    expect(v115?.highlights.some((h) => h.en.includes('Sales Orders') && h.en.includes('FX revaluation'))).toBe(true);

    const v114 = WHATS_NEW_ENTRIES[1];
    expect(v114?.highlights.some((h) => h.en.includes('8% to 10%') && h.en.includes('2026-12-31'))).toBe(true);
    expect(v114?.highlights.some((h) => h.en.includes("What's New & Help"))).toBe(false);
  });

  it('tracks seen state under ludy:whats-new-seen and clears unseen when latest matches', () => {
    const memory = createMemoryStorage();
    const latestId = getLatestWhatsNewId();
    expect(latestId).toBe('v0.3.115');
    expect(WHATS_NEW_SEEN_KEY).toBe('ludy:whats-new-seen');

    expect(readSeenWhatsNewId(memory)).toBeNull();
    expect(hasUnseenWhatsNew(readSeenWhatsNewId(memory))).toBe(true);
    expect(hasUnseenWhatsNew('v0.3.114')).toBe(true);

    expect(markWhatsNewSeen(latestId, memory)).toBe(true);
    expect(memory.store.get(WHATS_NEW_SEEN_KEY)).toBe(latestId);
    expect(hasUnseenWhatsNew(readSeenWhatsNewId(memory))).toBe(false);
  });

  it('fails safely when localStorage throws or is unavailable', () => {
    const throwing = createThrowingStorage();
    expect(readSeenWhatsNewId(throwing)).toBeNull();
    expect(markWhatsNewSeen('v0.3.115', throwing)).toBe(false);
    expect(readSeenWhatsNewId(null)).toBeNull();
    expect(markWhatsNewSeen('v0.3.115', null)).toBe(false);
    expect(markWhatsNewSeen('', createMemoryStorage())).toBe(false);
    expect(hasUnseenWhatsNew(null, [])).toBe(false);
  });
});

describe('WhatsNewPopover SSR', () => {
  it('renders accessible trigger with no native title tooltip and no hydration-mismatch dot on SSR', () => {
    const viHtml = render('vi', createElement(WhatsNewPopover, { slug: 'acme' }));
    const enHtml = render('en', createElement(WhatsNewPopover, { slug: 'acme' }));

    expect(viHtml).toContain('data-testid="topbar-whats-new-btn"');
    expect(viHtml).toContain('aria-label="Có gì mới &amp; Trợ giúp"');
    expect(viHtml).not.toContain('data-testid="whats-new-unread-dot"');
    expect(viHtml).not.toMatch(/\stitle="/);

    expect(enHtml).toContain('aria-label="What&#x27;s New &amp; Help"');
    expect(enHtml).not.toMatch(/\stitle="/);
  });

  it('renders bilingual release highlights, keyboard shortcuts action, and Settings About link', () => {
    const viHtml = render(
      'vi',
      createElement(WhatsNewPopoverContent, { slug: 'acme', onOpenShortcuts: () => undefined }),
    );
    expect(viHtml).toContain('data-testid="whats-new-popover-content"');
    expect(viHtml).toContain('data-testid="whats-new-entry-v0.3.115"');
    expect(viHtml).toContain('data-testid="whats-new-entry-v0.3.114"');
    expect(viHtml).toContain('data-testid="whats-new-entry-v0.3.113"');
    expect(viHtml).toContain('Có gì mới');
    expect(viHtml).toContain('data-testid="whats-new-shortcuts-btn"');
    expect(viHtml).toContain('Phím tắt');
    expect(viHtml).toContain('href="/acme/settings/about"');
    expect(viHtml).not.toMatch(/\stitle="/);

    const enHtml = render(
      'en',
      createElement(WhatsNewPopoverContent, { slug: 'acme', onOpenShortcuts: () => undefined }),
    );
    expect(enHtml).toContain('What&#x27;s New');
    expect(enHtml).toContain('Keyboard shortcuts');
    expect(enHtml).toContain('About &amp; shortcuts');
    expect(enHtml).toContain('href="/acme/settings/about"');
    expect(enHtml).not.toMatch(/\stitle="/);
  });

  it('omits keyboard shortcuts action when no handler is provided while keeping Settings About link', () => {
    const html = render('en', createElement(WhatsNewPopoverContent, { slug: 'acme' }));
    expect(html).not.toContain('data-testid="whats-new-shortcuts-btn"');
    expect(html).toContain('data-testid="whats-new-about-link"');
  });
});

describe('WhatsNewPopover interactive behavior', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.lastPopoverOnOpenChange = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountWithStorage(storage: StorageLike, node: ReactNode) {
    setActiveLocale('en');
    const body = domHarness.installScopedDom();
    Object.defineProperty(globalThis.window, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
    const doc = globalThis.document as unknown as {
      querySelector: (selector: string) => FakeDomNode | null;
      querySelectorAll: (selector: string) => FakeDomNode[];
    };
    doc.querySelector = (selector: string) => body.querySelector(selector);
    doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: state.qc }, createElement(I18nProvider, null, node)),
      );
    });
    return { container };
  }

  it('shows unread dot on mount when unseen, writes ludy:whats-new-seen on open, clears dot, and closes before opening shortcuts', async () => {
    const memory = createMemoryStorage();
    memory.setItem(WHATS_NEW_SEEN_KEY, 'v0.3.114');
    const onOpenShortcuts = vi.fn();

    const { container } = await mountWithStorage(
      memory,
      createElement(WhatsNewPopover, { slug: 'acme', onOpenShortcuts }),
    );

    const trigger = container.querySelector('[data-testid="topbar-whats-new-btn"]');
    expect(trigger?.getAttribute('data-unseen')).toBe('true');
    expect(container.querySelector('[data-testid="whats-new-unread-dot"]')).not.toBeNull();

    // Opening the popover marks latest seen and clears the unread dot immediately.
    await act(async () => {
      state.lastPopoverOnOpenChange?.(true);
    });
    expect(memory.store.get(WHATS_NEW_SEEN_KEY)).toBe('v0.3.115');
    expect(trigger?.getAttribute('data-unseen')).toBe('false');
    expect(container.querySelector('[data-testid="whats-new-unread-dot"]')).toBeNull();
    expect(container.querySelector('[data-slot="popover"]')?.getAttribute('data-open')).toBe('true');

    // Clicking the shortcuts action closes the popover and invokes onOpenShortcuts.
    const shortcutsBtn = container.querySelector('[data-testid="whats-new-shortcuts-btn"]');
    expect(shortcutsBtn).not.toBeNull();
    await act(async () => {
      shortcutsBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-slot="popover"]')?.getAttribute('data-open')).toBe('false');
    expect(onOpenShortcuts).toHaveBeenCalledTimes(1);
  });

  it('remains usable and clears in-memory dot when localStorage throws', async () => {
    const throwing = createThrowingStorage();
    const { container } = await mountWithStorage(throwing, createElement(WhatsNewPopover, { slug: 'acme' }));

    const trigger = container.querySelector('[data-testid="topbar-whats-new-btn"]');
    expect(trigger?.getAttribute('data-unseen')).toBe('true');

    await act(async () => {
      state.lastPopoverOnOpenChange?.(true);
    });
    expect(trigger?.getAttribute('data-unseen')).toBe('false');
    expect(container.querySelector('[data-testid="whats-new-unread-dot"]')).toBeNull();
  });
});

describe('NotificationCenterPopover inline badge SSR (#14200)', () => {
  it('renders 1, 25, and 99+ inline beside the bell icon with text-xs and without overlapping absolute positioning', () => {
    for (const count of ['1', '25', '99+'] as const) {
      const html = render(
        'vi',
        createElement(NotificationCenterPopover, {
          slug: 'acme',
          bellLabel: `Thông báo (${count})`,
          unreadNotices: count,
          triggerClassName: 'relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-lg',
        }),
      );
      expect(html).toContain('data-testid="topbar-notifications-badge"');
      expect(html).toContain(`>${count}</span>`);
      expect(html).toMatch(/data-testid="topbar-notifications-link"[^>]*class="[^"]*\bw-auto\b/);
      expect(html).toMatch(/data-testid="topbar-notifications-badge"[^>]*class="[^"]*\binline-flex\b/);
      expect(html).toMatch(/data-testid="topbar-notifications-badge"[^>]*class="[^"]*\btext-xs\b/);
      expect(html).not.toMatch(/data-testid="topbar-notifications-badge"[^>]*class="[^"]*\babsolute\b/);
      expect(html).not.toContain('text-[10px]');
      expect(html).not.toContain('text-[11px]');
    }
  });

  it('keeps compact size-7 icon trigger when unread count is null', () => {
    const html = render(
      'en',
      createElement(NotificationCenterPopover, {
        slug: 'acme',
        bellLabel: 'Alerts',
        unreadNotices: null,
        triggerClassName: 'relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-lg',
      }),
    );
    expect(html).not.toContain('data-testid="topbar-notifications-badge"');
    expect(html).toMatch(/data-testid="topbar-notifications-link"[^>]*class="[^"]*\bsize-7\b/);
  });
});
