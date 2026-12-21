// SPDX-License-Identifier: AGPL-3.0-only
// AI Meeting Notes Web UI/UX Overhaul M4 (#9326): overflow-aware tablist edge fades,
// mobile active-tab auto-scroll on mount, single primary CTA hierarchy, single-row laptop
// header actions, full-width Ask Vy inputs, aligned retention grid, and responsive filter bars.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskStatus, DecisionRegister, OpenActionItemsResponse } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'projects', 'meetings', 'notes'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => new Promise(() => undefined),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
    takeOrgLeftNotice: () => null,
    apiFetch: vi.fn(),
    fetchVideoTicket: vi.fn(),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'projects', 'meetings', 'notes'], aiEnabled: true }),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string, currency = 'VND') => `${amount} ${currency}`,
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { orpc } = await import('../src/lib/api.ts');
const { decisionInput, NO_FILTERS } = await import('../src/lib/decision-filters.ts');
const { MeetingsPage, RetentionSettingsCard, updateTabListFade } = await import('../src/routes/meetings.tsx');
const { MeetingAsk } = await import('../src/components/meeting-ask.tsx');
const { MeetingDecisions } = await import('../src/components/meeting-decisions.tsx');
const { MeetingOpenActions, EMPTY_OPEN_ACTIONS_FILTERS, openActionsInput } = await import('../src/components/meeting-open-actions.tsx');

function renderSsr(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const ON_STATUS: AskStatus = { enabled: true, reason: null, estimate: { inputTokens: 1000, outputTokens: 200, cost: '0.004' } };
const OK_METER = { aiOn: true, state: 'ok' as const, percent: 25, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };

describe('Meetings tablist overflow-aware fade & CSS rules (#9326)', () => {
  it('computes data-fade-start and data-fade-end cleanly across non-overflowed, start, mid, end, and RTL states', () => {
    updateTabListFade(null);

    const makeFakeList = (scrollWidth: number, clientWidth: number, scrollLeft: number) => {
      const attrs = new Map<string, string>();
      return {
        scrollWidth,
        clientWidth,
        scrollLeft,
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, value: string) => {
          attrs.set(name, value);
        },
      } as unknown as HTMLElement;
    };

    const savedGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
    let direction: 'ltr' | 'rtl' = 'ltr';
    (globalThis as unknown as { getComputedStyle: () => { direction: string } }).getComputedStyle = () => ({ direction });

    try {
      // Desktop / non-overflowed (including 1px rounding tolerance): zero edge fades.
      const desktopList = makeFakeList(480, 480, 0);
      updateTabListFade(desktopList);
      expect(desktopList.getAttribute('data-fade-start')).toBe('false');
      expect(desktopList.getAttribute('data-fade-end')).toBe('false');

      const subpixelList = makeFakeList(481, 480, 0);
      updateTabListFade(subpixelList);
      expect(subpixelList.getAttribute('data-fade-start')).toBe('false');
      expect(subpixelList.getAttribute('data-fade-end')).toBe('false');

      // Mobile overflow at scrollLeft === 0: right-only fade so first tab stays unclipped.
      const mobileList = makeFakeList(620, 358, 0);
      updateTabListFade(mobileList);
      expect(mobileList.getAttribute('data-fade-start')).toBe('false');
      expect(mobileList.getAttribute('data-fade-end')).toBe('true');

      // Mid-scroll: both edges fade.
      mobileList.scrollLeft = 100;
      updateTabListFade(mobileList);
      expect(mobileList.getAttribute('data-fade-start')).toBe('true');
      expect(mobileList.getAttribute('data-fade-end')).toBe('true');

      // Scrolled to end (within 1px tolerance): start-only fade.
      mobileList.scrollLeft = 261;
      updateTabListFade(mobileList);
      expect(mobileList.getAttribute('data-fade-start')).toBe('true');
      expect(mobileList.getAttribute('data-fade-end')).toBe('false');

      // RTL scrolling uses negative scrollLeft offsets from inline-start.
      direction = 'rtl';
      const rtlList = makeFakeList(620, 358, 0);
      updateTabListFade(rtlList);
      expect(rtlList.getAttribute('data-fade-start')).toBe('false');
      expect(rtlList.getAttribute('data-fade-end')).toBe('true');

      rtlList.scrollLeft = -100;
      updateTabListFade(rtlList);
      expect(rtlList.getAttribute('data-fade-start')).toBe('true');
      expect(rtlList.getAttribute('data-fade-end')).toBe('true');

      rtlList.scrollLeft = -262;
      updateTabListFade(rtlList);
      expect(rtlList.getAttribute('data-fade-start')).toBe('true');
      expect(rtlList.getAttribute('data-fade-end')).toBe('false');
    } finally {
      if (savedGetComputedStyle !== undefined) {
        (globalThis as { getComputedStyle?: unknown }).getComputedStyle = savedGetComputedStyle;
      } else {
        delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
      }
    }
  });

  it('replaces unconditional scroll-timeline fades in meetings-ux.css with overflow-gated masks and responsive layout rules', () => {
    const css = readFileSync(join(ROOT, 'apps/app/src/styles/meetings-ux.css'), 'utf8');
    expect(css).not.toContain('animation-timeline: scroll');
    expect(css).not.toContain('meetings-reveal-fade-start');
    expect(css).not.toContain('meetings-hide-fade-end');
    expect(css).toContain('@property --meetings-fade-start');
    expect(css).toContain('@property --meetings-fade-end');
    expect(css).toContain('160ms ease-out');
    expect(css).toContain('.meetings-tablist-scroll:dir(rtl)');
    expect(css).toContain('.meetings-tablist-scroll:is([data-fade-start="true"], [data-fade-end="true"])');
    expect(css).toContain('.meetings-page-header');
    expect(css).toContain('@media (width >= 64rem)');
    expect(css).toContain('.meetings-filter-bar');
    expect(css).toContain('@media (width < 40rem)');
    expect(css).toContain('display: contents');
  });
});

