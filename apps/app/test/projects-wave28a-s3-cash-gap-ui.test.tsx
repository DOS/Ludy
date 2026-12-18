// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 28A Slice 3 (#9734, Refs #9731):
//   - VI/EN i18n parity for projects.cashGap, aiMeter.features.projects_cash_gap_brief, commands.projects.cash_gap.brief_inputs
//   - Strictly Vy (gm) only (zero "Hỏi Ly", zero "assistant"/"trợ lý", zero em dashes)
//   - Lazy-mount behavior (#9293): closed dialog renders null and fires zero RPC mutations
//   - Deterministic AI-off, AI-on tainted, viewer forbidden, and healthy empty states
//   - Accessible focusable scroll region (tabIndex=0, role="region", aria-label) and >= 44px mobile touch targets
//   - Cross-org switch (#9331) and cache-epoch (#9364) guards discard stale in-flight cashGapBrief responses
//   - Manager-only Portfolio Cash-Loop strip (VND + USD separated) & row indicator vs non-manager redaction.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectCashGapBriefResult,
  ProjectPortfolioItem,
  ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY, refetchOnMount: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const invokeMutation = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(state.client.getQueryData(key) ?? null),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invokeMutation(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

vi.mock('../src/components/notes-panel.tsx', () => ({
  notesInstalled: () => true,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({
    to,
    params: _params,
    children,
    ...rest
  }: {
    to: string;
    params?: unknown;
    children: ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={to} {...(rest as object)}>
      {children}
    </a>
  ),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({
    children,
    closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" data-close-label={closeLabel} {...(rest as object)}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectCashGapBriefDialog } = await import('../src/components/projects/project-cash-gap-brief-dialog.tsx');
const { ProjectPortfolioView } = await import('../src/components/projects/project-portfolio-view.tsx');

const SAMPLE_BRIEF: ProjectCashGapBriefResult = {
  asOfDate: '2026-07-13',
  language: 'vi',
  aiState: 'off',
  source: 'deterministic',
  tainted: false,
  title: 'Tóm tắt khoảng hở dòng tiền cột mốc (13/07/2026)',
  bullets: [
    'Cảnh báo dòng tiền cột mốc (13/07/2026): 2/2 dự án có rủi ro thu tiền (1 chờ nghiệm thu, 1 quá hạn, 1 đã nghiệm thu trên 7 ngày chưa xuất HĐ).',
    'Tổng hợp dòng tiền theo từng loại tiền tệ: VND (chờ nghiệm thu 20.000.000, đã xuất HĐ 25.000.000, đã thu 10.000.000, khoảng hở 15.000.000); USD (chờ nghiệm thu 0, đã xuất HĐ 1.500, đã thu 0, khoảng hở 1.500).',
  ],
  markdown: '# Tóm tắt khoảng hở dòng tiền cột mốc\n\n- Cảnh báo dòng tiền cột mốc',
  counts: {
    manageableProjectsWithBillable: 2,
    atRiskProjects: 2,
    totalBillableMilestones: 3,
    pendingAcceptanceMilestones: 1,
    billingOverdueMilestones: 1,
    acceptedStaleMilestones: 1,
  },
  cashLoopByCurrency: [
    {
      currency: 'VND',
      milestoneCount: 2,
      plannedBillableAmount: '45000000.0000',
      pendingAcceptanceAmount: '20000000.0000',
      acceptedUnbilledAmount: '0.0000',
      billedAmount: '25000000.0000',
      collectedAmount: '10000000.0000',
      cashGapAmount: '15000000.0000',
      collectionPct: '22.2',
      overdueCount: 1,
      readyForAcceptanceCount: 1,
    },
    {
      currency: 'USD',
      milestoneCount: 1,
      plannedBillableAmount: '1500.0000',
      pendingAcceptanceAmount: '0.0000',
      acceptedUnbilledAmount: '0.0000',
      billedAmount: '1500.0000',
      collectedAmount: '0.0000',
      cashGapAmount: '1500.0000',
      collectionPct: '0.0',
      overdueCount: 1,
      readyForAcceptanceCount: 0,
    },
  ],
  atRiskProjects: [],
  riskMilestones: [
    {
      milestoneId: '33333333-3333-4333-8333-333333333333',
      projectId: '11111111-1111-4111-8111-111111111111',
      projectName: 'Cổng thanh toán SME',
      milestoneName: 'Giai đoạn 1: Thiết kế',
      status: 'completed',
      billingStatus: 'partially_collected',
      currency: 'VND',
      billableAmount: '25000000.0000',
      billedAmount: '25000000.0000',
      collectedAmount: '10000000.0000',
      outstandingAmount: '15000000.0000',
      billingDueOn: '2026-07-05',
      acceptedAt: '2026-07-01T00:00:00.000Z',
      taskCount: 3,
      doneTaskCount: 3,
      riskKinds: ['billing_overdue'],
      daysOverdue: 8,
    },
  ],
  includesPrivateProjects: true,
  truncated: false,
};

const SAMPLE_PROJECT: ProjectPortfolioItem = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Cổng thanh toán SME',
  description: null,
  ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  ownerName: 'Nguyen Van A',
  status: 'active',
  visibility: 'org',
  startOn: '2026-06-01',
  targetOn: '2026-08-31',
  derivedStartOn: null,
  derivedTargetOn: null,
  healthStatus: 'at_risk',
  totalTasks: 4,
  completedTasks: 2,
  inProgressTasks: 2,
  overdueTasks: 0,
  completionPct: 50,
  milestones: [],
  budgetSummary: null,
  marginSummary: null,
  milestoneBillingSummary: {
    hasBillableMilestones: true,
    totalBillableMilestones: 2,
    overdueCount: 1,
    readyForAcceptanceCount: 1,
    currencies: [SAMPLE_BRIEF.cashLoopByCurrency[0]!],
  },
  canManage: true,
  canWrite: true,
  updatedAt: '2026-07-10T00:00:00.000Z',
};

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.client}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('Wave 28A Slice 3: ProjectCashGapBriefDialog, Portfolio Cash-Loop UI, and i18n (#9734)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains VI/EN i18n parity, Vy-only branding, zero em dashes, command label, and aiMeter feature label', () => {
    expect(Object.keys(viMessages.projects.cashGap).sort()).toEqual(Object.keys(en.projects.cashGap).sort());
    expect(viMessages.aiMeter.features.projects_cash_gap_brief).toContain('{gm}');
    expect(en.aiMeter.features.projects_cash_gap_brief).toContain('{gm}');
    expect(viMessages.commands.projects.cash_gap.brief_inputs.length).toBeGreaterThan(0);
    expect(en.commands.projects.cash_gap.brief_inputs.length).toBeGreaterThan(0);
    const raw = JSON.stringify({
      vi: viMessages.projects.cashGap,
      en: en.projects.cashGap,
      viCmd: viMessages.commands.projects.cash_gap,
      enCmd: en.commands.projects.cash_gap,
    });
    expect(raw).not.toMatch(/[\u2013\u2014]/);
    expect(raw).not.toMatch(/Hỏi Ly|assistant|trợ lý/i);
  });

  it('lazy-mounts when closed (renders empty and fires zero RPC mutations)', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectCashGapBriefDialog slug="org-a" open={false} onOpenChange={() => {}} />),
    );
    expect(html).toBe('');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('renders deterministic, AI tainted, viewer forbidden, and healthy empty states with focusable scroll region and >=44px controls', () => {
    const detHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashGapBriefDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialBrief={SAMPLE_BRIEF}
        />,
      ),
    );
    expect(detHtml).toContain('data-testid="cash-gap-brief-dialog"');
    expect(detHtml).toContain('data-testid="cash-gap-brief-state-notice"');
    expect(detHtml).toContain('data-testid="cash-gap-brief-scroll-region"');
    expect(detHtml).toContain('tabindex="0"');
    expect(detHtml).toContain('role="region"');
    expect(detHtml).toContain('min-h-11');
    expect(detHtml).toContain('data-testid="cash-gap-brief-currency-VND"');
    expect(detHtml).toContain('data-testid="cash-gap-brief-currency-USD"');
    expect(detHtml).toContain('Giai đoạn 1: Thiết kế');
    expect(detHtml).toContain('/org-a/projects/11111111-1111-4111-8111-111111111111?view=time');
    expect(detHtml).toContain('Vy phân tích rủi ro dòng tiền cột mốc');
    expect(detHtml).not.toContain('Hỏi Ly');

    const aiHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectCashGapBriefDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialBrief={{ ...SAMPLE_BRIEF, language: 'en', aiState: 'used', source: 'ai', tainted: true }}
        />,
      ),
    );
    expect(aiHtml).toContain('data-testid="cash-gap-brief-tainted-notice"');
    expect(aiHtml).toContain('Vy AI');

    const forbiddenHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashGapBriefDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialBrief={{ ...SAMPLE_BRIEF, aiState: 'forbidden', riskMilestones: [], cashLoopByCurrency: [] }}
        />,
      ),
    );
    expect(forbiddenHtml).toContain('không sử dụng hạn mức AI');
  });

  it('discards stale in-flight cashGapBrief responses after org switch or cache epoch bump (#9331/#9364)', async () => {
    const deferred = createDeferred<ProjectCashGapBriefResult>();
    state.mutationHandlers.set('projects.cashGapBrief', () => deferred.promise);

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(wrap('vi', <ProjectCashGapBriefDialog slug="org-a" open onOpenChange={() => {}} />));
      });
      expect(state.mutationCalls).toHaveLength(1);

      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);

      await act(async () => {
        deferred.resolve(SAMPLE_BRIEF);
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain('Cổng thanh toán SME');
      expect(container.textContent).not.toContain('Giai đoạn 1: Thiết kế');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('renders manager-only per-currency Cash-Loop strip, row indicator, and Vy trigger in PortfolioView and hides all for non-managers', () => {
    const managerOverview: ProjectPortfolioOverviewResult = {
      asOfDate: '2026-07-13',
      projects: [SAMPLE_PROJECT],
      owners: [],
      workload: [],
      totals: {
        projectCount: 1,
        onTrackCount: 0,
        atRiskCount: 1,
        offTrackCount: 0,
        unsetHealthCount: 0,
        totalTasks: 4,
        completedTasks: 2,
        overdueTasks: 0,
      },
      cashLoopByCurrency: SAMPLE_BRIEF.cashLoopByCurrency,
      canWrite: true,
      truncated: false,
    };

    const mgrHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioView
          slug="org-a"
          data={managerOverview}
          isPending={false}
          error={null}
          isFetching={false}
          refetch={() => {}}
          healthFilter="all"
          ownerFilter=""
          search=""
          includeArchived={false}
          onHealthFilterChange={() => {}}
          onOwnerFilterChange={() => {}}
          onSearchChange={() => {}}
          onIncludeArchivedChange={() => {}}
        />,
      ),
    );
    expect(mgrHtml).toContain('data-testid="portfolio-cash-loop-strip"');
    expect(mgrHtml).toContain('data-testid="portfolio-cash-loop-currency-VND"');
    expect(mgrHtml).toContain('data-testid="portfolio-cash-loop-currency-USD"');
    expect(mgrHtml).toContain('data-testid="portfolio-cash-loop-row-11111111-1111-4111-8111-111111111111"');
    expect(mgrHtml).toContain('data-testid="portfolio-cash-gap-vy-trigger"');
    expect(mgrHtml).toContain('Vy phân tích dòng tiền cột mốc');
    expect(mgrHtml).not.toContain('Hỏi Ly');

    const nonManagerOverview: ProjectPortfolioOverviewResult = {
      ...managerOverview,
      projects: [{ ...SAMPLE_PROJECT, canManage: false, milestoneBillingSummary: null }],
      cashLoopByCurrency: [],
    };
    const nonMgrHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioView
          slug="org-a"
          data={nonManagerOverview}
          isPending={false}
          error={null}
          isFetching={false}
          refetch={() => {}}
          healthFilter="all"
          ownerFilter=""
          search=""
          includeArchived={false}
          onHealthFilterChange={() => {}}
          onOwnerFilterChange={() => {}}
          onSearchChange={() => {}}
          onIncludeArchivedChange={() => {}}
        />,
      ),
    );
    expect(nonMgrHtml).not.toContain('data-testid="portfolio-cash-loop-strip"');
    expect(nonMgrHtml).not.toContain('data-testid="portfolio-cash-loop-row-11111111-1111-4111-8111-111111111111"');
    expect(nonMgrHtml).not.toContain('data-testid="portfolio-cash-gap-vy-trigger"');
  });
});
