// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 32C Slice 3 (#10308):
// Metered @Vy Project Expense Cost & Receipt Auditor UI card & i18n/brand gates.
// Covers:
//   - Deep VI/EN i18n parity for projects.expenseCostAudit, aiMeter.features.projects_expense_cost_audit,
//     and commands.projects.expense.cost_audit_source; strictly {gm} placeholder, zero "Hỏi ...", zero em dashes.
//   - Zero auto-spend on mount: initial render fires 0 RPC mutations until user clicks the trigger button.
//   - On-demand AI-on (ProposalSurface proposed) vs deterministic fallbacks (off, paused, budget, busy, refused),
//     truncation notice, Finance-off notice, healthy empty state, decimal.js negative margin formatting,
//     accessible focusable scroll region (tabIndex=0, role="region", aria-label), and >= 44px (min-h-11) controls.
//   - Cross-org switch, cache-epoch bump, and projectId switch staleness guards discard stale in-flight responses.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectExpenseCostAuditResult } from '@ludy/kernel-contract';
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
            queryFn: () => Promise.resolve(state.client.getQueryData([...path, opts?.input ?? null]) ?? null),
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

const { ProjectExpenseVyAuditorCard } = await import(
  '../src/components/projects/project-expense-vy-auditor-card.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const EXPENSE_1 = '33333333-3333-4333-8333-333333333333';

const SAMPLE_AUDIT: ProjectExpenseCostAuditResult = {
  projectId: PROJECT_A,
  projectName: 'Trien khai Web SME',
  asOfDate: '2026-07-15',
  locale: 'vi',
  financeEnabled: true,
  truncated: false,
  overallRisk: 'critical',
  metrics: {
    currency: 'VND',
    billingMode: 'fixed_fee',
    totalExpenseCount: 3,
    scannedExpenseCount: 3,
    totalExpenseAmount: '12000000.0000',
    unbookedCount: 1,
    unbookedAmount: '4000000.0000',
    overdueUnbookedCount: 1,
    overdueUnbookedAmount: '4000000.0000',
    pendingApprovalCount: 0,
    pendingApprovalAmount: '0.0000',
    postedCount: 1,
    postedAmount: '5000000.0000',
    rejectedOrFailedCount: 1,
    rejectedOrFailedAmount: '3000000.0000',
    billableCount: 1,
    billableAmount: '4000000.0000',
    unbilledPassthroughCount: 1,
    unbilledPassthroughAmount: '4000000.0000',
    overdueUnbilledPassthroughCount: 1,
    overdueUnbilledPassthroughAmount: '4000000.0000',
    billedPassthroughCount: 0,
    billedPassthroughAmount: '0.0000',
    missingVendorOrNoteCount: 1,
    budgetAmount: '10000000.0000',
    budgetHours: null,
    budgetUsedPct: '120.0',
    laborCostAmount: '0.0000',
    totalActualCostAmount: '12000000.0000',
    netMarginAmount: '-2000000.0000',
    marginPct: '-20.0',
    loggedHoursWithoutCostRate: '1.00',
    hasUnconfiguredCostRate: true,
  },
  flags: [
    { code: 'OVERDUE_UNBOOKED_VOUCHER', severity: 'critical', count: 1, amount: '4000000.0000' },
    { code: 'OVERDUE_UNBILLED_PASSTHROUGH', severity: 'critical', count: 1, amount: '4000000.0000' },
    { code: 'BUDGET_OVER_100', severity: 'critical', count: 1, amount: '12000000.0000' },
    { code: 'NEGATIVE_MARGIN', severity: 'critical', count: 1, amount: '-2000000.0000' },
  ],
  flaggedItems: [
    {
      expenseId: EXPENSE_1,
      title: 'Phi cloud thang truoc',
      category: 'software',
      vendorName: 'VN Cloud',
      hasNote: false,
      incurredOn: '2026-07-01',
      daysSinceIncurred: 14,
      amount: '4000000.0000',
      currency: 'VND',
      billableToClient: true,
      billedAt: null,
      effectiveVoucherStatus: 'none',
      voucherVoided: false,
      flagCodes: ['OVERDUE_UNBOOKED_VOUCHER', 'OVERDUE_UNBILLED_PASSTHROUGH', 'MISSING_VENDOR_OR_NOTE'],
    },
  ],
  summary: 'Du an Trien khai Web SME co 3 khoan chi phi tong 12.000.000 VND va 1 khoan qua 7 ngay chua gui phieu chi.',
  highlights: [
    'Khoan 4.000.000 VND da qua 7 ngay chua gui de xuat phieu chi.',
    'Bien loi nhuan du an dang am -2.000.000 VND.',
  ],
  recommendedActions: [
    {
      kind: 'propose_finance_voucher',
      priority: 'high',
      flagCode: 'OVERDUE_UNBOOKED_VOUCHER',
      citedExpenseIds: [EXPENSE_1],
      label: 'Gui de xuat phieu chi cho khoan qua han',
      rationale: 'Ra soat chung tu va gui de xuat sang Tai chinh de quan ly duyet.',
    },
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

describe('Wave 32C Slice 3: ProjectExpenseVyAuditorCard UI & i18n parity (#10308)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains deep VI/EN i18n parity, {gm} branding, zero hardcoded Vy, and zero em dashes', () => {
    expect(collectLeafKeys(viMessages.projects.expenseCostAudit)).toEqual(
      collectLeafKeys(en.projects.expenseCostAudit),
    );
    expect(viMessages.aiMeter.features.projects_expense_cost_audit).toContain('{gm}');
    expect(en.aiMeter.features.projects_expense_cost_audit).toContain('{gm}');
    expect(viMessages.commands.projects.expense.cost_audit_source.length).toBeGreaterThan(0);
    expect(en.commands.projects.expense.cost_audit_source.length).toBeGreaterThan(0);

    const raw = JSON.stringify({
      vi: viMessages.projects.expenseCostAudit,
      en: en.projects.expenseCostAudit,
      viFeature: viMessages.aiMeter.features.projects_expense_cost_audit,
      enFeature: en.aiMeter.features.projects_expense_cost_audit,
      viCmd: viMessages.commands.projects.expense.cost_audit_source,
      enCmd: en.commands.projects.expense.cost_audit_source,
    });
    expect(raw).not.toMatch(/[\u2013\u2014]/);
    expect(raw).not.toMatch(/\bVy\b/);
    expect(raw).not.toMatch(/Hỏi\s+\{?gm\}?|Hỏi\s+Ly/i);
  });

  it('fires zero auto-spend RPC mutations on mount and renders accessible >= 44px idle trigger', () => {
    const html = renderToStaticMarkup(wrap(<ProjectExpenseVyAuditorCard projectId={PROJECT_A} />, 'vi'));
    expect(html).toContain('data-testid="project-expense-vy-auditor-card"');
    expect(html).toContain('data-testid="project-expense-vy-audit-run"');
    expect(html).toContain('data-testid="project-expense-vy-audit-idle"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Vy');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('renders AI-on ProposalSurface, decimal.js negative margin, flags, focusable scroll table, and deterministic fallback notices', () => {
    const aiHtml = renderToStaticMarkup(
      wrap(<ProjectExpenseVyAuditorCard projectId={PROJECT_A} initialAudit={SAMPLE_AUDIT} />, 'vi'),
    );
    expect(aiHtml).toContain('data-testid="project-expense-vy-audit-surface"');
    expect(aiHtml).toContain('data-audit-source="ai"');
    expect(aiHtml).toContain('border-dashed');
    expect(aiHtml).toContain('12.000.000 VND');
    expect(aiHtml).toContain('-2.000.000 VND');
    expect(aiHtml).toContain('data-testid="project-expense-vy-audit-table-region"');
    expect(aiHtml).toContain('tabindex="0"');
    expect(aiHtml).toContain('role="region"');
    expect(aiHtml).toContain('Phi cloud thang truoc');
    expect(aiHtml).toContain('data-testid="project-expense-vy-audit-actions"');
    expect(aiHtml).toContain('min-h-11');

    const fallbackHtml = renderToStaticMarkup(
      wrap(
        <ProjectExpenseVyAuditorCard
          projectId={PROJECT_A}
          initialAudit={{
            ...SAMPLE_AUDIT,
            locale: 'en',
            financeEnabled: false,
            truncated: true,
            source: 'deterministic',
            aiState: 'refused',
            fallbackReason: 'refused',
            flaggedItems: [],
            overallRisk: 'healthy',
          }}
        />,
        'en',
      ),
    );
    expect(fallbackHtml).toContain('data-audit-source="deterministic"');
    expect(fallbackHtml).toContain('data-audit-ai-state="refused"');
    expect(fallbackHtml).toContain('data-testid="project-expense-vy-audit-ai-notice"');
    expect(fallbackHtml).toContain('data-testid="project-expense-vy-audit-truncated"');
    expect(fallbackHtml).toContain('data-testid="project-expense-vy-audit-finance-off"');
    expect(fallbackHtml).toContain('data-testid="project-expense-vy-audit-empty-flagged"');

    const voidedHtml = renderToStaticMarkup(
      wrap(
        <ProjectExpenseVyAuditorCard
          projectId={PROJECT_A}
          initialAudit={{
            ...SAMPLE_AUDIT,
            flaggedItems: [
              {
                ...SAMPLE_AUDIT.flaggedItems[0]!,
                effectiveVoucherStatus: 'posted',
                voucherVoided: true,
              },
            ],
          }}
        />,
        'en',
      ),
    );
    expect(voidedHtml).toContain('Voucher voided');
    expect(voidedHtml).not.toContain('>Posted<');
  });

  it('runs on-demand mutation when clicked and discards stale responses after org switch, cache epoch bump, or project switch', async () => {
    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      const deferred1 = createDeferred<ProjectExpenseCostAuditResult>();
      state.mutationHandlers.set('projects.expenses.vyCostAudit', () => deferred1.promise);

      await act(async () => {
        root.render(wrap(<ProjectExpenseVyAuditorCard projectId={PROJECT_A} />, 'vi'));
      });
      // Still zero calls on mount!
      expect(state.mutationCalls).toHaveLength(0);

      const runBtn = container.querySelector('[data-testid="project-expense-vy-audit-run"]');
      expect(runBtn).not.toBeNull();
      await act(async () => {
        clickNode(runBtn!);
      });
      expect(state.mutationCalls).toEqual([
        { route: 'projects.expenses.vyCostAudit', input: { projectId: PROJECT_A, locale: 'vi' } },
      ]);

      // Org switch + cache epoch bump before response resolves -> must discard!
      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);
      await act(async () => {
        deferred1.resolve(SAMPLE_AUDIT);
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain('Phi cloud thang truoc');

      // Reset to org-a, trigger again, then switch projectId before response resolves -> must discard!
      state.currentOrg = 'org-a';
      const deferred2 = createDeferred<ProjectExpenseCostAuditResult>();
      state.mutationHandlers.set('projects.expenses.vyCostAudit', () => deferred2.promise);

      const runBtn2 = container.querySelector('[data-testid="project-expense-vy-audit-run"]');
      expect(runBtn2).not.toBeNull();
      await act(async () => {
        clickNode(runBtn2!);
      });
      await act(async () => {
        root.render(wrap(<ProjectExpenseVyAuditorCard projectId={PROJECT_B} />, 'vi'));
      });
      await act(async () => {
        deferred2.resolve(SAMPLE_AUDIT);
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain('Phi cloud thang truoc');

      // Clean live request on PROJECT_B renders result properly
      const liveAuditB: ProjectExpenseCostAuditResult = {
        ...SAMPLE_AUDIT,
        projectId: PROJECT_B,
        projectName: 'Du an B moi',
        summary: 'Tom tat du an B hop le',
      };
      state.mutationHandlers.set('projects.expenses.vyCostAudit', () => Promise.resolve(liveAuditB));
      const runBtn3 = container.querySelector('[data-testid="project-expense-vy-audit-run"]');
      expect(runBtn3).not.toBeNull();
      await act(async () => {
        clickNode(runBtn3!);
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Tom tat du an B hop le');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });
});
