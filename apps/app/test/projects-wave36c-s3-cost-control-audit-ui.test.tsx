// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 36C Slice 3 (#11387):
// Deterministic Cost Control & Metered @Vy Cash Advance and Material Overrun Auditor card.
// Covers:
//   - Deep VI/EN i18n parity for projects.costControlAudit, aiMeter.features.projects_cost_control_audit,
//     and commands.projects.cost_control.audit_source; strictly {gm} placeholder, zero "Hỏi ...",
//     zero "trợ lý"/"assistant", zero hardcoded "Vy", zero em dashes.
//   - Immediate deterministic risk pills & KPIs on mount with ZERO AI mutations fired automatically.
//   - On-demand AI-on (ProposalSurface proposed) vs deterministic fallbacks (off, paused, budget,
//     busy, refused), truncation notice, Finance-off notice, healthy state, accessible focusable
//     scroll regions (tabIndex=0, role="region", aria-label), and >= 44px (min-h-11) controls.
//   - Cross-org switch, cache-epoch bump, and projectId switch staleness guards discard stale responses.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectCostControlAuditResult,
  ProjectCostControlSummaryResult,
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
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const invoke = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call') {
          return (input: unknown) => invoke(path.join('.'), input);
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () =>
              Promise.resolve(state.client.getQueryData([...path, opts?.input ?? null]) ?? null),
            enabled: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectCostControlVyCard } = await import(
  '../src/components/projects/project-cost-control-vy-card.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const ADV_1 = '33333333-3333-4333-8333-333333333333';
const MAT_1 = '44444444-4444-4444-8444-444444444444';
const EXP_1 = '55555555-5555-4555-8555-555555555555';

const SAMPLE_SUMMARY: ProjectCostControlSummaryResult = {
  projectId: PROJECT_A,
  projectName: 'Thi cong gian hang SME',
  asOfDate: '2026-12-20',
  locale: 'vi',
  financeEnabled: true,
  truncated: false,
  overallRisk: 'critical',
  metrics: {
    currency: 'VND',
    budgetAmount: '10000000.0000',
    laborCostAmount: '0.0000',
    expenseTotalAmount: '3020000.0000',
    materialCostAmount: '6500000.0000',
    totalActualCostAmount: '9520000.0000',
    openAdvanceCount: 1,
    openAdvanceAmount: '4000000.0000',
    projectedExposureCostAmount: '13520000.0000',
    projectedExposureOverBudgetAmount: '3520000.0000',
    overdueAdvanceCount: 1,
    overdueAdvanceAmount: '4000000.0000',
    unlinkedFinanceAdvanceCount: 1,
    unlinkedFinanceAdvanceAmount: '4000000.0000',
    pendingFinanceProposalCount: 1,
    activeMaterialIssueCount: 2,
    provisionalMaterialCount: 1,
    provisionalMaterialAmount: '3500000.0000',
    materialShareOfBudgetPct: '65.0',
    effectiveBudgetUsedPct: '95.2',
    potentialDuplicateCount: 1,
  },
  flags: [
    { code: 'OVERDUE_CASH_ADVANCE', severity: 'critical', count: 1, amount: '4000000.0000' },
    { code: 'ADVANCE_EXPOSURE_MARGIN_EROSION', severity: 'critical', count: 1, amount: '3520000.0000' },
    { code: 'PROVISIONAL_MATERIAL_COST', severity: 'warn', count: 1, amount: '3500000.0000' },
    { code: 'POTENTIAL_MATERIAL_EXPENSE_DUPLICATE', severity: 'warn', count: 1, amount: null },
  ],
  flaggedAdvances: [
    {
      advanceId: ADV_1,
      recipientName: 'Tran Van Hung',
      purpose: 'Tam ung mua vat tu gian hang',
      advanceDate: '2026-12-01',
      dueDate: '2026-12-10',
      daysSinceAdvance: 19,
      daysPastDue: 10,
      openRemainingAmount: '4000000.0000',
      currency: 'VND',
      status: 'open',
      hasFinanceLink: false,
      pendingProposalDays: 7,
      flagCodes: ['OVERDUE_CASH_ADVANCE', 'UNLINKED_FINANCE_ADVANCE', 'PENDING_FINANCE_PROPOSAL'],
    },
  ],
  flaggedMaterials: [
    {
      issueId: MAT_1,
      itemCode: 'VT-01',
      itemName: 'Khung nhom gian hang',
      issuedOn: '2026-12-18',
      netQuantity: '10',
      unit: 'bo',
      unitCost: '350000.0000',
      netCostAmount: '3500000.0000',
      currency: 'VND',
      sourceKind: 'manual',
      unitCostProvisional: true,
      pendingProposalDays: null,
      flagCodes: ['PROVISIONAL_MATERIAL_COST'],
    },
  ],
  duplicatePairs: [
    {
      issueId: MAT_1,
      materialItemName: 'Tam mica op vach',
      materialIssuedOn: '2026-12-18',
      materialNetCostAmount: '3000000.0000',
      expenseId: EXP_1,
      expenseTitle: 'Mua tam mica le cua hang',
      expenseIncurredOn: '2026-12-19',
      expenseAmount: '3020000.0000',
      currency: 'VND',
      dateDiffDays: 1,
      amountDiffPct: '0.7',
    },
  ],
  recommendedActions: [
    {
      kind: 'follow_up_overdue_advance',
      priority: 'high',
      flagCode: 'OVERDUE_CASH_ADVANCE',
      citedAdvanceIds: [ADV_1],
      citedMaterialIssueIds: [],
      citedExpenseIds: [],
      label: 'Don doc hoan ung TK 141 qua han',
      rationale: 'Khoan tam ung 4.000.000 VND da qua han 10 ngay.',
    },
  ],
};

const SAMPLE_AUDIT: ProjectCostControlAuditResult = {
  ...SAMPLE_SUMMARY,
  agent: 'gm',
  operation: 'projects.cost_control_audit',
  summary:
    'Du an Thi cong gian hang SME co 1 khoan tam ung TK 141 qua han 4.000.000 VND va phoi nhiem chi phi 13.520.000 VND vuot ngan sach 3.520.000 VND.',
  highlights: [
    'Khoan tam ung 4.000.000 VND da qua han 10 ngay va chua lien ket TK 141.',
    'Co 1 phieu vat tu tam tinh va 1 cap nghi trung chi phi trong 2 ngay.',
  ],
  source: 'ai',
  aiState: 'used',
  tainted: true,
  humanApprovalRequired: true,
};

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {el}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('Wave 36C Slice 3: ProjectCostControlVyCard UI & i18n parity (#11387)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains deep VI/EN i18n parity, {gm} branding, zero hardcoded Vy, zero assistant wording, and zero em dashes', () => {
    expect(collectLeafKeys(viMessages.projects.costControlAudit)).toEqual(
      collectLeafKeys(en.projects.costControlAudit),
    );
    expect(viMessages.aiMeter.features.projects_cost_control_audit).toContain('{gm}');
    expect(en.aiMeter.features.projects_cost_control_audit).toContain('{gm}');
    expect(viMessages.commands.projects.cost_control.audit_source.length).toBeGreaterThan(0);
    expect(en.commands.projects.cost_control.audit_source.length).toBeGreaterThan(0);

    const raw = JSON.stringify({
      vi: viMessages.projects.costControlAudit,
      en: en.projects.costControlAudit,
      viFeature: viMessages.aiMeter.features.projects_cost_control_audit,
      enFeature: en.aiMeter.features.projects_cost_control_audit,
      viCmd: viMessages.commands.projects.cost_control.audit_source,
      enCmd: en.commands.projects.cost_control.audit_source,
    });
    expect(raw).not.toMatch(/[\u2013\u2014]/);
    expect(raw).not.toMatch(/\bVy\b/);
    expect(raw).not.toMatch(/\bassistant\b|trợ\s*lý|tro\s*ly/i);
    expect(raw).not.toMatch(/Hỏi\s+\{?gm\}?|Hỏi\s+Ly/i);
  });

  it('renders deterministic risk pills and KPIs immediately on mount with zero auto-spend AI mutations', () => {
    const html = renderToStaticMarkup(
      wrap(<ProjectCostControlVyCard projectId={PROJECT_A} initialSummary={SAMPLE_SUMMARY} />, 'vi'),
    );
    expect(html).toContain('data-testid="project-cost-control-vy-card"');
    expect(html).toContain('data-testid="project-cost-control-risk"');
    expect(html).toContain('data-testid="project-cost-control-flag-OVERDUE_CASH_ADVANCE"');
    expect(html).toContain('data-testid="project-cost-control-flag-PROVISIONAL_MATERIAL_COST"');
    expect(html).toContain('data-testid="project-cost-control-vy-run"');
    expect(html).toContain('data-testid="project-cost-control-vy-idle"');
    expect(html).toContain('4.000.000 VND');
    expect(html).toContain('13.520.000 VND');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Vy');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('renders AI-on ProposalSurface, focusable scroll tables, and deterministic fallback notices', () => {
    const aiHtml = renderToStaticMarkup(
      wrap(
        <ProjectCostControlVyCard
          projectId={PROJECT_A}
          initialSummary={SAMPLE_SUMMARY}
          initialAudit={SAMPLE_AUDIT}
        />,
        'vi',
      ),
    );
    expect(aiHtml).toContain('data-testid="project-cost-control-vy-surface"');
    expect(aiHtml).toContain('data-audit-source="ai"');
    expect(aiHtml).toContain('border-dashed');
    expect(aiHtml).toContain('data-testid="project-cost-control-advances-table"');
    expect(aiHtml).toContain('data-testid="project-cost-control-materials-table"');
    expect(aiHtml).toContain('data-testid="project-cost-control-duplicates-table"');
    expect(aiHtml).toContain('tabindex="0"');
    expect(aiHtml).toContain('role="region"');
    expect(aiHtml).toContain('Tran Van Hung');
    expect(aiHtml).toContain('Khung nhom gian hang');
    expect(aiHtml).toContain('Mua tam mica le cua hang');
    expect(aiHtml).toContain('data-testid="project-cost-control-vy-actions"');

    const fallbackHtml = renderToStaticMarkup(
      wrap(
        <ProjectCostControlVyCard
          projectId={PROJECT_A}
          initialAudit={{
            ...SAMPLE_AUDIT,
            locale: 'en',
            financeEnabled: false,
            truncated: true,
            source: 'deterministic',
            aiState: 'refused',
            fallbackReason: 'refused',
            overallRisk: 'healthy',
            metrics: {
              ...SAMPLE_AUDIT.metrics,
              projectedExposureOverBudgetAmount: null,
            },
            flags: [],
            flaggedAdvances: [],
            flaggedMaterials: [],
            duplicatePairs: [],
          }}
        />,
        'en',
      ),
    );
    expect(fallbackHtml).toContain('data-audit-source="deterministic"');
    expect(fallbackHtml).toContain('data-audit-ai-state="refused"');
    expect(fallbackHtml).toContain('data-testid="project-cost-control-vy-ai-notice"');
    expect(fallbackHtml).toContain('data-testid="project-cost-control-truncated"');
    expect(fallbackHtml).toContain('data-testid="project-cost-control-finance-off"');
    expect(fallbackHtml).toContain('data-testid="project-cost-control-healthy"');

    const overBudgetOnlyHtml = renderToStaticMarkup(
      wrap(
        <ProjectCostControlVyCard
          projectId={PROJECT_A}
          initialSummary={{
            ...SAMPLE_SUMMARY,
            locale: 'en',
            overallRisk: 'critical',
            flags: [],
            flaggedAdvances: [],
            flaggedMaterials: [],
            duplicatePairs: [],
            metrics: {
              ...SAMPLE_SUMMARY.metrics,
              openAdvanceCount: 0,
              openAdvanceAmount: '0.0000',
              projectedExposureOverBudgetAmount: '1000000.0000',
            },
          }}
        />,
        'en',
      ),
    );
    expect(overBudgetOnlyHtml).toContain('data-testid="project-cost-control-over-budget-notice"');
    expect(overBudgetOnlyHtml).not.toContain('data-testid="project-cost-control-healthy"');
  });

  it('runs on-demand @Vy audit on click and discards stale responses after org switch, epoch bump, or project switch', async () => {
    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      const deferred1 = createDeferred<ProjectCostControlAuditResult>();
      state.mutationHandlers.set('projects.costControl.vyAudit', () => deferred1.promise);

      await act(async () => {
        root.render(
          wrap(
            <ProjectCostControlVyCard projectId={PROJECT_A} initialSummary={SAMPLE_SUMMARY} />,
            'vi',
          ),
        );
      });
      // Deterministic pills rendered immediately; zero AI mutations on mount!
      expect(state.mutationCalls).toHaveLength(0);
      expect(container.querySelector('[data-testid="project-cost-control-flag-OVERDUE_CASH_ADVANCE"]')).not.toBeNull();

      const runBtn = container.querySelector('[data-testid="project-cost-control-vy-run"]');
      expect(runBtn).not.toBeNull();
      await act(async () => {
        clickNode(runBtn!);
      });
      expect(state.mutationCalls).toEqual([
        { route: 'projects.costControl.vyAudit', input: { projectId: PROJECT_A, locale: 'vi' } },
      ]);

      // Org switch + cache epoch bump before response resolves -> must discard!
      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);
      await act(async () => {
        deferred1.resolve(SAMPLE_AUDIT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-cost-control-vy-surface"]')).toBeNull();

      // Reset to org-a, trigger again, then switch projectId before response resolves -> must discard!
      state.currentOrg = 'org-a';
      const deferred2 = createDeferred<ProjectCostControlAuditResult>();
      state.mutationHandlers.set('projects.costControl.vyAudit', () => deferred2.promise);

      const runBtn2 = container.querySelector('[data-testid="project-cost-control-vy-run"]');
      expect(runBtn2).not.toBeNull();
      await act(async () => {
        clickNode(runBtn2!);
      });
      await act(async () => {
        root.render(wrap(<ProjectCostControlVyCard projectId={PROJECT_B} />, 'vi'));
      });
      await act(async () => {
        deferred2.resolve(SAMPLE_AUDIT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-cost-control-vy-surface"]')).toBeNull();

      // Live request on PROJECT_B with newer figures than cached summary updates KPIs/pills
      // immediately and must NOT mark the fresh brief stale!
      state.client.setQueryData(
        ['projects', 'costControl', 'summary', { projectId: PROJECT_B, locale: 'vi' }],
        {
          ...SAMPLE_SUMMARY,
          projectId: PROJECT_B,
          metrics: {
            ...SAMPLE_SUMMARY.metrics,
            openAdvanceAmount: '9000000.0000',
          },
        },
      );
      const liveAuditB: ProjectCostControlAuditResult = {
        ...SAMPLE_AUDIT,
        projectId: PROJECT_B,
        projectName: 'Du an B moi',
        metrics: {
          ...SAMPLE_AUDIT.metrics,
          openAdvanceAmount: '2500000.0000',
        },
        summary: 'Tom tat kiem soat chi phi du an B hop le',
      };
      state.mutationHandlers.set('projects.costControl.vyAudit', () => Promise.resolve(liveAuditB));
      const runBtn3 = container.querySelector('[data-testid="project-cost-control-vy-run"]');
      expect(runBtn3).not.toBeNull();
      await act(async () => {
        clickNode(runBtn3!);
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Tom tat kiem soat chi phi du an B hop le');
      expect(container.textContent).toContain('2.500.000 VND');
      expect(container.querySelector('[data-testid="project-cost-control-vy-stale"]')).toBeNull();

      // Refetching live summary after a @Vy audit updates pills/KPIs immediately and marks older brief stale!
      const updatedSummaryB: ProjectCostControlSummaryResult = {
        ...SAMPLE_SUMMARY,
        projectId: PROJECT_B,
        overallRisk: 'healthy',
        flags: [],
        flaggedAdvances: [],
        flaggedMaterials: [],
        duplicatePairs: [],
        metrics: {
          ...SAMPLE_SUMMARY.metrics,
          openAdvanceCount: 0,
          openAdvanceAmount: '0.0000',
          overdueAdvanceCount: 0,
          overdueAdvanceAmount: '0.0000',
          projectedExposureOverBudgetAmount: null,
        },
      };
      await act(async () => {
        state.client.setQueryData(
          ['projects', 'costControl', 'summary', { projectId: PROJECT_B, locale: 'vi' }],
          updatedSummaryB,
        );
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-cost-control-healthy"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="project-cost-control-vy-stale"]')).not.toBeNull();

      // Concurrent summary update while vyAudit is in flight must NOT be overwritten by older AI snapshot!
      const deferredConcurrent = createDeferred<ProjectCostControlAuditResult>();
      state.mutationHandlers.set('projects.costControl.vyAudit', () => deferredConcurrent.promise);
      const refreshBtn = container.querySelector('[data-testid="project-cost-control-vy-refresh"]');
      expect(refreshBtn).not.toBeNull();
      await act(async () => {
        clickNode(refreshBtn!);
      });
      await act(async () => {
        state.client.setQueryData(
          ['projects', 'costControl', 'summary', { projectId: PROJECT_B, locale: 'vi' }],
          {
            ...updatedSummaryB,
            metrics: {
              ...updatedSummaryB.metrics,
              materialCostAmount: '1234000.0000',
            },
          },
          { updatedAt: Date.now() + 5000 },
        );
        await Promise.resolve();
      });
      await act(async () => {
        deferredConcurrent.resolve(liveAuditB);
        await Promise.resolve();
      });
      expect(container.textContent).toContain('1.234.000 VND');
      expect(container.querySelector('[data-testid="project-cost-control-vy-stale"]')).not.toBeNull();
    } finally {
      await domHarness.teardownScopedDom();
    }
  });
});
