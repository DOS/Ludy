// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingListItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  fetchedRoutes: [] as string[],
  resolveQueries: false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              client.fetchedRoutes.push(route);
              if (!client.resolveQueries) throw new Error('not fetched');
              if (route === 'org.get') return { role: 'member', members: [] };
              if (route === 'meetings.list') return [];
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return { enabled: false, totalMinutes: 0, items: [] };
              if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
              if (route === 'meetingPlatform.recordings') return [];
              if (route === 'calendar.providers') return [];
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)), uploadMeetingMedia: vi.fn(), extractMeetingTranscriptDocx: vi.fn() };
});
vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, createElement, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return createElement(PopoverCtx.Provider, { value: { open: isOpen, setOpen } }, children);
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: {
      render?: ReactElement;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (render && isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return createElement('button', { type: 'button', ...rest, onClick }, children);
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(PopoverCtx);
      if (!ctx.open) return null;
      return createElement('div', { 'data-slot': 'popover-content', ...rest }, children);
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { 'data-slot': 'popover-title', ...rest }, children),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }) }));
vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
  }),
}));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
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

const { MeetingsPage } = await import('../src/routes/meetings.tsx');
const { EMPTY_OPEN_ACTIONS_FILTERS, openActionsInput } = await import('../src/components/meeting-open-actions.tsx');

const summary = (over: Partial<MeetingListItem> = {}): MeetingListItem => ({
  id: '00000000-0000-4000-8000-000000000001',
  title: 'Họp giao ban tuần',
  language: 'vi',
  visibility: 'attendees',
  status: 'ready',
  recorderUserId: '11111111-1111-4111-8111-111111111111',
  startedAt: '2026-11-23T02:00:00.000Z',
  endedAt: '2026-11-23T02:45:00.000Z',
  lengthSeconds: 2700,
  keepVideo: false,
  liveNotes: false,
  summaryTemplate: 'general',
  place: null,
  audioRetentionDate: '2026-12-23',
  textRetentionDate: null,
  hasAudio: true,
  hasVideo: false,
  hasTranscript: true,
  platform: 'meet',
  readersCount: 3,
  createdAt: '2026-11-23T02:00:00.000Z',
  updatedAt: '2026-11-23T02:45:00.000Z',
  // The labels of the meeting, which the list answers with (#4966).
  labels: [],
  ...over,
});

