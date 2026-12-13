// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for #8205:
// 1. App Spinner localizes in vi with zero English "Loading" name and never repeats role="status" on bare spinners.
// 2. Social list routes render skeletons (aria-busy + skeleton slots) while loading instead of bare spinners.
// 3. BookingsPage, EventTypesCard and WorkingHoursCard render LoadError with "Thử lại" and refetch on click.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MyCalendar } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type RouteHandler = () => Promise<unknown>;

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  handlers: {} as Record<string, RouteHandler>,
  calls: {} as Record<string, number>,
  search: {} as Record<string, unknown>,
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({ aiEnabled: false }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => [],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return () => {
            const route = path.join('.');
            return {
              queryKey: path,
              queryFn: async () => {
                state.calls[route] = (state.calls[route] ?? 0) + 1;
                const handler = state.handlers[route];
                if (handler) return handler();
                return new Promise(() => undefined);
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return () => ({
            queryKey: path,
            initialPageParam: undefined,
            getNextPageParam: () => undefined,
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve(undefined) });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    client: {},
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    takeOrgLeftNotice: () => null,
    isStepUpRequired: () => false,
    apiFetch: () => undefined,
    getCurrentOrg: () => 'acme',
    fetchFile: () => Promise.reject(new Error('not fetched')),
    fetchConversationImage: () => Promise.reject(new Error('not fetched')),
    fetchStreamTicket: () => Promise.reject(new Error('not fetched')),
    extractMeetingTranscriptDocx: () => Promise.reject(new Error('not extracted')),
    uploadFiles: () => Promise.resolve([]),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => state.search,
  useNavigate: () => () => Promise.resolve(),
  Link: ({ to, children, className }: { to: string; children: unknown; className?: string }) => (
    <a href={to} className={className}>
      {children as never}
    </a>
  ),
  Navigate: () => null,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { Spinner, retryFocus } = await import('../src/components/ui.tsx');
const { BookingsPage } = await import('../src/routes/bookings.tsx');
const { EventTypesCard } = await import('../src/routes/event-types.tsx');
const { WorkingHoursCard } = await import('../src/routes/working-hours.tsx');
const { SocialPage } = await import('../src/routes/social.tsx');
const { SocialIdeasPage } = await import('../src/routes/social-ideas.tsx');
const { SocialFeedsPage } = await import('../src/routes/social-feeds.tsx');
const { SocialLabelsPage } = await import('../src/routes/social-labels.tsx');

const MESSAGE = 'Không kết nối được máy chủ. Thử lại sau ít phút.';
const SAMPLE_ORG = {
  role: 'owner' as const,
  members: [{ userId: 'u-1', displayName: 'Minh', email: 'minh@example.com', role: 'owner' as const }],
  permissions: [],
};
const SAMPLE_ME = { userId: 'u-1', role: 'owner' as const, orgs: [{ slug: 'acme', role: 'owner' as const }] };
const SAMPLE_CALENDAR: MyCalendar = {
  hours: { timeZone: 'Asia/Ho_Chi_Minh', windows: [] },
  saved: false,
  events: [],
};

const renderVi = (node: ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={state.queryClient}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('Spinner i18n and live-region hygiene (#8205)', () => {
  it('announces Vietnamese loading name without English "Loading" or repeated role="status"', () => {
    const html = renderVi(
      <div>
        <Spinner />
        <Spinner />
        <Spinner />
      </div>,
    );
    expect(html).toContain(`aria-label="${catalog('vi').common.loading}"`);
    expect(html).not.toContain('Loading');
    expect(html).not.toContain('role="status"');
  });

  it('adds role="status" only when an explicit label prop is passed', () => {
    const html = renderVi(<Spinner label="Đang đồng bộ" />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Đang đồng bộ"');
  });

  it('hides decorative spinners from assistive tech when aria-hidden is set', () => {
    const html = renderVi(<Spinner aria-hidden />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('aria-label');
    expect(html).not.toContain('role="status"');
  });
});

describe('Social list loading states use skeletons (#8205)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.handlers = {};
    state.calls = {};
    state.search = {};
    setActiveLocale('vi');
  });

  it.each([
    ['SocialPage (initial)', <SocialPage key="social" />],
    ['SocialIdeasPage', <SocialIdeasPage key="ideas" />],
    ['SocialFeedsPage', <SocialFeedsPage key="feeds" />],
    ['SocialLabelsPage', <SocialLabelsPage key="labels" />],
  ])('%s renders skeleton loading state without a bare spinner', (_name, node) => {
    const html = renderVi(<I18nProvider>{node}</I18nProvider>);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain(`<span class="sr-only">${catalog('vi').common.loading}</span>`);
    expect(html).not.toContain('data-slot="spinner"');
  });

  it('SocialPage renders RowsSkeleton while the upcoming agenda loads after channels resolve', () => {
    state.search = { tab: 'upcoming' };
    state.queryClient.setQueryData(['channels', 'list'], [{ id: 'ch-1', provider: 'facebook', displayName: 'Ludy Page', status: 'active' }]);
    state.queryClient.setQueryData(['me', 'get'], SAMPLE_ME);
    state.queryClient.setQueryData(['org', 'get'], SAMPLE_ORG);
    state.queryClient.setQueryData(['social', 'labels', 'list'], []);
    state.queryClient.setQueryData(['social', 'channelAccess', 'mine'], { limited: false, connectionIds: [] });
    const html = renderVi(
      <I18nProvider>
        <SocialPage />
      </I18nProvider>,
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('data-slot="spinner"');
  });
});

describe('CRM read screens show LoadError with "Thử lại" and refetch on click (#8205)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.handlers = {};
    state.calls = {};
    state.search = {};
    retryFocus.pending = false;
    setActiveLocale('vi');
  });

  afterEach(async () => {
    retryFocus.pending = false;
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountVi(node: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  it('BookingsPage renders LoadError on failed bookings read and refetches when "Thử lại" is clicked', async () => {
    let fail = true;
    state.handlers = {
      'org.get': async () => SAMPLE_ORG,
      'me.get': async () => SAMPLE_ME,
      'crm.eventTypes.list': async () => [],
      'crm.reviewAsks.list': async () => ({ items: [], reviewLinks: [] }),
      'crm.bookings.list': async () => {
        if (fail) throw new Error(MESSAGE);
        return [];
      },
    };

    const container = await mountVi(<BookingsPage />);
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'bookings load-error');
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(MESSAGE);
    const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
    expect(retryBtn?.textContent).toBe(catalog('vi').common.retry);
    const beforeCalls = state.calls['crm.bookings.list'] ?? 0;

    fail = false;
    await act(async () => {
      if (retryBtn) clickNode(retryBtn);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') === null, 'bookings recovered');
    expect(state.calls['crm.bookings.list']).toBeGreaterThan(beforeCalls);
  });

  it('BookingsPage renders LoadError on failed org read and refetches org.get when "Thử lại" is clicked', async () => {
    let failOrg = true;
    state.handlers = {
      'org.get': async () => {
        if (failOrg) throw new Error(MESSAGE);
        return SAMPLE_ORG;
      },
      'me.get': async () => SAMPLE_ME,
      'crm.eventTypes.list': async () => [],
      'crm.reviewAsks.list': async () => ({ items: [], reviewLinks: [] }),
      'crm.bookings.list': async () => [],
    };

    const container = await mountVi(<BookingsPage />);
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'org load-error');
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(MESSAGE);
    const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
    expect(retryBtn?.textContent).toBe(catalog('vi').common.retry);
    const beforeOrgCalls = state.calls['org.get'] ?? 0;

    failOrg = false;
    await act(async () => {
      if (retryBtn) clickNode(retryBtn);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') === null, 'org recovered');
    expect(state.calls['org.get']).toBeGreaterThan(beforeOrgCalls);
  });

  it('EventTypesCard renders LoadError on failed eventTypes read and refetches when "Thử lại" is clicked', async () => {
    let fail = true;
    state.handlers = {
      'crm.eventTypes.list': async () => {
        if (fail) throw new Error(MESSAGE);
        return [];
      },
    };

    const container = await mountVi(
      <EventTypesCard slug="acme" members={SAMPLE_ORG.members} me="u-1" role="owner" />,
    );
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'event-types load-error');
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(MESSAGE);
    const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
    expect(retryBtn?.textContent).toBe(catalog('vi').common.retry);
    const beforeCalls = state.calls['crm.eventTypes.list'] ?? 0;

    fail = false;
    await act(async () => {
      if (retryBtn) clickNode(retryBtn);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') === null, 'event-types recovered');
    expect(state.calls['crm.eventTypes.list']).toBeGreaterThan(beforeCalls);
  });

  it('WorkingHoursCard renders LoadError on failed calendar read and refetches when "Thử lại" is clicked', async () => {
    let fail = true;
    state.handlers = {
      'calendar.get': async () => {
        if (fail) throw new Error(MESSAGE);
        return SAMPLE_CALENDAR;
      },
      'calendar.providers': async () => [],
      'calendar.caldavAvailable': async () => false,
      'calendar.connections': async () => [],
    };

    const container = await mountVi(<WorkingHoursCard canEdit />);
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'working-hours load-error');
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain(MESSAGE);
    const retryBtn = container.querySelector('[data-testid="load-error-retry"]');
    expect(retryBtn?.textContent).toBe(catalog('vi').common.retry);
    const beforeCalls = state.calls['calendar.get'] ?? 0;

    fail = false;
    await act(async () => {
      if (retryBtn) clickNode(retryBtn);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') === null, 'working-hours recovered');
    expect(state.calls['calendar.get']).toBeGreaterThan(beforeCalls);
  });
});
