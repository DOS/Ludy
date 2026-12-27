// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Audit Round 13-3 (#11233):
// - useUrlTab TanStack Router SPA pushState & #hash precedence sync (stock.tsx + finance-nav-prefs.ts)
// - AI query gating (ai.status === 'ready') and refetchOnWindowFocus: false on CIT Evidence & TB Dossier panels
// - Wave 8 deterministic base-query cache invalidations on non-SSE-triggered mutations (never AI summary/readiness/commentary)
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useLocation,
} from '@tanstack/react-router';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  TAX_AUDIT_DOSSIER_STATUS,
  type CitEvidenceChecklistOut,
  type TaxAuditDossierPreviewOut,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { useUrlTab } from '../src/lib/finance-nav-prefs.ts';
import { createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  cache: null as unknown as QueryClient,
  aiStatus: 'unknown' as 'off' | 'ready' | 'budgetStop' | 'unknown',
  recordedQueries: [] as Array<{
    queryKey: unknown;
    enabled: unknown;
    refetchOnWindowFocus: unknown;
  }>,
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (
      options: Parameters<typeof actual.useQuery>[0],
      clientArg?: Parameters<typeof actual.useQuery>[1],
    ) => {
      testState.recordedQueries.push({
        queryKey: options.queryKey,
        enabled: options.enabled,
        refetchOnWindowFocus: options.refetchOnWindowFocus,
      });
      return actual.useQuery(options, clientArg);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.cache = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => new Promise(() => undefined),
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.cache,
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: testState.aiStatus, resetAt: null, percent: null }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/components/document-request-drawer.tsx', () => ({
  DocumentRequestDrawer: () => null,
}));

