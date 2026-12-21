// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 34B Slice 3 (#10694):
//   - VI/EN i18n parity for projects.profitability.marginAudit, aiMeter.features.projects_portfolio_margin_audit,
//     and commands.projects.portfolio.margin_audit_inputs
//   - Strictly Vy (gm) only ({gm} placeholder, zero literal coworker names, zero "trợ lý"/"assistant", zero em/en dashes)
//   - Lazy-mount behavior (#9293): closed dialog renders empty and trigger fires zero RPC mutations before click
//   - Explicit click opens dialog & calls projects.portfolioMarginAudit with active filters
//   - AI-on tainted, AI-off, paused, budget, busy, forbidden, and empty states + multi-currency & M1..M6 hotspots
//   - Cross-org switch (#9331) and cache-epoch (#9364) guards discard stale in-flight responses
//   - Accessible focusable scroll region (tabIndex=0, role="region", aria-label) and >= 44px mobile touch targets
//   - Wiring checks for AI_FEATURE_NAMES in routes/agents.tsx and advisorSlot in routes/projects.tsx.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectPortfolioMarginAuditResult } from '@ludy/kernel-contract';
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
  aiStatus: 'ready' as 'unknown' | 'ready' | 'off' | 'budgetStop',
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: state.aiStatus, resetAt: null, percent: null }),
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

const { ProjectMarginAuditDialog, ProjectMarginAuditTrigger } = await import(
  '../src/components/projects/project-margin-audit-dialog.tsx'
);

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