function renderPage(locale: 'en' | 'vi' = 'en') {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <MeetingsPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingsPage (#4477)', () => {
  beforeEach(() => {
    client.current.clear();
  });

  it('shows the labels each row of the list carries, from the list itself and with no read of its own (#4966)', () => {
    client.current.setQueryData(['meetings', 'list', { limit: 200 }], [
      summary({ labels: ['Khách Hoa Sen', 'Họp tuần'] }),
      summary({ id: '00000000-0000-4000-8000-000000000002', title: 'Review khách hàng', labels: [] }),
    ]);
    const html = renderPage('vi');
    expect(html).toContain('Khách Hoa Sen');
    expect(html).toContain('Họp tuần');
    expect(html).toContain('Review khách hàng');
  });

  it('renders tabs with count badges, settings trigger, collapsed utility strip, toolbar, and DataTable rows', () => {
    client.current.setQueryData(['meetings', 'list', { limit: 200 }], [
      summary(),
      summary({
        id: '00000000-0000-4000-8000-000000000002',
        title: 'Review khách hàng',
        visibility: 'org',
        status: 'completed',
        lengthSeconds: 5400,
        hasAudio: true,
        hasVideo: true,
        hasTranscript: false,
        platform: 'zoom',
        readersCount: 1,
      }),
    ]);
    client.current.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: 60,
      items: [{ event: { id: 'a1', title: 'Họp sáng', startsAt: '2026-11-23T02:00:00Z', endsAt: '2026-11-23T03:00:00Z', timeZone: 'Asia/Ho_Chi_Minh', joinUrl: null, invitees: 2, meetingId: null }, brief: { previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null, empty: true } }],
    });
    client.current.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], {
      enabled: true,
      events: [
        { id: 'u1', title: 'Họp ngày mai', startsAt: '2026-11-24T02:00:00Z', endsAt: '2026-11-24T03:00:00Z', timeZone: 'Asia/Ho_Chi_Minh', joinUrl: null, invitees: 2, meetingId: null },
        { id: 'u2', title: 'Họp tuần sau', startsAt: '2026-11-28T02:00:00Z', endsAt: '2026-11-28T03:00:00Z', timeZone: 'Asia/Ho_Chi_Minh', joinUrl: null, invitees: 1, meetingId: null },
      ],
    });

    const html = renderPage('en');
    expect(html).toContain('data-testid="meetings-tabs"');
    expect(html).toContain('data-testid="meetings-tab-recorded"');
    expect(html).toContain('data-testid="meetings-tab-today"');
    expect(html).toContain('data-testid="meetings-tab-upcoming"');
    expect(html).toContain('data-testid="meetings-more-trigger"');
    expect(html).toContain('data-testid="meetings-settings-trigger"');
    expect(html).toContain('data-testid="meetings-tools-trigger"');
    expect(html).not.toContain('data-testid="meetings-utility-strip"');
    expect(html).not.toContain('data-testid="meetings-tool-ask"');
    expect(html).not.toContain('data-testid="meetings-hub-quick-actions"');
    expect(html).not.toContain('data-testid="meetings-hub-today"');
    expect(html).not.toContain('data-testid="meetings-smart-views-bar"');
    expect(html).not.toContain('data-testid="meetings-quick-triage"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-testid="meetings-toolbar"');
    expect(html).toContain('data-testid="meetings-filter-trigger"');
    expect(html).toContain('id="meeting-sort"');
    expect(html).toContain('role="status"');
    expect(html).toContain('data-testid="meetings-filtered-count"');

    // DataTable rows and badges
    expect(html.match(/data-testid="meeting-row"/g)).toHaveLength(2);
    expect(html).toContain('data-meeting-row-link');
    expect(html).toContain('Họp giao ban tuần');
    expect(html).toContain('Review khách hàng');
    expect(html).toContain(en.meetings.agenda.service.meet);
    expect(html).toContain(en.meetings.agenda.service.zoom);
    expect(html).toContain(en.meetings.badgeTranscript);
    expect(html).toContain('data-slot="badge" data-variant="success"');
    expect(html).not.toContain('data-slot="badge" data-variant="default"');
    expect(html).toContain('45 min');
    expect(html).toContain('1 h 30 min');
    expect(html).toContain('3 readers');
    expect(html).toContain('1 reader');
    expect(html).toContain('d:2026-12-23');
    const escapeHtmlAttr = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
    expect(html).toContain(`data-label="${escapeHtmlAttr(en.meetings.table.colMeeting)}"`);
    expect(html).toContain(`data-label="${escapeHtmlAttr(en.meetings.table.colWhen)}"`);
    expect(html).toContain(`data-label="${escapeHtmlAttr(en.meetings.table.colSummary)}"`);
    expect(html).toContain(`data-label="${escapeHtmlAttr(en.meetings.table.colRetention)}"`);
    // Settings drawer is closed on initial render, so settings cards are not mounted inline.
    expect(html).not.toContain('data-testid="meetings-settings-sheet"');
    expect(html).not.toContain('data-testid="meeting-digest"');

    // Vietnamese rendering
    const htmlVi = renderPage('vi');
    expect(htmlVi).toContain(viMessages.meetings.tabs.recorded);
    expect(htmlVi).toContain(viMessages.meetings.tabs.today);
    expect(htmlVi).toContain(viMessages.meetings.tabs.upcoming);
    expect(htmlVi).toContain(viMessages.meetings.badgeTranscript);
    expect(htmlVi).toContain('3 người đọc');
  });

  it('offers the week\'s meeting load (#4770) to an owner and an admin only', async () => {
    client.current.setQueryData(['meetings', 'list', { limit: 200 }], [summary()]);
    const harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    try {
      for (const [role, shown] of [['owner', true], ['admin', true], ['member', false], ['viewer', false]] as const) {
        client.current.setQueryData(['org', 'get'], { role, members: [] });
        await act(async () => {
          root.render(
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <MeetingsPage />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
        const toolsBtn = container.querySelector('[data-testid="meetings-tools-trigger"]');
        if (toolsBtn && toolsBtn.getAttribute('aria-expanded') !== 'true') {
          await act(async () => {
            toolsBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
          });
        }
        expect(Boolean(container.querySelector('[data-testid="meetings-tool-load"]'))).toBe(shown);
        expect(Boolean(container.querySelector('#meetings-tool-panel-load'))).toBe(shown);
      }
      client.current.removeQueries({ queryKey: ['org', 'get'] });
      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('[data-testid="meetings-tool-load"]')).toBeNull();
    } finally {
      await harness.teardownScopedDom();
    }
  });

  // #8815: the badge is the server's total of open actions, not a sum over the at most 200 meetings of the list; and no badge until the total is read.
  it('shows the server-wide total of open actions on the Actions tab, and no badge until it is read (#8815)', () => {
    client.current.setQueryData(['meetings', 'list', { limit: 200 }], [summary({ openActionCount: 1 }), summary({ id: '00000000-0000-4000-8000-000000000002', openActionCount: 1 })]);
    const tab = (html: string) => /data-testid="meetings-tab-actions"[^>]*>[\s\S]*?<\/button>/u.exec(html)?.[0] ?? '';
    // The list alone says 2 open actions, but the total is not read yet: no badge on the tab.
    expect(tab(renderPage('en'))).not.toMatch(/tabular-nums/u);
    // The server's total is 201 (the list holds 200 meetings): the badge says so, not 2.
    client.current.setQueryData(['meetings', 'actionItems', 'openList', openActionsInput(EMPTY_OPEN_ACTIONS_FILTERS, 0)], {
      rows: [],
      hasMore: false,
      totalOpen: 201,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    const withTotal = tab(renderPage('en'));
    expect(withTotal).toContain('201');
    expect(withTotal).not.toMatch(/>2</u);
  });

  it('renders empty state when there are no recorded meetings and error state when loading fails', () => {
    client.current.setQueryData(['meetings', 'list', { limit: 200 }], []);
    const emptyHtml = renderPage('en');
    expect(emptyHtml).toContain(en.meetings.empty);
    expect(emptyHtml).not.toContain('data-testid="meeting-row"');

    client.current.clear();
    client.current
      .getQueryCache()
      .build(client.current, { queryKey: ['meetings', 'list', { limit: 200 }] })
      .setState({ status: 'error', error: new Error('Cannot load meetings'), fetchStatus: 'idle', data: undefined });
    const errHtml = renderPage('en');
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('Cannot load meetings');
  });

  it('clears desktop VyFloatingDock on .meetings-page-root and keeps sample meeting title >= 44px on mobile', () => {
    client.current.clear();
    client.current.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    client.current.setQueryData(['meetings', 'list', { limit: 200 }], []);
    client.current.setQueryData(['meetings', 'sample', 'status'], { dismissed: false });
    const html = renderPage('vi');

    const rootTag = /<div\b[^>]*data-testid="meetings-workspace"[^>]*>/.exec(html)?.[0] ?? '';
    expect(rootTag).toContain('meetings-page-root');
    expect(rootTag).toContain('pb-6');
    expect(rootTag).toContain('md:pb-24');

    const sampleTitleLink = /<a\b[^>]*href="\/acme\/meetings\/sample"[^>]*>/.exec(html)?.[0] ?? '';
    expect(sampleTitleLink).toContain('inline-flex');
    expect(sampleTitleLink).toContain('items-center');
    expect(sampleTitleLink).toContain('max-md:min-h-11');
  });
});

describe('MeetingsPage lazy today.facts gate (#6546)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.resolveQueries = false;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('does not fetch meetings.today.facts on default recorded tab until Today tab is clicked', async () => {
    client.current.clear();
    client.fetchedRoutes.length = 0;
    client.resolveQueries = true;

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings', search: '' };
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
    for (let i = 0; i < 10; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }

    expect(client.fetchedRoutes).toContain('meetings.list');
    expect(client.fetchedRoutes).toContain('meetings.agenda.list');
    expect(client.fetchedRoutes).not.toContain('meetings.today.facts');

    const todayTab = container.querySelector('[data-testid="meetings-tab-today"]');
    expect(todayTab).not.toBeNull();
    await act(async () => {
      todayTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    for (let i = 0; i < 15 && !client.fetchedRoutes.includes('meetings.today.facts'); i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }

    expect(client.fetchedRoutes).toContain('meetings.today.facts');
  });
});
