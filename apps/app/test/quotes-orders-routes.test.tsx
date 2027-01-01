// SPDX-License-Identifier: AGPL-3.0-only
// Unit, routing, and mounted DOM tests for #10657 (CRM UX Wave 2 Slice 1B):
// - Org-wide Quotes workspace (/$slug/quotes) and Sales Orders workspace (/$slug/orders)
// - Routing, TAB_GROUPS, full-bleed layout, palette recents, lazy-loading, unchanged CRM sidebar order
// - KPI StatStrip click-to-filter toggle, accent-insensitive search, status pills, cursor pagination
// - Deep links (/$slug/deals/$dealId?tab=quotes&quote=<id> and /$slug/contacts/$contactId), PDF download, presets gating
// - Honest loaded-page vs org-wide totals on SalesOrdersPage when hasNextPage is true or starting filtered
// - Finance-on settlement chip + invoice badge vs Finance-off / permission-denied graceful hiding with zero Finance RPC calls
// - Exact Decimal money arithmetic, PHONE_TARGET mobile links, EN/VI i18n parity, zero em dashes, zero coworker chat buttons
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MODULE_SCREENS,
  type QuoteReport,
  type QuoteSummary,
  type SalesOrderSettlementItem,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { APPS, TAB_GROUPS, currentMenuItem } from '../src/lib/apps.ts';
import { isRecentItemVisible } from '../src/lib/palette-recents.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_1_ID = '00000000-0000-4000-8000-000000000010';
const DEAL_2_ID = '00000000-0000-4000-8000-000000000020';
const PARTY_1_ID = '00000000-0000-4000-8000-000000000011';
const PARTY_2_ID = '00000000-0000-4000-8000-000000000021';
const QUOTE_1_ID = '00000000-0000-4000-8000-000000000110';
const QUOTE_2_ID = '00000000-0000-4000-8000-000000000120';
const QUOTE_3_ID = '00000000-0000-4000-8000-000000000130';
const ORDER_1_ID = '00000000-0000-4000-8000-000000000210';
const ORDER_2_ID = '00000000-0000-4000-8000-000000000220';
const ORDER_3_ID = '00000000-0000-4000-8000-000000000230';
const ORDER_4_ID = '00000000-0000-4000-8000-000000000240';
const ORDER_5_ID = '00000000-0000-4000-8000-000000000250';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  modules: ['kernel', 'crm', 'finance'] as string[],
  searchParams: {} as Record<string, unknown>,
  quoteReport: {
    days: null,
    sent: { count: 2, total: '8800000' },
    byStatus: [
      { status: 'sent', count: 2, total: '8800000' },
      { status: 'accepted', count: 1, total: '5500000' },
      { status: 'draft', count: 1, total: '3300000' },
      { status: 'declined', count: 1, total: '1100000' },
    ],
  } as QuoteReport,
  quotePages: [] as Array<{ items: QuoteSummary[]; next: { createdAt: string; id: string } | null }>,
  quoteReportShouldFail: false,
  quoteListCalls: [] as Array<Record<string, unknown>>,
  quoteGetCalls: [] as Array<Record<string, unknown>>,
  dealGetCalls: [] as Array<Record<string, unknown>>,
  contactGetCalls: [] as Array<Record<string, unknown>>,
  orderPages: [] as Array<{ items: SalesOrderSummary[]; next: { createdAt: string; id: string } | null }>,
  orderListCalls: [] as Array<Record<string, unknown>>,
  orderGetCalls: [] as Array<Record<string, unknown>>,
  orderVersionsById: {} as Record<string, number>,
  settlementItems: [] as SalesOrderSettlementItem[],
  settlementCalls: [] as Array<Record<string, unknown>>,
  settlementShouldFail: false,
  orderLinesById: {} as Record<string, Array<{ lineNo: number; state: 'draft' | 'issued' }>>,
  orderLinesCalls: [] as Array<Record<string, unknown>>,
  orderLinesShouldFail: false,
  pdfFetchUrls: [] as string[],
  navigateCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => testState.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  SAFETY_POLL_MS: 60_000,
  pollEvery: () => false,
  useStreamLive: () => false,
}));

vi.mock('../src/components/quote-presets-dialog.tsx', () => ({
  QuotePresetsDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="stub-quote-presets-dialog">presets-open</div> : null,
}));