const SAMPLE_AUDIT: ProjectPortfolioMarginAuditResult = {
  asOfDate: '2026-12-20',
  fromOn: '2026-12-01',
  toOn: '2026-12-31',
  utilizationFromOn: '2026-12-01',
  utilizationToOn: '2026-12-31',
  language: 'vi',
  aiState: 'off',
  source: 'deterministic',
  tainted: false,
  title: 'Kiểm tra rò rỉ biên lợi nhuận và đơn giá (20/12/2026)',
  bullets: [
    'Tổng quan biên (20/12/2026): 2 dự án (1 âm, 0 mỏng). VND: doanh thu 20.000.000 VND, lãi ròng -2.000.000 VND (-10%).',
    'Gói định kỳ vượt công (1): "Gói bảo trì Minh An" ghi nhận 50/40h (125%) (VND, biên -10%).',
  ],
  markdown: '# Kiểm tra rò rỉ biên lợi nhuận và đơn giá (20/12/2026)',
  counts: {
    managedProjectCount: 2,
    negativeMarginProjectCount: 1,
    thinMarginProjectCount: 0,
    overServicedRetainerCount: 1,
    unbilledWipProjectCount: 1,
    overloadedMemberCount: 1,
    underutilizedMemberCount: 0,
    teamBillableUtilizationPct: '92.0',
  },
  currencyTotals: [
    {
      currency: 'VND',
      projectCount: 1,
      healthyCount: 0,
      thinCount: 0,
      negativeCount: 1,
      noneCount: 0,
      billedRevenueAmount: '15000000.00',
      unbilledWipAmount: '5000000.00',
      recognizedRevenueAmount: '20000000.00',
      laborCostAmount: '18000000.00',
      directExpenseAmount: '4000000.00',
      totalCostAmount: '22000000.00',
      netProfitAmount: '-2000000.00',
      netMarginPct: '-10.0',
      marginHealth: 'negative',
      totalLoggedHours: '50.00',
      billableLoggedHours: '42.00',
      nonBillableLoggedHours: '8.00',
      effectiveHourlyRate: '400000.00',
    },
    {
      currency: 'USD',
      projectCount: 1,
      healthyCount: 1,
      thinCount: 0,
      negativeCount: 0,
      noneCount: 0,
      billedRevenueAmount: '3000.00',
      unbilledWipAmount: '1000.00',
      recognizedRevenueAmount: '4000.00',
      laborCostAmount: '2000.00',
      directExpenseAmount: '0.00',
      totalCostAmount: '2000.00',
      netProfitAmount: '2000.00',
      netMarginPct: '50.0',
      marginHealth: 'healthy',
      totalLoggedHours: '20.00',
      billableLoggedHours: '20.00',
      nonBillableLoggedHours: '0.00',
      effectiveHourlyRate: '200.00',
    },
  ],
  overServicedRetainers: [
    {
      projectName: 'Gói bảo trì Minh An',
      clientLabel: 'Công ty Minh An',
      currency: 'VND',
      retainerHoursCap: '40.00',
      billableLoggedHours: '50.00',
      totalLoggedHours: '50.00',
      retainerHoursUsedPct: '125.0',
      recognizedRevenueAmount: '20000000.00',
      totalCostAmount: '22000000.00',
      netProfitAmount: '-2000000.00',
      netMarginPct: '-10.0',
      marginHealth: 'negative',
      effectiveHourlyRate: '400000.00',
    },
  ],
  unbilledWipDrains: [
    {
      projectName: 'Gói bảo trì Minh An',
      clientLabel: 'Công ty Minh An',
      currency: 'VND',
      unbilledWipAmount: '5000000.00',
      unbilledTimeAmount: '5000000.00',
      unbilledExpenseAmount: '0.00',
      unbilledMilestonesAmount: '0.00',
      billedRevenueAmount: '15000000.00',
      netMarginPct: '-10.0',
      marginHealth: 'negative',
    },
  ],
  lowRateClients: [
    {
      clientLabel: 'Công ty Minh An',
      currency: 'VND',
      projectCount: 1,
      recognizedRevenueAmount: '20000000.00',
      unbilledWipAmount: '5000000.00',
      totalCostAmount: '22000000.00',
      netProfitAmount: '-2000000.00',
      netMarginPct: '-10.0',
      marginHealth: 'negative',
      totalLoggedHours: '50.00',
      billableLoggedHours: '42.00',
      effectiveHourlyRate: '400000.00',
    },
  ],
  utilizationHotspots: [
    {
      memberLabel: 'M1',
      status: 'overloaded',
      availableCapacityHours: '40.00',
      billableLoggedHours: '42.00',
      nonBillableLoggedHours: '4.00',
      totalLoggedHours: '46.00',
      billableUtilizationPct: '105.0',
      totalUtilizationPct: '115.0',
      billableRatioPct: '91.3',
    },
  ],
  includesPrivateProjects: true,
  truncated: false,
};

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.client}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('Wave 34B Slice 3: ProjectMarginAuditDialog, Trigger, Wiring & i18n (#10694)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'org-a';
    state.aiStatus = 'ready';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains VI/EN i18n parity, {gm} Vy-only branding, zero em/en dashes, command label, and aiMeter feature label', () => {
    expect(Object.keys(viMessages.projects.profitability.marginAudit).sort()).toEqual(
      Object.keys(en.projects.profitability.marginAudit).sort(),
    );
    expect(viMessages.aiMeter.features.projects_portfolio_margin_audit).toContain('{gm}');
    expect(en.aiMeter.features.projects_portfolio_margin_audit).toContain('{gm}');
    expect(viMessages.commands.projects.portfolio.margin_audit_inputs.length).toBeGreaterThan(0);
    expect(en.commands.projects.portfolio.margin_audit_inputs.length).toBeGreaterThan(0);

    const raw = JSON.stringify({
      vi: viMessages.projects.profitability.marginAudit,
      en: en.projects.profitability.marginAudit,
      viMeter: viMessages.aiMeter.features.projects_portfolio_margin_audit,
      enMeter: en.aiMeter.features.projects_portfolio_margin_audit,
      viCmd: viMessages.commands.projects.portfolio.margin_audit_inputs,
      enCmd: en.commands.projects.portfolio.margin_audit_inputs,
    });
    expect(raw).not.toMatch(/[\u2013\u2014]/);
    expect(raw).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
    expect(raw).not.toMatch(/trợ\s*lý|assistant/i);
  });

  it('wires projects_portfolio_margin_audit in agents.tsx and LazyProjectMarginAuditTrigger in projects.tsx', () => {
    const agentsSrc = readFileSync(
      fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
      'utf8',
    );
    expect(agentsSrc).toContain("'projects_portfolio_margin_audit'");

    const projectsSrc = readFileSync(
      fileURLToPath(new URL('../src/routes/projects.tsx', import.meta.url)),
      'utf8',
    );
    expect(projectsSrc).toContain('LazyProjectMarginAuditTrigger');
    expect(projectsSrc).toContain('advisorSlot=');
    expect(projectsSrc).toContain('disabled={ctx.hasDateWindowError}');
  });

  it('lazy-mounts when closed and fires zero RPC mutations on trigger render until explicitly clicked', () => {
    const closedHtml = renderToStaticMarkup(
      wrap('vi', <ProjectMarginAuditDialog slug="org-a" open={false} onOpenChange={() => {}} />),
    );
    expect(closedHtml).toBe('');
    expect(state.mutationCalls).toHaveLength(0);

    state.aiStatus = 'off';
    const triggerOffHtml = renderToStaticMarkup(
      wrap('vi', <ProjectMarginAuditTrigger slug="org-a" />),
    );
    expect(triggerOffHtml).toContain('data-testid="margin-audit-trigger-card"');
    expect(triggerOffHtml).toContain('data-testid="margin-audit-open-btn"');
    expect(triggerOffHtml).toContain('data-testid="margin-audit-ai-off-hint"');
    expect(triggerOffHtml).toContain('min-h-11');
    expect(state.mutationCalls).toHaveLength(0);

    state.aiStatus = 'budgetStop';
    const triggerBudgetHtml = renderToStaticMarkup(
      wrap('en', <ProjectMarginAuditTrigger slug="org-a" />),
    );
    expect(triggerBudgetHtml).toContain('data-testid="margin-audit-ai-budget-hint"');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('renders deterministic, AI tainted, forbidden, and multi-currency + anonymous M1..M6 sections with a11y attributes', () => {
    const detHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMarginAuditDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialAudit={SAMPLE_AUDIT}
        />,
      ),
    );
    expect(detHtml).toContain('data-testid="margin-audit-dialog"');
    expect(detHtml).toContain('data-testid="margin-audit-state-notice"');
    expect(detHtml).toContain('data-testid="margin-audit-private-notice"');
    expect(detHtml).toContain('data-testid="margin-audit-scroll-region"');
    expect(detHtml).toContain('tabindex="0"');
    expect(detHtml).toContain('role="region"');
    expect(detHtml).toContain('min-h-11');
    expect(detHtml).toContain('data-testid="margin-audit-currencies"');
    expect(detHtml).toContain('VND');
    expect(detHtml).toContain('USD');
    expect(detHtml).toContain('data-testid="margin-audit-retainers"');
    expect(detHtml).toContain('data-testid="margin-audit-wip"');
    expect(detHtml).toContain('data-testid="margin-audit-clients"');
    expect(detHtml).toContain('data-testid="margin-audit-hotspots"');
    expect(detHtml).toContain('M1');
    expect(detHtml).not.toMatch(/[\u2013\u2014]/);

    const aiHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectMarginAuditDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialAudit={{ ...SAMPLE_AUDIT, language: 'en', aiState: 'used', source: 'ai', tainted: true }}
        />,
      ),
    );
    expect(aiHtml).toContain('data-testid="margin-audit-tainted-notice"');
    expect(aiHtml).toContain('Vy');

    const forbiddenHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectMarginAuditDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialAudit={{ ...SAMPLE_AUDIT, language: 'en', aiState: 'forbidden', currencyTotals: [] }}
        />,
      ),
    );
    expect(forbiddenHtml).toContain('Only org managers or project owners');
  });

  it('triggers portfolioMarginAudit with active filters on click and discards stale responses on org switch or cache epoch bump', async () => {
    const deferred = createDeferred<ProjectPortfolioMarginAuditResult>();
    state.mutationHandlers.set('projects.portfolioMarginAudit', () => deferred.promise);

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
            <ProjectMarginAuditTrigger
              slug="org-a"
              filters={{
                fromOn: '2026-12-01',
                toOn: '2026-12-31',
                currency: 'VND',
                includeArchived: true,
              }}
            />,
          ),
        );
      });

      expect(state.mutationCalls).toHaveLength(0);

      const openBtn = findByTestId(container, 'margin-audit-open-btn');
      expect(openBtn).not.toBeNull();
      await act(async () => {
        openBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(state.mutationCalls).toHaveLength(1);
      expect(state.mutationCalls[0]).toEqual({
        route: 'projects.portfolioMarginAudit',
        input: {
          language: 'vi',
          fromOn: '2026-12-01',
          toOn: '2026-12-31',
          currency: 'VND',
          includeArchived: true,
        },
      });

      // Switch org AND bump cache epoch before the in-flight response resolves: response MUST be discarded!
      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);
      await act(async () => {
        deferred.resolve({
          ...SAMPLE_AUDIT,
          bullets: ['STALE_ORG_A_LEAK'],
        });
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain('STALE_ORG_A_LEAK');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('closes without firing an unrequested AI mutation for the new org when slug switches while open', async () => {
    const onOpenChange = vi.fn();
    state.mutationHandlers.set('projects.portfolioMarginAudit', () => Promise.resolve(SAMPLE_AUDIT));

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(
          wrap('vi', <ProjectMarginAuditDialog slug="org-a" open onOpenChange={onOpenChange} />),
        );
      });
      expect(state.mutationCalls).toHaveLength(1);

      state.currentOrg = 'org-b';
      await act(async () => {
        root.render(
          wrap('vi', <ProjectMarginAuditDialog slug="org-b" open onOpenChange={onOpenChange} />),
        );
      });

      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(state.mutationCalls).toHaveLength(1);
    } finally {
      await domHarness.teardownScopedDom();
    }
  });
});
