// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 35D Slice 3 (#10898):
//   - VI/EN i18n parity for projectRetainerOps.brief, aiMeter.features.projects_retainer_month_end_brief,
//     and commands.projects.retainer.month_end_brief_inputs
//   - Strictly Vy (gm) only ({gm} placeholder, zero literal coworker names, zero forbidden terms, zero em/en dashes)
//   - Lazy-mount behavior: closed dialog renders empty and trigger fires zero RPC mutations before click
//   - Explicit click opens dialog & calls projects.retainer.monthEndBrief with billingMonth
//   - Deterministic AI-off baseline renders risk lists + per-currency totals + human-approved action buttons
//   - Clicking any write action requires explicit human confirmation (never auto-executes on first click),
//     and Confirm calls existing S1 batch command with idempotencyKey
//   - Cross-org switch and cache-epoch guards discard stale in-flight responses
//   - Accessible focusable scroll region (tabIndex=0, role="region", aria-label) and >= 44px mobile touch targets
//   - Wiring checks for AI_FEATURE_NAMES in routes/agents.tsx and trigger in project-retainer-ops-view.tsx.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRetainerMonthEndBriefResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { projectVatRateOptions } from '../src/lib/projects.ts';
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

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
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

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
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

const { ProjectRetainerMonthEndBriefDialog, ProjectRetainerMonthEndBriefTrigger } = await import(
  '../src/components/projects/project-retainer-month-end-brief-dialog.tsx'
);

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

const PROJ_ID = '11111111-1111-4111-8111-111111111111';
const MILE_ID = '22222222-2222-4222-8222-222222222222';
const CHURN_ID = '33333333-3333-4333-8333-333333333333';

