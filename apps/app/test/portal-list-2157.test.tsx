// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end TanStack Router + UI tests for #2157:
// 1. A portal list notification link carries the notified list's legalEntityId and opens that entity instead of the shell's active choice.
// 2. Portal rows with blank VAT and blank total are not counted as matched and never render "Nothing to do", showing their own EN/VI summary and section.
import { QueryClientProvider } from '@tanstack/react-query';
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PortalReconciliation } from '@ludy/kernel-contract';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';
const LIST_ID = '00000000-0000-4000-8000-0000000000c3';
const FILE_ID = '00000000-0000-4000-8000-0000000000f4';
const NOTICE_ID = '00000000-0000-4000-8000-0000000000d5';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  reconcileQueries: [] as Array<Record<string, unknown>>,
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
            if (route === 'portalList.reconcile' && opts?.input) {
              state.reconcileQueries.push(opts.input);
            }
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(state.qc.getQueryData(key) ?? null),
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
    client: {
      notifications: { read: vi.fn(async () => ({ read: 1 })) },
      portalList: { import: vi.fn() },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'finance'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'finance'], mailEnabled: true, taxPortalSync: false }),
}));

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? true : actual.useMediaQuery(query)),
  };
});

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => false,
  SAFETY_POLL_MS: 60_000,
}));

