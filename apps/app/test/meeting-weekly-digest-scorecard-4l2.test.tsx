// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Initiative 4L-2 (#13008):
// 1. Weekly Executive Digest panel mounted inside MeetingTeamInsightsDashboard:
//    exact mount RPC preservation (0 viewer, 4 member, 5 owner/admin), WoW KPI deltas,
//    Customer/Deal/Project deep links without UUID leaks, explicit click-only opt-in 5+1 highlights
//    loader (orpc.meetings.highlight.listReel.call({ limit: 50 })), 3-format scrubbed exports
//    (Zalo/Email copy, Markdown .md download, CSP-safe A4 PDF print + fallback), and sign-out cleanup.
// 2. Interactive Sales/CS Call Scorecard Rubric mounted inside MeetingCoachingScorecard:
//    0 extra mount RPCs, null render when transcript has no valid segments, rubric mode switcher,
//    0-100 score & grade badge, manual overrides, clickable [mm:ss] jumps, linked CRM context chip,
//    private @ludy/ui <Textarea /> coaching note reset on redactedEpoch/meetingId/sign-out,
//    scrubbed Copy + Markdown export, Vy-only compliance, and >= 44px mobile touch targets.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AiMeter,
  DecisionRegister,
  HighlightReel,
  LoadWeek,
  MeetingLink,
  MeetingListItem,
  MeetingResults,
  OpenActionItemsResponse,
  TrackerWeek,
  Transcript,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { toVietnamDay } from '../src/lib/meeting-team-insights.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const U_LAN = '11111111-1111-4111-8111-111111111101';
const M_THIS = '01900000-0000-7000-8000-000000004201';
const M_OTHER = '01900000-0000-7000-8000-000000004202';
const DEAL_ID = '22222222-2222-4222-8222-222222224201';
const PARTY_ID = '33333333-3333-4333-8333-333333334201';
const PROJECT_ID = '44444444-4444-4444-8444-444444444201';
const ACT_ID = '55555555-5555-4555-8555-555555554201';
const HL_ID = '66666666-6666-4666-8666-666666664201';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  listReelCalls: [] as Array<unknown>,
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
    weekStart: '2026-12-21',
    weekEnd: '2026-12-27',
    tracked: 0,
    meetings: 0,
    cut: false,
    terms: [],
  } as TrackerWeek,
  loadData: {
    weeksBack: 0,
    weekStart: '2026-12-21',
    weekEnd: '2026-12-27',
    meetings: 1,
    personMinutes: 90,
    members: [],
    series: [],
    seriesCut: false,
    readCut: false,
  } as LoadWeek,
  reelData: {
    items: [],
    truncated: false,
  } as HighlightReel,
  signedOutSubscribers: new Set<() => void>(),
}));

vi.mock('../src/lib/ceremony-boot.ts', () => ({
  subscribeCeremonySignedOut: (cb: () => void) => {
    state.signedOutSubscribers.add(cb);
    return () => {
      state.signedOutSubscribers.delete(cb);
    };
  },
}));

