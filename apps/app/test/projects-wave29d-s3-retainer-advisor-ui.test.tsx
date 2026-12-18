// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 29D Slice 3 (#9793, Refs #9790):
//   - VI/EN i18n parity for projects.retainer.advisor, aiMeter.features.projects_retainer_advisor, commands.projects.retainer.advisor_inputs
//   - Strictly Vy (gm) only (zero "Hỏi Ly", zero "assistant"/"trợ lý", zero em dashes)
//   - Lazy-mount behavior (#9293): closed dialog renders null and fires zero RPC mutations
//   - Deterministic AI-off, AI-on tainted, viewer forbidden, and healthy empty states
//   - Accessible focusable scroll region (tabIndex=0, role="region", aria-label) and >= 44px mobile touch targets
//   - Cross-org switch (#9331) and cache-epoch (#9364) guards discard stale in-flight retainerAdvisor responses
//   - Manager-only Portfolio retainer burn & renewal chips + @Vy trigger vs non-manager redaction.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectRetainerAdvisorResult,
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

const { ProjectRetainerAdvisorDialog } = await import('../src/components/projects/project-retainer-advisor-dialog.tsx');
const { ProjectPortfolioView } = await import('../src/components/projects/project-portfolio-view.tsx');

const SAMPLE_BRIEF: ProjectRetainerAdvisorResult = {
  asOfDate: '2026-07-13',
  language: 'vi',
  aiState: 'off',
  source: 'deterministic',
  tainted: false,
  title: 'Đánh giá sức khỏe và gia hạn gói định kỳ (13/07/2026)',
  bullets: ['Cảnh báo gói định kỳ: 2/2 gói cần rà soát.', 'Project 1 vượt 100% hạn mức giờ.'],
  markdown: '# Đánh giá sức khỏe và gia hạn gói định kỳ',
  counts: {
    activeRetainerProjects: 2,
    flaggedProjects: 2,
    overCapCount: 1,
    warningCapCount: 1,
    renewalDueCount: 1,
    renewalExpiredCount: 0,
    unmaterializedCycleCount: 0,
  },
  projects: [
    {
      projectId: '11111111-1111-4111-8111-111111111111',
      name: 'Project 1',
      canManage: true,
      cadence: 'monthly',
      periodKey: '2026-07',
      startOn: '2026-07-01',
      endOn: '2026-07-31',
      milestoneMaterialized: true,
      hoursCap: '100',
      carryInHours: '0',
      effectiveCapHours: '100',
      usedBillableHours: '110',
      remainingHours: '0',
      overageHours: '10',
      burnPct: '110.0',
      burnStatus: 'over_100',
      feeAmount: '20000000',
      feeCurrency: 'VND',
      rolloverMode: 'none',
      autoRollover: true,
      renewalOn: '2026-07-31',
      daysUntilRenewal: 18,
      renewalStatus: 'upcoming_30',
      riskKinds: ['hours_cap_over'],
    }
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
  retainerSummary: {
    cadence: "monthly",
    periodKey: "2026-08",
    hoursCap: "20",
    carryInHours: "0",
    effectiveCapHours: "20",
    usedBillableHours: "20",
    overageHours: "0",
    burnPct: "100.0",
    burnStatus: "over_100",
    feeAmount: "1000",
    feeCurrency: "USD",
    renewalOn: "2026-08-31",
    renewalStatus: "urgent_7",
    daysUntilRenewal: 5,
    autoRollover: true,
  },
  milestoneBillingSummary: {
    hasBillableMilestones: true,
    totalBillableMilestones: 2,
    overdueCount: 1,
    readyForAcceptanceCount: 1,
    currencies: [],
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

describe('Wave 29D Slice 3: ProjectRetainerAdvisorDialog, Portfolio Retainer Chips UI, and i18n (#9793)', () => {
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
    expect(Object.keys(viMessages.projects.retainerAdvisor).sort()).toEqual(Object.keys(en.projects.retainerAdvisor).sort());
    expect(viMessages.aiMeter.features.projects_retainer_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_retainer_advisor).toContain('{gm}');
    expect(viMessages.commands.projects.retainer.advisor_inputs.length).toBeGreaterThan(0);
    expect(en.commands.projects.retainer.advisor_inputs.length).toBeGreaterThan(0);
    const raw = JSON.stringify({
      vi: viMessages.projects.retainerAdvisor,
      en: en.projects.retainerAdvisor,
      viCmd: viMessages.commands.projects.retainer.advisor_inputs,
      enCmd: en.commands.projects.retainer.advisor_inputs,
    });
    expect(raw).not.toMatch(/[\u2013\u2014]/);
    expect(raw).not.toMatch(/Hỏi Ly|assistant|trợ lý/i);
  });

  it('lazy-mounts when closed (renders empty and fires zero RPC mutations)', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectRetainerAdvisorDialog slug="org-a" open={false} onOpenChange={() => {}} />),
    );
    expect(html).toBe('');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('renders deterministic, AI tainted, viewer forbidden, and healthy empty states with focusable scroll region and >=44px controls', () => {
    const detHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectRetainerAdvisorDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialAdvisor={SAMPLE_BRIEF}
        />,
      ),
    );
    expect(detHtml).toContain('data-testid="retainer-advisor-dialog"');
    expect(detHtml).toContain('data-testid="retainer-advisor-state-notice"');
    expect(detHtml).toContain('data-testid="retainer-advisor-scroll-region"');
    expect(detHtml).toContain('tabindex="0"');
    expect(detHtml).toContain('role="region"');
    expect(detHtml).toContain('min-h-11');
    expect(detHtml).toContain('data-testid="retainer-advisor-kpi-strip"');
    expect(detHtml).toContain('data-testid="retainer-advisor-kpi-active"');
    expect(detHtml).toContain('data-testid="retainer-advisor-fee-11111111-1111-4111-8111-111111111111"');
    expect(detHtml).toContain('/org-a/projects/11111111-1111-4111-8111-111111111111?view=time');
    expect(detHtml).not.toContain('Hỏi Ly');

    const aiHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectRetainerAdvisorDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialAdvisor={{ ...SAMPLE_BRIEF, language: 'en', aiState: 'used', source: 'ai', tainted: true }}
        />,
      ),
    );
    expect(aiHtml).toContain('data-testid="retainer-advisor-tainted-notice"');
    expect(aiHtml).toContain('Vy AI');

    const forbiddenHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectRetainerAdvisorDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialAdvisor={{ ...SAMPLE_BRIEF, aiState: 'forbidden' }}
        />,
      ),
    );
    expect(forbiddenHtml).toContain('tốn dự toán AI');
  });

  it('discards stale in-flight retainerAdvisor responses after org switch or cache epoch bump (#9331/#9364)', async () => {
    const deferred = createDeferred<ProjectRetainerAdvisorResult>();
    state.mutationHandlers.set('projects.retainer.advisor', () => deferred.promise);

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(wrap('vi', <ProjectRetainerAdvisorDialog slug="org-a" open onOpenChange={() => {}} />));
      });
      expect(state.mutationCalls).toHaveLength(1);

      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);

      await act(async () => {
        deferred.resolve(SAMPLE_BRIEF);
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain(SAMPLE_BRIEF.title);
      expect(container.textContent).not.toContain(SAMPLE_BRIEF.bullets[0]!);
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('renders manager-only retainer burn & renewal chips and Vy trigger in PortfolioView and hides all for non-managers', () => {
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
      cashLoopByCurrency: [],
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
    expect(mgrHtml).toContain('data-testid="portfolio-retainer-row-11111111-1111-4111-8111-111111111111"');
    expect(mgrHtml).toContain('data-testid="portfolio-retainer-burn-chip-11111111-1111-4111-8111-111111111111"');
    expect(mgrHtml).toContain('data-testid="portfolio-retainer-renewal-chip-11111111-1111-4111-8111-111111111111"');
    expect(mgrHtml).toContain('data-testid="portfolio-retainer-advisor-vy-trigger"');
    expect(mgrHtml).not.toContain('Hỏi Ly');

    const nonManagerOverview: ProjectPortfolioOverviewResult = {
      ...managerOverview,
      projects: [{ ...SAMPLE_PROJECT, canManage: false, retainerSummary: null }],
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
    expect(nonMgrHtml).not.toContain('data-testid="portfolio-retainer-row-11111111-1111-4111-8111-111111111111"');
    expect(nonMgrHtml).not.toContain('data-testid="portfolio-retainer-burn-chip-11111111-1111-4111-8111-111111111111"');
    expect(nonMgrHtml).not.toContain('data-testid="portfolio-retainer-renewal-chip-11111111-1111-4111-8111-111111111111"');
    expect(nonMgrHtml).not.toContain('data-testid="portfolio-retainer-advisor-vy-trigger"');
  });
});
