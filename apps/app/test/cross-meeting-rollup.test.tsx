// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for <CrossMeetingRollup /> and its integration inside <LinkedMeetings /> and <ProjectMeetingsCard /> (#12686).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  type DecisionRegister,
  type MeetingContextHistory,
  type MeetingOfTarget,
  type MeetingResults,
  type OpenActionItemRow,
  type OpenActionItemsResponse,
  type ProjectMeeting,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_1 = '01900000-0000-7000-8000-000000012601';
const PARTY_2 = '01900000-0000-7000-8000-000000012602';
const DEAL_1 = '01900000-0000-7000-8000-000000012611';
const DEAL_2 = '01900000-0000-7000-8000-000000012612';
const PROJECT_1 = '01900000-0000-7000-8000-000000012621';
const MEETING_NEW = '01900000-0000-7000-8000-000000012631';
const MEETING_OLD = '01900000-0000-7000-8000-000000012632';
const MEETING_OTHER_SCOPE = '01900000-0000-7000-8000-000000012633';
const USER_1 = '01900000-0000-7000-8000-000000012690';
const RES_PUB = '01900000-0000-7000-8000-000000012641';
const RES_DRAFT = '01900000-0000-7000-8000-000000012642';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'meetings', 'projects'] as string[],
  params: { slug: 'acme' } as Record<string, unknown>,
  orgRole: 'member' as string,
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  openListImpl: null as null | ((input: unknown) => Promise<OpenActionItemsResponse>),
  decisionsListImpl: null as null | ((input: unknown) => Promise<DecisionRegister>),
  contextHistoryImpl: null as null | ((input: unknown) => Promise<MeetingContextHistory>),
  resultsGetImpl: null as null | ((input: unknown) => Promise<MeetingResults>),
  byTargetRows: [] as MeetingOfTarget[],
  projectCardRows: [] as ProjectMeeting[],
}));