const { CitExpenseEvidencePanel } = await import('../src/components/finance/cit-expense-evidence-panel.tsx');
const { TbSupportingDossierPanel } = await import('../src/components/finance/tb-supporting-dossier-panel.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const STOCK_TABS = ['inventory', 'health', 'movements', 'warehouses', 'settings'] as const;

const MINIMAL_CIT_CHECKLIST: CitEvidenceChecklistOut = {
  legalEntityId: ENTITY_ID,
  month: '2026-10',
  asOfDate: '2026-10-31',
  sourceTruncated: false,
  summary: {
    scannedDocumentCount: 1,
    flaggedInvoiceCount: 0,
    completeInvoiceCount: 0,
    pendingReviewInvoiceCount: 0,
    waitingClientInvoiceCount: 0,
    incompleteInvoiceCount: 0,
    totalRequiredItems: 0,
    uploadedItemCount: 0,
    receivedPendingReviewItemCount: 0,
    waitingClientItemCount: 0,
    missingItemCount: 0,
    byCategory: {
      non_cash_over_threshold: 0,
      fixed_asset_or_tool: 0,
      services_consulting_marketing: 0,
      office_rent_individual_landlord: 0,
      import_goods: 0,
      cross_period_accrual: 0,
    },
    totalCitExposureVnd: '0',
    citRate: '0.20',
    sourceTruncated: false,
  },
  invoices: [],
  reminderDrafts: [],
  reminderDraftVi: null,
};

const MINIMAL_ROLL_FORWARD: TbSupportingRollForwardOut = {
  legalEntityId: ENTITY_ID,
  month: '2026-10',
  priorMonth: '2026-09',
  asOfDate: '2026-10-31',
  summary: {
    trackedAccountCount: 0,
    completeCount: 0,
    carriedForwardCount: 0,
    needsEvidenceCount: 0,
    needsNewEvidenceCount: 0,
    partialSettlementCheckCount: 0,
    settledCount: 0,
    noBalanceCount: 0,
    attentionRequiredCount: 0,
    totalEvidenceCount: 0,
  },
  accounts: [],
};

const MINIMAL_DOSSIER_PREVIEW: TaxAuditDossierPreviewOut = {
  legalEntityId: ENTITY_ID,
  scope: 'month',
  period: '2026-10',
  fiscalYearEndMonth: 12,
  periods: ['2026-10'],
  status: TAX_AUDIT_DOSSIER_STATUS,
  humanSigningRequired: true,
  autoSigned: false,
  autoFiled: false,
  nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  folderCounts: {
    invoices: 0,
    bankReconciliation: 0,
    tbSupportingDocs: 0,
    citExpenseEvidence: 0,
    taxFilings: 0,
  },
  tbAccountStatuses: [],
  periodStatuses: [],
  missingSourcePeriods: [],
  missingSourceFindings: [],
  originalFileCandidateCount: 0,
  estimatedOriginalFilesBytes: 0,
};

function readSrc(relPath: string): string {
  return readFileSync(new URL(relPath, import.meta.url), 'utf8');
}

describe('Audit R13-3 (#11233): useUrlTab SPA navigation & #hash precedence', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.unstubAllGlobals();
  });

  it('syncs active tab with TanStack Router pushState navigations to /stock#health and back to /stock', async () => {
    const body = domHarness.installScopedDom();
    vi.stubGlobal('self', {});
    vi.stubGlobal('scrollTo', () => undefined);
    const history = createMemoryHistory({ initialEntries: ['/acme/stock'] });
    let capturedSetTab: ((next: (typeof STOCK_TABS)[number]) => void) | null = null;

    function StockTabProbe() {
      const location = useLocation();
      const [activeTab, setActiveTab] = useUrlTab(STOCK_TABS, 'inventory', 'tab', location);
      capturedSetTab = setActiveTab;
      return <div data-testid="active-stock-tab">{activeTab}</div>;
    }

    const rootRoute = createRootRoute();
    const stockRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/$slug/stock',
      component: StockTabProbe,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([stockRoute]),
      history,
    });
    await router.load();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    expect(body.querySelector('[data-testid="active-stock-tab"]')?.textContent).toBe('inventory');

    // SPA pushState navigation to /$slug/stock#health updates active tab immediately
    await act(async () => {
      await router.navigate({ to: '/$slug/stock', params: { slug: 'acme' }, hash: 'health' });
    });
    expect(body.querySelector('[data-testid="active-stock-tab"]')?.textContent).toBe('health');

    // Explicit valid #hash takes precedence over ?tab=
    await act(async () => {
      await router.navigate({
        to: '/$slug/stock',
        params: { slug: 'acme' },
        search: { tab: 'movements' } as never,
        hash: 'health',
      });
    });
    expect(body.querySelector('[data-testid="active-stock-tab"]')?.textContent).toBe('health');

    // Switching tab locally via setActiveTab works, then navigating back to clean /$slug/stock resets to 'inventory'
    await act(async () => {
      capturedSetTab?.('warehouses');
    });
    expect(body.querySelector('[data-testid="active-stock-tab"]')?.textContent).toBe('warehouses');

    await act(async () => {
      await router.navigate({ to: '/$slug/stock', params: { slug: 'acme' } });
    });
    expect(body.querySelector('[data-testid="active-stock-tab"]')?.textContent).toBe('inventory');
  });

  it('wires StockPage useUrlTab to TanStack Router useLocation()', () => {
    const stockSrc = readSrc('../src/routes/stock.tsx');
    expect(stockSrc).toContain('useLocation');
    expect(stockSrc).toMatch(/useUrlTab\(\s*STOCK_TABS,\s*'inventory',\s*'tab',\s*location\s*\)/);
  });
});