describe('Meetings tablist ResizeObserver, scroll listener, and initial ?meetingsTab=actions scrollIntoView (#9326)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    client.current.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('scrolls the active ?meetingsTab=actions tab into view via requestAnimationFrame and updates fade attributes dynamically', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    const proto = FakeDomNode.prototype as unknown as { scrollIntoView?: (options?: ScrollIntoViewOptions) => void };
    const savedScrollIntoView = proto.scrollIntoView;
    const savedCreateElement = document.createElement.bind(document);

    const tabMetrics = { scrollWidth: 620, clientWidth: 358 };
    const scrollCalls: Array<{ testId: string | null; options: ScrollIntoViewOptions | undefined }> = [];
    const resizeCallbacks = new Set<() => void>();
    const observedTargets: FakeDomNode[] = [];
    const windowResizeListeners = new Set<() => void>();

    const origAdd = globalThis.addEventListener;
    globalThis.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'resize' && typeof fn === 'function') windowResizeListeners.add(fn as () => void);
      origAdd.call(globalThis, type, fn, options);
    }) as typeof globalThis.addEventListener;

    (globalThis as unknown as {
      ResizeObserver: new (cb: () => void) => { observe: (t: FakeDomNode) => void; unobserve: () => void; disconnect: () => void };
    }).ResizeObserver = class {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        resizeCallbacks.add(cb);
      }
      observe(target: FakeDomNode) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.cb);
      }
    };

    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: '/acme/meetings',
      search: '?meetingsTab=actions',
      hash: '',
    };

    let tabsListNode: FakeDomNode | null = null;
    (document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement = (tag: string) => {
      const node = savedCreateElement(tag) as unknown as FakeDomNode;
      let localScrollLeft = 0;
      Object.defineProperties(node, {
        scrollWidth: {
          configurable: true,
          get: () => (node.getAttribute('data-slot') === 'tabs-list' ? tabMetrics.scrollWidth : 100),
        },
        clientWidth: {
          configurable: true,
          get: () => (node.getAttribute('data-slot') === 'tabs-list' ? tabMetrics.clientWidth : 100),
        },
        scrollLeft: {
          configurable: true,
          get: () => localScrollLeft,
          set: (next: number) => {
            localScrollLeft = next;
          },
        },
      });
      return node;
    };

    proto.scrollIntoView = function (this: FakeDomNode, options?: ScrollIntoViewOptions) {
      scrollCalls.push({ testId: this.getAttribute('data-testid'), options });
      if (this.getAttribute('data-testid') === 'meetings-tab-actions') {
        const list = this.closest('[data-slot="tabs-list"]') ?? tabsListNode;
        if (list) list.scrollLeft = 262;
      }
    };

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      tabsListNode = container.querySelector('[data-slot="tabs-list"]');
      expect(tabsListNode !== null).toBe(true);
      expect(observedTargets.includes(tabsListNode!)).toBe(true);
      expect(observedTargets.length).toBeGreaterThanOrEqual(6);

      // Wait for requestAnimationFrame on initial mount to scroll the active tab into view.
      await act(async () => {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => setTimeout(resolve, 0));
        });
      });

      expect(scrollCalls).toContainEqual({
        testId: 'meetings-tab-actions',
        options: { block: 'nearest', inline: 'nearest' },
      });
      expect(tabsListNode?.getAttribute('data-fade-start')).toBe('true');
      expect(tabsListNode?.getAttribute('data-fade-end')).toBe('false');

      // Passive scroll back to start updates to right-only fade.
      await act(async () => {
        if (tabsListNode) {
          tabsListNode.scrollLeft = 0;
          tabsListNode.dispatchEvent({ type: 'scroll', bubbles: false });
        }
      });
      expect(tabsListNode?.getAttribute('data-fade-start')).toBe('false');
      expect(tabsListNode?.getAttribute('data-fade-end')).toBe('true');

      // Expanding container via ResizeObserver clears both edge fades.
      tabMetrics.clientWidth = 650;
      await act(async () => {
        for (const cb of resizeCallbacks) cb();
      });
      expect(tabsListNode?.getAttribute('data-fade-start')).toBe('false');
      expect(tabsListNode?.getAttribute('data-fade-end')).toBe('false');

      // Shrinking back and firing window resize fallback restores end fade.
      tabMetrics.clientWidth = 358;
      await act(async () => {
        for (const fn of windowResizeListeners) fn();
      });
      expect(tabsListNode?.getAttribute('data-fade-start')).toBe('false');
      expect(tabsListNode?.getAttribute('data-fade-end')).toBe('true');
    } finally {
      globalThis.addEventListener = origAdd;
      (document as unknown as { createElement: (tag: string) => unknown }).createElement = savedCreateElement;
      if (savedResizeObserver !== undefined) (globalThis as { ResizeObserver?: unknown }).ResizeObserver = savedResizeObserver;
      else delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
      if (savedScrollIntoView) proto.scrollIntoView = savedScrollIntoView;
      else delete proto.scrollIntoView;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('Meetings M4 CTA hierarchy, header actions, Ask Vy full width, and aligned forms/filters (#9326)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    client.current.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('keeps Record new meeting in header as the single primary purple CTA on empty Recorded meetings', async () => {
    client.current.setQueryData(['meetings', 'list', { limit: 200 }], []);
    client.current.setQueryData(['meetings', 'sample', 'status'], { dismissed: false });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const headerWrap = container.querySelector('.meetings-page-header');
    expect(headerWrap !== null).toBe(true);
    const headerActions = container.querySelector('[data-testid="meetings-settings-trigger"]')?.parentElement;
    expect(headerActions?.className).toContain('lg:shrink-0');
    expect(headerActions?.className).toContain('lg:flex-nowrap');
    expect(headerActions?.className).toContain('flex-wrap');

    const primaryButtons = container
      .querySelectorAll('[data-slot="button"], a')
      .filter((el) => el.className.includes('bg-primary'));
    expect(primaryButtons.length).toBe(1);
    expect(primaryButtons[0]?.textContent).toBe('Record new meeting');

    const sampleOpen = container.querySelector('[data-testid="sample-meeting-open"]');
    expect(sampleOpen?.className).toContain('border-border');
    expect(sampleOpen?.className).not.toContain('bg-primary');

    const emptyActionBtn = container.querySelector('[data-slot="empty-content"]')?.querySelector('button');
    expect(emptyActionBtn?.className).toContain('border-border');
    expect(emptyActionBtn?.className).not.toContain('bg-primary');
  });

  it('demotes Decisions Search and inline Ask Vy buttons so header CTA remains singular', () => {
    client.current.setQueryData(orpc.meetings.ask.status.queryOptions({ input: {} }).queryKey, ON_STATUS);
    client.current.setQueryData(orpc.ai.meter.queryOptions({ input: { module: 'meetings' } }).queryKey, OK_METER);
    const register: DecisionRegister = {
      rows: [],
      hasMore: false,
      series: [],
      deals: [],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    };
    client.current.setQueryData(
      [...orpc.meetings.decisions.list.queryOptions({ input: decisionInput(NO_FILTERS, 0) }).queryKey, { orgSlug: 'acme' }],
      register,
    );

    const html = renderSsr(<MeetingDecisions slug="acme" />, 'en');
    // Neither Ask Vy submit nor Search submit in Decisions uses bg-primary.
    expect(html).not.toContain('bg-primary text-primary-foreground');
    expect(html).toContain('data-testid="decision-ask-submit"');
    // Ask Vy textarea wrapper no longer has max-w-2xl cap.
    expect(html).not.toContain('max-w-2xl');
  });

  it('expands Ask Vy textarea in MeetingAsk to full card width without max-w-2xl', () => {
    client.current.setQueryData(orpc.meetings.ask.status.queryOptions({ input: {} }).queryKey, ON_STATUS);
    client.current.setQueryData(orpc.ai.meter.queryOptions({ input: { module: 'meetings' } }).queryKey, OK_METER);

    const html = renderSsr(<MeetingAsk slug="acme" />, 'en');
    expect(html).toContain('data-testid="meeting-ask-input"');
    expect(html).not.toContain('max-w-2xl');
  });

  it('aligns RetentionSettingsCard 3-column grid controls and full-width mobile search filter bar', () => {
    client.current.setQueryData(orpc.meetings.settings.get.queryOptions({ input: {} }).queryKey, {
      audioRetentionDays: 30,
      videoRetentionDays: 7,
      textRetentionDays: 365,
    });
    client.current.setQueryData(['org', 'get'], { role: 'owner', members: [] });

    const retentionHtml = renderSsr(<RetentionSettingsCard />, 'en');
    const alignedCells = retentionHtml.match(/flex min-w-0 flex-col justify-between gap-1\.5/g);
    expect(alignedCells).toHaveLength(3);
    const fullSelects = retentionHtml.match(/class="[^"]*\bw-full\b[^"]*"[^>]*data-slot="native-select-wrapper"|data-slot="native-select-wrapper"[^>]*class="[^"]*\bw-full\b[^"]*"/g);
    expect(fullSelects).toHaveLength(3);
    expect(retentionHtml).toContain('id="retention-audio"');
    expect(retentionHtml).toContain('id="retention-video"');
    expect(retentionHtml).toContain('id="retention-text"');

    client.current.setQueryData(orpc.meetings.list.queryOptions({ input: { limit: 200 } }).queryKey, []);
    const pageHtml = renderSsr(<MeetingsPage />, 'en');
    expect(pageHtml).toContain('meetings-filter-bar');
    expect(pageHtml).toContain('min-w-0 w-full basis-full sm:w-auto sm:flex-1 sm:basis-40 sm:max-w-sm');
  });

  it('keeps Open actions Assignee, Overdue only, and Group by together in one compact desktop filter row', async () => {
    const emptyOpen: OpenActionItemsResponse = {
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    };
    client.current.setQueryData(
      orpc.meetings.actionItems.openList.queryOptions({ input: openActionsInput(EMPTY_OPEN_ACTIONS_FILTERS, 0) }).queryKey,
      emptyOpen,
    );
    client.current.setQueryData(['org', 'get'], { role: 'member', members: [] });
    client.current.setQueryData(orpc.meetings.ask.status.queryOptions({ input: {} }).queryKey, ON_STATUS);
    client.current.setQueryData(orpc.ai.meter.queryOptions({ input: { module: 'meetings' } }).queryKey, OK_METER);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const form = container.querySelector('form[role="search"]');
    const filtersRow = form?.querySelector('[data-testid="open-actions-filters-row"]') ?? null;
    expect(filtersRow !== null).toBe(true);
    expect(filtersRow?.className).toContain('flex-wrap');
    expect(filtersRow?.className).toContain('items-end');

    // Assignee, Overdue only, and Group by all live together in the same filter row.
    expect(filtersRow?.querySelector('[data-testid="open-actions-owner-select"]') !== null).toBe(true);
    expect(filtersRow?.querySelector('[data-testid="open-actions-overdue-checkbox"]') !== null).toBe(true);
    expect(filtersRow?.querySelector('[data-testid="open-actions-view-controls"]') !== null).toBe(true);
    expect(filtersRow?.querySelector('[data-testid="open-actions-group-select"]') !== null).toBe(true);

    // Inline Search submit button uses outline styling instead of competing solid purple.
    const searchSubmit = form?.querySelector('button[type="submit"]');
    expect(searchSubmit?.className).toContain('border-border');
    expect(searchSubmit?.className).not.toContain('bg-primary');
  });
});
