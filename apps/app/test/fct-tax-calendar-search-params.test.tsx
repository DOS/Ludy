// SPDX-License-Identifier: AGPL-3.0-only
// Unit and router integration tests for #14316:
// - parseFctSearch / fctSearch / parseFctPeriodKey validation and edge cases
// - parseTaxCalendarSearch / parseTaxCalendarPeriodYear validation and edge cases
// - FctPage and TaxCalendarPage honoring valid ?period= and ?legalEntityId=, syncing authorized entity to shell,
//   dropping transient ?legalEntityId=, preserving ?tab= on FCT, and silently ignoring invalid or unauthorized IDs
// - VyLyDraftProposalCard Pack #12 footer links serializing period and legalEntityId (omitting empty/undefined values)
import { QueryClientProvider } from '@tanstack/react-query';
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useLocation,
} from '@tanstack/react-router';
import { act } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type FctPeriodReportContract,
  type InboxVyLyDraftPreview,
  type TaxCalendarHubOut,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';
const ENTITY_UNAUTH = '00000000-0000-4000-8000-0000000000e9';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  fctQueries: [] as Array<Record<string, unknown>>,
  taxCalendarQueries: [] as Array<Record<string, unknown>>,
  keepEntityCalls: [] as Array<{ slug: string; id: string }>,
  keptEntity: '00000000-0000-4000-8000-0000000000a1' as string | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            if (route === 'financeTax.fctPeriod' && opts?.input) {
              state.fctQueries.push(opts.input);
            }
            if (route === 'financeTax.taxCalendarHub' && opts?.input) {
              state.taxCalendarQueries.push(opts.input);
            }
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(state.qc.getQueryData(key) ?? null),
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    apiFetch: vi.fn(),
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'finance'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/coworker-names.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/coworker-names.ts')>();
  return { ...original, useCoworkerNames: () => original.DEFAULT_COWORKER_NAMES };
});

vi.mock('../src/lib/legal-entity-choice.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/legal-entity-choice.ts')>();
  return {
    ...actual,
    keepEntity: (slug: string, id: string) => {
      state.keepEntityCalls.push({ slug, id });
      state.keptEntity = id;
    },
    useKeptEntity: () => state.keptEntity,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FctPage } = await import('../src/routes/fct.tsx');
const { TaxCalendarPage } = await import('../src/routes/tax-calendar.tsx');
const { VyLyDraftProposalCard } = await import('../src/components/vy-ly-draft-proposal-card.tsx');
const {
  FCT_TABS,
  defaultFctPeriod,
  fctSearch,
  formatFctPeriodKey,
  parseFctPeriodKey,
  parseFctSearch,
} = await import('../src/lib/fct.ts');
const { useUrlTab } = await import('../src/lib/finance-nav-prefs.ts');
const {
  parseTaxCalendarPeriodYear,
  parseTaxCalendarSearch,
} = await import('../src/lib/tax-calendar-hub.ts');
const { parsePortalSearch } = await import('../src/lib/portal-list.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function makeFctReport(period: string, legalEntityId: string): FctPeriodReportContract {
  const isQuarter = period.includes('-Q');
  return {
    legalEntityId,
    period: {
      period,
      kind: isQuarter ? 'quarter' : 'month',
      from: '2026-10-01',
      to: '2026-12-31',
    },
    assessments: [],
    totals: {
      count: 0,
      draftCount: 0,
      postedCount: 0,
      voidedCount: 0,
      baseVnd: '0',
      citAmountVnd: '0',
      vatAmountVnd: '0',
      totalTaxVnd: '0',
    },
    filingLifecycle: 'not_filed',
    receipt: null,
    candidates: [],
  };
}

function makeTaxHub(legalEntityId: string, year: number): TaxCalendarHubOut {
  return {
    legalEntityId,
    entityKind: 'company',
    today: '2026-12-18',
    horizon: 'year',
    year,
    fctCadence: 'per_occurrence',
    vatFilingPeriod: 'quarter',
    pitFilingPeriod: 'quarter',
    fiscalYearEndMonth: 12,
    from: `${year}-01-01`,
    to: `${year}-12-31`,
    items: [],
    summary: {
      totalItems: 0,
      overdueCount: 0,
      dueSoon7dCount: 0,
      dueSoon30dCount: 0,
      blockedCount: 0,
      attentionCount: 0,
      readyCount: 0,
      filedCount: 0,
      receiptStoredCount: 0,
      fctOpenCount: 0,
      estimatedOpenOutflowVnd: '0',
      estimatedFctOutflowVnd: '0',
    },
    truncated: false,
  };
}