describe('Audit R13-3 (#11233): AI query gating (ai.status === ready) & refetchOnWindowFocus: false', () => {
  beforeEach(() => {
    testState.cache.clear();
    testState.recordedQueries.length = 0;
    testState.aiStatus = 'unknown';
  });

  const findRecorded = (prefix: string[]) =>
    testState.recordedQueries.find((q) => {
      const key = q.queryKey;
      return Array.isArray(key) && prefix.every((part, idx) => key[idx] === part);
    });

  const renderInRouter = async (node: ReactNode): Promise<string> => {
    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={testState.cache}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            {node}
          </IntlProvider>
        </QueryClientProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await router.load();
    return renderToStaticMarkup(<RouterProvider router={router} />);
  };

  it('gates citEvidenceSummary on ai.status === ready and disables refetchOnWindowFocus', async () => {
    testState.cache.setQueryData(['org', 'get'], { slug: 'demo', role: 'owner' });
    testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], MINIMAL_CIT_CHECKLIST);

    // 1. ai.status === 'unknown' -> enabled: false, refetchOnWindowFocus: false
    testState.aiStatus = 'unknown';
    await renderInRouter(
      <CitExpenseEvidencePanel slug="demo" month="2026-10" legalEntityId={ENTITY_ID} ready={true} />,
    );
    expect(findRecorded(['financeMonthEnd', 'citEvidenceSummary'])).toMatchObject({
      enabled: false,
      refetchOnWindowFocus: false,
    });

    // 2. ai.status === 'ready' -> enabled: true, refetchOnWindowFocus: false
    testState.recordedQueries.length = 0;
    testState.aiStatus = 'ready';
    await renderInRouter(
      <CitExpenseEvidencePanel slug="demo" month="2026-10" legalEntityId={ENTITY_ID} ready={true} />,
    );
    expect(findRecorded(['financeMonthEnd', 'citEvidenceSummary'])).toMatchObject({
      enabled: true,
      refetchOnWindowFocus: false,
    });
  });

  it('gates taxAuditDossierReadiness on ai.status === ready and disables refetchOnWindowFocus', async () => {
    testState.cache.setQueryData(['org', 'get'], { role: 'owner' });
    testState.cache.setQueryData(['financeMonthEnd', 'tbSupportingRollForward'], MINIMAL_ROLL_FORWARD);
    testState.cache.setQueryData(['financeMonthEnd', 'taxAuditDossierPreview'], MINIMAL_DOSSIER_PREVIEW);

    // 1. ai.status === 'unknown' -> enabled: false, refetchOnWindowFocus: false
    testState.aiStatus = 'unknown';
    await renderInRouter(
      <TbSupportingDossierPanel slug="demo" month="2026-10" legalEntityId={ENTITY_ID} ready={true} />,
    );
    expect(findRecorded(['financeMonthEnd', 'taxAuditDossierReadiness'])).toMatchObject({
      enabled: false,
      refetchOnWindowFocus: false,
    });

    // 2. ai.status === 'ready' -> enabled: true, refetchOnWindowFocus: false
    testState.recordedQueries.length = 0;
    testState.aiStatus = 'ready';
    await renderInRouter(
      <TbSupportingDossierPanel slug="demo" month="2026-10" legalEntityId={ENTITY_ID} ready={true} />,
    );
    expect(findRecorded(['financeMonthEnd', 'taxAuditDossierReadiness'])).toMatchObject({
      enabled: true,
      refetchOnWindowFocus: false,
    });
  });
});

describe('Audit R13-3 (#11233): Wave 8 deterministic base-query invalidations on local mutations', () => {
  it('invalidates deterministic Wave 8 base keys without ever invalidating AI summary/readiness/commentary keys', () => {
    const monthEndSrc = readSrc('../src/routes/month-end-hub.tsx');
    expect(monthEndSrc).toContain('orpc.financeMonthEnd.tbSupportingRollForward.key()');
    expect(monthEndSrc).toContain('orpc.financeMonthEnd.taxAuditDossierPreview.key()');
    expect(monthEndSrc).not.toContain('taxAuditDossierReadiness.key()');
    expect(monthEndSrc).not.toContain('citEvidenceSummary.key()');

    const drawerSrc = readSrc('../src/components/document-request-drawer.tsx');
    expect(drawerSrc).toContain('orpc.financeMonthEnd.citEvidenceChecklist.key()');
    expect(drawerSrc).toContain('orpc.financeMonthEnd.tbSupportingRollForward.key()');
    expect(drawerSrc).toContain('orpc.financeMonthEnd.taxAuditDossierPreview.key()');
    expect(drawerSrc).not.toContain('citEvidenceSummary.key()');
    expect(drawerSrc).not.toContain('taxAuditDossierReadiness.key()');

    const listPanelSrc = readSrc('../src/components/document-request-list-panel.tsx');
    expect(listPanelSrc).toContain('orpc.financeMonthEnd.citEvidenceChecklist.key()');
    expect(listPanelSrc).toContain('orpc.financeMonthEnd.tbSupportingRollForward.key()');
    expect(listPanelSrc).toContain('orpc.financeMonthEnd.taxAuditDossierPreview.key()');
    expect(listPanelSrc).not.toContain('citEvidenceSummary.key()');
    expect(listPanelSrc).not.toContain('taxAuditDossierReadiness.key()');

    const stockCostingSrc = readSrc('../src/components/stock-costing.tsx');
    expect(stockCostingSrc).toContain('orpc.financeInventoryHealth.workbench.key()');
    expect(stockCostingSrc).not.toContain('financeInventoryHealth.commentary.key()');

    const stockOpeningSrc = readSrc('../src/components/stock-opening-panel.tsx');
    expect(stockOpeningSrc).toContain('orpc.financeInventoryHealth.workbench.key()');
    expect(stockOpeningSrc).not.toContain('financeInventoryHealth.commentary.key()');
  });
});
