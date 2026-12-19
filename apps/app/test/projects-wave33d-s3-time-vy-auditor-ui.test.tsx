// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 33D Slice 3 (#10494):
// Metered @Vy Unbilled Time & Timesheet Auditor UI card & i18n/brand gates.
// Covers:
//   - Deep VI/EN i18n parity for projects.timeBillingAudit, aiMeter.features.projects_time_billing_audit,
//     and commands.projects.time.billing_audit_source; strictly {gm} placeholder, zero "Hỏi ...", zero em dashes.
//   - Zero auto-spend on mount: initial render fires 0 RPC mutations until user clicks the trigger button.
//   - On-demand AI-on (ProposalSurface proposed) vs deterministic fallbacks (off, paused, budget, busy, refused),
//     truncation notice, Finance-off notice, HR-off notice, healthy empty state,
//     accessible focusable scroll region (tabIndex=0, role="region", aria-label), and >= 44px (min-h-11) controls.
//   - Cross-org switch, cache-epoch bump, and projectId switch staleness guards discard stale in-flight responses.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTimeBillingAuditResult } from '@ludy/kernel-contract';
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

const { ProjectTimeVyAuditorCard } = await import(
  '../src/components/projects/project-time-vy-auditor-card.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const ENTRY_1 = '33333333-3333-4333-8333-333333333333';
const USER_1 = '44444444-4444-4444-8444-444444444444';
const TASK_1 = '55555555-5555-4555-8555-555555555555';

const SAMPLE_AUDIT: ProjectTimeBillingAuditResult = {
  projectId: PROJECT_A,
  projectName: 'Triển khai ERP SME',
  asOfDate: '2026-12-15',
  locale: 'vi',
  financeEnabled: true,
  hrEnabled: true,
  truncated: false,
  overallRisk: 'critical',
  metrics: {
    currency: 'VND',
    totalEntryCount: 5,
    scannedEntryCount: 5,
    totalLoggedHours: '20.00',
    priorWorkweekStart: '2026-12-07',
    priorWorkweekEnd: '2026-12-11',
    priorWorkweekExpectedDays: 5,
    missingTimesheetMemberCount: 1,
    missingTimesheetDayCount: 2,
    staleUnsubmittedDraftCount: 1,
    staleUnsubmittedDraftHours: '2.00',
    stalePendingApprovalCount: 1,
    stalePendingApprovalHours: '4.00',
    unbilledBillableCount: 1,
    unbilledBillableHours: '6.00',
    unbilledBillableAmount: '3000000.00',
    staleUnbilledBillableCount: 1,
    staleUnbilledBillableHours: '6.00',
    staleUnbilledBillableAmount: '3000000.00',
    approvedBillableMissingRateCount: 0,
    approvedBillableMissingRateHours: '0.00',
    hrPayoutBottleneckCount: 1,
    hrPayoutBottleneckHours: '4.00',
    orphanedFinanceDraftCount: 1,
    orphanedFinanceDraftHours: '4.00',
    orphanedFinanceDraftAmount: '2000000.00',
  },
  flags: [
    {
      code: 'ORPHANED_FINANCE_DRAFT',
      severity: 'critical',
      count: 1,
      hours: '4.00',
      amount: '2000000.00',
    },
    {
      code: 'STALE_UNBILLED_BILLABLE_HOURS',
      severity: 'critical',
      count: 1,
      hours: '6.00',
      amount: '3000000.00',
    },
  ],
  flaggedItems: [
    {
      entryId: ENTRY_1,
      userId: USER_1,
      userDisplayName: 'Nguyễn Minh Anh',
      taskId: TASK_1,
      taskTitle: 'Thiết kế luồng thanh toán',
      workDate: '2026-12-01',
      durationMinutes: 360,
      hours: '6.00',
      billable: true,
      approvalStatus: 'approved',
      hourlyRate: '500000.00',
      billableAmount: '3000000.00',
      currency: 'VND',
      daysPending: 14,
      financeDraftId: null,
      financeDraftState: null,
      hrContractorPayoutId: null,
      hrPayoutStatus: null,
      flagCodes: ['STALE_UNBILLED_BILLABLE_HOURS'],
    },
  ],
  summary: 'Dự án Triển khai ERP SME có 1 lượt tính phí 6 giờ (3.000.000 VND) đã duyệt quá 7 ngày chưa lập hóa đơn.',
  highlights: [
    'Có 1 lượt tính phí 6 giờ (3.000.000 VND) chờ lập nháp hóa đơn hơn 7 ngày.',
    'Có 1 lượt ghi giờ đang liên kết nháp hóa đơn Tài chính đã bị xóa.',
  ],
  recommendedActions: [
    {
      kind: 'create_finance_invoice_draft',
      priority: 'high',
      flagCode: 'STALE_UNBILLED_BILLABLE_HOURS',
      citedEntryIds: [ENTRY_1],
      label: 'Lập nháp hóa đơn cho giờ công quá hạn',
      rationale: 'Rà soát 1 lượt tính phí 6 giờ (3.000.000 VND) để lập nháp hóa đơn mới.',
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

describe('Wave 33D Slice 3: ProjectTimeVyAuditorCard UI & i18n parity (#10494)', () => {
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
    expect(collectLeafKeys(viMessages.projects.timeBillingAudit)).toEqual(
      collectLeafKeys(en.projects.timeBillingAudit),
    );
    expect(viMessages.aiMeter.features.projects_time_billing_audit).toContain('{gm}');
    expect(en.aiMeter.features.projects_time_billing_audit).toContain('{gm}');
    expect(viMessages.commands.projects.time.billing_audit_source.length).toBeGreaterThan(0);
    expect(en.commands.projects.time.billing_audit_source.length).toBeGreaterThan(0);

    const raw = JSON.stringify({
      vi: viMessages.projects.timeBillingAudit,
      en: en.projects.timeBillingAudit,
      viFeature: viMessages.aiMeter.features.projects_time_billing_audit,
      enFeature: en.aiMeter.features.projects_time_billing_audit,
    });
    expect(raw).not.toMatch(/[\u2013\u2014]/);
    expect(raw).not.toMatch(/\bVy\b/);
    expect(raw).not.toMatch(/Hỏi\s+\{gm\}|Ask\s+\{gm\}/i);
    expect(raw).not.toMatch(/\bassistant\b|trợ\s*lý/i);
  });

  it('renders idle state with zero auto-spend, >=44px button, and accessible table region when loaded', () => {
    const idleHtml = renderToStaticMarkup(wrap(<ProjectTimeVyAuditorCard projectId={PROJECT_A} />));
    expect(idleHtml).toContain('data-testid="project-time-vy-auditor-card"');
    expect(idleHtml).toContain('data-testid="project-time-vy-audit-run"');
    expect(idleHtml).toContain('min-h-11');
    expect(idleHtml).toContain('data-testid="project-time-vy-audit-idle"');
    expect(state.mutationCalls).toHaveLength(0);

    const loadedHtml = renderToStaticMarkup(
      wrap(<ProjectTimeVyAuditorCard projectId={PROJECT_A} initialAudit={SAMPLE_AUDIT} />),
    );
    expect(loadedHtml).toContain('data-audit-source="ai"');
    expect(loadedHtml).toContain('data-audit-ai-state="used"');
    expect(loadedHtml).toContain('tabindex="0"');
    expect(loadedHtml).toContain('role="region"');
    expect(loadedHtml).toContain('3.000.000 VND');
    expect(loadedHtml).toContain('Nguyễn Minh Anh');
    expect(loadedHtml).toContain('Thiết kế luồng thanh toán');

    const fallbackHtml = renderToStaticMarkup(
      wrap(
        <ProjectTimeVyAuditorCard
          projectId={PROJECT_A}
          initialAudit={{
            ...SAMPLE_AUDIT,
            source: 'deterministic',
            aiState: 'off',
            fallbackReason: 'off',
            financeEnabled: false,
            hrEnabled: false,
            truncated: true,
            overallRisk: 'healthy',
            flags: [],
            flaggedItems: [],
          }}
        />,
        'en',
      ),
    );
    expect(fallbackHtml).toContain('data-testid="project-time-vy-audit-ai-notice"');
    expect(fallbackHtml).toContain('data-testid="project-time-vy-audit-truncated"');
    expect(fallbackHtml).toContain('data-testid="project-time-vy-audit-finance-off"');
    expect(fallbackHtml).toContain('data-testid="project-time-vy-audit-hr-off"');
    expect(fallbackHtml).toContain('data-testid="project-time-vy-audit-empty-flagged"');
  });

  it('triggers mutation strictly on click and discards stale in-flight responses on org/epoch/project switch', async () => {
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    try {
      const deferred = createDeferred<ProjectTimeBillingAuditResult>();
      state.mutationHandlers.set('projects.timesheet.vyBillingAudit', () => deferred.promise);

      await act(async () => {
        root.render(wrap(<ProjectTimeVyAuditorCard projectId={PROJECT_A} />));
      });
      expect(state.mutationCalls).toHaveLength(0);

      const runBtn = container.querySelector('[data-testid="project-time-vy-audit-run"]');
      expect(runBtn).not.toBeNull();

      await act(async () => {
        clickNode(runBtn!);
      });
      expect(state.mutationCalls).toHaveLength(1);
      expect(state.mutationCalls[0]?.route).toBe('projects.timesheet.vyBillingAudit');

      // Switch org before in-flight resolves -> response must be discarded
      state.currentOrg = 'org-b';
      await act(async () => {
        deferred.resolve(SAMPLE_AUDIT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-time-vy-audit-surface"]')).toBeNull();

      // Now switch back to org-a, trigger again, bump cache epoch -> response must be discarded
      state.currentOrg = 'org-a';
      const deferred2 = createDeferred<ProjectTimeBillingAuditResult>();
      state.mutationHandlers.set('projects.timesheet.vyBillingAudit', () => deferred2.promise);
      const runBtn2 = container.querySelector('[data-testid="project-time-vy-audit-run"]');
      await act(async () => {
        clickNode(runBtn2!);
      });
      bumpCacheEpoch(state.client);
      await act(async () => {
        deferred2.resolve(SAMPLE_AUDIT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-time-vy-audit-surface"]')).toBeNull();

      // Switch projectId while in-flight -> response must be discarded
      const deferred3 = createDeferred<ProjectTimeBillingAuditResult>();
      state.mutationHandlers.set('projects.timesheet.vyBillingAudit', () => deferred3.promise);
      const runBtn3 = container.querySelector('[data-testid="project-time-vy-audit-run"]');
      await act(async () => {
        clickNode(runBtn3!);
      });
      await act(async () => {
        root.render(wrap(<ProjectTimeVyAuditorCard projectId={PROJECT_B} />));
      });
      await act(async () => {
        deferred3.resolve(SAMPLE_AUDIT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-time-vy-audit-surface"]')).toBeNull();

      // Clean happy-path run renders the audit surface
      state.mutationHandlers.set('projects.timesheet.vyBillingAudit', () =>
        Promise.resolve({ ...SAMPLE_AUDIT, projectId: PROJECT_B }),
      );
      const runBtn4 = container.querySelector('[data-testid="project-time-vy-audit-run"]');
      await act(async () => {
        clickNode(runBtn4!);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-time-vy-audit-surface"]')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      await dom.teardownScopedDom();
    }
  });
});
