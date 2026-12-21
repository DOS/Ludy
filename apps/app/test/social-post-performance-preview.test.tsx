// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for #10272: quick per-post performance preview, deterministic "Noi bat"/"Top" indicator,
// accessible breakdown popover, zero wasted RPC calls when no published posts are visible, and wiring across
// PostRow, Calendar Chip & DayDialog, and SocialBoard.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, createContext, createElement, isValidElement, useContext, useState, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SocialPostPerformance } from '@ludy/kernel-contract';
import type { Locale } from '../src/i18n/locale.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { calendarGroups, calendarItems, type CalendarPost } from '../src/lib/social-calendar.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const harness = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  forPostsCalls: [] as Array<{ postIds: string[] }>,
  forPostsResponse: [] as SocialPostPerformance[],
  aiEnabled: false,
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ aiEnabled: harness.aiEnabled }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/org-modules.ts')>()),
  installedModules: () => ['social'],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: { children?: ReactNode; to?: string; params?: Record<string, string>; search?: Record<string, string> } & Record<string, unknown>) => {
    const resolved = Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to ?? '#');
    const query = search && Object.keys(search).length > 0 ? `?${new URLSearchParams(search).toString()}` : '';
    return createElement('a', { href: `${resolved}${query}`, ...rest }, children);
  },
  useNavigate: () => () => undefined,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  harness.queryClient = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            const queryKey = opts?.input ? [...path, opts.input] : path;
            return {
              queryKey,
              queryFn: () => {
                if (joined === 'social.metrics.forPosts') {
                  harness.forPostsCalls.push(opts?.input as { postIds: string[] });
                  return Promise.resolve(harness.forPostsResponse);
                }
                if (joined === 'org.get') return Promise.resolve({ role: 'admin', members: [] });
                if (joined === 'conversations.postCounts') return Promise.resolve({ counts: [] });
                return Promise.resolve([]);
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: harness.queryClient,
    errorMessage: (e: unknown) => String(e),
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) =>
    isValidElement(render) ? cloneElement(render as ReactElement<Record<string, unknown>>, rest, children) : <span {...rest}>{children}</span>,
  TooltipContent: () => null,
}));

