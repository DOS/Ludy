// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Cross-Meeting Knowledge Search Workbench, MeetingKnowledgePage route,
// and MeetingSearch 1-click workbench entrypoint (#12524): verifies submit-only bounded 4-RPC
// execution (0 RPCs on keystroke), viewer 0-RPC block, error data & cache clearing, Payment Promise
// badges, diacritic highlight marks, direct jump links, 50-meeting reel cap, plain brief copy (AI off),
// and ADR-0047 draft exclusion from Vy synthesis prompts.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HIGHLIGHT_REEL_MEETING_IDS_MAX,
  type DecisionRegister,
  type HighlightReel,
  type MeetingListItem,
  type MeetingSearchResult,
  type OpenActionItemsResponse,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '01900000-0000-7000-8000-000000000101';
const M2 = '01900000-0000-7000-8000-000000000102';
const M3 = '01900000-0000-7000-8000-000000000103';
const ACT1 = '11111111-1111-4111-8111-111111111101';
const HL1 = '22222222-2222-4222-8222-222222222201';
const SEG1 = '33333333-3333-4333-8333-333333333301';
const SEG_DRAFT = '33333333-3333-4333-8333-333333333302';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  params: { slug: 'acme' } as Record<string, unknown>,
  search: {} as Record<string, unknown>,
  navigateCalls: [] as Array<Record<string, unknown>>,
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  decisionsData: {
    rows: [],
    hasMore: false,
    series: [],
    deals: [],
    projects: [],
    dealOptions: [],
    projectOptions: [],
  } as DecisionRegister,
  actionsData: {
    rows: [],
    hasMore: false,
    totalOpen: 0,
    overdueCount: 0,
    partyOptions: [],
    dealOptions: [],
    projectOptions: [],
  } as OpenActionItemsResponse,
  highlightsData: { items: [], truncated: false } as HighlightReel,
  quotesData: { hits: [], hasMore: false, capped: false } as MeetingSearchResult,
  meetingsData: [] as MeetingListItem[],
  errors: {
    decisions: null as Error | null,
    actions: null as Error | null,
    highlights: null as Error | null,
    quotes: null as Error | null,
    meetings: null as Error | null,
  },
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
                  return { orgId: 'org-acme', slug: 'acme', role: state.orgRole };
                }
                state.rpcCalls.push({ route, input: opts?.input });
                if (route === 'meetings.decisions.list') {
                  if (state.errors.decisions) throw state.errors.decisions;
                  return state.decisionsData;
                }
                if (route === 'meetings.actionItems.openList') {
                  if (state.errors.actions) throw state.errors.actions;
                  return state.actionsData;
                }
                if (route === 'meetings.highlight.listReel') {
                  if (state.errors.highlights) throw state.errors.highlights;
                  return state.highlightsData;
                }
                if (route === 'meetings.search') {
                  if (state.errors.quotes) throw state.errors.quotes;
                  return state.quotesData;
                }
                if (route === 'meetings.list') {
                  if (state.errors.meetings) throw state.errors.meetings;
                  return state.meetingsData;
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

const { MeetingKnowledgeWorkbench } = await import('../src/components/meeting-knowledge-workbench.tsx');
const { MeetingKnowledgePage } = await import('../src/routes/meeting-knowledge.tsx');
const { MeetingSearch } = await import('../src/components/meeting-search.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode | null | undefined): void {
  if (!form) throw new Error('Expected form node to submit');
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function seedSampleData(): void {
  state.decisionsData = {
    rows: [
      {
        meetingId: M1,
        meetingTitle: 'Họp chốt hợp đồng Q4',
        heldAt: '2026-12-03T03:00:00.000Z',
        heldOn: '2026-12-03',
        seriesId: null,
        position: 1,
        text: 'Khách hẹn thanh toán 50.000.000 VND vào ngày 15/12/2026',
      },
    ],
    hasMore: false,
    series: [],
    deals: [],
    projects: [],
    dealOptions: [],
    projectOptions: [],
  };
  state.actionsData = {
    rows: [
      {
        id: ACT1,
        meetingId: M2,
        meetingTitle: 'Họp công nợ tháng 12',
        heldAt: '2026-12-04T03:00:00.000Z',
        title: 'Gửi xác nhận thanh toán đợt 1 cho khách',
        who: 'Chị Lan',
        whoUserId: null,
        assigneeSeat: null,
        when: '2026-12-10',
        whenDate: '2026-12-10',
        overdue: false,
        assigned: false,
        taskStatus: null,
        flags: [],
        clean: false,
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
  };
  state.highlightsData = {
    items: [
      {
        highlightId: HL1,
        meetingId: M1,
        meetingTitle: 'Họp chốt hợp đồng Q4',
        meetingStartedAt: '2026-12-03T03:00:00.000Z',
        startSeconds: 90,
        endSeconds: 105,
        clipEndSeconds: 110,
        quote: 'Đã chốt thanh toán chuyển khoản đợt 1 ngày 15/12/2026',
        speakerLabel: 'Anh Tuấn',
        captionSegments: [],
        mine: true,
        markedBy: null,
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 1200,
      },
    ],
    truncated: false,
  };
  state.quotesData = {
    hits: [
      {
        meetingId: M3,
        meetingTitle: 'Họp giao ban tuần',
        heldAt: '2026-12-05T03:00:00.000Z',
        segmentId: SEG1,
        startSeconds: 45,
        speakerLabel: 'Chị Hoa',
        text: 'Tiến độ thanh toán đợt 1 đúng hạn',
        stage: 'published',
      },
      {
        meetingId: M3,
        meetingTitle: 'Họp giao ban tuần',
        heldAt: '2026-12-05T03:00:00.000Z',
        segmentId: SEG_DRAFT,
        startSeconds: 60,
        speakerLabel: 'Chị Hoa',
        text: 'PRIVATE_DRAFT_SECRET về thanh toán nội bộ',
        stage: 'draft',
      },
    ],
    hasMore: false,
    capped: false,
  };
}

describe('MeetingKnowledgeWorkbench and MeetingKnowledgePage (#12524)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.queryClient.clear();
    state.rpcCalls.length = 0;
    state.navigateCalls.length = 0;
    state.vyPrompts.length = 0;
    state.params = { slug: 'acme' };
    state.search = {};
    state.orgRole = 'member';
    state.errors = { decisions: null, actions: null, highlights: null, quotes: null, meetings: null };
    state.decisionsData = {
      rows: [],
      hasMore: false,
      series: [],
      deals: [],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    };
    state.actionsData = {
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    };
    state.highlightsData = { items: [], truncated: false };
    state.quotesData = { hits: [], hasMore: false, capped: false };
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

  it('executes 0 RPCs on keystrokes and fires at most 4 bounded parallel RPCs only on explicit submit', async () => {
    seedSampleData();
    const view = mount(<MeetingKnowledgeWorkbench slug="acme" role="member" />);
    await view.render();
    await flushMicrotasks();

    // Idle state: 0 RPCs fired.
    expect(state.rpcCalls).toHaveLength(0);
    expect(view.container.querySelector('[data-testid="knowledge-idle-state"]')).not.toBeNull();

    // Typing keystrokes fires 0 RPCs; submitting punctuation-only input ('??') also fires 0 RPCs.
    const input = view.container.querySelector('[data-testid="knowledge-search-input"]')!;
    const form = view.container.querySelector('form')!;
    await act(async () => {
      setFieldValue(input, '??');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(state.rpcCalls).toHaveLength(0);
    expect(view.container.textContent).toContain('Nhập ít nhất 2 ký tự');

    await act(async () => {
      setFieldValue(input, 't');
      setFieldValue(input, 'th');
      setFieldValue(input, 'thanh toan');
      await flushMicrotasks();
    });
    expect(state.rpcCalls).toHaveLength(0);

    // Explicit submit fires exactly 5 bounded parallel RPCs (4 knowledge sources + meetings.list metadata).
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(state.rpcCalls).toHaveLength(5);
    expect(state.rpcCalls.map((c) => c.route).sort()).toEqual([
      'meetings.actionItems.openList',
      'meetings.decisions.list',
      'meetings.highlight.listReel',
      'meetings.list',
      'meetings.search',
    ]);

    // Unified hits render with Payment Promise badges, diacritic highlight marks, and exact jump links.
    const items = view.container.querySelectorAll('[data-testid="knowledge-hit-item"]');
    expect(items).toHaveLength(5);
    expect(view.container.querySelectorAll('[data-testid="knowledge-payment-promise-badge"]').length).toBeGreaterThanOrEqual(2);
    expect(view.container.querySelectorAll('mark').length).toBeGreaterThanOrEqual(4);

    const jumpHrefs = [...view.container.querySelectorAll('[data-testid="knowledge-hit-jump"]')].map((a) =>
      a.getAttribute('href'),
    );
    expect(jumpHrefs).toContain(`/acme/meetings/${M1}?tab=summary`);
    expect(jumpHrefs).toContain(`/acme/meetings/${M2}?tab=summary`);
    expect(jumpHrefs).toContain(`/acme/meetings/${M1}?tab=transcript&hl=${HL1}&clip=90-110&t=90`);
    expect(jumpHrefs).toContain(`/acme/meetings/${M3}?seg=${SEG1}&t=45`);

    // Client-side artifact filter chips filter without firing any extra RPCs.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="knowledge-filter-payment_promise"]'));
    });
    expect(state.rpcCalls).toHaveLength(5);
    expect(view.container.querySelector('[data-testid="knowledge-filter-payment_promise"]')?.getAttribute('aria-pressed')).toBe('true');
    const filteredItems = view.container.querySelectorAll('[data-testid="knowledge-hit-item"]');
    expect(filteredItems.length).toBeGreaterThanOrEqual(2);
    expect([...filteredItems].every((el) => el.getAttribute('data-payment-promise') === 'true')).toBe(true);
  });

  it('blocks viewer role with 0 RPC calls in both MeetingKnowledgePage and MeetingKnowledgeWorkbench', async () => {
    seedSampleData();
    state.orgRole = 'viewer';
    state.search = { q: 'thanh toan' };

    const pageView = mount(<MeetingKnowledgePage />);
    await pageView.render();
    await flushMicrotasks();

    expect(state.rpcCalls).toHaveLength(0);
    expect(pageView.container.querySelector('[data-testid="knowledge-page-viewer-denied"]')).not.toBeNull();
    expect(pageView.container.textContent).toContain('Không có quyền truy cập Trung tâm tri thức');

    const directView = mount(<MeetingKnowledgeWorkbench slug="acme" role="viewer" initialQuery="thanh toan" />);
    await directView.render();
    await flushMicrotasks();

    expect(state.rpcCalls).toHaveLength(0);
    expect(directView.container.querySelector('[data-testid="knowledge-viewer-denied"]')).not.toBeNull();
  });

  it('clears stale hits from DOM and QueryClient cache when queries error and isolates org switches', async () => {
    seedSampleData();
    const view = mount(<MeetingKnowledgeWorkbench slug="org-a" role="member" initialQuery="thanh toan" />);
    await view.render();
    await flushMicrotasks();

    expect(view.container.querySelectorAll('[data-testid="knowledge-hit-item"]')).toHaveLength(5);
    expect(view.container.textContent).toContain('Khách hẹn thanh toán');

    // Simulate access revocation on refetch: all 5 queries fail -> stale hits vanish and cache data becomes undefined.
    state.errors = {
      decisions: new Error('Forbidden'),
      actions: new Error('Forbidden'),
      highlights: new Error('Forbidden'),
      quotes: new Error('Forbidden'),
      meetings: new Error('Forbidden'),
    };
    await act(async () => {
      await state.queryClient.invalidateQueries();
      await flushMicrotasks();
    });

    expect(view.container.querySelectorAll('[data-testid="knowledge-hit-item"]')).toHaveLength(0);
    expect(view.container.textContent).not.toContain('Khách hẹn thanh toán');
    expect(view.container.querySelector('[data-testid="load-error"]')).not.toBeNull();

    for (const q of state.queryClient.getQueryCache().getAll()) {
      expect(q.state.data).toBeUndefined();
    }

    // Switching org slug resets state cleanly with 0 leaks from org-a.
    state.errors = { decisions: null, actions: null, highlights: null, quotes: null, meetings: null };
    await view.render(<MeetingKnowledgeWorkbench slug="org-b" role="member" />);
    await flushMicrotasks();
    expect(view.container.querySelector('[data-testid="knowledge-idle-state"]')).not.toBeNull();
    expect(view.container.textContent).not.toContain('Khách hẹn thanh toán');
  });

  it('reconciles query and filter state when same-org URL search props change (Back/Forward)', async () => {
    seedSampleData();
    const view = mount(
      <MeetingKnowledgeWorkbench slug="acme" role="member" initialQuery="thanh toan" initialType="decision" />,
    );
    await view.render();
    await flushMicrotasks();

    expect(view.container.querySelector('[data-testid="knowledge-filter-decision"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(state.rpcCalls).toHaveLength(5);

    // Navigate within the same org to a different query & filter tab.
    await view.render(
      <MeetingKnowledgeWorkbench slug="acme" role="member" initialQuery="chiet khau" initialType="payment_promise" />,
    );
    await flushMicrotasks();

    expect(view.container.querySelector('[data-testid="knowledge-search-input"]')?.value).toBe('chiet khau');
    expect(view.container.querySelector('[data-testid="knowledge-filter-payment_promise"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(state.rpcCalls).toHaveLength(10);
  });

  it('copies plain-text brief with AI off, caps Compile Reel at 50 meetings, and excludes draft hits from Vy synthesis', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });

    seedSampleData();
    // Add 55 distinct meetings with matching highlights to verify the 50-meeting reel cap.
    const extraHighlights = Array.from({ length: HIGHLIGHT_REEL_MEETING_IDS_MAX + 5 }, (_, idx) => {
      const hex = (idx + 200).toString(16).padStart(12, '0');
      return {
        highlightId: `22222222-2222-4222-8222-${hex}`,
        meetingId: `01900000-0000-7000-8000-${hex}`,
        meetingTitle: `Họp dự án ${idx + 1}`,
        meetingStartedAt: '2026-12-02T03:00:00.000Z',
        startSeconds: 30,
        endSeconds: 45,
        clipEndSeconds: 50,
        quote: `Thống nhất tiến độ thanh toán hạng mục ${idx + 1} ngày 20/12/2026`,
        speakerLabel: 'Anh Tuấn',
        captionSegments: [],
        mine: true,
        markedBy: null,
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 900,
      };
    });
    state.highlightsData = {
      ...state.highlightsData,
      items: [...state.highlightsData.items, ...extraHighlights],
    };

    const view = mount(<MeetingKnowledgeWorkbench slug="acme" role="member" initialQuery="thanh toan" />);
    await view.render();
    await flushMicrotasks();

    // Compile Reel link caps highlight-backed meetingIds strictly at 50.
    const reelLink = view.container.querySelector('[data-testid="knowledge-compile-reel"]')!;
    const reelHref = reelLink.getAttribute('href') ?? '';
    const reelIds = new URL(`https://app.ludy.vn${reelHref}`).searchParams.get('meetingIds')?.split(',') ?? [];
    expect(reelIds).toHaveLength(HIGHLIGHT_REEL_MEETING_IDS_MAX);
    expect(view.container.querySelector('[data-testid="knowledge-reel-capped"]')).not.toBeNull();

    // Copy plain brief works deterministically with AI off.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="knowledge-copy-brief"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('Bản tóm tắt tri thức cuộc họp');
    expect(copied).not.toContain(M1);
    expect(view.container.querySelector('[data-testid="knowledge-copy-status"]')?.textContent).toContain(
      'Đã sao chép bản tóm tắt',
    );

    // Vy synthesis dispatches prompt strictly excluding draft hits (PRIVATE_DRAFT_SECRET) and discloses truncation.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="knowledge-synthesize-vy"]'));
    });
    expect(state.vyPrompts).toHaveLength(1);
    expect(state.vyPrompts[0]?.prompt).toContain('Khách hẹn thanh toán');
    expect(state.vyPrompts[0]?.prompt).not.toContain('PRIVATE_DRAFT_SECRET');
    const vyStatusText = view.container.querySelector('[data-testid="knowledge-vy-status"]')?.textContent ?? '';
    expect(vyStatusText).toContain('Đã tự động loại 1 trích dẫn bản nháp');
    expect(vyStatusText).toContain('Đã gửi');
  });

  it('discloses truncated sources in both empty and non-empty views and omits Compile Reel when no highlights match', async () => {
    state.highlightsData = { items: [], truncated: true };
    const emptyView = mount(<MeetingKnowledgeWorkbench slug="acme" role="member" initialQuery="thanh toan" />);
    await emptyView.render();
    await flushMicrotasks();

    const truncatedEmptyNotice = emptyView.container.querySelector('[data-testid="knowledge-truncated-notice"]');
    expect(truncatedEmptyNotice).not.toBeNull();
    expect(truncatedEmptyNotice?.textContent).toContain('chỉ quét 50 đoạn gần nhất');
    expect(emptyView.container.textContent).toContain('Chưa thấy kết quả trong phạm vi đã quét');
    expect(emptyView.container.querySelector('[data-testid="knowledge-compile-reel"]')).toBeNull();

    // Non-empty results with only decisions (0 highlights) + truncated decisions/highlights must disclose truncation and hide Compile Reel.
    state.decisionsData = {
      ...state.decisionsData,
      hasMore: true,
      rows: [
        {
          meetingId: M1,
          meetingTitle: 'Họp chốt hợp đồng Q4',
          heldAt: '2026-12-03T03:00:00.000Z',
          heldOn: '2026-12-03',
          seriesId: null,
          position: 1,
          text: 'Khách hẹn thanh toán 50.000.000 VND vào ngày 15/12/2026',
        },
      ],
    };
    await emptyView.render(<MeetingKnowledgeWorkbench slug="org-b" role="member" initialQuery="thanh toan" />);
    await flushMicrotasks();

    expect(emptyView.container.querySelector('[data-testid="knowledge-compile-reel"]')).toBeNull();
    const partialNotice = emptyView.container.querySelector('[data-testid="knowledge-truncated-notice"]');
    expect(partialNotice?.textContent).toContain('Sổ quyết định');
    expect(partialNotice?.textContent).toContain('chỉ quét 50 đoạn gần nhất');
    expect(emptyView.container.querySelector('[data-testid="knowledge-summary"]')?.textContent).toContain(
      'Tìm thấy ít nhất 1 mục',
    );
  });

  it('keeps MeetingSearch compatible while exposing 1-click Knowledge Workbench link and quick artifact pills', async () => {
    const view = mount(<MeetingSearch slug="acme" />);
    await view.render();

    const input = view.container.querySelector('input[type="search"]')!;
    await act(async () => {
      setFieldValue(input, 'chiết khấu');
    });

    const openLink = view.container.querySelector('[data-testid="meeting-search-open-knowledge"]')!;
    expect(openLink.textContent).toContain('Mở Trung tâm tri thức');
    expect(openLink.getAttribute('href')).toBe('/acme/meetings/knowledge?q=chi%E1%BA%BFt+kh%E1%BA%A5u');

    const payPill = view.container.querySelector('[data-testid="meeting-search-knowledge-pill-payment_promise"]')!;
    expect(payPill.textContent).toContain('Hẹn thanh toán');
    const payUrl = new URL(`https://app.ludy.vn${payPill.getAttribute('href')}`);
    expect(payUrl.pathname).toBe('/acme/meetings/knowledge');
    expect(payUrl.searchParams.get('type')).toBe('payment_promise');
    expect(payUrl.searchParams.get('q')).toBe('chiết khấu');

    // Typing alone still triggers 0 search RPCs.
    expect(state.rpcCalls).toHaveLength(0);
  });
});
