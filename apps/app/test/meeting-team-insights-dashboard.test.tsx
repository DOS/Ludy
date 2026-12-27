// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Team Meeting Intelligence & Coaching Trends Dashboard and MeetingInsightsPage (#12574):
// verifies viewer 0-RPC block, member 4-RPC gating (0 calls to meetings.load.week -> no 403),
// owner/admin 5-RPC recurring series trim signals, URL-synced filtering with 0 extra RPCs,
// error data & QueryClient cache clearing, org switch isolation, AI-off plain-text executive digest copy,
// and Vy-only metadata synthesis (zero coworker chat buttons).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DecisionRegister,
  LoadWeek,
  MeetingListItem,
  OpenActionItemsResponse,
  TrackerWeek,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const U_LAN = '11111111-1111-4111-8111-111111111101';
const U_TUAN = '11111111-1111-4111-8111-111111111102';
const M1 = '01900000-0000-7000-8000-000000000401';
const M2 = '01900000-0000-7000-8000-000000000402';
const S1 = '01900000-0000-7000-8000-000000000501';
const ACT1 = '22222222-2222-4222-8222-222222222401';
const PARTY1 = '33333333-3333-4333-8333-333333333401';
const TERM1 = '44444444-4444-4444-8444-444444444401';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  params: { slug: 'acme' } as Record<string, unknown>,
  search: {} as Record<string, unknown>,
  navigateCalls: [] as Array<Record<string, unknown>>,
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  orgMembers: [
    { userId: '11111111-1111-4111-8111-111111111101', displayName: 'Chị Lan', email: 'lan@example.com' },
    { userId: '11111111-1111-4111-8111-111111111102', displayName: 'Anh Tuấn', email: 'tuan@example.com' },
  ],
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  meetingsData: [] as MeetingListItem[],
  actionsData: {
    rows: [],
    hasMore: false,
    totalOpen: 0,
    overdueCount: 0,
    partyOptions: [],
    dealOptions: [],
    projectOptions: [],
  } as OpenActionItemsResponse,
  decisionsData: {
    rows: [],
    hasMore: false,
    series: [],
    deals: [],
    projects: [],
    dealOptions: [],
    projectOptions: [],
  } as DecisionRegister,
  trackerData: {
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    tracked: 0,
    meetings: 0,
    cut: false,
    terms: [],
  } as TrackerWeek,
  loadData: {
    weeksBack: 0,
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    meetings: 0,
    personMinutes: 0,
    members: [],
    series: [],
    seriesCut: false,
    readCut: false,
  } as LoadWeek,
  errors: {
    meetings: null as Error | null,
    actions: null as Error | null,
    decisions: null as Error | null,
    tracker: null as Error | null,
    load: null as Error | null,
  },
  orgSlugOverride: null as string | null,
  vyPrompts: [] as Array<{ prompt?: string }>,
}));

