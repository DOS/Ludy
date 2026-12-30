// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Global Home Vy deterministic meeting routing, `app: 'meetings'` today item counting,
// and `/meetings?tool=ask` deep-link opening & focus reveal.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiMeter, AskStatus, TodayItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { buildHomeVyChips, countMatchingTodayForPrompt, matchHomeVyTargets } from '../src/lib/home-vy.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  askStatus: { enabled: true, reason: null, estimate: { inputTokens: 800, outputTokens: 200, cost: '0.003' } } as AskStatus,
  aiMeter: { aiOn: true, percent: 25, state: 'ok', scope: null, resetAt: '2026-12-31T00:00:00.000Z' } as AiMeter,
  delayAskStatus: false,
  resolveAskStatus: null as ((v: AskStatus) => void) | null,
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
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'org.get') return { role: 'member', members: [] };
              if (route === 'meetings.list') return [];
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return { enabled: false, totalMinutes: 0, items: [] };
              if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
              if (route === 'meetings.actionItems.openList') {
                return { rows: [], hasMore: false, totalOpen: 0, overdueCount: 0, partyOptions: [], dealOptions: [], projectOptions: [] };
              }
              if (route === 'meetings.ask.status') {
                if (client.delayAskStatus) {
                  return new Promise<AskStatus>((resolve) => {
                    client.resolveAskStatus = resolve;
                  });
                }
                return client.askStatus;
              }
              if (route === 'meetings.digest.facts') return { days: 7, meetings: [], cut: false, empty: true };
              if (route === 'ai.meter') return client.aiMeter;
              if (route === 'meetingPlatform.recordings') return [];
              if (route === 'meetingPlatform.connections') return [];
              if (route === 'calendar.providers') return [];
              return {};
            },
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
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      hash: _hash,
      search: _search,
      activeOptions: _active,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      hash?: string;
      search?: unknown;
      activeOptions?: unknown;
    } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingsPage, parseMeetingsTool } = await import('../src/routes/meetings.tsx');

const ALL_MODULES = ['kernel', 'finance', 'notes', 'projects', 'meetings', 'crm', 'social', 'sign'] as const;

