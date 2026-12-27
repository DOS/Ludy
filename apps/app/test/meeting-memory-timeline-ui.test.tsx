// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM & integration tests for <MeetingMemoryTimelineCard /> across Deal, Customer (party),
// and ProjectMeetingsCard (Initiative 4M-2, #13104).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  type DecisionRegister,
  type HighlightReel,
  type MeetingOfTarget,
  type OpenActionItemsResponse,
  type ProjectMeeting,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_1 = '01900000-0000-7000-8000-000000013201';
const DEAL_2 = '01900000-0000-7000-8000-000000013202';
const PARTY_1 = '01900000-0000-7000-8000-000000013211';
const PROJECT_1 = '01900000-0000-7000-8000-000000013221';
const MEETING_1 = '01900000-0000-7000-8000-000000013231';
const MEETING_2 = '01900000-0000-7000-8000-000000013232';
const MEETING_3 = '01900000-0000-7000-8000-000000013233';
const MEETING_4 = '01900000-0000-7000-8000-000000013234';
const HL_PRICING = '01900000-0000-7000-8000-000000013241';
const HL_RISK = '01900000-0000-7000-8000-000000013242';
const HL_DECISION = '01900000-0000-7000-8000-000000013243';
const ACT_OVERDUE = '01900000-0000-7000-8000-000000013251';
const USER_1 = '01900000-0000-7000-8000-000000013290';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'meetings', 'projects'] as string[],
  params: { slug: 'acme' } as Record<string, unknown>,
  orgRole: 'member' as string,
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  byTargetImpl: null as null | ((input: unknown) => Promise<MeetingOfTarget[]>),
  projectCardRows: [] as ProjectMeeting[],
  listReelImpl: null as null | ((input: unknown) => Promise<HighlightReel>),
  openListImpl: null as null | ((input: unknown) => Promise<OpenActionItemsResponse>),
  decisionsListImpl: null as null | ((input: unknown) => Promise<DecisionRegister>),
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
                  return {
                    orgId: 'org-acme',
                    slug: String(state.params.slug ?? 'acme'),
                    role: state.orgRole,
                    members: [{ userId: USER_1, displayName: 'Trần Anh', email: 'anh@example.com' }],
                  };
                }
                if (route === 'meetings.links.byTarget') {
                  if (state.byTargetImpl) return state.byTargetImpl(input);
                  return [];
                }
                if (route === 'meetings.links.projectCard') {
                  return state.projectCardRows;
                }
                if (route === 'meetings.highlight.listReel') {
                  if (state.listReelImpl) return state.listReelImpl(input);
                  return { items: [], truncated: false } satisfies HighlightReel;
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

const {
  MeetingMemoryTimelineCard,
  resetMeetingMemorySignatureCache,
} = await import('../src/components/meeting-memory-timeline-card.tsx');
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

function makeTargetMeeting(id: string, title: string, startedAt: string): MeetingOfTarget {
  return {
    linkId: id,
    meetingId: id,
    title,
    startedAt,
    status: 'ready',
    visibility: 'org',
    recorderUserId: USER_1,
    decisions: 1,
    openItems: 1,
  };
}

function seedDealFixtures(): void {
  state.byTargetImpl = async () => [
    makeTargetMeeting(MEETING_1, 'Họp thương thảo báo giá', '2026-12-20T03:00:00.000Z'),
    makeTargetMeeting(MEETING_2, 'Họp kỹ thuật tích hợp', '2026-12-18T03:00:00.000Z'),
    makeTargetMeeting(MEETING_3, 'Họp demo sản phẩm', '2026-12-15T03:00:00.000Z'),
    makeTargetMeeting(MEETING_4, 'Họp làm quen ban đầu', '2026-12-10T03:00:00.000Z'),
  ];
  state.listReelImpl = async () => ({
    truncated: false,
    items: [
      {
        highlightId: HL_PRICING,
        meetingId: MEETING_1,
        meetingTitle: 'Họp thương thảo báo giá',
        meetingStartedAt: '2026-12-20T03:00:00.000Z',
        startSeconds: 135,
        endSeconds: 150,
        clipEndSeconds: 155,
        quote: 'Khách yêu cầu chiết khấu 10% trên báo giá năm',
        speakerLabel: 'Chị Thảo',
        captionSegments: [],
        mine: true,
        markedBy: null,
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 1800,
      },
      {
        highlightId: HL_RISK,
        meetingId: MEETING_2,
        meetingTitle: 'Họp kỹ thuật tích hợp',
        meetingStartedAt: '2026-12-18T03:00:00.000Z',
        startSeconds: 312,
        endSeconds: 325,
        clipEndSeconds: 330,
        quote: 'Rủi ro chậm tiến độ vì đang vướng phê duyệt bảo mật',
        speakerLabel: 'Anh Khoa',
        captionSegments: [],
        mine: false,
        markedBy: 'Khoa',
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 1800,
      },
      {
        highlightId: HL_DECISION,
        meetingId: MEETING_3,
        meetingTitle: 'Họp demo sản phẩm',
        meetingStartedAt: '2026-12-15T03:00:00.000Z',
        startSeconds: 45,
        endSeconds: 58,
        clipEndSeconds: 60,
        quote: 'Hai bên thống nhất triển khai thử nghiệm 2 tuần',
        speakerLabel: 'Anh Hưng',
        captionSegments: [],
        mine: false,
        markedBy: null,
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 1200,
      },
    ],
  });
  state.decisionsListImpl = async () => ({
    rows: [
      {
        meetingId: MEETING_1,
        meetingTitle: 'Họp thương thảo báo giá',
        heldAt: '2026-12-20T03:00:00.000Z',
        heldOn: '2026-12-20',
        seriesId: null,
        position: 1,
        text: 'Áp dụng thanh toán hai đợt theo tiến độ',
      },
    ],
    hasMore: false,
    series: [],
    deals: [],
    projects: [],
    dealOptions: [],
    projectOptions: [],
  });
  state.openListImpl = async () => ({
    rows: [
      {
        id: ACT_OVERDUE,
        meetingId: MEETING_1,
        meetingTitle: 'Họp thương thảo báo giá',
        heldAt: '2026-12-20T03:00:00.000Z',
        title: 'Gửi hợp đồng mẫu kèm phụ lục chiết khấu',
        who: 'Anh',
        whoUserId: USER_1,
        assigneeSeat: 'Kinh doanh',
        when: '2026-12-24',
        whenDate: '2026-12-24',
        overdue: false,
        assigned: true,
        taskStatus: 'in_progress',
        flags: [],
        clean: true,
        links: [],
        isRecorder: true,
      },
    ],
    hasMore: false,
    totalOpen: 1,
    overdueCount: 0,
    partyOptions: [],
    dealOptions: [],
    projectOptions: [],
  });
}

describe('<MeetingMemoryTimelineCard /> mounted DOM & integration (#13104)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    state.modules = ['kernel', 'crm', 'meetings', 'projects'];
    state.params = { slug: 'acme' };
    state.orgRole = 'member';
    state.rpcCalls = [];
    state.byTargetImpl = null;
    state.projectCardRows = [];
    state.listReelImpl = null;
    state.openListImpl = null;
    state.decisionsListImpl = null;
    setCurrentOrg('acme');
    setOrgModules(['kernel', 'crm', 'meetings', 'projects']);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setOrgModules(null);
  });

  it('fails closed with null and ZERO meetings.* RPCs for viewer, unknown/missing role, or meetings module off', async () => {
    seedDealFixtures();

    const viewerMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="viewer" kind="deal" targetId={DEAL_1} />,
    );
    expect(viewerMount.container.querySelector('[data-testid="meeting-memory-timeline-card"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
    await domHarness.teardownScopedDom();

    const missingRoleMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole={undefined} kind="deal" targetId={DEAL_1} />,
    );
    expect(missingRoleMount.container.querySelector('[data-testid="meeting-memory-timeline-card"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
    await domHarness.teardownScopedDom();

    setOrgModules(['kernel', 'crm', 'projects']);
    const moduleOffMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="owner" kind="deal" targetId={DEAL_1} />,
    );
    expect(moduleOffMount.container.querySelector('[data-testid="meeting-memory-timeline-card"]')).toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('fires ZERO secondary RPCs and renders null when a deal has 0 linked meetings', async () => {
    state.byTargetImpl = async () => [];

    const { container } = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );

    expect(container.querySelector('[data-testid="meeting-memory-timeline-card"]')).toBeNull();
    expect(state.rpcCalls.map((c) => c.route)).toEqual(['meetings.links.byTarget']);
  });

  it('renders KPI strip, classified moments with 1-click [mm:ss] ?t=&hl= links, commitments with ?tab=summary, filter pills, footer links, and >=44px phone targets', async () => {
    seedDealFixtures();

    const { container } = await mount(
      <MeetingMemoryTimelineCard
        slug="acme"
        orgId="org-acme"
        orgRole="owner"
        orgMembers={[{ userId: USER_1, displayName: 'Trần Anh', email: 'anh@example.com' }]}
        kind="deal"
        targetId={DEAL_1}
        now={new Date('2026-12-26T01:00:00.000Z')}
      />,
    );

    const card = container.querySelector('[data-testid="meeting-memory-timeline-card"]');
    expect(card).not.toBeNull();

    // Exact shared RPC inputs
    expect(state.rpcCalls.map((c) => c.route).sort()).toEqual([
      'meetings.actionItems.openList',
      'meetings.decisions.list',
      'meetings.highlight.listReel',
      'meetings.links.byTarget',
    ]);
    expect(state.rpcCalls.find((c) => c.route === 'meetings.highlight.listReel')?.input).toEqual({
      targetKind: 'deal',
      targetId: DEAL_1,
      limit: 15,
    });
    expect(state.rpcCalls.find((c) => c.route === 'meetings.actionItems.openList')?.input).toEqual({
      dealId: DEAL_1,
      limit: 30,
    });
    expect(state.rpcCalls.find((c) => c.route === 'meetings.decisions.list')?.input).toEqual({
      dealId: DEAL_1,
      limit: 15,
    });

    // KPI strip counts
    expect(container.querySelector('[data-testid="meeting-memory-kpi-meetings"]')?.textContent).toContain('4 cuộc họp');
    expect(container.querySelector('[data-testid="meeting-memory-kpi-open"]')?.textContent).toContain('1 cam kết mở');
    expect(container.querySelector('[data-testid="meeting-memory-kpi-overdue"]')?.textContent).toContain('1 quá hạn');
    expect(container.querySelector('[data-testid="meeting-memory-kpi-pricing"]')?.textContent).toContain('Giá: 1');
    expect(container.querySelector('[data-testid="meeting-memory-kpi-risk"]')?.textContent).toContain('Rủi ro: 1');
    expect(container.querySelector('[data-testid="meeting-memory-kpi-decision"]')?.textContent).toContain('Quyết định: 2');

    // 1-click [mm:ss] audio timestamp links carry exact ?t=<sec>&hl=<highlightId>
    const timestampLinks = container.querySelectorAll('[data-testid="meeting-memory-timestamp-link"]');
    const hrefs = timestampLinks.map((n) => n.getAttribute('href'));
    expect(hrefs).toContain(`/acme/meetings/${MEETING_1}?t=135&hl=${HL_PRICING}`);
    expect(hrefs).toContain(`/acme/meetings/${MEETING_2}?t=312&hl=${HL_RISK}`);
    expect(hrefs).toContain(`/acme/meetings/${MEETING_3}?t=45&hl=${HL_DECISION}`);
    for (const link of timestampLinks) {
      expect(link.getAttribute('class') ?? '').toContain('max-md:min-h-11');
      // WCAG 2.5.3 Label in Name: aria-label includes visible [mm:ss] text.
      const visibleLabel = (link.textContent ?? '').trim();
      expect(link.getAttribute('aria-label') ?? '').toContain(visibleLabel);
    }

    // Commitment row shows overdue badge, owner, due date, and ?tab=summary jump link (WCAG 2.5.3 compliant)
    const commitLink = container.querySelector('[data-testid="meeting-memory-commitment-link"]');
    expect(commitLink?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_1}?tab=summary`);
    expect(commitLink?.getAttribute('aria-label') ?? '').toContain((commitLink?.textContent ?? '').trim());
    expect(container.querySelector('[data-testid="meeting-memory-commitment-owner"]')?.textContent).toContain('Trần Anh');
    expect(container.querySelector('[data-testid="meeting-memory-item-overdue"]')).not.toBeNull();

    // Footer: latest 3 linked meetings + Highlight Reel link
    const latestLinks = container.querySelectorAll('[data-testid="meeting-memory-latest-meeting-link"]');
    expect(latestLinks).toHaveLength(3);
    const reelLink = container.querySelector('[data-testid="meeting-memory-reel-link"]');
    expect(reelLink?.getAttribute('href')).toBe(`/acme/meetings/reel?targetKind=deal&targetId=${DEAL_1}`);
    expect(reelLink?.getAttribute('class') ?? '').toContain('max-md:min-h-11');

    // Accessible filter pills with aria-pressed and >= 44px phone targets
    const pricingPill = container.querySelector('[data-testid="meeting-memory-filter-pricing"]');
    const riskPill = container.querySelector('[data-testid="meeting-memory-filter-risk"]');
    const openPill = container.querySelector('[data-testid="meeting-memory-filter-open"]');
    expect(pricingPill?.getAttribute('aria-pressed')).toBe('false');
    expect(pricingPill?.getAttribute('class') ?? '').toContain('max-md:min-h-11');

    await click(pricingPill);
    expect(pricingPill?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="meeting-memory-item-pricing"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="meeting-memory-item-risk"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-testid="meeting-memory-item-open"]')).toHaveLength(0);

    await click(riskPill);
    expect(riskPill?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="meeting-memory-item-risk"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="meeting-memory-item-pricing"]')).toHaveLength(0);

    await click(openPill);
    expect(openPill?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="meeting-memory-item-open"]')).toHaveLength(1);

    // Zero raw UUIDs, zero em dashes, zero coworker chat triggers in visible text
    const visibleText = card?.textContent ?? '';
    expect(visibleText).not.toContain(MEETING_1);
    expect(visibleText).not.toContain(DEAL_1);
    expect(visibleText).not.toContain('\u2014');
    expect(visibleText).not.toContain('Hỏi ');
  });

  it('skips decisions.list on party targets and resets filter cleanly on scope change', async () => {
    seedDealFixtures();

    const { container, root } = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="party" targetId={PARTY_1} />,
    );

    expect(state.rpcCalls.map((c) => c.route).sort()).toEqual([
      'meetings.actionItems.openList',
      'meetings.highlight.listReel',
      'meetings.links.byTarget',
    ]);
    expect(state.rpcCalls.find((c) => c.route === 'meetings.actionItems.openList')?.input).toEqual({
      partyId: PARTY_1,
      limit: 30,
    });

    const riskPill = container.querySelector('[data-testid="meeting-memory-filter-risk"]');
    await click(riskPill);
    expect(riskPill?.getAttribute('aria-pressed')).toBe('true');

    // Switching scope to a different target resets activeFilter back to 'all'.
    await act(async () => {
      root.render(
        wrap(
          <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_2} />,
        ),
      );
      await flush();
    });

    const allPill = container.querySelector('[data-testid="meeting-memory-filter-all"]');
    expect(allPill?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="meeting-memory-timeline-card"]')?.getAttribute('data-scope-key')).toContain(
      DEAL_2,
    );
  });

  it('reuses preloaded ProjectMeetingsCard rows with 0 meetings.links.byTarget RPCs', async () => {
    seedDealFixtures();
    state.projectCardRows = [
      {
        meetingId: MEETING_1,
        title: 'Họp triển khai dự án',
        startedAt: '2026-12-20T03:00:00.000Z',
        visibility: 'org',
        decisions: 1,
        openItems: 1,
      },
    ];

    const { container } = await mount(
      <ProjectMeetingsCard projectId={PROJECT_1} projectName="Dự án triển khai ERP" />,
    );

    expect(container.querySelector('[data-testid="project-meetings"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-memory-timeline-card"]')).not.toBeNull();
    expect(state.rpcCalls.some((c) => c.route === 'meetings.links.byTarget')).toBe(false);
    expect(state.rpcCalls.some((c) => c.route === 'meetings.links.projectCard')).toBe(true);
  });

  it('renders fail-closed destructive Alert with retry when byTarget fails, handles partial/full secondary failures, avoids premature empty while pending, avoids false-zero party decisions, and refreshes across unmount/link/remount', async () => {
    // 1. Primary byTarget failure -> fail-closed alert (no misleading "below" link text) + Retry button + 0 secondary RPCs
    let failByTarget = true;
    state.byTargetImpl = async () => {
      if (failByTarget) throw new Error('backend unavailable');
      return [makeTargetMeeting(MEETING_1, 'Họp phục hồi sau retry', '2026-12-20T03:00:00.000Z')];
    };
    const errMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
      'en',
    );
    const alert = errMount.container.querySelector('[data-testid="meeting-memory-error"]');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('Unable to load linked meetings');
    expect(alert?.textContent).not.toContain('below');
    expect(state.rpcCalls.map((c) => c.route)).toEqual(['meetings.links.byTarget']);
    failByTarget = false;
    await click(errMount.container.querySelector('[data-testid="meeting-memory-retry"]'));
    expect(errMount.container.querySelector('[data-testid="meeting-memory-error"]')).toBeNull();
    expect(errMount.container.querySelector('[data-testid="meeting-memory-kpi-meetings"]')?.textContent).toContain('1 meeting');
    await domHarness.teardownScopedDom();

    // 2. All secondary queries fail -> fail-closed alert, KPI hides unloaded 0s, footer links remain
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    state.rpcCalls = [];
    state.byTargetImpl = async () => [
      makeTargetMeeting(MEETING_1, 'Họp chốt điều khoản', '2026-12-20T03:00:00.000Z'),
    ];
    state.listReelImpl = async () => {
      throw new Error('reel failed');
    };
    state.openListImpl = async () => {
      throw new Error('open failed');
    };
    state.decisionsListImpl = async () => {
      throw new Error('decisions failed');
    };
    const allErrMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(allErrMount.container.querySelector('[data-testid="meeting-memory-error"]')?.getAttribute('role')).toBe('alert');
    expect(allErrMount.container.querySelector('[data-testid="meeting-memory-kpi-open"]')).toBeNull();
    expect(allErrMount.container.querySelector('[data-testid="meeting-memory-latest-meeting-link"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 3. Partial secondary failure (highlightReel fails, openActions succeeds): renders commitments + partial notice,
    // and switching to pricing suppresses contradictory empty text.
    state.queryClient.clear();
    state.rpcCalls = [];
    seedDealFixtures();
    state.listReelImpl = async () => {
      throw new Error('reel partial failure');
    };
    const partialMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(partialMount.container.querySelector('[data-testid="meeting-memory-partial-error"]')).not.toBeNull();
    expect(partialMount.container.querySelectorAll('[data-testid="meeting-memory-item-open"]')).toHaveLength(1);
    await click(partialMount.container.querySelector('[data-testid="meeting-memory-filter-pricing"]'));
    expect(partialMount.container.querySelector('[data-testid="meeting-memory-empty"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // 4. Pending secondary query while another returns empty -> shows loading instead of premature empty
    state.queryClient.clear();
    state.rpcCalls = [];
    let resolvePendingReel!: (v: HighlightReel) => void;
    state.byTargetImpl = async () => [
      makeTargetMeeting(MEETING_1, 'Họp tuần', '2026-12-20T03:00:00.000Z'),
    ];
    state.listReelImpl = () =>
      new Promise<HighlightReel>((resolve) => {
        resolvePendingReel = resolve;
      });
    state.openListImpl = async () => ({
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.decisionsListImpl = async () => ({
      rows: [],
      hasMore: false,
      series: [],
      deals: [],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    });
    const pendingMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(pendingMount.container.querySelector('[data-testid="meeting-memory-loading"]')).not.toBeNull();
    expect(pendingMount.container.querySelector('[data-testid="meeting-memory-empty"]')).toBeNull();
    await act(async () => {
      resolvePendingReel({ items: [], truncated: true });
      await flush(4);
    });
    expect(pendingMount.container.querySelector('[data-testid="meeting-memory-empty"]')).not.toBeNull();
    expect(pendingMount.container.querySelector('[data-testid="meeting-memory-truncated-notice"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 5. Party target with published decisions in linkedMeetings[].decisions (0 decision highlights)
    // must NOT show false "Quyết định: 0", must omit misleading "(0)" on pill, and point to linked meetings.
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    state.rpcCalls = [];
    state.byTargetImpl = async () => [
      { ...makeTargetMeeting(MEETING_1, 'Họp khách hàng', '2026-12-20T03:00:00.000Z'), decisions: 2, openItems: 0 },
    ];
    state.listReelImpl = async () => ({ items: [], truncated: false });
    state.openListImpl = async () => ({
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    const partyDecisionsMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="party" targetId={PARTY_1} />,
    );
    expect(partyDecisionsMount.container.querySelector('[data-testid="meeting-memory-kpi-decision"]')?.textContent).toContain(
      'Quyết định: 2',
    );
    expect(partyDecisionsMount.container.querySelector('[data-testid="meeting-memory-filter-decision"]')?.textContent).toBe(
      'Quyết định',
    );
    await click(partyDecisionsMount.container.querySelector('[data-testid="meeting-memory-filter-decision"]'));
    expect(partyDecisionsMount.container.querySelector('[data-testid="meeting-memory-empty"]')?.textContent).toContain(
      'Có 2 quyết định đã công bố',
    );
    await domHarness.teardownScopedDom();

    // 5b. Deal with reel OK (0 decision highlights) + decisions.list failed -> hides decision KPI & empty copy.
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    state.rpcCalls = [];
    state.byTargetImpl = async () => [
      { ...makeTargetMeeting(MEETING_1, 'Họp deal', '2026-12-20T03:00:00.000Z'), decisions: 3, openItems: 0 },
    ];
    state.listReelImpl = async () => ({ items: [], truncated: false });
    state.openListImpl = async () => ({
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.decisionsListImpl = async () => {
      throw new Error('decisions failed');
    };
    const decErrMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(decErrMount.container.querySelector('[data-testid="meeting-memory-kpi-decision"]')).toBeNull();
    await click(decErrMount.container.querySelector('[data-testid="meeting-memory-filter-decision"]'));
    expect(decErrMount.container.querySelector('[data-testid="meeting-memory-empty"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // 5c. Deal with reel OK + decisions.list pending -> hides decision KPI and shows loading on Decisions filter,
    // then resolves with hasMore: true -> aligns KPI with linkedDecisionsCount (20) and shows decisions truncation notice.
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    state.rpcCalls = [];
    let resolveDecisions!: (v: DecisionRegister) => void;
    state.byTargetImpl = async () => [
      { ...makeTargetMeeting(MEETING_1, 'Họp deal lớn', '2026-12-20T03:00:00.000Z'), decisions: 20, openItems: 0 },
    ];
    state.listReelImpl = async () => ({ items: [], truncated: false });
    state.openListImpl = async () => ({
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    });
    state.decisionsListImpl = () =>
      new Promise<DecisionRegister>((resolve) => {
        resolveDecisions = resolve;
      });
    const decPendingMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(decPendingMount.container.querySelector('[data-testid="meeting-memory-kpi-decision"]')).toBeNull();
    await click(decPendingMount.container.querySelector('[data-testid="meeting-memory-filter-decision"]'));
    expect(decPendingMount.container.querySelector('[data-testid="meeting-memory-loading"]')).not.toBeNull();
    await act(async () => {
      resolveDecisions({
        rows: [
          {
            meetingId: MEETING_1,
            meetingTitle: 'Họp deal lớn',
            heldAt: '2026-12-20T03:00:00.000Z',
            heldOn: '2026-12-20',
            seriesId: null,
            position: 1,
            text: 'Chốt tiến độ giao hàng quý 1',
          },
        ],
        hasMore: true,
        series: [],
        deals: [],
        projects: [],
        dealOptions: [],
        projectOptions: [],
      });
      await flush(4);
    });
    expect(decPendingMount.container.querySelector('[data-testid="meeting-memory-kpi-decision"]')?.textContent).toContain(
      'Quyết định: 20',
    );
    expect(decPendingMount.container.querySelector('[data-testid="meeting-memory-decisions-truncated-notice"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 6. Unmount Overview -> link new meeting (invalidating byTarget) -> remount within staleTime refreshes secondary queries.
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    state.rpcCalls = [];
    let phase = 1;
    state.byTargetImpl = async () =>
      phase === 1
        ? [makeTargetMeeting(MEETING_1, 'Họp 1', '2026-12-20T03:00:00.000Z')]
        : [
            makeTargetMeeting(MEETING_1, 'Họp 1', '2026-12-20T03:00:00.000Z'),
            makeTargetMeeting(MEETING_2, 'Họp 2 mới liên kết', '2026-12-21T03:00:00.000Z'),
          ];
    state.listReelImpl = async () => ({
      truncated: false,
      items:
        phase === 1
          ? []
          : [
              {
                highlightId: HL_PRICING,
                meetingId: MEETING_2,
                meetingTitle: 'Họp 2 mới liên kết',
                meetingStartedAt: '2026-12-21T03:00:00.000Z',
                startSeconds: 60,
                endSeconds: 70,
                clipEndSeconds: 75,
                quote: 'Báo giá gói nâng cao 120 triệu',
                speakerLabel: 'Anh Bình',
                captionSegments: [],
                mine: true,
                markedBy: null,
                hasAudio: true,
                hasVideo: false,
                durationSeconds: 900,
              },
            ],
    });
    const firstMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(firstMount.container.querySelector('[data-testid="meeting-memory-kpi-pricing"]')?.textContent).toContain('Giá: 0');
    await domHarness.teardownScopedDom();

    // Simulate linking in Meetings tab (invalidates only meetings.links.byTarget).
    phase = 2;
    await state.queryClient.invalidateQueries({
      queryKey: operationKey(['meetings', 'links', 'byTarget'], { kind: 'deal', targetId: DEAL_1 }),
    });
    const secondMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(secondMount.container.querySelector('[data-testid="meeting-memory-kpi-pricing"]')?.textContent).toContain('Giá: 1');
    await domHarness.teardownScopedDom();

    // 7. Truncated open commitments (hasMore: true) displays openActionsTruncatedNotice under all/open filters.
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    seedDealFixtures();
    state.openListImpl = async () => ({
      hasMore: true,
      totalOpen: 45,
      overdueCount: 2,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
      rows: [
        {
          id: ACT_OVERDUE,
          meetingId: MEETING_1,
          meetingTitle: 'Họp đàm phán hợp đồng Q4',
          heldAt: '2026-12-20T03:00:00.000Z',
          title: 'Gửi hợp đồng chỉnh sửa',
          who: 'Nguyễn Lan',
          whoUserId: USER_1,
          assigneeSeat: null,
          when: '2026-12-22',
          whenDate: '2026-12-22',
          assigned: true,
          overdue: true,
          taskStatus: null,
          taskHidden: false,
          flags: [],
          clean: true,
          links: [],
          isRecorder: true,
        },
      ],
    });
    const openTruncMount = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(openTruncMount.container.querySelector('[data-testid="meeting-memory-open-truncated-notice"]')).not.toBeNull();
    await click(openTruncMount.container.querySelector('[data-testid="meeting-memory-filter-pricing"]'));
    expect(openTruncMount.container.querySelector('[data-testid="meeting-memory-open-truncated-notice"]')).toBeNull();
    await click(openTruncMount.container.querySelector('[data-testid="meeting-memory-filter-open"]'));
    expect(openTruncMount.container.querySelector('[data-testid="meeting-memory-open-truncated-notice"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 8. Redaction/highlight-removal safety: remounting with unchanged linkedMeetings immediately
    // refetches highlight.listReel (staleTime: 0, gcTime: 0) so redacted quotes never persist in cache,
    // and a failed refetch while mounted clears cached transcript quotes from DOM and QueryCache.
    state.queryClient.clear();
    resetMeetingMemorySignatureCache();
    seedDealFixtures();
    let reelMode: 'visible' | 'redacted' | 'error' = 'visible';
    state.byTargetImpl = async () => [makeTargetMeeting(MEETING_1, 'Họp đàm phán', '2026-12-20T03:00:00.000Z')];
    state.listReelImpl = async () => {
      if (reelMode === 'error') throw new Error('access revoked');
      return {
        truncated: false,
        items:
          reelMode === 'redacted'
            ? []
            : [
                {
                  highlightId: HL_PRICING,
                  meetingId: MEETING_1,
                  meetingTitle: 'Họp đàm phán',
                  meetingStartedAt: '2026-12-20T03:00:00.000Z',
                  startSeconds: 60,
                  endSeconds: 70,
                  clipEndSeconds: 75,
                  quote: 'Báo giá bí mật chưa che 500 triệu',
                  speakerLabel: 'Anh Bình',
                  captionSegments: [],
                  mine: true,
                  markedBy: null,
                  hasAudio: true,
                  hasVideo: false,
                  durationSeconds: 900,
                },
              ],
      };
    };
    const beforeRedact = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(beforeRedact.container.textContent).toContain('Báo giá bí mật chưa che 500 triệu');

    // Simulate failed refetch while mounted -> stale quote cleared from DOM and QueryCache.
    reelMode = 'error';
    await act(async () => {
      await state.queryClient.invalidateQueries({
        queryKey: operationKey(['meetings', 'highlight', 'listReel'], {
          targetKind: 'deal',
          targetId: DEAL_1,
          limit: 15,
        }),
      });
      await flush();
    });
    expect(beforeRedact.container.textContent).not.toContain('Báo giá bí mật chưa che 500 triệu');
    const cachedReelEntry = state.queryClient.getQueryCache().find({
      queryKey: operationKey(
        ['meetings', 'highlight', 'listReel'],
        {
          targetKind: 'deal',
          targetId: DEAL_1,
          limit: 15,
        },
        'query',
      ),
      exact: true,
    });
    expect(cachedReelEntry).toBeDefined();
    expect(cachedReelEntry?.state.data).toBeUndefined();
    await domHarness.teardownScopedDom();

    // Simulate user jumping to [mm:ss], redacting/removing the highlight, and navigating back immediately.
    reelMode = 'redacted';
    const afterRedact = await mount(
      <MeetingMemoryTimelineCard slug="acme" orgId="org-acme" orgRole="member" kind="deal" targetId={DEAL_1} />,
    );
    expect(afterRedact.container.textContent).not.toContain('Báo giá bí mật chưa che 500 triệu');
    expect(afterRedact.container.querySelector('[data-testid="meeting-memory-kpi-pricing"]')?.textContent).toContain('Giá: 0');
  });
});