vi.mock('../src/lib/home-vy.ts', () => ({
  dispatchOpenVyDrawer: (detail: { prompt?: string } = {}) => {
    state.vyPrompts.push(detail);
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : [...path];
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'org.get') {
                  return {
                    orgId: 'org-acme',
                    slug: state.orgSlugOverride ?? String(state.params.slug ?? 'acme'),
                    role: state.orgRole,
                    members: state.orgMembers,
                  };
                }
                state.rpcCalls.push({ route, input: opts?.input });
                if (route === 'meetings.list') {
                  if (state.errors.meetings) throw state.errors.meetings;
                  return state.meetingsData;
                }
                if (route === 'meetings.actionItems.openList') {
                  if (state.errors.actions) throw state.errors.actions;
                  return state.actionsData;
                }
                if (route === 'meetings.decisions.list') {
                  if (state.errors.decisions) throw state.errors.decisions;
                  return state.decisionsData;
                }
                if (route === 'meetings.tracker.week') {
                  if (state.errors.tracker) throw state.errors.tracker;
                  return state.trackerData;
                }
                if (route === 'meetings.load.week') {
                  if (state.errors.load) throw state.errors.load;
                  return state.loadData;
                }
                return {};
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.queryClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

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
    useParams: () => state.params,
    useSearch: () => state.search,
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
      return Promise.resolve();
    },
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
    } & Record<string, unknown>) => {
      const resolved = to
        .replace('$slug', params?.slug ?? '')
        .replace('$id', params?.id ?? '');
      const qs =
        search && Object.keys(search).length > 0
          ? `?${new URLSearchParams(
              Object.entries(search)
                .filter(([, v]) => v !== undefined && v !== null)
                .map(([k, v]) => [k, String(v)]),
            ).toString()}`
          : '';
      return createElement('a', { href: `${resolved}${qs}`, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTeamInsightsDashboard } = await import(
  '../src/components/meeting-team-insights-dashboard.tsx'
);
const { MeetingInsightsPage } = await import('../src/routes/meeting-insights.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected select node');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function seedSampleData(): void {
  const recentIso = new Date().toISOString();
  state.meetingsData = [
    {
      id: M1,
      title: 'Họp giao ban đầu tuần',
      language: 'vi',
      visibility: 'org',
      status: 'completed',
      recorderUserId: U_LAN,
      startedAt: recentIso,
      endedAt: recentIso,
      lengthSeconds: 2700,
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'briefing',
      place: null,
      audioRetentionDate: '2027-01-31',
      textRetentionDate: null,
      hasAudio: true,
      hasVideo: false,
      hasTranscript: true,
      platform: 'meet',
      readersCount: 4,
      createdAt: recentIso,
      updatedAt: recentIso,
      labels: [],
      links: [{ kind: 'project', id: PARTY1, name: 'Dự án Sao Mai' }],
      openActionCount: 2,
    },
    {
      id: M2,
      title: 'Họp chăm sóc khách hàng B2B',
      language: 'vi',
      visibility: 'attendees',
      status: 'ready',
      recorderUserId: U_TUAN,
      startedAt: recentIso,
      endedAt: recentIso,
      lengthSeconds: 1800,
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'customer',
      place: null,
      audioRetentionDate: '2027-01-31',
      textRetentionDate: null,
      hasAudio: true,
      hasVideo: false,
      hasTranscript: false,
      platform: 'zoom',
      readersCount: 2,
      createdAt: recentIso,
      updatedAt: recentIso,
      labels: [],
      links: [],
      openActionCount: 0,
    },
  ];
  state.actionsData = {
    rows: [
      {
        id: ACT1,
        meetingId: M1,
        meetingTitle: 'Họp giao ban đầu tuần',
        heldAt: recentIso,
        title: 'Chốt tiến độ thiết kế tuần này',
        who: 'Chị Lan',
        whoUserId: U_LAN,
        assigneeSeat: null,
        when: '2026-12-01',
        whenDate: '2026-12-01',
        overdue: true,
        assigned: false,
        taskStatus: null,
        flags: [],
        clean: false,
        links: [],
        isRecorder: true,
      },
    ],
    hasMore: false,
    totalOpen: 2,
    overdueCount: 1,
    partyOptions: [],
    dealOptions: [],
    projectOptions: [],
  };
  state.decisionsData = {
    rows: [
      {
        meetingId: M1,
        meetingTitle: 'Họp giao ban đầu tuần',
        heldAt: recentIso,
        heldOn: recentIso.slice(0, 10),
        seriesId: S1,
        position: 1,
        text: 'Thống nhất lịch họp sáng thứ Hai lúc 9h.',
      },
    ],
    hasMore: false,
    series: [],
    deals: [],
    projects: [],
    dealOptions: [],
    projectOptions: [],
  };
  state.trackerData = {
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    tracked: 2,
    meetings: 2,
    cut: false,
    terms: [
      {
        id: TERM1,
        term: 'báo giá',
        count: 3,
        meetings: [{ meetingId: M2, title: 'Họp chăm sóc khách hàng B2B', count: 3 }],
        moreMeetings: 0,
      },
    ],
  };
  state.loadData = {
    weeksBack: 0,
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    meetings: 2,
    personMinutes: 150,
    members: [{ userId: U_LAN, meetings: 1, minutes: 45 }],
    series: [
      {
        seriesId: S1,
        latestMeetingId: M1,
        title: 'Họp giao ban đầu tuần',
        meetings: 4,
        averageMinutes: 45,
        soloMeetings: 2,
        withMinutes: 1,
        openItems: [3, 3],
        signals: ['few_people', 'no_minutes', 'items_piling'],
      },
    ],
    seriesCut: false,
    readCut: false,
  };
}

describe('MeetingTeamInsightsDashboard and MeetingInsightsPage (#12574)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.queryClient.clear();
    state.rpcCalls.length = 0;
    state.navigateCalls.length = 0;
    state.vyPrompts.length = 0;
    state.params = { slug: 'acme' };
    state.search = {};
    state.orgRole = 'member';
    state.orgSlugOverride = null;
    state.errors = { meetings: null, actions: null, decisions: null, tracker: null, load: null };
    state.meetingsData = [];
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <StrictMode>
              <QueryClientProvider client={state.queryClient}>
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                  {nextNode}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
        });
      },
    };
  }

  it('blocks viewer role with 0 meeting RPCs in both MeetingInsightsPage and Dashboard', async () => {
    seedSampleData();
    state.orgRole = 'viewer';

    const pageView = mount(<MeetingInsightsPage />);
    await pageView.render();
    await flushMicrotasks();

    expect(state.rpcCalls).toHaveLength(0);
    expect(pageView.container.querySelector('[data-testid="insights-page-viewer-denied"]')).not.toBeNull();
    expect(pageView.container.textContent).toContain('Không có quyền xem thống kê cuộc họp đội ngũ');

    await domHarness.teardownScopedDom();

    const directView = mount(<MeetingTeamInsightsDashboard slug="acme" role="viewer" />);
    await directView.render();
    await flushMicrotasks();

    expect(state.rpcCalls).toHaveLength(0);
    expect(directView.container.querySelector('[data-testid="insights-viewer-denied"]')).not.toBeNull();
  });

  it('gates meetings.load.week away from member users (4 bounded RPCs, 0 load.week calls) and shows trim signals for owner/admin', async () => {
    seedSampleData();
    state.orgRole = 'member';

    const memberView = mount(<MeetingInsightsPage />);
    await memberView.render();
    await flushMicrotasks();

    const memberRoutes = state.rpcCalls.map((c) => c.route).sort();
    expect(memberRoutes).toEqual([
      'meetings.actionItems.openList',
      'meetings.decisions.list',
      'meetings.list',
      'meetings.tracker.week',
    ]);
    expect(memberRoutes).not.toContain('meetings.load.week');
    expect(memberView.container.querySelector('[data-testid="insights-trim-signals-card"]')).toBeNull();
    expect(memberView.container.querySelector('[data-testid="insights-tracker-card"]')).not.toBeNull();
    expect(memberView.container.querySelectorAll('[data-testid="insights-leaderboard-row"]')).toHaveLength(2);
    expect(memberView.container.textContent).toContain('Chị Lan');
    expect(memberView.container.textContent).toContain('Anh Tuấn');
    expect(memberView.container.textContent).toContain('báo giá');

    // Now test owner role: unmount memberView cleanly before mounting ownerView.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    state.rpcCalls.length = 0;
    state.orgRole = 'owner';

    const ownerView = mount(<MeetingInsightsPage />);
    await ownerView.render();
    await flushMicrotasks();

    const ownerRoutes = state.rpcCalls.map((c) => c.route).sort();
    expect(ownerRoutes).toEqual([
      'meetings.actionItems.openList',
      'meetings.decisions.list',
      'meetings.list',
      'meetings.load.week',
      'meetings.tracker.week',
    ]);
    const trimCard = ownerView.container.querySelector('[data-testid="insights-trim-signals-card"]');
    expect(trimCard).not.toBeNull();
    expect(trimCard?.textContent).toContain('Họp giao ban đầu tuần');
    expect(trimCard?.textContent).toContain('Ít người tham dự');
    expect(trimCard?.textContent).toContain('Thiếu biên bản công bố');
    expect(trimCard?.textContent).toContain('Việc mở tích tụ');

    // Demoting role from owner -> member evicts cached load.week data from DOM and QueryClient.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    const roleView = mount(
      <MeetingTeamInsightsDashboard slug="acme" role="owner" members={state.orgMembers} />,
    );
    await roleView.render();
    await flushMicrotasks();
    expect(roleView.container.querySelector('[data-testid="insights-trim-signals-card"]')).not.toBeNull();

    await roleView.render(
      <MeetingTeamInsightsDashboard slug="acme" role="member" members={state.orgMembers} />,
    );
    await flushMicrotasks();
    expect(roleView.container.querySelector('[data-testid="insights-trim-signals-card"]')).toBeNull();
    const loadCacheEntries = state.queryClient
      .getQueryCache()
      .getAll()
      .filter(
        (q) =>
          Array.isArray(q.queryKey) &&
          q.queryKey[0] === 'meetings' &&
          q.queryKey[1] === 'load' &&
          q.queryKey[2] === 'week',
      );
    expect(loadCacheEntries.length).toBeGreaterThan(0);
    for (const entry of loadCacheEntries) {
      expect(entry.state.data).toBeUndefined();
    }
  });

  it('filters client-side with 0 extra RPCs, syncs URL search, copies plain-text digest (AI off), and opens Vy drawer safely', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });

    seedSampleData();
    const onSearchChange = vi.fn();
    const view = mount(
      <MeetingTeamInsightsDashboard
        slug="acme"
        role="admin"
        members={state.orgMembers}
        onSearchChange={onSearchChange}
      />,
    );
    await view.render();
    await flushMicrotasks();

    expect(state.rpcCalls).toHaveLength(5);
    expect(view.container.querySelector('[data-testid="kpi-cadence"]')?.textContent).toContain('2');

    // Change platform filter to zoom -> filters down to 1 meeting without any extra RPC.
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="insights-filter-platform"]'), 'zoom');
    });
    expect(state.rpcCalls).toHaveLength(5);
    expect(onSearchChange).toHaveBeenCalledWith({ platform: 'zoom' });
    expect(view.container.querySelector('[data-testid="kpi-cadence"]')?.textContent).toContain('1');
    expect(view.container.querySelectorAll('[data-testid="insights-leaderboard-row"]')).toHaveLength(1);
    expect(view.container.textContent).toContain('Anh Tuấn');

    // Copy plain-text digest works deterministically with AI off.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="insights-copy-digest"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('BÁO CÁO ĐIỀU HÀNH CUỘC HỌP ĐỘI NGŨ');
    expect(copied).toContain('Zoom');
    expect(copied).not.toContain(U_TUAN);
    expect(copied).not.toContain(M2);
    expect(view.container.querySelector('[data-testid="insights-copy-status"]')?.textContent).toContain(
      'Đã sao chép báo cáo điều hành',
    );

    // Ask Vy dispatches metadata-only prompt via dispatchOpenVyDrawer (never coworker chat buttons).
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="insights-ask-vy"]'));
    });
    expect(state.vyPrompts).toHaveLength(1);
    expect(state.vyPrompts[0]?.prompt).toContain('Zoom');
    expect(state.vyPrompts[0]?.prompt).not.toContain(U_TUAN);
    expect(view.container.textContent).not.toContain('Hỏi Ly');
    expect(view.container.textContent).not.toContain('Hỏi Uy');
    expect(view.container.textContent).not.toContain('Hỏi Dy');
    expect(view.container.textContent).not.toContain('Hỏi My');
    expect(view.container.textContent).not.toContain('Hỏi Ty');
  });

  it('clears stale metrics from DOM and QueryClient cache on error and isolates org switches', async () => {
    seedSampleData();
    const view = mount(
      <MeetingTeamInsightsDashboard slug="org-a" role="member" members={state.orgMembers} />,
    );
    await view.render();
    await flushMicrotasks();

    expect(view.container.querySelectorAll('[data-testid="insights-leaderboard-row"]')).toHaveLength(2);

    // Fail all active queries -> stale data disappears from DOM and QueryClient cache.
    state.errors = {
      meetings: new Error('Forbidden'),
      actions: new Error('Forbidden'),
      decisions: new Error('Forbidden'),
      tracker: new Error('Forbidden'),
      load: null,
    };
    await act(async () => {
      await state.queryClient.invalidateQueries();
      await flushMicrotasks();
    });

    expect(view.container.querySelectorAll('[data-testid="insights-leaderboard-row"]')).toHaveLength(0);
    expect(view.container.querySelector('[data-testid="load-error"]')).not.toBeNull();
    for (const q of state.queryClient.getQueryCache().getAll()) {
      expect(q.state.data).toBeUndefined();
    }

    // Switch org slug -> mounts fresh state with 0 leaks from org-a.
    state.errors = { meetings: null, actions: null, decisions: null, tracker: null, load: null };
    state.meetingsData = [];
    await view.render(
      <MeetingTeamInsightsDashboard slug="org-b" role="member" members={state.orgMembers} />,
    );
    await flushMicrotasks();

    expect(view.container.textContent).toContain('Chưa có cuộc họp nào để thống kê');
    expect(view.container.textContent).not.toContain('Họp giao ban đầu tuần');
  });

  it('preserves and sanitizes deep-linked recorder option even when the recorder has 0 loaded meetings or unknown member', async () => {
    seedSampleData();
    const extraRecorder = '00000000-0000-4000-8000-000000000099';
    const membersWithExtra = [
      ...state.orgMembers,
      { userId: extraRecorder, displayName: 'Chị Hoa', email: 'hoa@example.com' },
    ];
    const view = mount(
      <MeetingTeamInsightsDashboard
        slug="acme"
        role="member"
        members={membersWithExtra}
        initialSearch={{ recorder: extraRecorder }}
      />,
    );
    await view.render();
    await flushMicrotasks();

    const select = view.container.querySelector('[data-testid="insights-filter-recorder"]');
    expect(select).not.toBeNull();
    expect(select?.textContent).toContain('Chị Hoa');

    // Unknown recorder UUID is never leaked raw into the <option> label.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    const unknownRecorder = '00000000-0000-4000-8000-000000000088';
    const unknownView = mount(
      <MeetingTeamInsightsDashboard
        slug="acme"
        role="member"
        members={state.orgMembers}
        initialSearch={{ recorder: unknownRecorder }}
      />,
    );
    await unknownView.render();
    await flushMicrotasks();

    const unknownSelect = unknownView.container.querySelector('[data-testid="insights-filter-recorder"]');
    expect(unknownSelect).not.toBeNull();
    expect(unknownSelect?.textContent).not.toContain(unknownRecorder);
  });

  it('fails closed in MeetingInsightsPage with 0 meeting RPCs when org.get slug does not match route slug', async () => {
    seedSampleData();
    state.orgRole = 'owner';
    state.params = { slug: 'org-next' };
    state.orgSlugOverride = 'org-prev';
    const view = mount(<MeetingInsightsPage />);
    await view.render();
    await flushMicrotasks();
    // Mismatched org-prev data must NOT mount the dashboard or fire any meeting RPCs.
    expect(view.container.querySelector('[data-testid="meeting-team-insights-dashboard"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
  });
});