describe('Global Home Vy meeting routing & today counting', () => {
  it('adds Meetings quick chip only for non-viewer roles when meetings module is enabled', () => {
    expect(
      buildHomeVyChips({
        modules: ['kernel', 'meetings'],
        role: 'owner',
        canApproveFinance: true,
      }),
    ).toEqual([
      { id: 'openTasks', to: '/$slug/tasks' },
      { id: 'meetings', to: '/$slug/meetings' },
    ]);

    expect(
      buildHomeVyChips({
        modules: ['kernel', 'notes', 'meetings', 'crm'],
        role: 'member',
        canApproveFinance: false,
      }).map((c) => c.id),
    ).toEqual(['planToday', 'openTasks', 'meetings']);

    // Viewers cannot read or record meetings, so Meetings chips are omitted.
    expect(
      buildHomeVyChips({
        modules: ['kernel', 'notes', 'meetings'],
        role: 'viewer',
        canApproveFinance: false,
      }).map((c) => c.id),
    ).toEqual(['sharedNotes', 'openTasks']);
  });

  it('routes Q&A/search meeting prompts to /$slug/meetings with tool=ask and general meeting prompts to /$slug/meetings', () => {
    const ownerCtx = { modules: ALL_MODULES, role: 'owner' as const, canApproveFinance: true };

    const askPrompts = [
      'Hỏi về cuộc họp tuần trước',
      'Tìm trong biên bản cuộc họp khách hàng',
      'Cuộc họp hôm qua đã chốt gì?',
      'Trong họp sáng nay nói gì về ngân sách?',
      'Tìm quyết định cuộc họp quý 4',
      'Search meeting transcript for pricing',
      'Ask about yesterday meeting minutes',
      'What did we agree in the meeting?',
      'Who owns the action item from the meeting?',
    ];

    for (const prompt of askPrompts) {
      const hits = matchHomeVyTargets(prompt, ownerCtx);
      expect(hits[0], `expected askMeetings first for "${prompt}"`).toEqual({
        id: 'askMeetings',
        to: '/$slug/meetings',
        search: { tool: 'ask' },
      });
      expect(hits.filter((c) => c.to === '/$slug/meetings')).toHaveLength(1);
    }

    const generalPrompts = [
      'cuộc họp hôm nay',
      'biên bản cuộc họp',
      'bản ghi',
      'ghi âm cuộc họp',
      'Họp giao ban đầu tuần',
      'cuộc họp cơ hội bán hàng',
      'quyết định cuộc họp',
      'action item',
      'meeting minutes',
      'meeting transcript',
      'upload meeting transcript',
      'upcoming meetings',
      'hop',
    ];

    for (const prompt of generalPrompts) {
      const hits = matchHomeVyTargets(prompt, ownerCtx);
      expect(hits[0], `expected meetings first for "${prompt}"`).toEqual({
        id: 'meetings',
        to: '/$slug/meetings',
      });
      expect(hits.filter((c) => c.to === '/$slug/meetings')).toHaveLength(1);
    }
  });

  it('never false-positives on hợp đồng / hộp thư / tổng hợp / bạn ghi chú and blocks viewers or disabled meetings module', () => {
    const ownerCtx = { modules: ALL_MODULES, role: 'owner' as const, canApproveFinance: true };

    for (const nonMeeting of [
      'duyệt hợp đồng dịch vụ',
      'Có hợp đồng nào chưa ký?',
      'co hop dong nao chua ky?',
      'hop dong chua ky',
      'Tóm tắt hợp đồng',
      'Nội dung hợp đồng',
      'Sau hợp đồng',
      'Hỏi hợp đồng',
      'kiểm tra hộp thư khách hàng',
      'Trong hộp thư có tin nhắn mới không?',
      'trong hop thu',
      'Tìm hộp thư',
      'hop thu',
      'tổng hợp hóa đơn tháng 11',
      'Báo cáo tổng hợp hôm nay',
      'Tổng hợp tuần này',
      'Tổng hợp dự án',
      'Tổng hợp nhanh',
      'Tổng hợp khách hàng',
      'tong hop cong no',
      'Bạn ghi chú lại giúp tôi',
    ]) {
      const ids = matchHomeVyTargets(nonMeeting, ownerCtx).map((c) => c.id);
      expect(ids, `unexpected meeting route for "${nonMeeting}"`).not.toContain('meetings');
      expect(ids, `unexpected askMeetings route for "${nonMeeting}"`).not.toContain('askMeetings');
    }

    // Viewer and disabled module guards
    expect(
      matchHomeVyTargets('Hỏi về biên bản cuộc họp', {
        modules: ALL_MODULES,
        role: 'viewer',
        canApproveFinance: false,
      }).map((c) => c.id),
    ).not.toContain('askMeetings');

    expect(
      matchHomeVyTargets('cuộc họp hôm nay', {
        modules: ['kernel', 'finance', 'notes'],
        role: 'owner',
        canApproveFinance: true,
      }).map((c) => c.id),
    ).not.toContain('meetings');
  });

  it('counts grounded app: meetings TodayItems accurately for meeting prompts', () => {
    const items: TodayItem[] = [
      {
        app: 'meetings',
        kind: 'proposal',
        id: 'drafts-waiting',
        count: 2,
        title: { key: 'meetings.draftsWaiting', params: { count: 2 } },
        href: '/meetings',
      },
      {
        app: 'meetings',
        kind: 'flag',
        id: 'unrecorded-events',
        count: 1,
        severity: 'info',
        title: { key: 'meetings.unrecordedEvents', params: { count: 1 } },
        href: '/meetings',
      },
      {
        app: 'meetings',
        kind: 'deadline',
        id: 'next-meeting',
        dueAt: '2026-12-16T09:00:00.000Z',
        title: { key: 'meetings.nextToday', params: { time: '16:00', count: 1 } },
        href: '/meetings',
      },
      {
        app: 'finance',
        kind: 'proposal',
        id: 'fin-1',
        count: 5,
        title: { key: 'finance.byVendor', params: { vendor: 'NCC' } },
        href: '/inbox',
      },
      {
        app: 'projects',
        kind: 'deadline',
        id: 'proj-1',
        count: 3,
        title: { key: 'projects.due' },
        href: '/tasks',
      },
    ];

    const memberCtx = { modules: ALL_MODULES, role: 'member' as const, canApproveFinance: false };
    expect(countMatchingTodayForPrompt('Tôi có cuộc họp nào hôm nay?', items, memberCtx)).toBe(4);
    expect(countMatchingTodayForPrompt('biên bản cuộc họp', items, memberCtx)).toBe(4);
    expect(countMatchingTodayForPrompt('Hỏi về cuộc họp tuần này', items, memberCtx)).toBe(4);
    expect(countMatchingTodayForPrompt('kế hoạch cuộc họp và công việc', items, memberCtx)).toBe(7);

    // When meetings module is disabled or viewer role is active, meeting prompts fall back cleanly without matching meetings.
    expect(
      countMatchingTodayForPrompt('biên bản cuộc họp', items, {
        modules: ['kernel', 'finance', 'projects'],
        role: 'owner',
        canApproveFinance: true,
      }),
    ).toBe(12);
  });

  it('keeps strict VI/EN i18n parity and copy hygiene for overview.vy.chips meetings keys', () => {
    for (const key of ['meetings', 'askMeetings'] as const) {
      const viText = viMessages.overview.vy.chips[key];
      const enText = en.overview.vy.chips[key];
      expect(typeof viText).toBe('string');
      expect(typeof enText).toBe('string');
      expect(viText.length).toBeGreaterThan(0);
      expect(enText.length).toBeGreaterThan(0);
      expect(viText.length).toBeLessThanOrEqual(140);
      expect(enText.length).toBeLessThanOrEqual(140);
      expect(viText).not.toMatch(/[\u2013\u2014]/);
      expect(enText).not.toMatch(/[\u2013\u2014]/);
      expect(viText).not.toMatch(/\b(Vy|Ly|Dy|Uy|Hy)\b/);
      expect(enText).not.toMatch(/\b(Vy|Ly|Dy|Uy|Hy)\b/);
    }
  });
});