vi.mock('@ludy/ui/components/popover', () => {
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({ open, onOpenChange, children }: { open?: boolean; onOpenChange?: (v: boolean) => void; children?: ReactNode }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open: isOpen, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      const onKeyDown = (e: { key?: string; preventDefault?: () => void }) => {
        if (e.key === 'Escape' && ctx.open) {
          e.preventDefault?.();
          ctx.setOpen(false);
        }
      };
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, 'aria-expanded': ctx.open, onClick, onKeyDown }, children);
      }
      return (
        <button type="button" aria-expanded={ctx.open} onClick={onClick} onKeyDown={onKeyDown} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({
      children,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      container: _container,
      ...rest
    }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div role="dialog" {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <h4 {...rest}>{children}</h4>,
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({
    children,
    showCloseButton: _s,
    initialFocus: _i,
    closeLabel: _c,
    ...rest
  }: { children?: ReactNode; showCloseButton?: boolean; initialFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <h3 {...rest}>{children}</h3>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

const {
  PostPerformanceProvider,
  SocialPostPerformancePreview,
  chunkPostIds,
  formatCompactCount,
  primaryReachMetric,
  publishedPostIdsOf,
} = await import('../src/components/social-post-performance-preview.tsx');
const { PostRow } = await import('../src/routes/social.tsx');
const { Chip, DayDialog } = await import('../src/components/social-calendar.tsx');
const { SocialBoard } = await import('../src/components/social-board.tsx');

const C1 = '10000000-0000-4000-8000-000000000001';
const C2 = '10000000-0000-4000-8000-000000000002';
const P1 = '20000000-0000-4000-8000-000000000001';
const P2 = '20000000-0000-4000-8000-000000000002';
const P3 = '20000000-0000-4000-8000-000000000003';
const V1 = '30000000-0000-4000-8000-000000000001';
const V2 = '30000000-0000-4000-8000-000000000002';

const NAMES = new Map([
  [C1, 'Fanpage Hoa Mai'],
  [C2, 'Instagram Hoa Mai'],
]);

function makePost(id: string, status: 'published' | 'draft' | 'in_review', opts?: { outperforming?: boolean; body?: string }) {
  return {
    id,
    body: opts?.body ?? 'Bai dang quang ba mua xuan',
    title: null,
    linkUrl: null,
    media: [],
    evergreenDays: null,
    repostOf: null,
    recurrence: null,
    recurrenceCount: 0,
    recurrenceSourceId: null,
    textVariations: [],
    textVariationNext: 0,
    timeZone: 'Asia/Ho_Chi_Minh',
    scheduledAt: '2026-12-10T03:00:00.000Z',
    revision: 1,
    status,
    origin: 'human',
    tainted: false,
    authorUserId: null,
    assigneeUserId: null,
    dueAt: null,
    createdAt: '2026-12-10T02:00:00.000Z',
    updatedAt: '2026-12-10T03:00:00.000Z',
    labelIds: [] as string[],
    openComments: 0,
    archivedAt: null,
    archivedBy: null,
    variants: [
      {
        id: `${V1.slice(0, -1)}${id.slice(-1)}`,
        connectionId: C1,
        provider: 'facebook_page',
        position: 0,
        overrides: { body: null, title: null, linkUrl: null },
        ownMedia: false,
        effective: { body: opts?.body ?? 'Bai dang quang ba mua xuan', title: null, linkUrl: null },
        media: [],
        settings: {},
        revision: 1,
        contentHash: `sha256:${'a'.repeat(64)}`,
        status,
        effectiveAt: '2026-12-10T03:00:00.000Z',
        queueSlotAt: null,
        commentStatus: null,
        pinStatus: null,
        gateStatus: null,
        playlistStatus: null,
        threadStatus: null,
        queuePaused: false,
        attempt: 1,
        externalUrl: status === 'published' ? 'https://facebook.com/post/1' : null,
        externalPostId: status === 'published' ? `ext-${id}` : null,
        publishedAt: status === 'published' ? '2026-12-10T03:00:00.000Z' : null,
        outperforming: Boolean(opts?.outperforming),
        removedAt: null,
        removedBy: null,
        removeReason: null,
        removal: null,
        liveEdit: null,
        error: null,
        issues: [],
        bannedWords: [],
        bannedWordsStatus: 'not_checked' as const,
        duplicateOf: null,
        latestDecision: null,
        checklist: [],
        review: { required: 1, approvedBy: [], fourEyes: false, client: false, clientVerdict: null },
      },
    ],
  } as unknown as CalendarPost;
}

const SAMPLE_PERF: SocialPostPerformance = {
  postId: P1,
  impressions: 2400,
  reach: 1500,
  views: 800,
  reactions: 60,
  comments: 15,
  shares: 10,
  saves: 5,
  clicks: 12,
  shortLinkClicks: 18,
  engagement: 102,
  engagementRate: { rate: 102 / 1500, basis: 'reach', engagement: 102, denominator: 1500 },
  outperforming: true,
  capturedAt: '2026-12-11T09:30:00.000Z',
  hasMetrics: true,
  variants: [
    {
      variantId: V1,
      connectionId: C1,
      provider: 'facebook_page',
      channelName: 'Fanpage Hoa Mai',
      outperforming: true,
      metrics: { reach: 1000, impressions: 1600, reactions: 40, comments: 10, shares: 8, saves: 2, clicks: 10 },
      shortLinkClicks: 12,
      capturedAt: '2026-12-11T09:30:00.000Z',
    },
    {
      variantId: V2,
      connectionId: C2,
      provider: 'instagram',
      channelName: 'Instagram Hoa Mai',
      outperforming: false,
      metrics: { reach: 500, views: 800, reactions: 20, comments: 5, shares: 2, saves: 3, clicks: 2 },
      shortLinkClicks: 6,
      capturedAt: '2026-12-11T08:00:00.000Z',
    },
  ],
};

const PENDING_PERF: SocialPostPerformance = {
  postId: P2,
  impressions: null,
  reach: null,
  views: null,
  reactions: null,
  comments: null,
  shares: null,
  saves: null,
  clicks: null,
  shortLinkClicks: null,
  engagement: null,
  engagementRate: null,
  outperforming: false,
  capturedAt: null,
  hasMetrics: false,
  variants: [
    {
      variantId: V2,
      connectionId: C1,
      provider: 'facebook_page',
      channelName: 'Fanpage Hoa Mai',
      outperforming: false,
      metrics: {},
      shortLinkClicks: null,
      capturedAt: null,
    },
  ],
};

const dom = createScopedDomHarness();

async function mount(node: ReactNode, locale: Locale = 'vi'): Promise<FakeDomNode> {
  setActiveLocale(locale);
  const body = dom.installScopedDom();
  const container = document.createElement('div') as unknown as FakeDomNode;
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  dom.setMountedRoot(root);
  await act(async () => {
    root.render(
      <QueryClientProvider client={harness.queryClient}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  return container;
}

function hasNestedInteractive(container: FakeDomNode): boolean {
  const buttons = container.querySelectorAll('button');
  for (const btn of buttons) {
    let cur = btn.parentNode;
    while (cur) {
      if (cur.tagName === 'A' || cur.tagName === 'BUTTON') return true;
      cur = cur.parentNode;
    }
  }
  return false;
}

describe('social post performance preview helpers (#10272)', () => {
  it('formats compact counts in vi and en, picks primary exposure metric, and chunks deduplicated IDs', () => {
    expect(formatCompactCount(420, 'vi')).toBe('420');
    expect(formatCompactCount(1500, 'vi')).toBe('1,5K');
    expect(formatCompactCount(1500, 'en')).toBe('1.5K');
    expect(formatCompactCount(12_400, 'en')).toBe('12K');
    expect(formatCompactCount(1_250_000, 'en')).toBe('1.3M');

    expect(primaryReachMetric({ reach: 100, views: 500, impressions: 900 })).toEqual({ kind: 'reach', value: 100 });
    expect(primaryReachMetric({ reach: null, views: 500, impressions: 900 })).toEqual({ kind: 'views', value: 500 });
    expect(primaryReachMetric({ reach: null, views: null, impressions: 900 })).toEqual({ kind: 'impressions', value: 900 });
    expect(primaryReachMetric({ reach: null, views: null, impressions: null })).toBeNull();

    const published = makePost(P2, 'published');
    const draft = makePost(P3, 'draft');
    const published1 = makePost(P1, 'published');
    expect(publishedPostIdsOf([published, draft, published1, published])).toEqual([P1, P2]);
    expect(publishedPostIdsOf([draft])).toEqual([]);
    expect(chunkPostIds([P2, P1, P2])).toEqual([[P1, P2]]);
    expect(chunkPostIds([])).toEqual([]);
  });
});

describe('SocialPostPerformancePreview mounted DOM & accessibility (#10272)', () => {
  beforeEach(() => {
    harness.queryClient.clear();
    harness.forPostsCalls.length = 0;
    harness.forPostsResponse = [];
    harness.aiEnabled = false;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('displays compact reach, engagement, ER%, and deterministic Noi bat/Top badge, and opens accessible per-channel popover', async () => {
    const published = makePost(P1, 'published', { outperforming: true });
    const container = await mount(
      <SocialPostPerformancePreview post={published} slug="hoa-mai" names={NAMES} performance={SAMPLE_PERF} mode="default" />,
      'vi',
    );

    const trigger = container.querySelector('[data-testid="post-performance-trigger"]')!;
    expect(trigger).toBeTruthy();
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.className).toContain('max-md:min-h-11');
    expect(trigger.className).toContain('max-md:min-w-11');
    expect(trigger.getAttribute('aria-label')).toContain('Nổi bật');
    expect(trigger.textContent).toContain('Nổi bật');
    expect(trigger.textContent).toContain('1,5K');
    expect(trigger.textContent).toContain('102');
    expect(trigger.textContent).toContain('6,8%');
    expect(container.querySelector('[data-testid="post-performance-popover"]')).toBeNull();
    // Deterministic with AI off: zero coworker chat UI.
    expect(container.textContent).not.toContain('Hỏi Uy');

    // Open popover on click.
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', bubbles: true });
    });
    const popover = container.querySelector('[data-testid="post-performance-popover"]')!;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('Hiệu suất bài đăng');
    expect(popover.textContent).toContain('Fanpage Hoa Mai');
    expect(popover.textContent).toContain('Instagram Hoa Mai');
    expect(popover.textContent).toContain('18');
    const channelRows = popover.querySelectorAll('[data-testid="post-performance-channel-row"]');
    expect(channelRows).toHaveLength(2);
    // Links to post detail and Reports.
    const links = popover.querySelectorAll('a').map((a) => a.getAttribute('href'));
    expect(links).toContain(`/hoa-mai/social/${P1}`);
    expect(links).toContain('/hoa-mai/reports?area=posts');

    // Escape closes popover cleanly.
    await act(async () => {
      trigger.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    });
    expect(container.querySelector('[data-testid="post-performance-popover"]')).toBeNull();
  });

  it('renders English copy ("Top", "Post performance") and handles pending/no-metrics state cleanly by mode', async () => {
    const published = makePost(P1, 'published', { outperforming: true });
    const enContainer = await mount(
      <SocialPostPerformancePreview post={published} slug="hoa-mai" names={NAMES} performance={SAMPLE_PERF} mode="default" />,
      'en',
    );
    expect(enContainer.querySelector('[data-testid="post-outperforming-badge"]')?.textContent).toContain('Top');
    expect(enContainer.textContent).toContain('1.5K');
    expect(enContainer.textContent).toContain('6.8%');
    await dom.teardownScopedDom();

    // Pending state on default mode shows quiet pending indicator; compact and chip modes hide empty noise.
    const pendingPost = makePost(P2, 'published');
    const defaultPending = await mount(
      <SocialPostPerformancePreview post={pendingPost} slug="hoa-mai" names={NAMES} performance={PENDING_PERF} mode="default" />,
      'vi',
    );
    expect(defaultPending.querySelector('[data-testid="post-performance-pending"]')?.textContent).toContain('Chưa có số liệu');
    await dom.teardownScopedDom();

    const chipPending = await mount(
      <SocialPostPerformancePreview post={pendingPost} slug="hoa-mai" names={NAMES} performance={PENDING_PERF} mode="chip-month" />,
      'vi',
    );
    expect(chipPending.querySelector('[data-testid="post-performance-trigger"]')).toBeNull();
    expect(chipPending.querySelector('[data-testid="post-performance-pending"]')).toBeNull();
    await dom.teardownScopedDom();

    // Non-preview-only metrics never emit an empty trigger button or blank aria-label.
    const nonPreviewPerf: SocialPostPerformance = {
      ...PENDING_PERF,
      hasMetrics: true,
      variants: [
        {
          variantId: V2,
          connectionId: C1,
          provider: 'instagram',
          channelName: 'Instagram Hoa Mai',
          outperforming: false,
          metrics: { replies: 4, exits: 12 },
          shortLinkClicks: null,
          capturedAt: '2026-12-11T08:00:00.000Z',
        },
      ],
    };
    const nonPreviewContainer = await mount(
      <SocialPostPerformancePreview post={pendingPost} slug="hoa-mai" names={NAMES} performance={nonPreviewPerf} mode="chip-condensed" />,
      'vi',
    );
    expect(nonPreviewContainer.querySelector('[data-testid="post-performance-trigger"]')).toBeNull();
    await dom.teardownScopedDom();

    // Short-link-clicks-only post uses link-clicks testid and localized aria-label (not engagement heart).
    const clicksOnlyPerf: SocialPostPerformance = {
      ...PENDING_PERF,
      shortLinkClicks: 14,
      hasMetrics: true,
      variants: [
        {
          variantId: V2,
          connectionId: C1,
          provider: 'facebook_page',
          channelName: 'Fanpage Hoa Mai',
          outperforming: false,
          metrics: {},
          shortLinkClicks: 14,
          capturedAt: null,
        },
      ],
    };
    const clicksContainer = await mount(
      <SocialPostPerformancePreview post={pendingPost} slug="hoa-mai" names={NAMES} performance={clicksOnlyPerf} mode="default" />,
      'vi',
    );
    expect(clicksContainer.querySelector('[data-testid="post-performance-clicks"]')?.textContent).toContain('14');
    expect(clicksContainer.querySelector('[data-testid="post-performance-trigger"]')?.getAttribute('aria-label')).toContain('14 lượt bấm liên kết');
  });

  it('issues ZERO social.metrics.forPosts RPC calls when no published posts are visible (Drafts/Review)', async () => {
    const draft = makePost(P2, 'draft');
    const review = makePost(P3, 'in_review');
    await mount(
      <PostPerformanceProvider slug="hoa-mai" posts={[draft, review]}>
        <PostRow post={draft} slug="hoa-mai" names={NAMES} labels={[]} />
        <PostRow post={review} slug="hoa-mai" names={NAMES} labels={[]} />
      </PostPerformanceProvider>,
      'vi',
    );
    expect(harness.forPostsCalls).toHaveLength(0);
  });

  it('batches 1 RPC call across PostRow, Calendar Chip, DayDialog, and SocialBoard with zero nested interactive controls', async () => {
    harness.forPostsResponse = [SAMPLE_PERF];
    const p1 = makePost(P1, 'published', { outperforming: true });
    const pDraft = makePost(P2, 'draft');
    const group = calendarGroups(calendarItems([p1]))[0]!;

    const container = await mount(
      <PostPerformanceProvider slug="hoa-mai" posts={[p1, pDraft]}>
        <PostRow post={p1} slug="hoa-mai" names={NAMES} labels={[]} />
        <Chip
          group={group}
          slug="hoa-mai"
          names={NAMES}
          draggable={false}
          picked={null}
          onToggle={() => undefined}
          onDragStart={() => undefined}
          onDragEnd={() => undefined}
          onPlan={null}
          menu="changeDate"
          condensed
        />
        <Chip
          group={group}
          slug="hoa-mai"
          names={NAMES}
          draggable={false}
          picked={false}
          onToggle={() => undefined}
          onDragStart={() => undefined}
          onDragEnd={() => undefined}
          onPlan={null}
          menu="changeDate"
        />
        <DayDialog
          title="Thu 5, 10/12"
          groups={[group]}
          slug="hoa-mai"
          names={NAMES}
          editing={false}
          actions={() => null}
          onClose={() => undefined}
        >
          {null}
        </DayDialog>
      </PostPerformanceProvider>,
      'vi',
    );

    // Exactly 1 batched RPC call for only the published post P1 (draft P2 excluded).
    expect(harness.forPostsCalls).toEqual([{ postIds: [P1] }]);
    expect(container.querySelectorAll('[data-testid="post-performance-trigger"]').length).toBeGreaterThanOrEqual(3);
    // Bulk-selected Chip renders non-interactive strip instead of nested button.
    expect(container.querySelector('[data-testid="post-performance-strip"]')).toBeTruthy();
    expect(hasNestedInteractive(container)).toBe(false);
    await dom.teardownScopedDom();

    // SocialBoard issues 1 batched call and renders performance preview on published card.
    harness.forPostsCalls.length = 0;
    harness.queryClient.clear();
    const boardContainer = await mount(
      <SocialBoard posts={[p1, pDraft]} slug="hoa-mai" names={NAMES} labels={[]} canWrite canDecide />,
      'vi',
    );
    expect(harness.forPostsCalls).toEqual([{ postIds: [P1] }]);
    expect(boardContainer.querySelector('[data-testid="post-performance-trigger"]')?.textContent).toContain('Nổi bật');
    expect(hasNestedInteractive(boardContainer)).toBe(false);
  });
});