vi.mock('../src/components/quote-create-dialog.tsx', () => ({
  QuoteCreateDialog: ({
    open,
    onCreated,
  }: {
    open: boolean;
    onCreated: (quote: { id: string; dealId: string }) => void;
  }) =>
    open ? (
      <div data-testid="stub-quote-create-dialog">
        <button
          type="button"
          data-testid="stub-quote-create-complete"
          onClick={() => onCreated({ id: QUOTE_3_ID, dealId: DEAL_2_ID })}
        >
          done
        </button>
      </div>
    ) : null,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => testState.searchParams,
    useNavigate: () => (opts: Record<string, unknown>) => {
      testState.navigateCalls.push(opts);
    },
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
    } & Record<string, unknown>) => {
      let href = to ?? '#';
      if (params) {
        for (const [key, value] of Object.entries(params)) {
          href = href.replace(`$${key}`, encodeURIComponent(value));
        }
      }
      if (search && Object.keys(search).length > 0) {
        const qs = new URLSearchParams(
          Object.entries(search)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([key, value]) => [key, String(value)]),
        ).toString();
        if (qs) href = `${href}?${qs}`;
      }
      return h('a', { href, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = args?.input;
            return {
              queryKey: input === undefined ? path : [...path, input],
              queryFn: async () => {
                if (route === 'org.get') return { slug: 'acme', role: testState.role, members: [] };
                if (route === 'crm.salesOrders.get') {
                  testState.orderGetCalls.push(input ?? {});
                  const orderId = String(input?.orderId ?? '');
                  return { id: orderId, version: testState.orderVersionsById[orderId] ?? 1 };
                }
                if (route === 'crm.quotes.get') {
                  testState.quoteGetCalls.push(input ?? {});
                  return { id: String(input?.quoteId ?? ''), version: 1 };
                }
                if (route === 'crm.deals.get') {
                  testState.dealGetCalls.push(input ?? {});
                  return { id: String(input?.dealId ?? '') };
                }
                if (route === 'crm.contacts.get') {
                  testState.contactGetCalls.push(input ?? {});
                  return { id: String(input?.partyId ?? '') };
                }
                if (route === 'crm.quotes.report') {
                  if (testState.quoteReportShouldFail) throw new Error('REPORT_UNAVAILABLE');
                  return testState.quoteReport;
                }
                if (route === 'financeSalesOrders.settlement') {
                  testState.settlementCalls.push(input ?? {});
                  if (testState.settlementShouldFail) throw new Error('FORBIDDEN');
                  return { items: testState.settlementItems };
                }
                if (route === 'einvoice.drafts.orderLines') {
                  testState.orderLinesCalls.push(input ?? {});
                  if (testState.orderLinesShouldFail) throw new Error('FORBIDDEN');
                  return {
                    orders: Object.entries(testState.orderLinesById).map(([orderId, lines]) => ({ orderId, lines })),
                  };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (pageParam: unknown) => Record<string, unknown>;
            initialPageParam: unknown;
            getNextPageParam: (page: unknown) => unknown;
          }) => {
            const route = path.join('.');
            const initialInput = opts.input(opts.initialPageParam);
            return {
              queryKey: [...path, initialInput],
              initialPageParam: opts.initialPageParam,
              getNextPageParam: opts.getNextPageParam,
              queryFn: async ({ pageParam }: { pageParam: unknown }) => {
                const input = opts.input(pageParam);
                if (route === 'crm.quotes.list') {
                  testState.quoteListCalls.push(input);
                  const cursor = input.cursor as { createdAt: string; id: string } | undefined;
                  const pageIndex = cursor ? 1 : 0;
                  const page = testState.quotePages[pageIndex] ?? { items: [], next: null };
                  const status = typeof input.status === 'string' ? input.status : '';
                  const filtered = status ? page.items.filter((item) => item.status === status) : page.items;
                  return { items: filtered, next: page.next };
                }
                if (route === 'crm.salesOrders.list') {
                  testState.orderListCalls.push(input);
                  const cursor = input.cursor as { createdAt: string; id: string } | undefined;
                  const pageIndex = cursor ? 1 : 0;
                  const page = testState.orderPages[pageIndex] ?? { items: [], next: null };
                  const status = typeof input.status === 'string' ? input.status : '';
                  const filtered = status ? page.items.filter((item) => item.status === status) : page.items;
                  return { items: filtered, next: page.next };
                }
                return { items: [], next: null };
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.queryClient,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: async (url: string) => {
      testState.pdfFetchUrls.push(url);
      return { blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }) };
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { QuotesPage, filterQuotes, summarizeQuoteReport, summarizeQuoteReportByCurrency } = await import('../src/routes/quotes.tsx');
const {
  SalesOrdersPage,
  filterSalesOrders,
  summarizeOrderInvoiceState,
  summarizeSalesOrders,
  summarizeSalesOrdersByCurrency,
} = await import('../src/routes/sales-orders.tsx');

function makeQuote(id: string, over: Partial<QuoteSummary> = {}): QuoteSummary {
  return {
    id,
    dealId: DEAL_1_ID,
    dealTitle: 'Gói kế toán năm',
    partyId: PARTY_1_ID,
    partyName: 'Công ty Ánh Dương',
    number: 'BG-2026-0001',
    revision: 1,
    revisesId: null,
    status: 'sent',
    expired: false,
    validUntil: '2026-12-31',
    subtotal: '3000000',
    vatAmount: '300000',
    total: '3300000',
    lineCount: 2,
    sentAt: '2026-11-15T02:00:00.000Z',
    sentVia: 'link',
    firstViewedAt: null,
    version: 1,
    createdBy: '00000000-0000-4000-8000-000000000001',
    createdAt: '2026-11-15T02:00:00.000Z',
    updatedAt: '2026-11-15T02:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    ...over,
  };
}

function makeOrder(id: string, over: Partial<SalesOrderSummary> = {}): SalesOrderSummary {
  return {
    id,
    number: 'DH-2026-0001',
    quoteId: QUOTE_1_ID,
    quoteNumber: 'BG-2026-0001',
    dealId: DEAL_1_ID,
    dealTitle: 'Gói kế toán năm',
    partyId: PARTY_1_ID,
    buyerName: 'Công ty Ánh Dương',
    orderDate: '2026-11-16',
    status: 'confirmed',
    subtotal: '3000000',
    vatAmount: '300000',
    total: '3300000',
    lineCount: 2,
    version: 1,
    confirmedAt: '2026-11-16T03:00:00.000Z',
    cancelledAt: null,
    acceptedVia: null,
    acceptedEnvelopeId: null,
    ...over,
  };
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setControlValue(node: FakeDomNode, next: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, next);
  node.dispatchEvent({ type: node.tagName === 'SELECT' ? 'change' : 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function mountIntoScopedDom(harness: ReturnType<typeof createScopedDomHarness>): {
  container: FakeDomNode;
  root: ReturnType<typeof createRoot>;
} {
  const body = harness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  harness.setMountedRoot(root);
  return { container, root };
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectStrings(entry, out);
  }
  return out;
}

function flattenKeys(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return [prefix];
  const keys: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') keys.push(...flattenKeys(v, next));
    else keys.push(next);
  }
  return keys.sort();
}

describe('CRM UX Wave 2 Slice 1B: org-wide Quotes and Sales Orders routes (#10657)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.role = 'owner';
    testState.modules = ['kernel', 'crm', 'finance'];
    testState.searchParams = {};
    testState.quotePages = [];
    testState.quoteReportShouldFail = false;
    testState.quoteListCalls = [];
    testState.quoteGetCalls = [];
    testState.dealGetCalls = [];
    testState.contactGetCalls = [];
    testState.orderPages = [];
    testState.orderListCalls = [];
    testState.orderGetCalls = [];
    testState.orderVersionsById = {};
    testState.settlementItems = [];
    testState.settlementCalls = [];
    testState.settlementShouldFail = false;
    testState.orderLinesById = {};
    testState.orderLinesCalls = [];
    testState.orderLinesShouldFail = false;
    testState.pdfFetchUrls = [];
    testState.navigateCalls = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it('wires CRM_SCREENS, TAB_GROUPS, full-bleed paths, palette recents, lazy routes, and keeps CRM sidebar order unchanged', () => {
    const crmRoutes = MODULE_SCREENS.crm.routes;
    expect(crmRoutes).toContainEqual({ path: 'quotes', app: 'crm', find: 'quotes' });
    expect(crmRoutes).toContainEqual({ path: 'orders', app: 'crm', find: 'salesOrders' });

    const crmApp = APPS.find((app) => app.id === 'crm');
    const crmPaths = crmApp?.groups.flatMap((group) => group.items.map((item) => item.to.replace('/$slug/', '')));
    expect(crmPaths).toEqual(['social/inbox', 'help-center', 'contacts', 'deals', 'bookings']);

    const dealsGroup = TAB_GROUPS.find((group) => group.menu === 'deals');
    expect(dealsGroup).toEqual({
      menu: 'deals',
      tabs: [
        { path: 'deals', label: 'deals' },
        { path: 'quotes', label: 'quotes' },
        { path: 'orders', label: 'salesOrders' },
      ],
    });

    expect(currentMenuItem('/acme/quotes')).toBe('/$slug/deals');
    expect(currentMenuItem('/acme/orders')).toBe('/$slug/deals');
    expect(isFullBleedWorkspacePath('/acme/quotes')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/quotes')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/orders')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/orders')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/quotes-archive')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/orders-archive')).toBe(false);

    const visibility = { manager: true, hrMember: true, showAiConnections: false };
    expect(isRecentItemVisible({ path: '/quotes' }, { modules: ['kernel', 'crm'], visibility })).toBe(true);
    expect(isRecentItemVisible({ path: '/orders' }, { modules: ['kernel', 'crm'], visibility })).toBe(true);
    expect(isRecentItemVisible({ path: '/quotes' }, { modules: ['kernel'], visibility })).toBe(false);
    expect(isRecentItemVisible({ path: '/orders' }, { modules: ['kernel'], visibility })).toBe(false);

    const routerSource = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
    expect(routerSource).toContain("const QuotesPage = lazyPage(['core', 'crm'], () => import('./routes/quotes.tsx'), 'QuotesPage');");
    expect(routerSource).toContain("const SalesOrdersPage = lazyPage(['core', 'crm'], () => import('./routes/sales-orders.tsx'), 'SalesOrdersPage');");
  });

  it('summarizes quote reports, filters accent-insensitively, and computes exact Decimal totals for sales orders', () => {
    expect(summarizeQuoteReport(undefined)).toEqual({
      sent: { count: 0, total: '0' },
      accepted: { count: 0, total: '0' },
      draft: { count: 0, total: '0' },
      declined: { count: 0, total: '0' },
    });

    const summary = summarizeQuoteReport({
      days: null,
      sent: { count: 2, total: '8800000' },
      byStatus: [
        { status: 'sent', count: 2, total: '8800000' },
        { status: 'accepted', count: 1, total: '5500000' },
      ],
    });
    expect(summary.sent).toEqual({ count: 2, total: '8800000' });
    expect(summary.accepted).toEqual({ count: 1, total: '5500000' });
    expect(summary.draft).toEqual({ count: 0, total: '0' });
    expect(summary.declined).toEqual({ count: 0, total: '0' });

    const quotes = [
      makeQuote(QUOTE_1_ID, { partyName: 'Công ty Ánh Dương', dealTitle: 'Gói kế toán năm', status: 'sent' }),
      makeQuote(QUOTE_2_ID, { partyName: 'Công ty Minh Khang', dealTitle: 'Tư vấn thuế', number: 'BG-2026-0002', status: 'accepted' }),
    ];
    expect(filterQuotes(quotes, 'anh duong', '').map((q) => q.id)).toEqual([QUOTE_1_ID]);
    expect(filterQuotes(quotes, 'tu van', 'accepted').map((q) => q.id)).toEqual([QUOTE_2_ID]);
    expect(filterQuotes(quotes, 'anh duong', 'accepted')).toEqual([]);

    const ordersKpi = summarizeSalesOrders([
      makeOrder(ORDER_1_ID, { status: 'confirmed', total: '1000000.10' }),
      makeOrder(ORDER_2_ID, { status: 'confirmed', total: '2000000.20' }),
      makeOrder(ORDER_3_ID, { status: 'confirmed', total: 'not-a-number' }),
      makeOrder('00000000-0000-4000-8000-000000000240', { status: 'cancelled', total: '500000.50' }),
    ]);
    expect(ordersKpi).toEqual({
      confirmedCount: 3,
      confirmedTotal: '3000000.3',
      cancelledCount: 1,
      cancelledTotal: '500000.5',
    });

    const orders = [
      makeOrder(ORDER_1_ID, { buyerName: 'Công ty Ánh Dương', number: 'DH-2026-0001', status: 'confirmed' }),
      makeOrder(ORDER_2_ID, { buyerName: 'Công ty Minh Khang', number: 'DH-2026-0002', status: 'cancelled' }),
    ];
    expect(filterSalesOrders(orders, 'minh khang', '').map((o) => o.id)).toEqual([ORDER_2_ID]);
    expect(filterSalesOrders(orders, '', 'confirmed').map((o) => o.id)).toEqual([ORDER_1_ID]);

    expect(summarizeOrderInvoiceState(undefined, 2)).toBe('none');
    expect(summarizeOrderInvoiceState([], 2)).toBe('none');
    expect(summarizeOrderInvoiceState([{ lineNo: 1, state: 'draft' }], 2)).toBe('draft');
    expect(summarizeOrderInvoiceState([{ lineNo: 1, state: 'issued' }], 2)).toBe('partial');
    expect(
      summarizeOrderInvoiceState(
        [
          { lineNo: 1, state: 'issued' },
          { lineNo: 2, state: 'draft' },
        ],
        2,
      ),
    ).toBe('partial');
    expect(
      summarizeOrderInvoiceState(
        [
          { lineNo: 1, state: 'issued' },
          { lineNo: 2, state: 'issued' },
        ],
        2,
      ),
    ).toBe('issued');
  });

  it('keeps EN/VI i18n parity with zero em dashes and zero coworker chat copy', () => {
    expect(flattenKeys(viMessages.quotes.workspace)).toEqual(flattenKeys(en.quotes.workspace));
    expect(flattenKeys(viMessages.quotes.directCreate)).toEqual(flattenKeys(en.quotes.directCreate));
    expect(flattenKeys(viMessages.quotes.ordersWorkspace)).toEqual(flattenKeys(en.quotes.ordersWorkspace));

    const allStrings = [
      viMessages.nav.quotes,
      en.nav.quotes,
      viMessages.nav.salesOrders,
      en.nav.salesOrders,
      ...collectStrings(viMessages.quotes.workspace),
      ...collectStrings(en.quotes.workspace),
      ...collectStrings(viMessages.quotes.directCreate),
      ...collectStrings(en.quotes.directCreate),
      ...collectStrings(viMessages.quotes.ordersWorkspace),
      ...collectStrings(en.quotes.ordersWorkspace),
    ];
    for (const copy of allStrings) {
      expect(copy.trim().length).toBeGreaterThan(0);
      expect(copy).not.toMatch(/[—–]|Hỏi Dy|Ask Dy/i);
    }
  });

  it('renders QuotesPage with 4 KPI cards, workspace tabs, touch-sized deep links, role-gated presets button, and zero coworker chat triggers', () => {
    const q1 = makeQuote(QUOTE_1_ID, { status: 'sent', number: 'BG-2026-0001' });
    const q2 = makeQuote(QUOTE_2_ID, {
      dealId: DEAL_2_ID,
      dealTitle: 'Tư vấn thuế',
      partyId: PARTY_2_ID,
      partyName: 'Công ty Minh Khang',
      number: 'BG-2026-0002',
      status: 'accepted',
      total: '5500000',
    });

    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    testState.queryClient.setQueryData(['crm', 'quotes', 'report', { days: null }, 'acme'], testState.quoteReport);
    testState.queryClient.setQueryData(['crm', 'quotes', 'list', {}, 'acme'], {
      pages: [{ items: [q1, q2], next: null }],
      pageParams: [undefined],
    });

    const ownerHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <QuotesPage />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(ownerHtml).toContain('data-testid="deals-workspace-tabs"');
    expect(ownerHtml).toContain('data-testid="quotes-stat-strip"');
    expect(ownerHtml).toContain('data-testid="quotes-stat-sent"');
    expect(ownerHtml).toContain('data-testid="quotes-stat-accepted"');
    expect(ownerHtml).toContain('data-testid="quotes-stat-draft"');
    expect(ownerHtml).toContain('data-testid="quotes-stat-declined"');
    expect(ownerHtml).toContain('data-testid="quotes-workspace-presets-btn"');
    expect(ownerHtml).toContain('data-testid="quotes-workspace-create-btn"');
    expect(ownerHtml).toContain('max-md:min-h-11');
    expect(ownerHtml).toContain(`href="/acme/deals/${DEAL_1_ID}?tab=quotes&amp;quote=${QUOTE_1_ID}"`);
    expect(ownerHtml).toContain(`href="/acme/contacts/${PARTY_1_ID}"`);
    expect(ownerHtml).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(ownerHtml).not.toMatch(/Hỏi Dy|Ask Dy|[—–]/i);

    testState.queryClient.setQueryData(['org', 'get'], { role: 'viewer', members: [] });
    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <QuotesPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(viewerHtml).not.toContain('data-testid="quotes-workspace-presets-btn"');
    expect(viewerHtml).not.toContain('data-testid="quotes-workspace-create-btn"');

    // Empty state shows "+ Create quote" CTA for authorized editors and hides it for viewers.
    testState.queryClient.setQueryData(['crm', 'quotes', 'list', {}, 'acme'], {
      pages: [{ items: [], next: null }],
      pageParams: [undefined],
    });
    testState.queryClient.setQueryData(['org', 'get'], { role: 'member', members: [] });
    const emptyMemberHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <QuotesPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyMemberHtml).toContain('data-testid="quotes-empty-create-btn"');

    testState.queryClient.setQueryData(['org', 'get'], { role: 'viewer', members: [] });
    const emptyViewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <QuotesPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyViewerHtml).not.toContain('data-testid="quotes-empty-create-btn"');
    expect(emptyViewerHtml).toContain(viMessages.quotes.workspace.emptyHintReadOnly);
  });

  it('opens QuoteCreateDialog from /quotes CTA and navigates to the created quote (#13863)', async () => {
    testState.quotePages = [{ items: [], next: null }];
    const { container, root } = mountIntoScopedDom(domHarness);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <QuotesPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector('[data-testid="quotes-empty-create-btn"]') !== null,
      'empty state create button',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quotes-empty-create-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="stub-quote-create-dialog"]') !== null,
      'quote create dialog opened',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="stub-quote-create-complete"]')!);
    });
    expect(testState.navigateCalls).toContainEqual({
      to: '/$slug/deals/$dealId',
      params: { slug: 'acme', dealId: DEAL_2_ID },
      search: { tab: 'quotes', quote: QUOTE_3_ID },
    });
  });

  it('supports interactive KPI filter toggle, accent-insensitive search, PDF download, and cursor pagination on QuotesPage', async () => {
    const q1 = makeQuote(QUOTE_1_ID, { status: 'sent', number: 'BG-2026-0001', partyName: 'Công ty Ánh Dương' });
    const q2 = makeQuote(QUOTE_2_ID, { status: 'accepted', number: 'BG-2026-0002', partyName: 'Công ty Minh Khang' });
    const q3 = makeQuote(QUOTE_3_ID, { status: 'sent', number: 'BG-2026-0003', partyName: 'Công ty Sao Mai' });

    const nextCursor = { createdAt: '2026-11-14T00:00:00.000Z', id: QUOTE_2_ID };
    testState.quotePages = [
      { items: [q1, q2], next: nextCursor },
      { items: [q3], next: null },
    ];

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:quote-test';
    URL.revokeObjectURL = () => undefined;

    const { container, root } = mountIntoScopedDom(domHarness);
    const clickedDownloads: string[] = [];
    const doc = globalThis.document as unknown as { createElement: (tag: string) => FakeDomNode };
    const origCreateElement = doc.createElement;
    doc.createElement = (tag: string) => {
      const el = origCreateElement(tag);
      if (tag.toLowerCase() === 'a') {
        (el as unknown as { click: () => void }).click = () => {
          clickedDownloads.push(String((el as unknown as Record<string, unknown>).download ?? ''));
        };
      }
      return el;
    };

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <QuotesPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelectorAll('[data-testid="quote-workspace-row"]').length === 2,
        'initial 2 quote rows',
      );

      // Cursor pagination loads page 2 with the exact cursor from page 1.
      const loadMoreBtn = container.querySelector('[data-testid="quotes-load-more"]');
      expect(loadMoreBtn).not.toBeNull();
      await act(async () => {
        clickNode(loadMoreBtn!);
      });
      await waitUntil(
        () => container.querySelectorAll('[data-testid="quote-workspace-row"]').length === 3,
        '3 quote rows after pagination',
      );
      expect(testState.quoteListCalls.some((call) => JSON.stringify(call.cursor) === JSON.stringify(nextCursor))).toBe(true);

      // Clicking the "accepted" KPI card filters to accepted quotes; clicking it again clears the filter.
      const acceptedCard = container.querySelector('[data-testid="quotes-stat-accepted"]');
      expect(acceptedCard).not.toBeNull();
      await act(async () => {
        clickNode(acceptedCard!);
      });
      await waitUntil(
        () => container.querySelectorAll('[data-testid="quote-workspace-row"]').length === 1,
        'filtered to 1 accepted quote',
      );
      expect(testState.quoteListCalls.some((call) => call.status === 'accepted')).toBe(true);

      await act(async () => {
        clickNode(acceptedCard!);
      });
      await waitUntil(
        () => container.querySelectorAll('[data-testid="quote-workspace-row"]').length >= 2,
        'cleared KPI status filter',
      );

      // Accent-insensitive search narrows rows locally.
      const searchInput = container.querySelector('[data-testid="quotes-search-input"]');
      expect(searchInput).not.toBeNull();
      await act(async () => {
        setControlValue(searchInput!, 'anh duong');
      });
      await waitUntil(
        () => container.querySelectorAll('[data-testid="quote-workspace-row"]').length === 1,
        'accent-insensitive search match',
      );

      // Quick PDF download calls the quote PDF endpoint and triggers link click cleanly with no error banner.
      const pdfBtn = container.querySelector('[data-testid="quote-workspace-pdf-btn"]');
      expect(pdfBtn).not.toBeNull();
      await act(async () => {
        clickNode(pdfBtn!);
      });
      await waitUntil(() => clickedDownloads.length === 1, 'quote PDF download click');
      expect(testState.pdfFetchUrls).toEqual([`/api/crm/quotes/${encodeURIComponent(QUOTE_1_ID)}/pdf`]);
      expect(clickedDownloads[0]).toBe('bao-gia-BG-2026-0001.pdf');
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      doc.createElement = origCreateElement;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('shows unavailable KPI placeholders and a retry button when crm.quotes.report fails instead of fake 0 totals', async () => {
    const q1 = makeQuote(QUOTE_1_ID, { status: 'sent', number: 'BG-2026-0001', total: '3300000' });
    testState.quotePages = [{ items: [q1], next: null }];
    testState.quoteReportShouldFail = true;

    const { container, root } = mountIntoScopedDom(domHarness);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <QuotesPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        container.querySelector('[data-testid="quotes-report-error"]') !== null &&
        container.querySelectorAll('[data-testid="quote-workspace-row"]').length === 1,
      'quote report error banner with loaded row',
    );
    const sentCard = container.querySelector('[data-testid="quotes-stat-sent"]');
    expect(sentCard?.textContent).toContain('Không tải được');
    expect(sentCard?.textContent).not.toContain('0 ₫');

    testState.quoteReportShouldFail = false;
    const retryBtn = container.querySelector('[data-testid="quotes-report-retry"]');
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      clickNode(retryBtn!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="quotes-report-error"]') === null,
      'quote report recovered after retry',
    );
    expect(container.querySelector('[data-testid="quotes-stat-sent"]')?.textContent).toContain('8.800.000');
  });

  it('withholds org-wide money totals while more pages exist, reveals exact Decimal total once fully loaded, and shows Finance chips only when enabled', async () => {
    const o1 = makeOrder(ORDER_1_ID, { status: 'confirmed', total: '3300000', lineCount: 2 });
    const o2 = makeOrder(ORDER_2_ID, {
      dealId: DEAL_2_ID,
      dealTitle: 'Tư vấn thuế',
      partyId: PARTY_2_ID,
      buyerName: 'Công ty Minh Khang',
      number: 'DH-2026-0002',
      status: 'cancelled',
      total: '1100000',
    });
    const o3 = makeOrder(ORDER_3_ID, { number: 'DH-2026-0003', buyerName: 'Công ty Sao Mai', status: 'confirmed', total: '2200000' });
    const nextCursor = { createdAt: '2026-11-15T00:00:00.000Z', id: ORDER_2_ID };

    testState.orderPages = [
      { items: [o1, o2], next: nextCursor },
      { items: [o3], next: null },
    ];
    testState.settlementItems = [
      {
        orderId: ORDER_1_ID,
        invoiced: 'issued',
        issuedTotal: '3300000',
        openAmount: '0',
        state: 'paid',
        dueDate: null,
      },
    ];
    testState.orderLinesById = {
      [ORDER_1_ID]: [
        { lineNo: 1, state: 'issued' },
        { lineNo: 2, state: 'issued' },
      ],
    };

    // 1) Finance ON with paginated response (next != null): does NOT present partial money sum as org-wide.
    const { container, root } = mountIntoScopedDom(domHarness);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SalesOrdersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        container.querySelector('[data-testid="order-workspace-invoice-badge"]') !== null &&
        container.querySelector('[data-testid="order-settlement-chip"]') !== null,
      'Finance invoice badge and OrderSettlementChip',
    );
    expect(testState.settlementCalls.length).toBeGreaterThan(0);
    expect(testState.orderLinesCalls.length).toBeGreaterThan(0);
    expect(
      container.querySelector('[data-testid="order-workspace-invoice-badge"]')?.getAttribute('data-invoice-state'),
    ).toBe('issued');
    expect(
      container.querySelector('[data-testid="order-workspace-open-link"]')?.getAttribute('href'),
    ).toBe(`/acme/deals/${DEAL_1_ID}?tab=quotes&quote=${QUOTE_1_ID}`);
    expect(
      container.querySelector('[data-testid="order-workspace-party-link"]')?.getAttribute('href'),
    ).toBe(`/acme/contacts/${PARTY_1_ID}`);

    // While page 2 is still unloaded (next != null), confirmed stat card shows loaded count ("1+ đơn đã tải"), NOT "3.300.000".
    const confirmedCardBefore = container.querySelector('[data-testid="orders-stat-confirmed"]');
    expect(confirmedCardBefore?.textContent).toContain('1+ đơn đã tải');
    expect(confirmedCardBefore?.textContent).not.toContain('3.300.000');

    // Pagination loads page 2 (next === null): exact full Decimal total (3,300,000 + 2,200,000 = 5,500,000) now appears.
    const loadMoreBtn = container.querySelector('[data-testid="orders-load-more"]');
    expect(loadMoreBtn).not.toBeNull();
    await act(async () => {
      clickNode(loadMoreBtn!);
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="order-workspace-row"]').length === 3,
      '3 order rows after pagination',
    );
    expect(testState.orderListCalls.some((call) => JSON.stringify(call.cursor) === JSON.stringify(nextCursor))).toBe(true);
    expect(container.querySelector('[data-testid="orders-stat-confirmed"]')?.textContent).toContain('5.500.000');

    // Clicking cancelled KPI card filters to cancelled orders and replaces stale unfiltered snapshot with fresher filtered data.
    const o4Cancelled = makeOrder('00000000-0000-4000-8000-000000000240', {
      number: 'DH-2026-0004',
      buyerName: 'Công ty Mới Hủy',
      status: 'cancelled',
      total: '900000',
    });
    testState.orderPages = [{ items: [o1, o2, o4Cancelled], next: null }];
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
    const cancelledCard = container.querySelector('[data-testid="orders-stat-cancelled"]');
    expect(cancelledCard).not.toBeNull();
    await act(async () => {
      clickNode(cancelledCard!);
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="order-workspace-row"]').length === 2,
      'filtered to 2 fresher cancelled orders',
    );
    expect(testState.orderListCalls.some((call) => call.status === 'cancelled')).toBe(true);
    expect(container.querySelector('[data-testid="orders-stat-cancelled"]')?.textContent).toContain('2.000.000');
    expect(container.querySelector('[data-testid="orders-stat-confirmed"]')?.textContent).toContain('Chưa tải');

    await domHarness.teardownScopedDom();

    // 2) Starting directly on ?status=confirmed does not misreport cancelled count as 0.
    testState.queryClient.clear();
    testState.searchParams = { status: 'confirmed' };
    testState.orderPages = [{ items: [o1], next: null }];
    const filteredMount = mountIntoScopedDom(domHarness);
    await act(async () => {
      filteredMount.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SalesOrdersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => filteredMount.container.querySelectorAll('[data-testid="order-workspace-row"]').length === 1,
      '1 confirmed order from initial ?status=confirmed',
    );
    expect(filteredMount.container.querySelector('[data-testid="orders-stat-cancelled"]')?.textContent).toContain('Chưa tải');
    await domHarness.teardownScopedDom();

    // 3) Finance OFF: hides Finance column & badges and makes ZERO Finance RPC calls.
    testState.queryClient.clear();
    testState.searchParams = {};
    testState.modules = ['kernel', 'crm'];
    testState.settlementCalls = [];
    testState.orderLinesCalls = [];
    testState.orderPages = [{ items: [o1, o2], next: null }];

    const offMount = mountIntoScopedDom(domHarness);
    await act(async () => {
      offMount.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SalesOrdersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => offMount.container.querySelectorAll('[data-testid="order-workspace-row"]').length === 2,
      '2 order rows with Finance off',
    );
    expect(testState.settlementCalls).toEqual([]);
    expect(testState.orderLinesCalls).toEqual([]);
    expect(offMount.container.querySelector('[data-testid="order-workspace-finance-cell"]')).toBeNull();
    expect(offMount.container.querySelector('[data-testid="order-workspace-invoice-badge"]')).toBeNull();
    expect(offMount.container.querySelector('[data-testid="order-settlement-chip"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // 4) Finance permission denied: hides Finance column & badges cleanly without rendering an error state.
    testState.queryClient.clear();
    testState.modules = ['kernel', 'crm', 'finance'];
    testState.settlementShouldFail = true;
    testState.orderLinesShouldFail = true;
    testState.orderPages = [{ items: [o1], next: null }];

    const deniedMount = mountIntoScopedDom(domHarness);
    await act(async () => {
      deniedMount.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SalesOrdersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () =>
        deniedMount.container.querySelectorAll('[data-testid="order-workspace-row"]').length === 1 &&
        testState.orderLinesCalls.length > 0 &&
        testState.settlementCalls.length > 0,
      'order row rendered after Finance 403',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
    expect(deniedMount.container.querySelector('[data-testid="order-workspace-invoice-badge"]')).toBeNull();
    expect(deniedMount.container.querySelector('[data-testid="order-settlement-chip"]')).toBeNull();
    expect(deniedMount.container.textContent).not.toContain('FORBIDDEN');
  });

  it('groups mixed currencies cleanly without summing them on QuotesPage and SalesOrdersPage (#11194)', () => {
    const mixedReport: QuoteReport = {
      days: null,
      currency: null,
      mixedCurrencies: true,
      sent: { count: 2, total: '0' },
      byStatus: [
        { status: 'sent', count: 2, total: '0' },
        { status: 'accepted', count: 2, total: '0' },
      ],
      byCurrency: [
        {
          currency: 'USD',
          sent: { count: 1, total: '1250.50' },
          byStatus: [
            { status: 'sent', count: 1, total: '1250.50' },
            { status: 'accepted', count: 1, total: '500.00' },
          ],
        },
        {
          currency: 'EUR',
          sent: { count: 1, total: '800.00' },
          byStatus: [
            { status: 'sent', count: 1, total: '800.00' },
            { status: 'accepted', count: 1, total: '400.00' },
          ],
        },
      ],
    };

    const groupedQuotes = summarizeQuoteReportByCurrency(mixedReport, 'USD');
    expect(groupedQuotes.sent).toEqual({
      count: 2,
      entries: [
        { currency: 'USD', count: 1, total: '1250.50' },
        { currency: 'EUR', count: 1, total: '800.00' },
      ],
    });
    expect(groupedQuotes.accepted).toEqual({
      count: 2,
      entries: [
        { currency: 'USD', count: 1, total: '500.00' },
        { currency: 'EUR', count: 1, total: '400.00' },
      ],
    });

    const groupedOrders = summarizeSalesOrdersByCurrency(
      [
        makeOrder(ORDER_1_ID, { status: 'confirmed', total: '1250.50', currency: 'USD' }),
        makeOrder(ORDER_2_ID, { status: 'confirmed', total: '800.00', currency: 'EUR' }),
        makeOrder(ORDER_3_ID, { status: 'confirmed', total: '249.50', currency: 'USD' }),
      ],
      'USD',
    );
    expect(groupedOrders).toEqual({
      confirmedCount: 3,
      confirmedByCurrency: [
        { currency: 'USD', count: 2, total: '1500' },
        { currency: 'EUR', count: 1, total: '800' },
      ],
      cancelledCount: 0,
      cancelledByCurrency: [],
    });

    setActiveLocale('en');
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', members: [], baseCurrency: 'USD', localizationPack: 'global' });
    testState.queryClient.setQueryData(['crm', 'quotes', 'report', { days: null }, 'acme'], mixedReport);
    testState.queryClient.setQueryData(['crm', 'quotes', 'list', {}, 'acme'], {
      pages: [
        {
          items: [
            makeQuote(QUOTE_1_ID, { status: 'sent', total: '1250.50', currency: 'USD' }),
            makeQuote(QUOTE_2_ID, { status: 'accepted', total: '800.00', currency: 'EUR' }),
          ],
          next: null,
        },
      ],
      pageParams: [undefined],
    });

    const quotesHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <QuotesPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(quotesHtml).toContain('$1,250.50 · €800.00');
    expect(quotesHtml).not.toContain('2,050.50');
    expect(quotesHtml).not.toContain('₫');

    testState.queryClient.setQueryData(['crm', 'salesOrders', 'list', {}, 'acme'], {
      pages: [
        {
          items: [
            makeOrder(ORDER_1_ID, { status: 'confirmed', total: '1250.50', currency: 'USD' }),
            makeOrder(ORDER_2_ID, { status: 'confirmed', total: '800.00', currency: 'EUR' }),
          ],
          next: null,
        },
      ],
      pageParams: [undefined],
    });
    const ordersHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <SalesOrdersPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(ordersHtml).toContain('$1,250.50 · €800.00');
    expect(ordersHtml).not.toContain('2,050.50');
    expect(ordersHtml).not.toContain('₫');
  });

  it('prefetches only direct sales orders on idle warm and hover intent (#14186)', async () => {
    const reactProps = (node: FakeDomNode): Record<string, unknown> => {
      const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
      return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
    };
    const dealLinked = makeOrder(ORDER_1_ID, { dealId: DEAL_1_ID, dealTitle: 'Deal A' });
    const chatLinked = makeOrder(ORDER_2_ID, {
      dealId: null,
      dealTitle: null,
      quoteId: null,
      quoteNumber: null,
      conversationId: '00000000-0000-4000-8000-000000000900',
    });
    const direct1 = makeOrder(ORDER_3_ID, { dealId: null, dealTitle: null, quoteId: null, quoteNumber: null, number: 'DH-2026-0003' });
    const direct2 = makeOrder(ORDER_4_ID, { dealId: null, dealTitle: null, quoteId: null, quoteNumber: null, number: 'DH-2026-0004' });
    const direct3 = makeOrder(ORDER_5_ID, { dealId: null, dealTitle: null, quoteId: null, quoteNumber: null, number: 'DH-2026-0005' });

    testState.orderPages = [{ items: [dealLinked, chatLinked, direct1, direct2, direct3], next: null }];
    const mounted = mountIntoScopedDom(domHarness);
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = false;

    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SalesOrdersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-testid="order-workspace-row"]').length === 5,
      '5 mixed sales order rows rendered',
    );

    // Wait for setTimeout(300) idle warming fallback (tolerant of busy CI event loops).
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    await waitUntil(() => testState.orderGetCalls.length >= 2, 'idle warm top 2 direct orders');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(testState.orderGetCalls).toEqual([
      { orderId: ORDER_3_ID },
      { orderId: ORDER_4_ID },
    ]);

    const rows = mounted.container.querySelectorAll('[data-testid="order-workspace-row"]');
    expect(reactProps(rows[0]!).onPointerEnter).toBeUndefined();
    expect(reactProps(rows[1]!).onPointerEnter).toBeUndefined();

    // Pointer leave before 120ms cancels hover prefetch for direct3.
    const onEnter3 = reactProps(rows[4]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    const onLeave3 = reactProps(rows[4]!).onPointerLeave as (() => void) | undefined;
    expect(typeof onEnter3).toBe('function');
    expect(typeof onLeave3).toBe('function');

    await act(async () => {
      onEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onLeave3?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.orderGetCalls).toEqual([
      { orderId: ORDER_3_ID },
      { orderId: ORDER_4_ID },
    ]);

    // Holding hover past 120ms prefetches direct3.
    await act(async () => {
      onEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.orderGetCalls).toEqual([
      { orderId: ORDER_3_ID },
      { orderId: ORDER_4_ID },
      { orderId: ORDER_5_ID },
    ]);
  });

  it('prefetches top-2 quotes (and unique deals) on idle warm and warms quotes, deals, and contacts on hover/focus intent (#14217)', async () => {
    const reactProps = (node: FakeDomNode): Record<string, unknown> => {
      const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
      return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
    };
    const q1 = makeQuote(QUOTE_1_ID, { dealId: DEAL_1_ID, partyId: PARTY_1_ID, number: 'BG-2026-0001' });
    const q2 = makeQuote(QUOTE_2_ID, { dealId: DEAL_1_ID, partyId: PARTY_2_ID, number: 'BG-2026-0002' });
    const q3 = makeQuote(QUOTE_3_ID.toUpperCase(), { dealId: DEAL_2_ID.toUpperCase(), partyId: PARTY_2_ID.toUpperCase(), number: 'BG-2026-0003' });

    testState.quotePages = [{ items: [q1, q2, q3], next: null }];
    const mounted = mountIntoScopedDom(domHarness);
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = false;

    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <QuotesPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-testid="quote-workspace-row"]').length === 3,
      '3 quote rows rendered',
    );

    // Uppercase UUIDs are normalized on links so Router loaders and Detail pages hit the prefetched cache keys.
    const openLinks = mounted.container.querySelectorAll('[data-testid="quote-workspace-open-link"]');
    expect(openLinks[2]?.getAttribute('href')).toBe(`/acme/deals/${DEAL_2_ID}?tab=quotes&quote=${QUOTE_3_ID}`);
    const partyLinks = mounted.container.querySelectorAll('[data-testid="quote-workspace-party-link"]');
    expect(partyLinks[2]?.getAttribute('href')).toBe(`/acme/contacts/${PARTY_2_ID}`);

    // Wait for setTimeout(300) idle warming fallback (tolerant of busy CI event loops).
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    await waitUntil(() => testState.quoteGetCalls.length >= 2, 'idle warm top 2 quotes');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(testState.quoteGetCalls).toEqual([
      { quoteId: QUOTE_1_ID },
      { quoteId: QUOTE_2_ID },
    ]);
    expect(testState.dealGetCalls).toEqual([{ dealId: DEAL_1_ID }]);
    expect(testState.contactGetCalls).toEqual([]);

    // Touch pointerEnter is ignored and pointer leave before 120ms cancels hover prefetch for q3.
    const onEnter3 = reactProps(openLinks[2]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    const onLeave3 = reactProps(openLinks[2]!).onPointerLeave as (() => void) | undefined;
    expect(typeof onEnter3).toBe('function');
    expect(typeof onLeave3).toBe('function');

    await act(async () => {
      onEnter3?.({ pointerType: 'touch' });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.quoteGetCalls).toEqual([
      { quoteId: QUOTE_1_ID },
      { quoteId: QUOTE_2_ID },
    ]);

    await act(async () => {
      onEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onLeave3?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.quoteGetCalls).toEqual([
      { quoteId: QUOTE_1_ID },
      { quoteId: QUOTE_2_ID },
    ]);

    // Holding hover past 120ms on q3 open link warms normalized quote3 and deal2.
    await act(async () => {
      onEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.quoteGetCalls).toEqual([
      { quoteId: QUOTE_1_ID },
      { quoteId: QUOTE_2_ID },
      { quoteId: QUOTE_3_ID },
    ]);
    expect(testState.dealGetCalls).toEqual([
      { dealId: DEAL_1_ID },
      { dealId: DEAL_2_ID },
    ]);

    // Hovering already-warmed q1 deal link makes zero duplicate requests.
    const dealLinks = mounted.container.querySelectorAll('[data-testid="quote-workspace-deal-link"]');
    const onEnterDeal1 = reactProps(dealLinks[0]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    await act(async () => {
      onEnterDeal1?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.quoteGetCalls).toHaveLength(3);
    expect(testState.dealGetCalls).toHaveLength(2);

    // Focus/blur intent on customer link cancels on early blur and warms normalized contact on sustained focus.
    const onFocusParty3 = reactProps(partyLinks[2]!).onFocus as ((e: { currentTarget: FakeDomNode; relatedTarget: null }) => void) | undefined;
    const onBlurParty3 = reactProps(partyLinks[2]!).onBlur as ((e: { currentTarget: FakeDomNode; relatedTarget: null }) => void) | undefined;
    expect(typeof onFocusParty3).toBe('function');
    expect(typeof onBlurParty3).toBe('function');

    await act(async () => {
      onFocusParty3?.({ currentTarget: partyLinks[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onBlurParty3?.({ currentTarget: partyLinks[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.contactGetCalls).toEqual([]);

    await act(async () => {
      onFocusParty3?.({ currentTarget: partyLinks[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.contactGetCalls).toEqual([{ partyId: PARTY_2_ID }]);
  });
});