type TaxFilingDraft = Extract<
  InboxVyLyDraftPreview,
  { draftType: 'tax_filing_and_purchase_reconcile_pack' }
>;

function makeTaxFilingDraft(overrides: Partial<TaxFilingDraft> = {}): TaxFilingDraft {
  return {
    draftType: 'tax_filing_and_purchase_reconcile_pack',
    legalEntityId: ENTITY_B,
    dispatchKey: 'tax-filing-pack-01',
    period: '2026-Q4',
    citQuarter: '2026-Q4',
    asOfDate: '2026-12-31',
    currency: 'VND',
    localizationPack: 'vn',
    regime: 'tt133',
    vnTaxScanSkipped: false,
    missingInvoices: {
      skippedReason: null,
      periodsScanned: 3,
      periodsSkippedTooLarge: 0,
      listDoneCount: 2,
      missingCount: 1,
      missingTotal: '1000000',
      missingTotalUnknownCount: 0,
    },
    citEstimate: {
      skippedReason: null,
      quarterEnded: true,
      profitYtd: '50000000',
      profitQuarter: '20000000',
      ratePercent: '20',
      estimateYtd: '10000000',
      estimateQuarter: '4000000',
      booked3334YearCredit: '2000000',
      booked3334Balance: '2000000',
      priorYearTrueUps: '0',
      toBook: '8000000',
    },
    fct: {
      skippedReason: null,
      draftCount: 1,
      postedCount: 0,
      voidedCount: 0,
      assessedTaxTotal: '1500000',
      assessedCitTotal: '750000',
      assessedVatTotal: '750000',
      unassessedCandidateCount: 0,
      unassessedCandidateTotal: '0',
      filingStatus: 'not_filed',
    },
    receipts: {
      storedKindCount: 0,
      totalKindCount: 7,
      statuses: [
        { returnKind: 'vat_01_gtgt', basisPeriod: '2026-Q4', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'vat_01_cnkd', basisPeriod: '2026-Q4', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'pit_05_kk', basisPeriod: '2026-Q4', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'pit_05_qtt', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'cit_03_tndn', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'fs_annual', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
        { returnKind: 'fct_01_ntnn', basisPeriod: '2026-Q4', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
      ],
    },
    reviewBrief: null,
    totalAmount: '10500000',
    itemCount: 7,
    taintedAiInput: false,
    ...overrides,
  };
}

function buildTestRouter(initialEntry: string, draft?: TaxFilingDraft) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <Outlet />
        </I18nProvider>
      </QueryClientProvider>
    ),
  });
  const orgRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/$slug',
    component: () => <Outlet />,
  });
  const fctRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: 'accounting/fct',
    validateSearch: parseFctSearch,
    component: FctPage,
  });
  const taxCalendarRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: 'accounting/tax-calendar',
    validateSearch: parseTaxCalendarSearch,
    component: TaxCalendarPage,
  });
  const portalRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: 'portal-invoices',
    validateSearch: parsePortalSearch,
    component: () => <div data-testid="portal-stub" />,
  });
  const cardRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: 'card',
    component: () => (draft ? <VyLyDraftProposalCard draft={draft} slug="acme" pending /> : null),
  });
  return createRouter({
    routeTree: rootRoute.addChildren([orgRoute.addChildren([fctRoute, taxCalendarRoute, portalRoute, cardRoute])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
}

function seedBase() {
  state.qc.setQueryData(['org', 'get'], {
    slug: 'acme',
    role: 'owner',
    baseCurrency: 'VND',
    localizationPack: 'vn',
  });
  state.qc.setQueryData(['bookEntities', 'list'], [
    { id: ENTITY_A, name: 'Headquarters', isDefault: true },
    { id: ENTITY_B, name: 'Southern Branch', isDefault: false },
  ]);
}

async function renderSsr(entry: string, locale: 'vi' | 'en' = 'en', draft?: TaxFilingDraft): Promise<string> {
  setActiveLocale(locale);
  try {
    const router = buildTestRouter(entry, draft);
    await router.load();
    return renderToString(<RouterProvider router={router} />);
  } finally {
    setActiveLocale('vi');
  }
}

describe('FCT & Tax Calendar search param validators (#14316)', () => {
  it('validates period, legalEntityId (lowercased), and tab on FCT', () => {
    expect(parseFctSearch({ period: '2026-09', legalEntityId: ENTITY_B.toUpperCase(), tab: 'filing', extra: 'drop' })).toEqual({
      period: '2026-09',
      legalEntityId: ENTITY_B,
      tab: 'filing',
    });
    expect(parseFctSearch({ period: '2026-Q4' })).toEqual({ period: '2026-Q4' });
    expect(parseFctSearch({ period: '2000-01' })).toEqual({ period: '2000-01' });
    expect(parseFctSearch({ period: '2100-12' })).toEqual({ period: '2100-12' });

    for (const bad of ['2026-00', '2026-13', '2026-Q0', '2026-Q5', '1999-12', '2101-01', '2026-1', 'abc', 202609]) {
      expect(parseFctSearch({ period: bad })).toEqual({});
    }
    for (const badId of ['not-a-uuid', '', '123', null, 42]) {
      expect(parseFctSearch({ legalEntityId: badId })).toEqual({});
    }
    expect(parseFctSearch({ tab: 'unknown' })).toEqual({});

    expect(fctSearch('2026-12', '2026-12', 'assessments')).toEqual({});
    expect(fctSearch('2026-Q4', '2026-12', 'filing')).toEqual({ period: '2026-Q4', tab: 'filing' });
  });

  it('parses FCT month and quarter period keys deterministically', () => {
    expect(parseFctPeriodKey('2026-06')).toEqual({ kind: 'month', year: 2026, month: 6, quarter: 2 });
    expect(parseFctPeriodKey('2026-Q4')).toEqual({ kind: 'quarter', year: 2026, month: 10, quarter: 4 });
    expect(parseFctPeriodKey('2026-13')).toBeNull();
    expect(parseFctPeriodKey(undefined)).toBeNull();
  });

  it('validates Tax Calendar period and legalEntityId and enforces hub year bounds 2020..2100', () => {
    expect(parseTaxCalendarSearch({ period: '2026-Q4', legalEntityId: ENTITY_B.toUpperCase(), extra: 'x' })).toEqual({
      period: '2026-Q4',
      legalEntityId: ENTITY_B,
    });
    expect(parseTaxCalendarSearch({ period: '2026-13', legalEntityId: 'bad' })).toEqual({});
    expect(parseTaxCalendarSearch({ period: '2019-Q4' })).toEqual({});

    expect(parseTaxCalendarPeriodYear('2026-Q4')).toBe(2026);
    expect(parseTaxCalendarPeriodYear('2020-01')).toBe(2020);
    expect(parseTaxCalendarPeriodYear('2100-Q1')).toBe(2100);
    expect(parseTaxCalendarPeriodYear('2019-12')).toBeNull();
    expect(parseTaxCalendarPeriodYear('2026-Q5')).toBeNull();
    expect(parseTaxCalendarPeriodYear(undefined)).toBeNull();
  });
});

function expectSelectedOption(html: string, value: string): void {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<option[^>]*\\bselected(?:="[^"]*")?[^>]*\\bvalue="${escaped}"|<option[^>]*\\bvalue="${escaped}"[^>]*\\bselected(?:="[^"]*")?`,
  );
  expect(html).toMatch(pattern);
}

describe('FctPage and TaxCalendarPage search param handling (#14316)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    vi.stubGlobal('self', {});
    vi.stubGlobal('scrollTo', () => undefined);
    vi.stubGlobal('location', {
      href: 'http://localhost/',
      origin: 'http://localhost',
      pathname: '/',
      search: '',
      hash: '',
    });
    state.qc.clear();
    state.fctQueries.length = 0;
    state.taxCalendarQueries.length = 0;
    state.keepEntityCalls.length = 0;
    state.keptEntity = ENTITY_A;
    seedBase();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    vi.unstubAllGlobals();
    state.qc.clear();
  });

  it('honors valid ?period= and authorized ?legalEntityId= on FctPage', async () => {
    state.qc.setQueryData(
      ['financeTax', 'fctPeriod', { period: '2026-Q4', legalEntityId: ENTITY_B }],
      makeFctReport('2026-Q4', ENTITY_B),
    );
    const html = await renderSsr(`/acme/accounting/fct?period=2026-Q4&legalEntityId=${ENTITY_B}`);
    expect(state.fctQueries).toContainEqual({ period: '2026-Q4', legalEntityId: ENTITY_B });
    expect(state.fctQueries.some((q) => q.legalEntityId === ENTITY_A)).toBe(false);
    expectSelectedOption(html, 'quarter');
    expectSelectedOption(html, '2026');
    expectSelectedOption(html, '4');
  });

  it('adds an out-of-window valid URL year to FctPage year options', async () => {
    state.qc.setQueryData(
      ['financeTax', 'fctPeriod', { period: '2020-Q1', legalEntityId: ENTITY_A }],
      makeFctReport('2020-Q1', ENTITY_A),
    );
    const html = await renderSsr('/acme/accounting/fct?period=2020-Q1');
    expect(state.fctQueries).toContainEqual({ period: '2020-Q1', legalEntityId: ENTITY_A });
    expectSelectedOption(html, '2020');
  });

  it('silently ignores invalid period and unauthorized legalEntityId on FctPage', async () => {
    const def = defaultFctPeriod(vietnamToday());
    const defKey = formatFctPeriodKey(def.kind, def.year, def.month, def.quarter);
    state.qc.setQueryData(
      ['financeTax', 'fctPeriod', { period: defKey, legalEntityId: ENTITY_A }],
      makeFctReport(defKey, ENTITY_A),
    );
    await renderSsr(`/acme/accounting/fct?period=2026-99&legalEntityId=${ENTITY_UNAUTH}`);
    expect(state.fctQueries).toContainEqual({ period: defKey, legalEntityId: ENTITY_A });
    expect(state.fctQueries.some((q) => q.legalEntityId === ENTITY_UNAUTH)).toBe(false);
    expect(state.keepEntityCalls).toEqual([]);
  });

  it('syncs authorized legalEntityId to shell and strips transient param while preserving period and tab on FctPage', async () => {
    const body = dom.installScopedDom();
    const router = buildTestRouter(`/acme/accounting/fct?period=2026-Q4&tab=filing&legalEntityId=${ENTITY_B}`);
    await router.load();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.keepEntityCalls).toEqual([{ slug: 'acme', id: ENTITY_B }]);
    expect(router.state.location.pathname).toBe('/acme/accounting/fct');
    expect(router.state.location.search).toEqual({ period: '2026-Q4', tab: 'filing' });

    // SPA navigation to another ?period= syncs state; navigating to bare route resets to default period.
    const def = defaultFctPeriod(vietnamToday());
    const defKey = formatFctPeriodKey(def.kind, def.year, def.month, def.quarter);
    state.fctQueries.length = 0;
    await act(async () => {
      await router.navigate({ to: '/$slug/accounting/fct', params: { slug: 'acme' }, search: { period: '2025-Q2' } });
    });
    expect(state.fctQueries.some((q) => q.period === '2025-Q2')).toBe(true);

    state.fctQueries.length = 0;
    await act(async () => {
      await router.navigate({ to: '/$slug/accounting/fct', params: { slug: 'acme' }, search: {} });
    });
    expect(state.fctQueries.some((q) => q.period === defKey)).toBe(true);

    // SPA navigation carrying both ?tab=filing and ?legalEntityId= preserves incoming ?tab= synchronously (#14339).
    await act(async () => {
      await router.navigate({
        to: '/$slug/accounting/fct',
        params: { slug: 'acme' },
        search: { period: '2026-Q4', tab: 'filing', legalEntityId: ENTITY_B },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(router.state.location.search).toEqual({ period: '2026-Q4', tab: 'filing' });

    // Reverse SPA navigation omitting ?tab= while carrying ?legalEntityId= must not resurrect stale tab=filing (#14339).
    await act(async () => {
      await router.navigate({
        to: '/$slug/accounting/fct',
        params: { slug: 'acme' },
        search: { period: '2026-Q4', legalEntityId: ENTITY_A },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(router.state.location.search).toEqual({ period: '2026-Q4' });

    await act(async () => {
      root.unmount();
    });
  });

  it('syncs active tab on FctPage across initial ?tab=, pushState navigations, and history back/forward (#14339)', async () => {
    state.qc.setQueryData(
      ['financeTax', 'fctPeriod', { period: '2026-Q4', legalEntityId: ENTITY_A }],
      makeFctReport('2026-Q4', ENTITY_A),
    );
    // Initial SSR render honors router ?tab=filing even when window.location.search is empty.
    const filingHtml = await renderSsr('/acme/accounting/fct?period=2026-Q4&tab=filing');
    expect(filingHtml).toContain('data-testid="fct-export-strip"');
    const assessmentsHtml = await renderSsr('/acme/accounting/fct?period=2026-Q4');
    expect(assessmentsHtml).not.toContain('data-testid="fct-export-strip"');

    const body = dom.installScopedDom();
    function FctTabProbe() {
      const location = useLocation();
      const [tab] = useUrlTab(FCT_TABS, 'assessments', 'tab', location);
      return <div data-testid="probe-fct-tab">{tab}</div>;
    }

    const rootRoute = createRootRoute();
    const probeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/$slug/accounting/fct',
      validateSearch: parseFctSearch,
      component: FctTabProbe,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([probeRoute]),
      history: createMemoryHistory({ initialEntries: ['/acme/accounting/fct?tab=filing'] }),
    });
    await router.load();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    const activeTab = () => container.querySelector('[data-testid="probe-fct-tab"]')?.textContent ?? null;
    expect(activeTab()).toBe('filing');

    // pushState navigation removing ?tab= resets active tab to assessments.
    await act(async () => {
      await router.navigate({ to: '/$slug/accounting/fct', params: { slug: 'acme' }, search: {} });
    });
    expect(activeTab()).toBe('assessments');

    // pushState navigation setting ?tab=filing updates active tab immediately.
    await act(async () => {
      await router.navigate({ to: '/$slug/accounting/fct', params: { slug: 'acme' }, search: { tab: 'filing' } });
    });
    expect(activeTab()).toBe('filing');

    // Back and forward history navigations keep active tab in sync with router location.
    await act(async () => {
      router.history.back();
      await router.load();
    });
    expect(activeTab()).toBe('assessments');

    await act(async () => {
      router.history.forward();
      await router.load();
    });
    expect(activeTab()).toBe('filing');

    await act(async () => {
      root.unmount();
    });
  });

  it('strips unauthorized legalEntityId on mounted FctPage without calling keepEntity', async () => {
    const body = dom.installScopedDom();
    const router = buildTestRouter(`/acme/accounting/fct?period=2026-Q4&legalEntityId=${ENTITY_UNAUTH}`);
    await router.load();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.keepEntityCalls).toEqual([]);
    expect(state.fctQueries.some((q) => q.legalEntityId === ENTITY_UNAUTH)).toBe(false);
    expect(router.state.location.search).toEqual({ period: '2026-Q4' });

    await act(async () => {
      root.unmount();
    });
  });

  it('honors valid ?period= and authorized ?legalEntityId= on TaxCalendarPage', async () => {
    state.qc.setQueryData(
      ['financeTax', 'taxCalendarHub', { horizon: 'year', year: 2021, fctCadence: 'per_occurrence', legalEntityId: ENTITY_B }],
      makeTaxHub(ENTITY_B, 2021),
    );
    const html = await renderSsr(`/acme/accounting/tax-calendar?period=2021-Q4&legalEntityId=${ENTITY_B}`);
    expect(state.taxCalendarQueries).toContainEqual({
      horizon: 'year',
      year: 2021,
      fctCadence: 'per_occurrence',
      legalEntityId: ENTITY_B,
    });
    expect(state.taxCalendarQueries.some((q) => q.legalEntityId === ENTITY_A)).toBe(false);
    expectSelectedOption(html, '2021');
  });

  it('silently ignores out-of-range period and unauthorized legalEntityId on TaxCalendarPage', async () => {
    state.qc.setQueryData(
      ['financeTax', 'taxCalendarHub', { horizon: '90d', fctCadence: 'per_occurrence', legalEntityId: ENTITY_A }],
      makeTaxHub(ENTITY_A, 2026),
    );
    await renderSsr(`/acme/accounting/tax-calendar?period=2019-Q4&legalEntityId=${ENTITY_UNAUTH}`);
    expect(state.taxCalendarQueries).toContainEqual({
      horizon: '90d',
      fctCadence: 'per_occurrence',
      legalEntityId: ENTITY_A,
    });
    expect(state.taxCalendarQueries.some((q) => q.legalEntityId === ENTITY_UNAUTH)).toBe(false);
    expect(state.keepEntityCalls).toEqual([]);
  });

  it('syncs authorized legalEntityId on TaxCalendarPage, keeps period, and strips unauthorized legalEntityId without keepEntity', async () => {
    const body = dom.installScopedDom();
    const router = buildTestRouter(`/acme/accounting/tax-calendar?period=2026-Q4&legalEntityId=${ENTITY_B}`);
    await router.load();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.keepEntityCalls).toEqual([{ slug: 'acme', id: ENTITY_B }]);
    expect(router.state.location.search).toEqual({ period: '2026-Q4' });

    // SPA navigation to another ?period= updates year; navigating to bare route resets to 90d horizon.
    state.taxCalendarQueries.length = 0;
    await act(async () => {
      await router.navigate({ to: '/$slug/accounting/tax-calendar', params: { slug: 'acme' }, search: { period: '2025-Q2' } });
    });
    expect(state.taxCalendarQueries.some((q) => q.horizon === 'year' && q.year === 2025)).toBe(true);

    state.taxCalendarQueries.length = 0;
    await act(async () => {
      await router.navigate({ to: '/$slug/accounting/tax-calendar', params: { slug: 'acme' }, search: {} });
    });
    expect(state.taxCalendarQueries.some((q) => q.horizon === '90d')).toBe(true);

    await act(async () => {
      root.unmount();
    });

    state.keepEntityCalls.length = 0;
    const unauthRouter = buildTestRouter(`/acme/accounting/tax-calendar?period=2026-Q4&legalEntityId=${ENTITY_UNAUTH}`);
    await unauthRouter.load();
    const unauthContainer = new FakeDomNode(1, 'div');
    body.appendChild(unauthContainer);
    const unauthRoot = createRoot(unauthContainer as unknown as Element);

    await act(async () => {
      unauthRoot.render(<RouterProvider router={unauthRouter} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.keepEntityCalls).toEqual([]);
    expect(unauthRouter.state.location.search).toEqual({ period: '2026-Q4' });

    await act(async () => {
      unauthRoot.unmount();
    });
  });
});

describe('VyLyDraftProposalCard Pack #12 footer links (#14316)', () => {
  it('passes period and legalEntityId search params to portal-invoices, fct, and tax-calendar links', async () => {
    const html = await renderSsr('/acme/card', 'vi', makeTaxFilingDraft());
    const unescaped = html.replaceAll('&amp;', '&');
    expect(unescaped).toContain(`/acme/portal-invoices?period=2026-Q4&legalEntityId=${ENTITY_B}`);
    expect(unescaped).toContain(`/acme/accounting/fct?period=2026-Q4&legalEntityId=${ENTITY_B}`);
    expect(unescaped).toContain(`/acme/accounting/tax-calendar?period=2026-Q4&legalEntityId=${ENTITY_B}`);
    expect(unescaped).not.toContain('\u2014');
    expect(unescaped).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('omits empty or undefined period and legalEntityId from Pack #12 footer links', async () => {
    const partialDraft = makeTaxFilingDraft({
      period: '',
      legalEntityId: undefined as unknown as string,
    });
    const html = await renderSsr('/acme/card', 'en', partialDraft);
    expect(html).toContain('href="/acme/portal-invoices"');
    expect(html).toContain('href="/acme/accounting/fct"');
    expect(html).toContain('href="/acme/accounting/tax-calendar"');
    expect(html).not.toContain('period=');
    expect(html).not.toContain('legalEntityId=');
  });
});