const { NotificationsPage } = await import('../src/routes/notifications.tsx');
const { PortalListPage } = await import('../src/routes/portal-list.tsx');
const { parseNotificationsSearch } = await import('../src/lib/notifications.ts');
const { parsePortalSearch } = await import('../src/lib/portal-list.ts');
const { keepEntity } = await import('../src/lib/legal-entity-choice.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { catalog, setActiveLocale } = await import('../src/i18n/runtime.ts');

function makeReconciliation(over: {
  direction?: 'purchase' | 'sale';
  period?: string;
  sellerName?: string;
  buyerName?: string;
  unvaluedCount?: number;
  matched?: number;
  vatAmount?: string | null;
  total?: string | null;
  outcome?: PortalReconciliation['items'][number]['outcome'];
}): PortalReconciliation {
  const direction = over.direction ?? 'purchase';
  const period = over.period ?? '2026-09';
  const matched = over.matched ?? 0;
  const unvaluedCount = over.unvaluedCount ?? 0;
  const outcome = over.outcome ?? (unvaluedCount > 0 ? 'unvalued' : 'matched');
  return {
    direction,
    period: { period, kind: 'month', from: `${period}-01`, to: `${period}-30` },
    lists: [
      {
        id: LIST_ID,
        period,
        direction,
        fileId: FILE_ID,
        filename: 'bang-ke.xlsx',
        status: 'done',
        error: null,
        rowCount: 1,
        listFrom: `${period}-01`,
        listTo: `${period}-30`,
        skippedCount: 0,
        skipped: [],
        ownSalesCount: 0,
        otherBuyerCount: 0,
        createdAt: '2026-09-30T10:00:00.000Z',
      },
    ],
    summary: {
      portalInvoices: 1,
      matched,
      unvaluedCount,
      inInbox: 0,
      amountMismatch: 0,
      missing: 0,
      voidInLudy: 0,
      void: 0,
      notOnPortal: 0,
      declaredLate: 0,
      duplicateRows: 0,
    },
    items: [
      {
        outcome,
        portal: {
          listId: LIST_ID,
          rowNo: 1,
          sellerTaxCode: '0101234564',
          sellerName: over.sellerName ?? 'Nhà cung cấp Mẫu',
          buyerTaxCode: direction === 'sale' ? '0309876546' : null,
          buyerName: direction === 'sale' ? (over.buyerName ?? 'Khách hàng Mẫu') : null,
          template: '1',
          series: 'C26TAA',
          number: '101',
          issueDate: `${period}-10`,
          currency: 'VND',
          subtotal: null,
          vatAmount: over.vatAmount === undefined ? null : over.vatAmount,
          total: over.total === undefined ? null : over.total,
          status: 'original',
          statusLabel: 'Hóa đơn mới',
        },
        ludy: {
          kind: 'document',
          id: '00000000-0000-4000-8000-000000000301',
          sellerTaxCode: direction === 'sale' ? null : '0101234564',
          sellerName: direction === 'sale' ? '' : (over.sellerName ?? 'Nhà cung cấp Mẫu'),
          buyerTaxCode: direction === 'sale' ? '0309876546' : null,
          buyerName: direction === 'sale' ? (over.buyerName ?? 'Khách hàng Mẫu') : null,
          template: '1',
          series: 'C26TAA',
          number: '101',
          issueDate: `${period}-10`,
          currency: 'VND',
          vatAmount: '100000',
          total: '1100000',
          sourceFileId: null,
          postingDate: `${period}-10`,
        },
        differences: [],
        withoutTaxCode: false,
        outsidePeriod: false,
        duplicateRows: 0,
        duplicateInLudy: false,
        declaredInLaterPeriod: false,
      },
    ],
    truncated: false,
  };
}

function buildTestRouter(initialEntry: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <Outlet />
        </I18nProvider>
      </QueryClientProvider>
    ),
  });
  const orgRoute = createRoute({ getParentRoute: () => rootRoute, path: '/o/$slug', component: () => <Outlet /> });
  const notificationsRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: 'notifications',
    validateSearch: parseNotificationsSearch,
    component: NotificationsPage,
  });
  const portalRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: 'portal-invoices',
    validateSearch: parsePortalSearch,
    component: PortalListPage,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([orgRoute.addChildren([notificationsRoute, portalRoute])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
}

async function renderRoute(entry: string, locale: 'vi' | 'en'): Promise<string> {
  setActiveLocale(locale);
  try {
    const router = buildTestRouter(entry);
    await router.load();
    return renderToString(<RouterProvider router={router} />);
  } finally {
    setActiveLocale('vi');
  }
}

function seedBase(role: 'owner' | 'viewer' = 'owner') {
  state.qc.setQueryData(['org', 'get'], { role });
  state.qc.setQueryData(['bookEntities', 'list'], [
    { id: ENTITY_A, name: 'Trụ sở chính', isDefault: true },
    { id: ENTITY_B, name: 'Chi nhánh Miền Nam', isDefault: false },
  ]);
  state.qc.setQueryData(['missingInvoices', 'status'], { contactEmail: null, reminderDay: null, mails: [] });
}

describe('portal notification entity targeting & unvalued portal UI (#2157)', () => {
  beforeEach(() => {
    state.qc.clear();
    state.reconcileQueries.length = 0;
    keepEntity('hoa-mai', ENTITY_A);
  });

  afterEach(() => {
    state.qc.clear();
  });

  it('routes a portal notification link to the notification legalEntityId instead of the shell entity', async () => {
    seedBase();
    state.qc.setQueryData(['notifications', 'list', {}], {
      items: [
        {
          id: NOTICE_ID,
          kind: 'finance.portal_attention',
          subjectType: 'finance.portal_list',
          subjectId: LIST_ID,
          legalEntityId: ENTITY_B,
          detail: { period: '2026-09', direction: 'sale', missing: '1', amountMismatch: '0', voidInLudy: '0' },
          createdAt: '2026-09-30T10:00:00.000Z',
          read: false,
        },
      ],
      unread: 1,
      unreadWork: 1,
      muted: [],
    });
    state.qc.setQueryData(
      ['portalList', 'reconcile', { period: '2026-09', legalEntityId: ENTITY_B, direction: 'sale' }],
      makeReconciliation({ direction: 'sale', period: '2026-09', sellerName: 'Chi nhánh B', buyerName: 'Khách hàng Chi nhánh B', matched: 1, unvaluedCount: 0, vatAmount: '100000', total: '1100000' }),
    );
    state.qc.setQueryData(
      ['portalList', 'reconcile', { period: '2026-09', legalEntityId: ENTITY_A, direction: 'sale' }],
      makeReconciliation({ direction: 'sale', period: '2026-09', sellerName: 'Trụ sở A', buyerName: 'Khách hàng Trụ sở A', matched: 1, unvaluedCount: 0, vatAmount: '100000', total: '1100000' }),
    );

    const noticeHtml = await renderRoute(`/o/hoa-mai/notifications?selected=${NOTICE_ID}`, 'vi');
    const hrefMatch = /href="([^"]*\/o\/hoa-mai\/portal-invoices[^"]*)"/.exec(noticeHtml);
    expect(hrefMatch?.[1]).toBeDefined();
    const targetHref = (hrefMatch?.[1] ?? '').replaceAll('&amp;', '&');
    expect(targetHref).toContain(`legalEntityId=${ENTITY_B}`);
    expect(targetHref).toContain('direction=sale');
    expect(targetHref).toContain('period=2026-09');

    const portalHtml = await renderRoute(targetHref, 'vi');
    expect(state.reconcileQueries.length).toBeGreaterThan(0);
    expect(state.reconcileQueries).toContainEqual({ period: '2026-09', legalEntityId: ENTITY_B, direction: 'sale' });
    expect(state.reconcileQueries.some((q) => q.legalEntityId === ENTITY_A)).toBe(false);
    expect(portalHtml).toContain('Khách hàng Chi nhánh B');
    expect(portalHtml).not.toContain('Khách hàng Trụ sở A');
  });

  it('falls back to the active visible entity when an unauthorized or unknown legalEntityId is in the URL (#2157)', async () => {
    seedBase();
    const unauthorizedEntity = '00000000-0000-4000-8000-0000000000e9';
    state.qc.setQueryData(
      ['portalList', 'reconcile', { period: '2026-09', legalEntityId: ENTITY_A, direction: 'sale' }],
      makeReconciliation({ direction: 'sale', period: '2026-09', sellerName: 'Trụ sở A', buyerName: 'Khách hàng Trụ sở A', matched: 1, unvaluedCount: 0, vatAmount: '100000', total: '1100000' }),
    );
    const portalHtml = await renderRoute(`/o/hoa-mai/portal-invoices?period=2026-09&direction=sale&legalEntityId=${unauthorizedEntity}`, 'vi');
    expect(state.reconcileQueries).toContainEqual({ period: '2026-09', legalEntityId: ENTITY_A, direction: 'sale' });
    expect(state.reconcileQueries.some((q) => q.legalEntityId === unauthorizedEntity)).toBe(false);
    expect(portalHtml).toContain('Khách hàng Trụ sở A');
  });

  it('shows unvalued rows in their own EN and VI section and never shows Nothing to do when unvaluedCount > 0', async () => {
    for (const locale of ['en', 'vi'] as const) {
      for (const direction of ['purchase', 'sale'] as const) {
        state.qc.clear();
        state.reconcileQueries.length = 0;
        seedBase();
        state.qc.setQueryData(
          ['portalList', 'reconcile', { period: '2026-09', legalEntityId: ENTITY_A, direction }],
          makeReconciliation({ direction, period: '2026-09', matched: 0, unvaluedCount: 1, vatAmount: null, total: null, outcome: 'unvalued' }),
        );

        const url = `/o/hoa-mai/portal-invoices?period=2026-09${direction === 'sale' ? '&direction=sale' : ''}`;
        const html = await renderRoute(url, locale);
        const msg = catalog(locale).portalList;
        const sectionTitle = (direction === 'sale' ? msg.sale.sections.unvalued.title : msg.sections.unvalued.title).replace('{count}', '1');
        expect(html, `${locale}-${direction}`).toContain(sectionTitle);
        expect(html, `${locale}-${direction}`).toContain('data-testid="portal-unvalued-summary"');
        expect(html, `${locale}-${direction}`).toContain(msg.noAmount);
        expect(html, `${locale}-${direction}`).not.toContain(msg.allClear);
        expect(html, `${locale}-${direction}`).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });

  it('keeps showing Nothing to do when all matched rows have amounts and unvaluedCount is 0', async () => {
    seedBase();
    state.qc.setQueryData(
      ['portalList', 'reconcile', { period: '2026-09', legalEntityId: ENTITY_A, direction: 'purchase' }],
      makeReconciliation({ direction: 'purchase', period: '2026-09', matched: 1, unvaluedCount: 0, vatAmount: '100000', total: '1100000', outcome: 'matched' }),
    );
    const html = await renderRoute('/o/hoa-mai/portal-invoices?period=2026-09', 'en');
    expect(html).toContain(catalog('en').portalList.allClear);
    expect(html).not.toContain('data-testid="portal-unvalued-summary"');
  });
});