function operationKey(path: readonly string[], input?: unknown, type?: 'query'): unknown[] {
  return [
    [...path],
    {
      ...(input !== undefined ? { input } : {}),
      ...(type !== undefined ? { type } : {}),
    },
  ];
}

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => operationKey(path, opts?.input);
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: unknown }) => operationKey(path, opts?.input, 'query');
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const input = opts?.input;
            return {
              queryKey: operationKey(path, input, 'query'),
              queryFn: async () => {
                state.rpcCalls.push({ route, input });
                if (route === 'org.get') {
                  return { orgId: 'org-acme', slug: String(state.params.slug ?? 'acme'), role: state.orgRole };
                }
                if (route === 'meetings.links.byTarget') {
                  return state.byTargetRows;
                }
                if (route === 'meetings.links.projectCard') {
                  return state.projectCardRows;
                }
                if (route === 'meetings.actionItems.openList') {
                  if (state.openListImpl) return state.openListImpl(input);
                  return {
                    rows: [],
                    hasMore: false,
                    totalOpen: 0,
                    overdueCount: 0,
                    partyOptions: [],
                    dealOptions: [],
                    projectOptions: [],
                  } satisfies OpenActionItemsResponse;
                }
                if (route === 'meetings.decisions.list') {
                  if (state.decisionsListImpl) return state.decisionsListImpl(input);
                  return {
                    rows: [],
                    hasMore: false,
                    series: [],
                    deals: [],
                    projects: [],
                    dealOptions: [],
                    projectOptions: [],
                  } satisfies DecisionRegister;
                }
                if (route === 'meetings.series.contextHistory') {
                  if (state.contextHistoryImpl) return state.contextHistoryImpl(input);
                  return {
                    meetingId: MEETING_NEW,
                    scopes: [],
                    meetings: [],
                    hasMore: false,
                    totalDecisions: 0,
                    totalOpenItems: 0,
                  } satisfies MeetingContextHistory;
                }
                if (route === 'meetings.results.get') {
                  if (state.resultsGetImpl) return state.resultsGetImpl(input);
                  return {
                    meetingId: MEETING_NEW,
                    isRecorder: false,
                    draft: null,
                    published: null,
                    items: [],
                    transcriptDraft: 0,
                    transcriptUnread: 0,
                    transcriptUnreadKey: '',
                  } satisfies MeetingResults;
                }
                return [];
              },
            };
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {},
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => state.params,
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
      search?: Record<string, string>;
    } & Record<string, unknown>) => {
      const resolved = to
        .replace('$slug', params?.slug ?? '')
        .replace('$id', params?.id ?? '');
      const qs = search && Object.keys(search).length > 0 ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${resolved}${qs}`, ...rest }, children);
    },
  };
});

vi.mock('../src/components/meeting-ask-customer.tsx', async () => {
  const { createElement } = await import('react');
  return {
    MeetingAskCustomer: () => createElement('div', { 'data-testid': 'ask-customer-stub' }),
  };
});

vi.mock('../src/components/meeting-project-status.tsx', async () => {
  const { createElement } = await import('react');
  return {
    MeetingProjectStatus: () => createElement('div', { 'data-testid': 'project-status-stub' }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CrossMeetingRollup } = await import('../src/components/cross-meeting-rollup.tsx');
const { LinkedMeetings } = await import('../src/components/linked-meetings.tsx');
const { ProjectMeetingsCard } = await import('../src/components/project-meetings-card.tsx');

const domHarness = createScopedDomHarness();

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <StrictMode>
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<{ container: FakeDomNode; root: Root }> {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(wrap(node, locale));
    await flush();
  });
  return { container, root };
}

async function click(node: FakeDomNode | null | undefined): Promise<void> {
  if (!node) throw new Error('Expected DOM node to click');
  await act(async () => {
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await flush(3);
  });
}

function makeActionRow(over: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: '01900000-0000-7000-8000-000000012651',
    meetingId: MEETING_NEW,
    meetingTitle: 'Họp báo giá Q4',
    heldAt: '2026-12-20T03:00:00.000Z',
    title: 'Gửi bản dự toán chi tiết',
    who: 'Anh Tuấn',
    whoUserId: USER_1,
    assigneeSeat: 'Kinh doanh',
    when: '2026-12-22',
    whenDate: '2026-12-22',
    overdue: true,
    assigned: true,
    taskStatus: 'in_progress',
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...over,
  };
}

describe('<CrossMeetingRollup /> mounted DOM & integration (#12686)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['kernel', 'crm', 'meetings', 'projects'];
    state.params = { slug: 'acme' };
    state.orgRole = 'member';
    state.rpcCalls = [];
    state.openListImpl = null;
    state.decisionsListImpl = null;
    state.contextHistoryImpl = null;
    state.resultsGetImpl = null;
    state.byTargetRows = [];
    state.projectCardRows = [];
    setCurrentOrg('acme');
    setOrgModules(state.modules);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
    setOrgModules(null);
  });

  it('renders Deal rollup KPIs, overdue risk banner, accessible tabs with keyboard nav, source links, and prefilled follow-up CTA', async () => {
    state.openListImpl = async () => ({
      rows: [
        makeActionRow({
          id: 'act-1',
          title: 'Chốt điều khoản thanh toán',
          overdue: true,
          taskStatus: 'in_progress',
        }),
        makeActionRow({
          id: 'act-2',
          title: 'Gửi tài liệu kỹ thuật',
          overdue: false,
          assigned: false,
          taskStatus: null,
          whenDate: '2026-12-28',
        }),
      ],
      hasMore: false,
      totalOpen: 2,
      overdueCount: 1,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.decisionsListImpl = async () => ({
      rows: [
        {
          meetingId: MEETING_NEW,
          meetingTitle: 'Họp báo giá Q4',
          heldAt: '2026-12-20T03:00:00.000Z',
          heldOn: '2026-12-20',
          seriesId: null,
          position: 1,
          text: 'Thống nhất gói triển khai chuẩn 80 triệu',
        },
      ],
      hasMore: false,
      series: [],
      deals: [DEAL_1],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    });

    const { container } = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgId="org-acme"
        orgRole="member"
        kind="deal"
        targetId={DEAL_1}
        partyId={PARTY_1}
        meetings={[
          { meetingId: MEETING_NEW, title: 'Họp báo giá Q4', startedAt: '2026-12-20T03:00:00.000Z', decisions: 1, openItems: 2 },
          { meetingId: MEETING_OLD, title: 'Họp khảo sát nhu cầu', startedAt: '2026-12-05T03:00:00.000Z', decisions: 0, openItems: 0 },
        ]}
        now={new Date('2026-12-25T03:00:00.000Z')}
      />,
    );

    // Verified existing oRPC queries only (zero contextHistory / results.get on deal).
    expect(state.rpcCalls.map((c) => c.route).sort()).toEqual([
      'meetings.actionItems.openList',
      'meetings.decisions.list',
    ]);
    expect(state.rpcCalls.find((c) => c.route === 'meetings.actionItems.openList')?.input).toEqual({
      dealId: DEAL_1,
      limit: 30,
    });
    expect(state.rpcCalls.find((c) => c.route === 'meetings.decisions.list')?.input).toEqual({
      dealId: DEAL_1,
      limit: 15,
    });

    // KPI badges and stalled risk banner.
    expect(container.querySelector('[data-testid="cross-meeting-kpi-meetings"]')?.textContent).toBe('2 cuộc họp');
    expect(container.querySelector('[data-testid="cross-meeting-kpi-decisions"]')?.textContent).toBe('1 quyết định');
    expect(container.querySelector('[data-testid="cross-meeting-kpi-open"]')?.textContent).toBe('2 cam kết mở');
    expect(container.querySelector('[data-testid="cross-meeting-kpi-overdue"]')?.textContent).toBe('1 quá hạn');
    expect(container.querySelector('[data-testid="cross-meeting-stalled-risk"]')?.getAttribute('data-stalled-reason')).toBe('overdue');

    // Follow-up CTA prefill + 44px phone target.
    const cta = container.querySelector('[data-testid="cross-meeting-record-followup"]');
    expect(cta?.textContent).toBe('Ghi cuộc họp tiếp theo');
    expect(cta?.getAttribute('href')).toBe(`/acme/meetings/record?dealId=${DEAL_1}&partyId=${PARTY_1}`);
    expect(cta?.className).toContain('max-md:min-h-11');

    // Default tab is 'all' showing both actions and decisions.
    const tablist = container.querySelector('[role="tablist"]');
    const panel = container.querySelector('[role="tabpanel"]');
    expect(tablist).not.toBeNull();
    expect(panel).not.toBeNull();
    const tabAll = container.querySelector('[data-testid="cross-meeting-tab-all"]');
    const tabActions = container.querySelector('[data-testid="cross-meeting-tab-actions"]');
    const tabDecisions = container.querySelector('[data-testid="cross-meeting-tab-decisions"]');
    expect(tabAll?.getAttribute('aria-selected')).toBe('true');
    expect(tabAll?.className).toContain('max-md:min-h-11');
    expect(panel?.getAttribute('aria-labelledby')).toBe(tabAll?.getAttribute('id'));
    expect(
      container.querySelectorAll('[data-testid="cross-meeting-item-action"], [data-testid="cross-meeting-item-decision"]'),
    ).toHaveLength(3);

    // Click 'Cam kết mở' tab -> only 2 action items with owner/overdue/task badges and source links.
    await click(tabActions);
    expect(tabActions?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelectorAll('[data-testid="cross-meeting-item-action"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="cross-meeting-item-decision"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="cross-meeting-item-overdue"]')?.textContent).toBe('Quá hạn');
    expect(container.querySelector('[data-testid="cross-meeting-item-task-status"]')?.textContent).toBe('Đang làm');
    expect(container.querySelector('[data-testid="cross-meeting-item-unassigned"]')?.textContent).toBe('Chưa giao');

    const sourceLink = container.querySelector('[data-testid="cross-meeting-source-link"]');
    expect(sourceLink?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_NEW}`);
    expect(sourceLink?.className).toContain('max-md:min-h-11');

    // Keyboard navigation ArrowRight moves from 'actions' -> 'decisions'.
    await act(async () => {
      tabActions?.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
      await flush(2);
    });
    expect(tabDecisions?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelectorAll('[data-testid="cross-meeting-item-decision"]')).toHaveLength(1);
    expect(container.textContent).toContain('Thống nhất gói triển khai chuẩn 80 triệu');

    // Zero coworker chat buttons ("Hỏi Ly/Uy/Dy/My/Ty").
    expect(container.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
  });

  it('uses contextHistory (filtered strictly by party matchedScopes) + results.published ONLY for party target (never leaks draft)', async () => {
    state.openListImpl = async () => ({
      rows: [makeActionRow({ id: 'party-act-1', overdue: false, title: 'Gửi bảng giá năm 2027' })],
      hasMore: false,
      totalOpen: 1,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.contextHistoryImpl = async () => ({
      meetingId: MEETING_NEW,
      scopes: [{ kind: 'party', targetId: PARTY_1, label: 'Minh Anh' }],
      meetings: [
        {
          meetingId: MEETING_OTHER_SCOPE,
          title: 'Họp dự án ngoài phạm vi',
          startedAt: '2026-12-19T03:00:00.000Z',
          matchedScopes: [{ kind: 'project', targetId: PROJECT_1, label: 'Dự án A' }],
          decisions: ['Quyết định dự án khác phải bị loại'],
          openItems: [],
        },
        {
          meetingId: '01900000-0000-7000-8000-000000012699',
          title: 'Họp party khác',
          startedAt: '2026-12-18T03:00:00.000Z',
          matchedScopes: [{ kind: 'party', targetId: PARTY_2, label: 'Party 2' }],
          decisions: ['Quyết định party 2 phải bị loại'],
          openItems: [],
        },
        {
          meetingId: MEETING_OLD,
          title: 'Họp ký NDA',
          startedAt: '2026-12-01T03:00:00.000Z',
          matchedScopes: [{ kind: 'party', targetId: PARTY_1, label: 'Minh Anh' }],
          decisions: ['Hai bên đã ký NDA bản chuẩn'],
          openItems: [],
        },
      ],
      hasMore: false,
      totalDecisions: 3,
      totalOpenItems: 0,
    });
    state.resultsGetImpl = async () => ({
      meetingId: MEETING_NEW,
      isRecorder: true,
      draft: {
        id: RES_DRAFT,
        feature: 'manual',
        stage: 'draft',
        summary: 'Bản nháp riêng tư',
        decisions: ['NHÁP CHƯA CÔNG BỐ: giảm sâu 50%'],
        tainted: false,
      },
      published: {
        id: RES_PUB,
        feature: 'manual',
        stage: 'published',
        summary: 'Đã công bố',
        decisions: ['Chốt lịch chạy thử tuần sau'],
        tainted: false,
      },
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    });

    const { container } = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgId="org-acme"
        orgRole="owner"
        kind="party"
        targetId={PARTY_1}
        meetings={[
          { meetingId: MEETING_OLD, title: 'Họp ký NDA', startedAt: '2026-12-01T03:00:00.000Z', decisions: 1, openItems: 0 },
          { meetingId: MEETING_NEW, title: 'Họp demo sản phẩm', startedAt: '2026-12-20T03:00:00.000Z', decisions: 1, openItems: 1 },
        ]}
        now={new Date('2026-12-22T03:00:00.000Z')}
      />,
    );

    expect(state.rpcCalls.map((c) => c.route).sort()).toEqual([
      'meetings.actionItems.openList',
      'meetings.results.get',
      'meetings.series.contextHistory',
    ]);
    expect(state.rpcCalls.find((c) => c.route === 'meetings.series.contextHistory')?.input).toEqual({
      meetingId: MEETING_NEW,
    });
    expect(state.rpcCalls.find((c) => c.route === 'meetings.results.get')?.input).toEqual({
      meetingId: MEETING_NEW,
    });

    expect(container.textContent).toContain('Chốt lịch chạy thử tuần sau');
    expect(container.textContent).toContain('Hai bên đã ký NDA bản chuẩn');
    expect(container.textContent).not.toContain('NHÁP CHƯA CÔNG BỐ');
    expect(container.textContent).not.toContain('dự án khác phải bị loại');
    expect(container.textContent).not.toContain('party 2 phải bị loại');

    const cta = container.querySelector('[data-testid="cross-meeting-record-followup"]');
    expect(cta?.getAttribute('href')).toBe(`/acme/meetings/record?partyId=${PARTY_1}`);
  });

  it('never renders or fires any RPC for viewer, meetings module off, empty meetings, or invalid slug', async () => {
    // 1. Viewer
    const m1 = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgRole="viewer"
        kind="deal"
        targetId={DEAL_1}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp', startedAt: '2026-12-20T03:00:00.000Z' }]}
      />,
    );
    expect(m1.container.querySelector('[data-testid="cross-meeting-rollup"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
    await domHarness.teardownScopedDom();

    // 2. Empty meetings
    const m2 = await mount(
      <CrossMeetingRollup slug="acme" orgRole="member" kind="deal" targetId={DEAL_1} meetings={[]} />,
    );
    expect(m2.container.querySelector('[data-testid="cross-meeting-rollup"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
    await domHarness.teardownScopedDom();

    // 3. Meetings module off
    setOrgModules(['kernel', 'crm', 'projects']);
    const m3 = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgRole="member"
        kind="project"
        targetId={PROJECT_1}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp', startedAt: '2026-12-20T03:00:00.000Z' }]}
      />,
    );
    expect(m3.container.querySelector('[data-testid="cross-meeting-rollup"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
    await domHarness.teardownScopedDom();

    // 4. Invalid slug
    setOrgModules(['kernel', 'crm', 'meetings', 'projects']);
    const m4 = await mount(
      <CrossMeetingRollup
        slug="undefined"
        orgRole="member"
        kind="project"
        targetId={PROJECT_1}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp', startedAt: '2026-12-20T03:00:00.000Z' }]}
      />,
    );
    expect(m4.container.querySelector('[data-testid="cross-meeting-rollup"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('hides follow-up record CTA on archived project (canRecordNew=false) and shows prefilled CTA on active project', async () => {
    const { container, root } = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgId="org-acme"
        orgRole="admin"
        kind="project"
        targetId={PROJECT_1}
        projectName="Triển khai ERP"
        canRecordNew={false}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp nghiệm thu', startedAt: '2026-12-20T03:00:00.000Z', decisions: 0, openItems: 0 }]}
      />,
      'en',
    );
    expect(container.querySelector('[data-testid="cross-meeting-rollup"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="cross-meeting-record-followup"]')).toBeNull();

    await act(async () => {
      root.render(
        wrap(
          <CrossMeetingRollup
            slug="acme"
            orgId="org-acme"
            orgRole="admin"
            kind="project"
            targetId={PROJECT_1}
            projectName="Triển khai ERP"
            canRecordNew
            meetings={[{ meetingId: MEETING_NEW, title: 'Họp nghiệm thu', startedAt: '2026-12-20T03:00:00.000Z', decisions: 0, openItems: 0 }]}
          />,
          'en',
        ),
      );
      await flush();
    });

    const cta = container.querySelector('[data-testid="cross-meeting-record-followup"]');
    expect(cta?.textContent).toBe('Record follow-up meeting');
    expect(cta?.getAttribute('href')).toBe(
      `/acme/meetings/record?projectId=${PROJECT_1}&title=Tri%E1%BB%83n+khai+ERP`,
    );
  });

  it('caps timeline at 10 items with Xem tất cả link and fails closed without crashing on query errors', async () => {
    // 1. 12 items -> strictly 10 rendered + Xem tất cả link
    state.openListImpl = async () => ({
      rows: Array.from({ length: 12 }, (_, idx) =>
        makeActionRow({ id: `cap-${idx + 1}`, title: `Cam kết số ${idx + 1}`, overdue: false }),
      ),
      hasMore: false,
      totalOpen: 12,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });

    const m1 = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgRole="member"
        kind="deal"
        targetId={DEAL_1}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp', startedAt: '2026-12-20T03:00:00.000Z', decisions: 0, openItems: 12 }]}
      />,
    );
    expect(m1.container.querySelectorAll('[data-testid="cross-meeting-item-action"]')).toHaveLength(10);
    expect(m1.container.querySelector('[data-testid="cross-meeting-rollup-showing"]')?.textContent).toBe('Hiển thị 10/12 mục');
    const viewAll = m1.container.querySelector('[data-testid="cross-meeting-view-all"]');
    expect(viewAll?.getAttribute('href')).toBe('/acme/meetings');
    expect(viewAll?.className).toContain('max-md:min-h-11');
    await domHarness.teardownScopedDom();

    // 2. All queries error -> fail closed to null without crashing
    state.queryClient.clear();
    state.openListImpl = async () => Promise.reject(new Error('network down'));
    state.decisionsListImpl = async () => Promise.reject(new Error('network down'));
    const m2 = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgRole="member"
        kind="deal"
        targetId={DEAL_2}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp', startedAt: '2026-12-20T03:00:00.000Z' }]}
      />,
    );
    expect(m2.container.querySelector('[data-testid="cross-meeting-rollup"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // 3. Partial query error -> still renders valid data + subtle status notice; switching to failed tab shows only partialNotice (not false empty/older-window claims)
    state.queryClient.clear();
    state.openListImpl = async () => ({
      rows: [makeActionRow({ id: 'partial-1', title: 'Đầu việc tải thành công', overdue: false })],
      hasMore: false,
      totalOpen: 1,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.decisionsListImpl = async () => Promise.reject(new Error('decisions failed'));
    const m3 = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgRole="member"
        kind="deal"
        targetId={DEAL_2}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp', startedAt: '2026-12-20T03:00:00.000Z', decisions: 3, openItems: 1 }]}
      />,
    );
    expect(m3.container.querySelector('[data-testid="cross-meeting-rollup"]')).not.toBeNull();
    expect(m3.container.textContent).toContain('Đầu việc tải thành công');
    expect(m3.container.querySelector('[data-testid="cross-meeting-rollup-partial"]')).not.toBeNull();

    // Switch to Decisions tab where decisions.list failed: show ONLY partialNotice, never false empty or older-window copy.
    await click(m3.container.querySelector('[data-testid="cross-meeting-tab-decisions"]'));
    expect(m3.container.querySelector('[data-testid="cross-meeting-rollup-empty"]')).toBeNull();
    expect(m3.container.querySelectorAll('[data-testid="cross-meeting-rollup-partial"]')).toHaveLength(1);
    expect(m3.container.textContent).not.toContain('Chưa có quyết định');
    expect(m3.container.textContent).not.toContain('các cuộc họp cũ hơn');
  });

  it('mounts cleanly inside LinkedMeetings (party) and ProjectMeetingsCard (archived project hides record CTA)', async () => {
    state.byTargetRows = [
      {
        linkId: 'link-p1',
        meetingId: MEETING_NEW,
        title: 'Họp khách hàng định kỳ',
        startedAt: '2026-12-20T03:00:00.000Z',
        status: 'ready',
        visibility: 'org',
        recorderUserId: USER_1,
        decisions: 1,
        openItems: 1,
      },
    ];
    state.projectCardRows = [
      {
        meetingId: MEETING_NEW,
        title: 'Họp dự án lưu trữ',
        startedAt: '2026-12-20T03:00:00.000Z',
        visibility: 'org',
        decisions: 1,
        openItems: 0,
      },
    ];
    state.openListImpl = async () => ({
      rows: [makeActionRow({ id: 'int-1', title: 'Cam kết tích hợp', overdue: false })],
      hasMore: false,
      totalOpen: 1,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.resultsGetImpl = async () => ({
      meetingId: MEETING_NEW,
      isRecorder: true,
      draft: null,
      published: {
        id: RES_PUB,
        feature: 'manual',
        stage: 'published',
        summary: 'Tóm tắt',
        decisions: ['Quyết định tích hợp party'],
        tainted: false,
      },
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    });

    const mLinked = await mount(<LinkedMeetings kind="party" targetId={PARTY_1} />);
    expect(mLinked.container.querySelector('[data-testid="cross-meeting-rollup"]')).not.toBeNull();
    expect(mLinked.container.querySelector('[data-testid="cross-meeting-record-followup"]')).not.toBeNull();
    expect(mLinked.container.textContent).toContain('Quyết định tích hợp party');
    await domHarness.teardownScopedDom();

    state.queryClient.clear();
    const mArchivedProject = await mount(
      <ProjectMeetingsCard projectId={PROJECT_1} projectName="Dự án cũ" showEmptyActions={false} />,
    );
    expect(mArchivedProject.container.querySelector('[data-testid="project-meetings"]')).not.toBeNull();
    expect(mArchivedProject.container.querySelector('[data-testid="cross-meeting-rollup"]')).not.toBeNull();
    expect(mArchivedProject.container.querySelector('[data-testid="cross-meeting-record-followup"]')).toBeNull();
  });

  it('refetches rollup queries immediately when another meeting is linked while mounted and explains older capped party decisions', async () => {
    let phase = 1;
    state.openListImpl = async () => ({
      rows:
        phase === 1
          ? [makeActionRow({ id: 'live-1', title: 'Cam kết buổi 1', overdue: false })]
          : [
              makeActionRow({ id: 'live-1', title: 'Cam kết buổi 1', overdue: false }),
              makeActionRow({ id: 'live-2', title: 'Cam kết buổi 2 vừa liên kết', overdue: true }),
            ],
      hasMore: false,
      totalOpen: phase === 1 ? 1 : 2,
      overdueCount: phase === 1 ? 0 : 1,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.decisionsListImpl = async () => ({
      rows:
        phase === 1
          ? []
          : [
              {
                meetingId: MEETING_OLD,
                meetingTitle: 'Họp buổi 2',
                heldAt: '2026-12-21T03:00:00.000Z',
                heldOn: '2026-12-21',
                seriesId: null,
                position: 1,
                text: 'Quyết định buổi 2 vừa liên kết',
              },
            ],
      hasMore: false,
      series: [],
      deals: [DEAL_1],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    });

    const { container, root } = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgId="org-acme"
        orgRole="member"
        kind="deal"
        targetId={DEAL_1}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp buổi 1', startedAt: '2026-12-20T03:00:00.000Z', decisions: 0, openItems: 1 }]}
        now={new Date('2026-12-22T03:00:00.000Z')}
      />,
    );

    expect(container.textContent).toContain('Cam kết buổi 1');
    expect(container.textContent).not.toContain('Cam kết buổi 2 vừa liên kết');

    // Simulate linking a second meeting while the rollup stays mounted.
    phase = 2;
    await act(async () => {
      root.render(
        wrap(
          <CrossMeetingRollup
            slug="acme"
            orgId="org-acme"
            orgRole="member"
            kind="deal"
            targetId={DEAL_1}
            meetings={[
              { meetingId: MEETING_NEW, title: 'Họp buổi 1', startedAt: '2026-12-20T03:00:00.000Z', decisions: 0, openItems: 1 },
              { meetingId: MEETING_OLD, title: 'Họp buổi 2', startedAt: '2026-12-21T03:00:00.000Z', decisions: 1, openItems: 1 },
            ]}
            now={new Date('2026-12-22T03:00:00.000Z')}
          />,
        ),
      );
      await flush(6);
    });

    expect(container.textContent).toContain('Cam kết buổi 2 vừa liên kết');
    expect(container.textContent).toContain('Quyết định buổi 2 vừa liên kết');
    expect(container.querySelector('[data-testid="cross-meeting-kpi-overdue"]')?.textContent).toBe('1 quá hạn');
    await domHarness.teardownScopedDom();

    // Party with summary decisions outside the 5-meeting contextHistory window gets a clear notice on the Decisions tab.
    state.queryClient.clear();
    state.openListImpl = async () => ({
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.contextHistoryImpl = async () => ({
      meetingId: MEETING_NEW,
      scopes: [{ kind: 'party', targetId: PARTY_1, label: 'Minh Anh' }],
      meetings: [],
      hasMore: true,
      totalDecisions: 0,
      totalOpenItems: 0,
    });
    state.resultsGetImpl = async () => ({
      meetingId: MEETING_NEW,
      isRecorder: true,
      draft: null,
      published: null,
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    });

    const mCapped = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgId="org-acme"
        orgRole="member"
        kind="party"
        targetId={PARTY_1}
        meetings={[
          { meetingId: MEETING_NEW, title: 'Họp mới', startedAt: '2026-12-20T03:00:00.000Z', decisions: 0, openItems: 0 },
          { meetingId: MEETING_OLD, title: 'Họp cũ', startedAt: '2026-11-01T03:00:00.000Z', decisions: 4, openItems: 0 },
        ]}
      />,
    );
    // Default 'all' tab must NOT contradict its own count of 4 before switching to Decisions.
    expect(mCapped.container.querySelector('[data-testid="cross-meeting-rollup-empty"]')?.textContent).toContain('4 quyết định');
    expect(mCapped.container.textContent).not.toContain('Chưa có quyết định hoặc cam kết mở');
    await click(mCapped.container.querySelector('[data-testid="cross-meeting-tab-decisions"]'));
    expect(mCapped.container.querySelector('[data-testid="cross-meeting-rollup-empty"]')?.textContent).toContain('4 quyết định');
    await domHarness.teardownScopedDom();

    // Reassigned task displays live org member instead of stale spoken `who`.
    state.queryClient.clear();
    const userB = '01900000-0000-7000-8000-000000012692';
    state.openListImpl = async () => ({
      rows: [
        makeActionRow({
          id: 'reassigned-dom',
          title: 'Gửi biên bản nghiệm thu',
          who: 'Anh An',
          whoUserId: userB,
          assigneeSeat: 'Kinh doanh',
          overdue: false,
        }),
      ],
      hasMore: false,
      totalOpen: 1,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    const mReassigned = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgId="org-acme"
        orgRole="member"
        orgMembers={[{ userId: userB, displayName: 'Chị Bích', email: 'bich@example.com' }]}
        kind="deal"
        targetId={DEAL_1}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp', startedAt: '2026-12-20T03:00:00.000Z', openItems: 1 }]}
      />,
    );
    expect(mReassigned.container.querySelector('[data-testid="cross-meeting-item-owner"]')?.textContent).toBe(
      'Phụ trách: Chị Bích',
    );
    expect(mReassigned.container.textContent).not.toContain('Anh An');
  });

  it('renders the Compilation Export Pack trigger in CrossMeetingRollup (including archived projects) with zero eager RPCs (#12819)', async () => {
    state.openListImpl = async () => ({
      rows: [makeActionRow({ id: 'exp-1', title: 'Gửi hợp đồng' })],
      hasMore: false,
      totalOpen: 1,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });

    const { container } = await mount(
      <CrossMeetingRollup
        slug="acme"
        orgId="org-acme"
        orgRole="member"
        kind="project"
        targetId={PROJECT_1}
        projectName="Dự án kho miền Nam"
        canRecordNew={false}
        meetings={[{ meetingId: MEETING_NEW, title: 'Họp chốt giai đoạn', startedAt: '2026-12-20T03:00:00.000Z', openItems: 1 }]}
      />,
    );

    // Follow-up CTA is hidden on archived projects, while Compilation Export trigger remains available (read-only export).
    expect(container.querySelector('[data-testid="cross-meeting-record-followup"]')).toBeNull();
    const exportBtn = container.querySelector('[data-testid="cross-meeting-export-trigger"]');
    expect(exportBtn).not.toBeNull();
    expect(exportBtn?.textContent).toContain('Xuất hồ sơ tổng hợp');
    expect(exportBtn?.getAttribute('class') ?? '').toContain('max-md:min-h-11');

    // Zero eager compilation RPCs (results.get, highlight.listReel, notesGet, minutesLink.list) on initial mount!
    const routes = state.rpcCalls.map((c) => c.route).sort();
    expect(routes).toEqual(['meetings.actionItems.openList', 'meetings.decisions.list']);
  });
});