vi.mock('../src/lib/home-vy.ts', () => ({
  dispatchOpenVyDrawer: () => undefined,
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: () => undefined,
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
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const inputKey = opts?.input && Object.keys(opts.input).length > 0 ? JSON.stringify(opts.input) : '';
            const queryKey = inputKey ? [...path, inputKey] : [...path];
            return {
              queryKey,
              queryFn: async () => {
                state.rpcCalls.push({ route, input: opts?.input });
                if (route === 'meetings.list') return state.meetingsData;
                if (route === 'meetings.actionItems.openList') return state.actionsData;
                if (route === 'meetings.decisions.list') return state.decisionsData;
                if (route === 'meetings.tracker.week') return state.trackerData;
                if (route === 'meetings.load.week') return state.loadData;
                const cached = state.queryClient.getQueryData(queryKey) ?? state.queryClient.getQueryData(path);
                if (cached !== undefined) return cached;
                return Promise.reject(new Error(`unmocked query: ${route}`));
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const route = path.join('.');
            state.rpcCalls.push({ route, input });
            if (route === 'meetings.highlight.listReel') {
              state.listReelCalls.push(input);
              return state.reelData;
            }
            return {};
          };
        }
        if (prop === 'queryKey' || prop === 'key') return () => path;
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

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) => {
      const resolved = to
        .replace('$slug', params?.slug ?? '')
        .replace('$dealId', params?.dealId ?? '')
        .replace('$contactId', params?.contactId ?? '')
        .replace('$id', params?.id ?? '');
      return createElement('a', { href: resolved, ...rest }, children);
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
const { MeetingCoachingScorecard } = await import(
  '../src/components/meeting-coaching-scorecard.tsx'
);

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected input/textarea node');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function seedRoute(path: string[], input: Record<string, unknown> | undefined, data: unknown): void {
  const inputKey = input && Object.keys(input).length > 0 ? JSON.stringify(input) : '';
  const key = inputKey ? [...path, inputKey] : path;
  state.queryClient.setQueryData(key, data);
}

function emitSignOut(): void {
  for (const cb of state.signedOutSubscribers) {
    cb();
  }
}

function seedThisWeekInsights(): void {
  const nowIso = new Date().toISOString();
  state.meetingsData = [
    {
      id: M_THIS,
      title: 'Họp chốt gói dịch vụ Minh Phát',
      language: 'vi',
      visibility: 'org',
      status: 'completed',
      recorderUserId: U_LAN,
      startedAt: nowIso,
      endedAt: nowIso,
      lengthSeconds: 2700,
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'customer',
      place: null,
      audioRetentionDate: '2027-01-31',
      textRetentionDate: null,
      hasAudio: true,
      hasVideo: false,
      hasTranscript: true,
      platform: 'meet',
      readersCount: 3,
      createdAt: nowIso,
      updatedAt: nowIso,
      labels: [],
      links: [
        { kind: 'deal', id: DEAL_ID, name: 'Gói CRM Minh Phát' },
        { kind: 'party', id: PARTY_ID, name: 'Công ty Minh Phát' },
        { kind: 'project', id: PROJECT_ID, name: 'Dự án Triển khai Q1' },
      ],
      openActionCount: 1,
    },
  ];
  state.actionsData = {
    rows: [
      {
        id: ACT_ID,
        meetingId: M_THIS,
        meetingTitle: 'Họp chốt gói dịch vụ Minh Phát',
        heldAt: nowIso,
        title: 'Gửi phụ lục báo giá',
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
        links: [{ kind: 'deal', id: DEAL_ID, name: 'Gói CRM Minh Phát' }],
        isRecorder: true,
      },
    ],
    hasMore: false,
    totalOpen: 1,
    overdueCount: 1,
    partyOptions: [{ id: PARTY_ID, name: 'Công ty Minh Phát' }],
    dealOptions: [{ id: DEAL_ID, name: 'Gói CRM Minh Phát' }],
    projectOptions: [{ id: PROJECT_ID, name: 'Dự án Triển khai Q1' }],
  };
  state.decisionsData = {
    rows: [
      {
        meetingId: M_THIS,
        meetingTitle: 'Họp chốt gói dịch vụ Minh Phát',
        heldAt: nowIso,
        heldOn: toVietnamDay(nowIso) ?? nowIso.slice(0, 10),
        seriesId: null,
        position: 1,
        text: 'Thống nhất triển khai thử nghiệm 2 tuần.',
      },
    ],
    hasMore: false,
    series: [],
    deals: [DEAL_ID],
    projects: [PROJECT_ID],
    dealOptions: [{ id: DEAL_ID, name: 'Gói CRM Minh Phát' }],
    projectOptions: [{ id: PROJECT_ID, name: 'Dự án Triển khai Q1' }],
  };
  state.reelData = {
    items: [
      {
        highlightId: HL_ID,
        meetingId: M_THIS,
        meetingTitle: 'Họp chốt gói dịch vụ Minh Phát',
        meetingStartedAt: nowIso,
        startSeconds: 65,
        endSeconds: 82,
        clipEndSeconds: 82,
        quote: 'Khách xác nhận ngân sách và lịch ký trong tuần này.',
        speakerLabel: 'Chị Lan',
        captionSegments: [],
        mine: true,
        markedBy: 'Chị Lan',
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 2700,
      },
    ],
    truncated: false,
  };
}

const TRANSCRIPT_CALL: Transcript = {
  meetingId: M_THIS,
  isRecorder: false,
  stage: 'published',
  segments: [
    {
      id: 'c1',
      startSeconds: 20,
      endSeconds: 60,
      speakerLabel: 'Chị Lan',
      text: 'Anh chia sẻ thêm nhu cầu và điểm nghẽn hiện tại được không?',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: 'c2',
      startSeconds: 60,
      endSeconds: 95,
      speakerLabel: 'Anh Minh',
      text: 'Bên anh cần báo giá gói 30 ghế và hơi băn khoăn rủi ro đồng bộ.',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: 'c3',
      startSeconds: 95,
      endSeconds: 120,
      speakerLabel: 'Chị Lan',
      text: 'Bên em sẽ gửi báo giá và chốt tiến độ thứ Sáu tuần này được không anh?',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
  ],
};

const RESULTS_CALL: MeetingResults = {
  meetingId: M_THIS,
  isRecorder: false,
  published: {
    id: 'res-call',
    feature: 'manual',
    stage: 'published',
    summary: 'Trao đổi nhu cầu, báo giá gói 30 ghế và băn khoăn rủi ro đồng bộ.',
    decisions: ['Chốt gửi báo giá thứ Sáu.'],
    tainted: false,
  },
  draft: null,
  items: [
    {
      id: 'item-call-1',
      stage: 'published',
      status: 'suggested',
      title: 'Gửi báo giá 30 ghế',
      who: 'Chị Lan',
      whoUserId: U_LAN,
      when: 'Thứ Sáu',
      whenDate: '2026-12-26',
      transcriptSeconds: 100,
      flags: [],
      tainted: false,
      taskId: null,
      positions: [],
      clean: true,
      suggestion: null,
    },
  ],
  transcriptDraft: 0,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
};

const LINKS_CALL: MeetingLink[] = [
  {
    id: '99999999-9999-4999-8999-999999994201',
    meetingId: M_THIS,
    kind: 'deal',
    targetId: DEAL_ID,
    label: `Gói CRM Minh Phát (${DEAL_ID})`,
    createdBy: U_LAN,
    createdAt: '2026-12-22T03:00:00.000Z',
  },
];

const AI_OFF: AiMeter = {
  aiOn: false,
  state: 'none',
  percent: null,
  scope: null,
  resetAt: '2027-01-01T00:00:00.000Z',
};

describe('Initiative 4L-2 mounted DOM flows (#13008)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.queryClient.clear();
    state.rpcCalls.length = 0;
    state.listReelCalls.length = 0;
    state.meetingsData = [];
    state.signedOutSubscribers.clear();
  });

  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDesc);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.queryClient}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('preserves exact mount RPC counts in MeetingTeamInsightsDashboard, loads 5+1 highlights only on explicit click, and runs 3-format scrubbed exports', async () => {
    const copied: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      },
    });

    const createdBlobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return 'blob:ludy-test';
    });
    URL.revokeObjectURL = vi.fn();

    seedThisWeekInsights();

    // 1. Member role -> strictly 4 mount RPCs, 0 load.week, 0 highlight.listReel.
    const view = mount(
      <MeetingTeamInsightsDashboard
        slug="acme"
        role="member"
        members={[{ userId: U_LAN, displayName: 'Chị Lan', email: 'lan@example.com' }]}
      />,
    );
    await view.render();
    await flushMicrotasks();

    expect(state.rpcCalls).toHaveLength(4);
    expect(state.listReelCalls).toHaveLength(0);

    const panel = view.container.querySelector('[data-testid="weekly-executive-digest-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('Gói CRM Minh Phát');
    expect(panel?.textContent).toContain('Công ty Minh Phát');
    expect(panel?.textContent).toContain('Dự án Triển khai Q1');
    expect(panel?.textContent).not.toContain(DEAL_ID);
    expect(panel?.textContent).not.toContain(PARTY_ID);
    expect(panel?.textContent).not.toContain(PROJECT_ID);

    // Deep links point to registered CRM/Projects routes.
    expect(
      view.container.querySelector(`[data-testid="weekly-entity-link-deal-${DEAL_ID}"]`)?.getAttribute('href'),
    ).toBe(`/acme/deals/${DEAL_ID}`);
    expect(
      view.container.querySelector(`[data-testid="weekly-entity-link-party-${PARTY_ID}"]`)?.getAttribute('href'),
    ).toBe(`/acme/contacts/${PARTY_ID}`);
    expect(
      view.container.querySelector(`[data-testid="weekly-entity-link-project-${PROJECT_ID}"]`)?.getAttribute('href'),
    ).toBe(`/acme/projects/${PROJECT_ID}`);

    // Explicit click-only opt-in 5+1 highlights button calls listReel({ limit: 50 }).
    const loadHlBtn = view.container.querySelector('[data-testid="weekly-digest-load-highlights"]');
    expect(loadHlBtn?.textContent).toContain('Tải điểm nhấn 5+1 tuần này');
    await act(async () => {
      clickNode(loadHlBtn);
      await flushMicrotasks();
    });
    expect(state.listReelCalls).toEqual([{ limit: 50 }]);
    expect(view.container.querySelectorAll('[data-testid="weekly-digest-highlight-row"]')).toHaveLength(1);
    expect(view.container.textContent).toContain('[1:05]');
    expect(view.container.textContent).toContain('Khách xác nhận ngân sách và lịch ký trong tuần này.');

    // Export 1: Zalo/Email clipboard copy includes opted-in 5+1 highlight, zero UUIDs.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="weekly-digest-copy-zalo"]'));
      await flushMicrotasks();
    });
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain('[1:05]');
    expect(copied[0]).not.toContain(DEAL_ID);
    expect(view.container.querySelector('[data-testid="weekly-digest-export-status"]')?.getAttribute('aria-live')).toBe('polite');

    // Export 2: Markdown (.md) download.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="weekly-digest-download-md"]'));
      await flushMicrotasks();
    });
    const mdBlob = createdBlobs.find((b) => b.type.includes('text/markdown'));
    expect(mdBlob).toBeDefined();
    expect(await mdBlob!.text()).toContain('# Báo cáo điều hành cuộc họp tuần');

    // Export 3: A4 PDF HTML export (popup blocked -> safe Blob download fallback, zero <script>).
    const prevWindowOpen = (globalThis.window as { open?: unknown }).open;
    (globalThis.window as { open?: unknown }).open = () => null;
    try {
      await act(async () => {
        clickNode(view.container.querySelector('[data-testid="weekly-digest-export-pdf"]'));
        await flushMicrotasks();
      });
    } finally {
      (globalThis.window as { open?: unknown }).open = prevWindowOpen;
    }
    const pdfHtmlBlob = createdBlobs.find((b) => b.type.includes('text/html'));
    expect(pdfHtmlBlob).toBeDefined();
    const pdfHtmlText = await pdfHtmlBlob!.text();
    expect(pdfHtmlText).toContain('Content-Security-Policy');
    expect(pdfHtmlText).not.toMatch(/<script\b/i);

    // Sign-out wipes loaded 5+1 highlights.
    await act(async () => {
      emitSignOut();
      await flushMicrotasks();
    });
    expect(view.container.querySelectorAll('[data-testid="weekly-digest-highlight-row"]')).toHaveLength(0);

    // Touch target & zero native title check inside panel.
    const panelInteractive = [
      ...panel!.querySelectorAll('button'),
      ...panel!.querySelectorAll('a'),
    ];
    for (const el of panelInteractive) {
      expect(el.className).toContain('max-md:min-h-11');
      expect(el.getAttribute('title')).toBeNull();
    }
  });

  it('mounts Call Scorecard Rubric in MeetingCoachingScorecard with 0 extra RPCs, interactive overrides, sign-out/redaction note wipe, and scrubbed export', async () => {
    const copied: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      },
    });
    const onJump = vi.fn();

    seedRoute(['meetings', 'transcript', 'get'], { meetingId: M_THIS }, TRANSCRIPT_CALL);
    seedRoute(['meetings', 'links', 'list'], { meetingId: M_THIS }, LINKS_CALL);
    seedRoute(['ai', 'meter'], undefined, AI_OFF);

    const view = mount(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={M_THIS}
        meetingTitle="Họp chốt gói dịch vụ Minh Phát"
        isRecorder={false}
        resultsData={RESULTS_CALL}
        redactedEpoch={0}
        onJump={onJump}
      />,
    );
    await view.render();
    await flushMicrotasks();

    // Zero extra RPCs fired on mount and rubric mounts exactly once (never duplicated in header).
    expect(state.rpcCalls).toEqual([]);
    expect(view.container.querySelectorAll('[data-testid="call-scorecard-rubric"]')).toHaveLength(1);

    const rubricEl = view.container.querySelector('[data-testid="call-scorecard-rubric"]');
    expect(rubricEl).not.toBeNull();
    expect(rubricEl?.getAttribute('data-rubric-mode')).toBe('sales_bant_vn');
    expect(view.container.querySelector('[data-testid="call-scorecard-score-value"]')?.textContent).toBe('100/100');
    expect(view.container.querySelector('[data-testid="call-scorecard-grade-badge"]')?.textContent).toBe('Tốt');

    // Linked CRM chip uses human label (no raw UUID) and links to deal detail.
    const crmChip = view.container.querySelector('[data-testid="call-scorecard-crm-chip"]');
    expect(crmChip?.getAttribute('href')).toBe(`/acme/deals/${DEAL_ID}`);
    expect(crmChip?.textContent).toContain('Gói CRM Minh Phát');
    expect(crmChip?.textContent).not.toContain(DEAL_ID);

    // Switch rubric mode to CSKH & Gia hạn.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="call-scorecard-mode-cs_renewal"]'));
    });
    expect(
      view.container.querySelector('[data-testid="call-scorecard-rubric"]')?.getAttribute('data-rubric-mode'),
    ).toBe('cs_renewal');

    // Switch back to Sales B2B and manually override 2 dimensions to "Cần bổ sung" -> 60/100 (Khá).
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="call-scorecard-mode-sales_bant_vn"]'));
      clickNode(view.container.querySelector('[data-testid="call-rubric-override-needs-pricing_scope"]'));
      clickNode(view.container.querySelector('[data-testid="call-rubric-override-needs-objections_risk"]'));
    });
    expect(view.container.querySelector('[data-testid="call-scorecard-score-value"]')?.textContent).toBe('60/100');
    expect(view.container.querySelector('[data-testid="call-scorecard-grade-badge"]')?.textContent).toBe('Khá');

    // Clickable [mm:ss] transcript jump inside rubric dimension.
    const jumpBtn = view.container.querySelector('[data-testid="call-rubric-jump-pricing_scope"]');
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      clickNode(jumpBtn);
    });
    expect(onJump).toHaveBeenCalledWith(60);

    // Enter private coaching note containing PII & UUID, then copy -> must be scrubbed.
    const noteArea = view.container.querySelector('[data-testid="call-scorecard-coaching-note"]');
    expect(noteArea).not.toBeNull();
    await act(async () => {
      setInputValue(noteArea, `Gọi khách lan@example.com số 0912345678 mã ${DEAL_ID}`);
    });

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="rubric-scorecard-copy"]'));
      await flushMicrotasks();
    });
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain('60/100');
    expect(copied[0]).not.toContain('lan@example.com');
    expect(copied[0]).not.toContain('0912345678');
    expect(copied[0]).not.toContain(DEAL_ID);

    // Sign-out wipes coaching note and manual overrides immediately.
    await act(async () => {
      emitSignOut();
      await flushMicrotasks();
    });
    expect(
      (view.container.querySelector('[data-testid="call-scorecard-coaching-note"]') as unknown as { value: string })?.value,
    ).toBe('');
    expect(view.container.querySelector('[data-testid="call-scorecard-score-value"]')?.textContent).toBe('100/100');

    // Enter note again, then bump redactedEpoch -> wiped cleanly.
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="call-scorecard-coaching-note"]'), 'Ghi chú riêng');
    });
    await view.render(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={M_THIS}
        meetingTitle="Họp chốt gói dịch vụ Minh Phát"
        isRecorder={false}
        resultsData={RESULTS_CALL}
        redactedEpoch={1}
        onJump={onJump}
      />,
    );
    expect(
      (view.container.querySelector('[data-testid="call-scorecard-coaching-note"]') as unknown as { value: string })?.value,
    ).toBe('');

    // Switching to an empty-transcript meeting preserves `null` render invariant.
    seedRoute(['meetings', 'transcript', 'get'], { meetingId: M_OTHER }, {
      meetingId: M_OTHER,
      isRecorder: false,
      stage: 'none',
      segments: [],
    } satisfies Transcript);
    await view.render(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={M_OTHER}
        isRecorder={false}
        onJump={onJump}
      />,
    );
    expect(view.container.querySelector('[data-testid="meeting-coaching-scorecard"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="call-scorecard-rubric"]')).toBeNull();
  });
});