describe('MeetingsPage ?tool=ask deep-link support', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    client.current.clear();
    client.askStatus = { enabled: true, reason: null, estimate: { inputTokens: 800, outputTokens: 200, cost: '0.003' } };
    client.aiMeter = { aiOn: true, percent: 25, state: 'ok', scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
    client.delayAskStatus = false;
    client.resolveAskStatus = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('parses ?tool=digest and ?tool=ask cleanly and ignores unknown values', () => {
    expect(parseMeetingsTool('')).toBeNull();
    expect(parseMeetingsTool('?meetingsTab=today')).toBeNull();
    expect(parseMeetingsTool('?tool=digest')).toBe('digest');
    expect(parseMeetingsTool('?tool=ask')).toBe('ask');
    expect(parseMeetingsTool('?meetingsTab=upcoming&tool=ask')).toBe('ask');
    expect(parseMeetingsTool('?tool=unknown')).toBeNull();
  });

  it('opens MeetingAsk on ?tool=ask arrival, forces recorded tab visible, scrolls into view, and focuses #meeting-ask-input', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const proto = FakeDomNode.prototype as unknown as { scrollIntoView?: (options?: ScrollIntoViewOptions) => void };
    const savedScrollIntoView = proto.scrollIntoView;
    const scrollCalls: Array<{ id: string; options: ScrollIntoViewOptions | undefined }> = [];

    proto.scrollIntoView = function (this: FakeDomNode, options?: ScrollIntoViewOptions) {
      scrollCalls.push({ id: this.id, options });
    };
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: '/acme/meetings',
      search: '?tool=ask&meetingsTab=today',
      hash: '',
    };
    client.delayAskStatus = true;

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }

      const recordedTab = container.querySelector('[data-testid="meetings-tab-recorded"]');
      const askTrigger = container.querySelector('[data-testid="meetings-tool-ask"]');
      const askPanel = container.querySelector('#meetings-tool-panel-ask');
      const digestPanel = container.querySelector('#meetings-tool-panel-digest');

      expect(recordedTab?.getAttribute('aria-selected')).toBe('true');
      expect(askTrigger).toBeNull();
      expect(askPanel?.hasAttribute('hidden')).toBe(false);
      expect(digestPanel?.hasAttribute('hidden')).toBe(true);
      expect(scrollCalls).toContainEqual({ id: 'meetings-tool-panel-ask', options: { block: 'nearest' } });

      // Resolve meetings.ask.status and verify #meeting-ask-input mounts and receives focus cleanly.
      await act(async () => {
        client.resolveAskStatus?.(client.askStatus);
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }

      const askBox = container.querySelector('[data-testid="meeting-ask"]');
      const askInput = container.querySelector('[data-testid="meeting-ask-input"]');
      expect(askBox !== null).toBe(true);
      expect(askInput !== null).toBe(true);
      expect((document as unknown as { activeElement: unknown }).activeElement).toBe(askInput);
    } finally {
      if (savedScrollIntoView) proto.scrollIntoView = savedScrollIntoView;
      else delete proto.scrollIntoView;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('supports ?tool=ask with AI off (plain transcript search fallback) without breaking ?tool=digest or ?meetingsTab=', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const popListeners = new Set<() => void>();
    const origAdd = globalThis.addEventListener;
    globalThis.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'popstate' && typeof fn === 'function') popListeners.add(fn as () => void);
      origAdd.call(globalThis, type, fn, options);
    }) as typeof globalThis.addEventListener;

    client.aiMeter = { aiOn: false, percent: null, state: 'none', scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
    client.askStatus = { enabled: false, reason: 'off', estimate: null };
    const loc = { pathname: '/acme/meetings', search: '?meetingsTab=today', hash: '' };
    (globalThis as unknown as { location: typeof loc }).location = loc;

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
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }

      // ?meetingsTab=today activates Today tab and keeps inactive Recorded panel unmounted without opening Ask.
      expect(container.querySelector('[data-testid="meetings-tab-today"]')?.getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('[data-testid="meetings-tool-ask"]')).toBeNull();
      expect(container.querySelector('[data-testid="meeting-ask"]')).toBeNull();

      // Popstate navigation to ?tool=ask switches to recorded tab and opens MeetingAsk even with AI off.
      loc.search = '?tool=ask';
      await act(async () => {
        for (const fn of popListeners) fn();
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }

      expect(container.querySelector('[data-testid="meetings-tab-recorded"]')?.getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('[data-testid="meetings-tool-ask"]')).toBeNull();
      expect(container.querySelector('#meetings-tool-panel-ask')?.hasAttribute('hidden')).toBe(false);
      const askInput = container.querySelector('[data-testid="meeting-ask-input"]');
      expect(askInput !== null).toBe(true);
      expect((document as unknown as { activeElement: unknown }).activeElement).toBe(askInput);
      expect(container.querySelector('[data-testid="meeting-ask-blocked"]')).not.toBeNull();

      // Popstate navigation to ?tool=digest keeps digest behavior intact and settles MeetingDigest cleanly.
      loc.search = '?tool=digest';
      await act(async () => {
        for (const fn of popListeners) fn();
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }
      expect(container.querySelector('#meetings-tool-panel-digest')?.hasAttribute('hidden')).toBe(false);
      expect(container.querySelector('#meetings-tool-panel-ask')?.hasAttribute('hidden')).toBe(true);
      expect(container.querySelector('[data-testid="meeting-digest"]')).not.toBeNull();
    } finally {
      globalThis.addEventListener = origAdd;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('does not steal focus if user already moved focus to another Meetings control while ask.status loads, and moves focus from route-focus h1', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: '/acme/meetings',
      search: '?tool=ask',
      hash: '',
    };
    client.delayAskStatus = true;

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

      const searchInput = container.querySelector('#meeting-search');
      expect(searchInput !== null).toBe(true);
      searchInput?.focus();
      expect((document as unknown as { activeElement: unknown }).activeElement).toBe(searchInput);

      await act(async () => {
        client.resolveAskStatus?.(client.askStatus);
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }

      // Focus stays on #meeting-search instead of being stolen by #meeting-ask-input.
      expect((document as unknown as { activeElement: unknown }).activeElement).toBe(searchInput);
    } finally {
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('moves focus from route-focus h1 to #meeting-ask-input on ?tool=ask once ask.status resolves', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: '/acme/meetings',
      search: '?tool=ask',
      hash: '',
    };
    client.delayAskStatus = true;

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

      const heading = container.querySelector('h1');
      expect(heading !== null).toBe(true);
      heading?.focus();
      expect((document as unknown as { activeElement: unknown }).activeElement).toBe(heading);

      await act(async () => {
        client.resolveAskStatus?.(client.askStatus);
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }

      const askInput = container.querySelector('[data-testid="meeting-ask-input"]');
      expect((document as unknown as { activeElement: unknown }).activeElement).toBe(askInput);
    } finally {
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('clears ?tool=ask from URL when user switches to another tab so reload preserves chosen tab', async () => {
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = { pathname: '/acme/meetings', search: '?tool=ask', hash: '' };
    const replaceCalls: string[] = [];

    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, url: string) => void } }).history = {
      state: null,
      replaceState: (_s, _t, url) => {
        replaceCalls.push(url);
        const qIdx = url.indexOf('?');
        loc.search = qIdx >= 0 ? url.slice(qIdx) : '';
      },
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

      const todayTab = container.querySelector('[data-testid="meetings-tab-today"]');
      await act(async () => {
        todayTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(todayTab?.getAttribute('aria-selected')).toBe('true');
      expect(loc.search).toBe('?meetingsTab=today');
      expect(replaceCalls.at(-1)).toBe('/acme/meetings?meetingsTab=today');
      expect(parseMeetingsTool(loc.search)).toBeNull();
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('SSR safety for MeetingsPage without window', () => {
  beforeEach(() => {
    client.current.clear();
  });

  it('renders cleanly when window is unavailable', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingsPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="meetings-tools-trigger"');
    expect(html).not.toContain('data-testid="meetings-tool-ask"');
    expect(html).not.toContain('data-testid="meeting-ask"');
  });
});