const SAMPLE_BRIEF: ProjectRetainerMonthEndBriefResult = {
  asOfDate: '2026-12-20',
  billingMonth: '2026-12',
  language: 'vi',
  aiState: 'off',
  source: 'deterministic',
  tainted: false,
  cached: false,
  summary: 'Kỳ 2026-12 có 2 dự án retainer: 1 vượt định mức, 1 nguy cơ giảm gia hạn.',
  riskCategories: [
    {
      category: 'over_serviced',
      headline: '1 dự án vượt định mức giờ',
      detail: 'Vận hành SME đã dùng 42/40 giờ (105%).',
      affectedCount: 1,
    },
    {
      category: 'under_utilized_churn',
      headline: '1 dự án dùng thấp có nguy cơ không gia hạn',
      detail: 'Bảo trì Web mới dùng 25% định mức.',
      affectedCount: 1,
    },
    {
      category: 'collection_bottleneck',
      headline: '1 mốc sẵn sàng đề xuất hóa đơn',
      detail: 'Vận hành SME có khoản 15.000.000 VND chưa lập hóa đơn.',
      affectedCount: 1,
    },
  ],
  recommendedActions: [
    {
      kind: 'propose_billing',
      projectId: PROJ_ID,
      milestoneId: MILE_ID,
      projectLabel: 'Vận hành SME',
      label: 'Đề xuất hóa đơn nháp',
      reason: 'Sẵn sàng gửi duyệt hóa đơn 15.000.000 VND.',
      canExecute: true,
    },
    {
      kind: 'review_project',
      projectId: CHURN_ID,
      milestoneId: null,
      projectLabel: 'Bảo trì Web',
      label: 'Rà soát gia hạn',
      reason: 'Mới dùng 25% định mức giờ.',
      canExecute: true,
    },
  ],
  counts: {
    totalProjects: 2,
    manageableProjects: 2,
    overServicedCount: 1,
    nearCapCount: 0,
    underUtilizedCount: 1,
    healthyCount: 0,
    unmaterializedCount: 0,
    billingPendingCount: 1,
    billingReadyToProposeCount: 1,
    sopPendingCount: 0,
    nextMonthUnrolledCount: 1,
    upcomingInflow30dItemCount: 1,
    excludedAlreadyInvoicedCount: 0,
    totalContractedHours: '80.00',
    totalLoggedHours: '52.00',
    totalOverageHours: '2.00',
  },
  currencyTotals: [
    {
      currency: 'VND',
      projectCount: 2,
      totalFeeAmount: '30000000',
      totalCostAmount: '25000000',
      totalNetMarginAmount: '5000000',
      netMarginPct: '16.7',
      billedAmount: '15000000',
      unbilledFeeAmount: '15000000',
      inflow30dTotal: '15000000',
      inflow30dHigh: '15000000',
      inflow30dMedium: '0',
      inflow30dProjected: '0',
      inflow60dTotal: '15000000',
      inflow90dTotal: '15000000',
    },
  ],
  overServicedRetainers: [
    {
      projectId: PROJ_ID,
      label: 'Vận hành SME',
      currency: 'VND',
      burnPct: '105.0',
      contractedHours: '40.00',
      loggedHours: '42.00',
      overageHours: '2.00',
      effectiveRate: '357143',
      marginPct: '-10.0',
      netMarginAmount: '-1500000',
      canManage: true,
    },
  ],
  underUtilizedChurnRisks: [
    {
      projectId: CHURN_ID,
      label: 'Bảo trì Web',
      currency: 'VND',
      burnPct: '25.0',
      contractedHours: '40.00',
      loggedHours: '10.00',
      unusedHours: '30.00',
      renewalOn: '2026-12-31',
      renewalDaysLeft: 11,
      canManage: true,
    },
  ],
  collectionBottlenecks: [
    {
      projectId: PROJ_ID,
      milestoneId: MILE_ID,
      label: 'Vận hành SME',
      milestoneLabel: 'Retainer 2026-12',
      kind: 'accepted_unbilled',
      currency: 'VND',
      amount: '15000000',
      dueOn: '2026-12-25',
      billingStatus: 'accepted',
      billingProposalId: null,
      billingReadyToPropose: true,
      milestoneMaterialized: true,
      nextMilestoneMaterialized: false,
      sopPendingCount: 0,
      canManage: true,
    },
  ],
  includesPrivateProjects: false,
  truncated: false,
};

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.client}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('Wave 35D Slice 3: ProjectRetainerMonthEndBriefDialog, Trigger, Wiring & i18n (#10898)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains VI/EN i18n parity, Vy {gm} branding, zero em/en dashes, command label, and aiMeter feature label', () => {
    expect(Object.keys(viMessages.projectRetainerOps.brief).sort()).toEqual(
      Object.keys(en.projectRetainerOps.brief).sort(),
    );
    expect(viMessages.aiMeter.features.projects_retainer_month_end_brief).toContain('{gm}');
    expect(en.aiMeter.features.projects_retainer_month_end_brief).toContain('{gm}');
    expect(viMessages.commands.projects.retainer.month_end_brief_inputs.length).toBeGreaterThan(0);
    expect(en.commands.projects.retainer.month_end_brief_inputs.length).toBeGreaterThan(0);

    const serialized = JSON.stringify({
      vi: viMessages.projectRetainerOps.brief,
      en: en.projectRetainerOps.brief,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
    expect(serialized).not.toMatch(/\bassistant\b|trợ\s*lý/i);
    expect(serialized).not.toMatch(/\bVy\b/);
    expect(serialized).not.toMatch(/Hỏi\s+/i);

    const agentsSource = readFileSync(
      fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
      'utf8',
    );
    expect(agentsSource).toContain("'projects_retainer_month_end_brief'");

    const viewSource = readFileSync(
      fileURLToPath(
        new URL('../src/components/projects/project-retainer-ops-view.tsx', import.meta.url),
      ),
      'utf8',
    );
    expect(viewSource).toContain('ProjectRetainerMonthEndBriefTrigger');
  });

  it('lazy-mounts when closed and renders deterministic AI-off risk lists, currency totals, and accessibility attributes when open', () => {
    const closedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectRetainerMonthEndBriefDialog
          slug="org-a"
          billingMonth="2026-12"
          open={false}
          onOpenChange={() => {}}
        />,
      ),
    );
    expect(closedHtml).toBe('');

    const detHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectRetainerMonthEndBriefDialog
          slug="org-a"
          billingMonth="2026-12"
          open
          onOpenChange={() => {}}
          initialBrief={SAMPLE_BRIEF}
        />,
      ),
    );
    expect(detHtml).toContain('data-testid="retainer-month-end-brief-dialog"');
    expect(detHtml).toContain('data-testid="retainer-brief-state-off"');
    expect(detHtml).toContain('data-testid="retainer-brief-scroll-region"');
    expect(detHtml).toContain('tabindex="0"');
    expect(detHtml).toContain('role="region"');
    expect(detHtml).toContain('min-h-11');
    expect(detHtml).toContain('data-testid="retainer-brief-currency-totals"');
    expect(detHtml).toContain('data-testid="retainer-brief-over-serviced"');
    expect(detHtml).toContain('data-testid="retainer-brief-churn-risks"');
    expect(detHtml).toContain('data-testid="retainer-brief-bottlenecks"');
    expect(detHtml).toContain('Vận hành SME');
    expect(detHtml).toContain('Bảo trì Web');
    expect(detHtml).not.toContain('%%');
    expect(detHtml).not.toMatch(/[\u2013\u2014]/);
  });

  it('opens on click, calls monthEndBrief, requires explicit human confirmation before calling S1 batch billing proposal, and guards stale org/epoch responses', async () => {
    const deferred = createDeferred<ProjectRetainerMonthEndBriefResult>();
    state.mutationHandlers.set('projects.retainer.monthEndBrief', () => deferred.promise);
    state.mutationHandlers.set('projects.retainer.batchRequestBillingProposals', async () => ({
      createdCount: 1,
      alreadyProposedCount: 0,
      alreadyInvoicedCount: 0,
      skippedCount: 0,
      items: [],
    }));

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(
          wrap('vi', <ProjectRetainerMonthEndBriefTrigger slug="org-a" billingMonth="2026-12" />),
        );
      });

      expect(state.mutationCalls).toHaveLength(0);

      const trigger = findByTestId(container, 'retainer-ops-vy-brief-trigger');
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(state.mutationCalls).toHaveLength(1);
      expect(state.mutationCalls[0]).toEqual({
        route: 'projects.retainer.monthEndBrief',
        input: { billingMonth: '2026-12', language: 'vi' },
      });

      await act(async () => {
        deferred.resolve(SAMPLE_BRIEF);
      });

      // Clicking the recommended write action opens inline confirmation; zero write RPCs yet!
      const actionTrigger = findByTestId(container, `retainer-brief-trigger-propose_billing-${PROJ_ID}`);
      expect(actionTrigger).not.toBeNull();
      await act(async () => {
        actionTrigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(state.mutationCalls).toHaveLength(1);
      const confirmBox = findByTestId(container, 'retainer-brief-action-confirm');
      expect(confirmBox).not.toBeNull();

      // Confirming explicitly runs batchRequestBillingProposals with idempotencyKey.
      const confirmBtn = findByTestId(container, 'retainer-brief-action-confirm-btn');
      expect(confirmBtn).not.toBeNull();
      await act(async () => {
        confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(state.mutationCalls).toHaveLength(2);
      expect(state.mutationCalls[1]?.route).toBe(
        'projects.retainer.batchRequestBillingProposals',
      );
      const writeInput = state.mutationCalls[1]?.input as {
        milestoneIds: string[];
        idempotencyKey: string;
      };
      expect(writeInput.milestoneIds).toEqual([MILE_ID]);
      expect(writeInput.idempotencyKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      // Refresh followed by cache-epoch bump discards stale response cleanly.
      const staleDeferred = createDeferred<ProjectRetainerMonthEndBriefResult>();
      state.mutationHandlers.set('projects.retainer.monthEndBrief', () => staleDeferred.promise);
      const refreshBtn = findByTestId(container, 'retainer-brief-refresh-btn');
      expect(refreshBtn).not.toBeNull();
      await act(async () => {
        refreshBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      bumpCacheEpoch(state.client);
      await act(async () => {
        staleDeferred.resolve({
          ...SAMPLE_BRIEF,
          summary: 'STALE_CROSS_EPOCH_BRIEF',
          aiState: 'used',
          source: 'ai',
          tainted: true,
        });
      });
      const summaryCard = findByTestId(container, 'retainer-brief-summary-card');
      expect(summaryCard?.textContent ?? '').not.toContain('STALE_CROSS_EPOCH_BRIEF');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('inherits project VAT default in billing confirmation, lets user choose 0%/8%/10%/KCT before confirming, and resolves rollover target beyond top-8 bottlenecks (#10975)', async () => {
    const BEYOND_TOP8_PROJ_ID = '55555555-5555-4555-8555-555555555555';
    const BEYOND_TOP8_NEXT_ID = '66666666-6666-4666-8666-666666666666';

    state.mutationHandlers.set('projects.retainer.batchRequestBillingProposals', async () => ({
      createdCount: 1,
      alreadyProposedCount: 0,
      alreadyInvoicedCount: 0,
      skippedCount: 0,
      items: [],
    }));
    state.mutationHandlers.set('projects.retainer.batchMonthEndRollover', async () => ({
      createdCount: 1,
      alreadyMaterializedCount: 0,
      skippedCount: 0,
      items: [],
    }));

    const polishBrief: ProjectRetainerMonthEndBriefResult = {
      ...SAMPLE_BRIEF,
      recommendedActions: [
        {
          kind: 'propose_billing',
          projectId: PROJ_ID,
          milestoneId: MILE_ID,
          projectLabel: 'Vận hành SME',
          label: 'Đề xuất hóa đơn nháp',
          reason: 'Sẵn sàng gửi duyệt hóa đơn 15.000.000 VND.',
          canExecute: true,
          defaultVatRate: '0%',
        },
        {
          kind: 'rollover_cycle',
          projectId: BEYOND_TOP8_PROJ_ID,
          milestoneId: null,
          projectLabel: 'Retainer Beyond Top 8',
          label: 'Mở kỳ tháng này',
          reason: 'Chưa mở mốc chu kỳ kỳ 2026-12.',
          canExecute: true,
        },
        {
          kind: 'rollover_cycle',
          projectId: BEYOND_TOP8_NEXT_ID,
          milestoneId: null,
          projectLabel: 'Retainer Next Month',
          label: 'Mở kỳ tháng sau',
          reason: 'Chưa mở mốc chu kỳ kỳ kế tiếp.',
          canExecute: true,
          rolloverTarget: 'next_month',
        },
      ],
      rolloverTargetByProject: {
        [PROJ_ID]: 'next_month',
        [BEYOND_TOP8_PROJ_ID]: 'current_month',
        [BEYOND_TOP8_NEXT_ID]: 'next_month',
      },
    };

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T10:00:00Z'));

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(
          wrap(
            'vi',
            <ProjectRetainerMonthEndBriefDialog
              slug="org-a"
              billingMonth="2026-12"
              open
              onOpenChange={() => {}}
              initialBrief={polishBrief}
            />,
          ),
        );
      });

      // 1) propose_billing opens confirmation with inherited defaultVatRate ('0%') and >= 44px touch target.
      const billingTrigger = findByTestId(
        container,
        `retainer-brief-trigger-propose_billing-${PROJ_ID}`,
      );
      expect(billingTrigger).not.toBeNull();
      await act(async () => {
        billingTrigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(state.mutationCalls).toHaveLength(0);
      const vatSelect = findByTestId(container, 'retainer-brief-vat-select');
      expect(vatSelect).not.toBeNull();
      expect(vatSelect!.value).toBe('0%');
      expect(vatSelect!.options.map((o) => o.value)).toEqual(['8%', '10%', '0%', 'KCT']);

      // Change VAT rate to '10%' and confirm -> forwards vatRate: '10%' to batchRequestBillingProposals.
      await act(async () => {
        for (const opt of vatSelect!.options) opt.selected = opt.value === '10%';
        vatSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      });
      const confirmBtn = findByTestId(container, 'retainer-brief-action-confirm-btn');
      await act(async () => {
        confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(state.mutationCalls).toHaveLength(1);
      expect(state.mutationCalls[0]?.route).toBe('projects.retainer.batchRequestBillingProposals');
      expect((state.mutationCalls[0]?.input as { vatRate: string } | undefined)?.vatRate).toBe(
        '10%',
      );

      // 2) rollover_cycle for project absent from top-8 collectionBottlenecks resolves target from rolloverTargetByProject ('current_month').
      const rolloverCurrentTrigger = findByTestId(
        container,
        `retainer-brief-trigger-rollover_cycle-${BEYOND_TOP8_PROJ_ID}`,
      );
      expect(rolloverCurrentTrigger).not.toBeNull();
      await act(async () => {
        rolloverCurrentTrigger!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      const confirmBoxCurrent = findByTestId(container, 'retainer-brief-action-confirm');
      expect(confirmBoxCurrent?.textContent ?? '').toContain('còn thiếu cho kỳ 2026-12');
      await act(async () => {
        findByTestId(container, 'retainer-brief-action-confirm-btn')!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      expect(state.mutationCalls).toHaveLength(2);
      expect(state.mutationCalls[1]?.route).toBe('projects.retainer.batchMonthEndRollover');
      expect(state.mutationCalls[1]?.input).toMatchObject({
        billingMonth: '2026-12',
        projectIds: [BEYOND_TOP8_PROJ_ID],
        target: 'current_month',
        spawnTasks: true,
      });

      // 3) rollover_cycle with explicit rolloverTarget: 'next_month' displays next-month hint and submits 'next_month'.
      const rolloverNextTrigger = findByTestId(
        container,
        `retainer-brief-trigger-rollover_cycle-${BEYOND_TOP8_NEXT_ID}`,
      );
      expect(rolloverNextTrigger).not.toBeNull();
      await act(async () => {
        rolloverNextTrigger!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      const confirmBoxNext = findByTestId(container, 'retainer-brief-action-confirm');
      expect(confirmBoxNext?.textContent ?? '').toContain('kỳ kế tiếp sau 2026-12');
      await act(async () => {
        findByTestId(container, 'retainer-brief-action-confirm-btn')!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      expect(state.mutationCalls).toHaveLength(3);
      expect(state.mutationCalls[2]?.input).toMatchObject({
        billingMonth: '2026-12',
        projectIds: [BEYOND_TOP8_NEXT_ID],
        target: 'next_month',
      });
    } finally {
      await domHarness.teardownScopedDom();
      vi.useRealTimers();
    }
  });

  it('defaults to 10% and hides 8% on 2027-01-01 VN time, while keeping a saved 8% visible with a warning (#14177)', async () => {
    expect(projectVatRateOptions('2026-12-31')).toEqual(['8%', '10%', '0%', 'KCT']);
    expect(projectVatRateOptions('2027-01-01')).toEqual(['10%', '0%', 'KCT']);
    expect(projectVatRateOptions('2027-01-01', '8%')).toEqual(['8%', '10%', '0%', 'KCT']);
    expect(projectVatRateOptions('2027-01-01', undefined, 'global')).toEqual(['8%', '10%', '0%', 'KCT']);
    expect(projectVatRateOptions('2027-01-01', null, 'global')).toEqual(['8%', '10%', '0%', 'KCT']);
    expect(projectVatRateOptions('2027-01-01', undefined, 'vn')).toEqual(['10%', '0%', 'KCT']);
    expect(projectVatRateOptions('2027-01-01', '8%', 'vn')).toEqual(['8%', '10%', '0%', 'KCT']);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T17:00:00Z')); // 2027-01-01 00:00:00 VN

    const PROJ_SAVED_8 = '77777777-7777-4777-8777-777777777777';
    const MILE_SAVED_8 = '88888888-8888-4888-8888-888888888888';

    const janBrief: ProjectRetainerMonthEndBriefResult = {
      ...SAMPLE_BRIEF,
      billingMonth: '2027-01',
      recommendedActions: [
        {
          kind: 'propose_billing',
          projectId: PROJ_ID,
          milestoneId: MILE_ID,
          projectLabel: 'Vận hành SME',
          label: 'Đề xuất hóa đơn nháp',
          reason: 'Sẵn sàng gửi duyệt hóa đơn.',
          canExecute: true,
        },
        {
          kind: 'propose_billing',
          projectId: PROJ_SAVED_8,
          milestoneId: MILE_SAVED_8,
          projectLabel: 'Retainer Saved 8%',
          label: 'Đề xuất hóa đơn nháp',
          reason: 'Đề xuất cũ lưu 8%.',
          canExecute: true,
          defaultVatRate: '8%',
        },
      ],
    };

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(
          wrap(
            'vi',
            <ProjectRetainerMonthEndBriefDialog
              slug="org-a"
              billingMonth="2027-01"
              open
              onOpenChange={() => {}}
              initialBrief={janBrief}
            />,
          ),
        );
      });

      // Default action without saved rate defaults to 10% and hides 8%.
      await act(async () => {
        findByTestId(container, `retainer-brief-trigger-propose_billing-${PROJ_ID}`)!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      const defaultSelect = findByTestId(container, 'retainer-brief-vat-select');
      expect(defaultSelect?.value).toBe('10%');
      expect(defaultSelect?.options.map((o) => o.value)).toEqual(['10%', '0%', 'KCT']);
      expect(findByTestId(container, 'retainer-brief-vat-warning')).toBeNull();

      // Saved 8% remains visible so the user can inspect/change it, with an expiry warning.
      await act(async () => {
        findByTestId(container, `retainer-brief-trigger-propose_billing-${PROJ_SAVED_8}`)!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      const savedEightSelect = findByTestId(container, 'retainer-brief-vat-select');
      expect(savedEightSelect?.value).toBe('8%');
      expect(savedEightSelect?.options.map((o) => o.value)).toEqual(['8%', '10%', '0%', 'KCT']);
      expect(findByTestId(container, 'retainer-brief-vat-warning')).not.toBeNull();
    } finally {
      await domHarness.teardownScopedDom();
      vi.useRealTimers();
    }
  });

  it('keeps 8% selectable without VN expiry warnings for global orgs and fails closed on slug mismatch (#14183)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T17:00:00Z')); // 2027-01-01 00:00:00 VN

    const PROJ_SAVED_8 = '77777777-7777-4777-8777-777777777777';
    const MILE_SAVED_8 = '88888888-8888-4888-8888-888888888888';

    const janBrief: ProjectRetainerMonthEndBriefResult = {
      ...SAMPLE_BRIEF,
      billingMonth: '2027-01',
      recommendedActions: [
        {
          kind: 'propose_billing',
          projectId: PROJ_ID,
          milestoneId: MILE_ID,
          projectLabel: 'Global Retainer',
          label: 'Propose invoice draft',
          reason: 'Ready to propose.',
          canExecute: true,
        },
        {
          kind: 'propose_billing',
          projectId: PROJ_SAVED_8,
          milestoneId: MILE_SAVED_8,
          projectLabel: 'Global Retainer Saved 8%',
          label: 'Propose invoice draft',
          reason: 'Prior 8% proposal.',
          canExecute: true,
          defaultVatRate: '8%',
        },
      ],
    };

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      // 1) Matching global org slug keeps 8% selectable and suppresses VN expiry warning.
      state.client.setQueryData(['org', 'get'], {
        slug: 'org-a',
        localizationPack: 'global',
      });
      await act(async () => {
        root.render(
          wrap(
            'vi',
            <ProjectRetainerMonthEndBriefDialog
              slug="org-a"
              billingMonth="2027-01"
              open
              onOpenChange={() => {}}
              initialBrief={janBrief}
            />,
          ),
        );
      });
      await act(async () => {
        findByTestId(container, `retainer-brief-trigger-propose_billing-${PROJ_ID}`)!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      const globalDefaultSelect = findByTestId(container, 'retainer-brief-vat-select');
      expect(globalDefaultSelect?.value).toBe('10%');
      expect(globalDefaultSelect?.options.map((o) => o.value)).toEqual(['8%', '10%', '0%', 'KCT']);
      expect(findByTestId(container, 'retainer-brief-vat-warning')).toBeNull();

      await act(async () => {
        findByTestId(container, `retainer-brief-trigger-propose_billing-${PROJ_SAVED_8}`)!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      expect(findByTestId(container, 'retainer-brief-vat-select')?.value).toBe('8%');
      expect(findByTestId(container, 'retainer-brief-vat-warning')).toBeNull();

      // 2) Cross-org slug mismatch fails closed to VN rules.
      state.client.setQueryData(['org', 'get'], {
        slug: 'other-org',
        localizationPack: 'global',
      });
      await act(async () => {
        root.render(
          wrap(
            'vi',
            <ProjectRetainerMonthEndBriefDialog
              slug="org-a"
              billingMonth="2027-01"
              open
              onOpenChange={() => {}}
              initialBrief={janBrief}
            />,
          ),
        );
      });
      expect(findByTestId(container, 'retainer-brief-vat-warning')).not.toBeNull();
    } finally {
      state.client.removeQueries({ queryKey: ['org', 'get'] });
      await domHarness.teardownScopedDom();
      vi.useRealTimers();
    }
  });
});
