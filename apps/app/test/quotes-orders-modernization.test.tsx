// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for #10656 (CRM UX Wave 2 Slice 1A):
// - summarizeDealQuotes Decimal aggregation and i18n EN/VI copy parity + guardrails
// - DealQuotes KPI micro-strip, Empty state without duplicate CTA, 2-column QuoteEditor mounted above DealOrders
// - ?quote=<uuid> deep link (initialQuoteId) auto-opening and resetting cleanly on prop changes
// - OrderRow mutually exclusive single-active-panel switching and >= 44px mobile touch targets
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deal, Quote, QuoteSummary, SalesOrderSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_ID = '00000000-0000-4000-8000-000000000010';
const PARTY_ID = '00000000-0000-4000-8000-000000000011';
const QUOTE_1_ID = '00000000-0000-4000-8000-000000000110';
const QUOTE_2_ID = '00000000-0000-4000-8000-000000000120';
const ORDER_1_ID = '00000000-0000-4000-8000-000000000210';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['finance'] as string[],
  org: { role: 'owner', members: [] } as { role: string; members: unknown[]; baseCurrency?: string; localizationPack?: 'vn' | 'global' },
  quotesById: {} as Record<string, Quote>,
  quotesByDeal: [] as QuoteSummary[],
  ordersByDeal: [] as SalesOrderSummary[],
  orderLinesById: {} as Record<string, Array<{ lineNo: number; state: 'draft' | 'issued' }>>,
  saveCalls: [] as unknown[],
  suggestResponses: [] as unknown[],
  suggestCalls: [] as unknown[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => testState.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/components/linked-meetings.tsx', () => ({
  meetingsInstalled: () => false,
}));

vi.mock('../src/components/order-shipping-card.tsx', () => ({
  OrderShippingPanel: ({ orderNumber }: { orderNumber: string }) => (
    <div data-testid="order-shipping-panel">shipping:{orderNumber}</div>
  ),
}));

vi.mock('../src/components/order-zns-card.tsx', () => ({
  OrderZnsPanel: ({ orderNumber }: { orderNumber: string }) => (
    <div data-testid="order-zns-panel">zns:{orderNumber}</div>
  ),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      h('a', { href: to ?? '#', ...rest }, children),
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
                if (route === 'org.get') return testState.org;
                if (route === 'channels.list') return [];
                if (route === 'crm.deals.get') return sampleDeal;
                if (route === 'crm.pipeline.stages') return [];
                if (route === 'crm.contacts.hygiene') return null;
                if (route === 'crm.quotes.byDeal') return testState.quotesByDeal;
                if (route === 'crm.quotes.get') {
                  const id = typeof input?.quoteId === 'string' ? input.quoteId : '';
                  return testState.quotesById[id] ?? null;
                }
                if (route === 'crm.quotes.defaults') return { defaultVat: '10%', hints: [] };
                if (route === 'crm.quotes.list') return { items: [], nextCursor: null };
                if (route === 'crm.quotes.setting') return { logoFileId: 'logo-1', phone: '0901234567', email: 'sales@example.com' };
                if (route === 'crm.quotes.presets.list') return [];
                if (route === 'financeSalesOrders.settlement') return { items: [] };
                if (route === 'sign.envelope.by_source') return { items: [] };
                if (route === 'projects.byCrmSource') return { projects: [] };
                if (route === 'crm.salesOrders.byDeal') return testState.ordersByDeal;
                if (route === 'crm.salesOrders.get') {
                  const id = typeof input?.orderId === 'string' ? input.orderId : ORDER_1_ID;
                  return {
                    id,
                    number: 'DH-2026-0001',
                    status: 'confirmed',
                    lines: [
                      {
                        lineNo: 1,
                        kind: 'item',
                        description: 'Gói kế toán năm',
                        unit: 'gói',
                        quantity: '1',
                        unitPrice: '3000000',
                        discountPercent: '0',
                        discountAmount: '0',
                        vatRate: '10%',
                        amount: '3000000',
                        vatAmount: '300000',
                        stockItemId: null,
                      },
                    ],
                    deliveries: [],
                    deliveryTotals: [],
                  };
                }
                if (route === 'crm.salesOrders.handoff') {
                  const id = typeof input?.orderId === 'string' ? input.orderId : ORDER_1_ID;
                  return {
                    orderId: id,
                    lines: [
                      {
                        lineNo: 1,
                        kind: 'item',
                        description: 'Gói kế toán năm',
                        unit: 'gói',
                        quantity: '1',
                        unitPrice: '3000000',
                        discountPercent: '0',
                        discountAmount: '0',
                        vatRate: '10%',
                        amount: '3000000',
                        vatAmount: '300000',
                        stockItemId: null,
                      },
                    ],
                  };
                }
                if (route === 'einvoice.drafts.orderLines') {
                  return {
                    orders: Object.entries(testState.orderLinesById).map(([orderId, lines]) => ({ orderId, lines })),
                  };
                }
                if (route === 'crm.reviewAsks.list') return { items: [], reviewLinks: [] };
                if (route === 'crm.deals.offers') return { items: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: async (input: unknown) => {
              const route = path.join('.');
              if (route === 'crm.quotes.save') {
                testState.saveCalls.push(input);
                return { id: QUOTE_1_ID };
              }
              return {};
            },
          });
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
      apply: async (_t, _thisArg, args: unknown[]) => {
        const route = path.join('.');
        if (route === 'crm.quotes.suggest') {
          testState.suggestCalls.push(args[0]);
          const next = testState.suggestResponses.shift();
          return next ?? { ai: 'used', lines: [] };
        }
        return {};
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: () => Promise.reject(new Error('not fetched')),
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
const { DealQuotes, QuoteEditor, summarizeDealQuotes, summarizeDealQuotesByCurrency } = await import('../src/components/deal-quotes.tsx');
const { DealOrders } = await import('../src/components/deal-orders.tsx');

const sampleDeal = {
  id: DEAL_ID,
  actorOrigin: 'ui',
  tainted: false,
  partyId: PARTY_ID,
  partyName: 'Công ty ABC',
  title: 'Gói kế toán năm',
  amount: '15000000',
  currency: 'VND',
  stageId: 'stage-quote',
  stageKind: 'open',
  expectedClose: '2026-12-31',
  ownerUserId: null,
  lostReason: null,
  closedAt: null,
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  createdAt: '2026-11-10T02:00:00.000Z',
  updatedAt: '2026-11-10T02:00:00.000Z',
} as unknown as Deal;

function makeQuoteSummary(id: string, over: Partial<QuoteSummary> = {}): QuoteSummary {
  return {
    id,
    dealId: DEAL_ID,
    dealTitle: 'Gói kế toán năm',
    partyId: PARTY_ID,
    partyName: 'Công ty ABC',
    number: null,
    revision: 1,
    revisesId: null,
    status: 'draft',
    expired: false,
    validUntil: '2026-12-31',
    subtotal: '3000000',
    vatAmount: '300000',
    total: '3300000',
    lineCount: 1,
    sentAt: null,
    sentVia: null,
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

function makeQuoteDetail(id: string, over: Partial<Quote> = {}): Quote {
  return {
    ...makeQuoteSummary(id),
    notes: null,
    terms: null,
    buyer: null,
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Gói kế toán năm',
        unit: 'gói',
        quantity: '1',
        unitPrice: '3000000',
        discountPercent: '0',
        vatRate: '10%',
        amount: '3000000',
        vatAmount: '300000',
        stockItemId: null,
        optional: false,
        selected: true,
      },
    ],
    links: [],
    ...over,
  };
}

function makeOrderSummary(id: string, over: Partial<SalesOrderSummary> = {}): SalesOrderSummary {
  return {
    id,
    number: 'DH-2026-0001',
    status: 'confirmed',
    orderDate: '2026-11-16',
    lineCount: 1,
    total: '3300000',
    quoteId: QUOTE_2_ID,
    quoteNumber: 'BG-2026-0002',
    acceptedVia: null,
    acceptedEnvelopeId: null,
    version: 1,
    ...over,
  } as SalesOrderSummary;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

describe('CRM UX Wave 2 Slice 1A: Quotes & Sales Orders modernization (#10656)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.modules = ['finance'];
    testState.org = { role: 'owner', members: [] };
    testState.quotesById = {};
    testState.quotesByDeal = [];
    testState.ordersByDeal = [];
    testState.orderLinesById = {};
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it('aggregates quote counts and accepted total accurately using Decimal arithmetic', () => {
    const empty = summarizeDealQuotes([]);
    expect(empty).toEqual({
      totalCount: 0,
      draftCount: 0,
      sentCount: 0,
      acceptedCount: 0,
      acceptedTotal: '0',
    });

    const summary = summarizeDealQuotes([
      makeQuoteSummary(QUOTE_1_ID, { status: 'draft', total: '9999999' }),
      makeQuoteSummary(QUOTE_2_ID, { status: 'sent', number: 'BG-2026-0002', total: '5000000' }),
      makeQuoteSummary('00000000-0000-4000-8000-000000000130', { status: 'accepted', number: 'BG-2026-0003', total: '1000000.10' }),
      makeQuoteSummary('00000000-0000-4000-8000-000000000140', { status: 'accepted', number: 'BG-2026-0004', total: '2000000.20' }),
      makeQuoteSummary('00000000-0000-4000-8000-000000000141', { status: 'accepted', number: 'BG-2026-0004B', total: 'NaN' }),
      makeQuoteSummary('00000000-0000-4000-8000-000000000150', { status: 'declined', number: 'BG-2026-0005', total: '4000000' }),
    ]);

    expect(summary).toEqual({
      totalCount: 6,
      draftCount: 1,
      sentCount: 1,
      acceptedCount: 3,
      acceptedTotal: '3000000.3',
    });
  });

  it('keeps EN/VI parity with zero jargon, zero em dashes, and zero coworker chat copy', () => {
    const pairs: Array<[string, string]> = [
      [viMessages.quotes.kpi.label, en.quotes.kpi.label],
      [viMessages.quotes.kpi.draft, en.quotes.kpi.draft],
      [viMessages.quotes.kpi.sent, en.quotes.kpi.sent],
      [viMessages.quotes.kpi.accepted, en.quotes.kpi.accepted],
      [viMessages.quotes.kpi.acceptedTotal, en.quotes.kpi.acceptedTotal],
      [viMessages.quotes.row.validAndLines, en.quotes.row.validAndLines],
      [viMessages.quotes.editor.linesSection, en.quotes.editor.linesSection],
      [viMessages.quotes.editor.linesCount, en.quotes.editor.linesCount],
      [viMessages.quotes.editor.summaryTitle, en.quotes.editor.summaryTitle],
      [viMessages.quotes.editor.detailsTitle, en.quotes.editor.detailsTitle],
      [viMessages.quotes.editor.notesSection, en.quotes.editor.notesSection],
      [viMessages.quotes.editor.loading, en.quotes.editor.loading],
      [viMessages.quotes.orders.dateAndLines, en.quotes.orders.dateAndLines],
      [viMessages.quotes.orders.tabsLabel, en.quotes.orders.tabsLabel],
      [viMessages.quotes.orders.invoiceTab, en.quotes.orders.invoiceTab],
      [viMessages.quotes.orders.invoicePanelTitle, en.quotes.orders.invoicePanelTitle],
    ];
    for (const [viText, enText] of pairs) {
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(viText).not.toMatch(/—|máy chủ|hàng đợi|Hỏi Dy/i);
      expect(enText).not.toMatch(/—|\bserver\b|\bqueued\b|Ask Dy/i);
    }
  });

  it('renders KPI micro-strip, 2-column QuoteEditor above DealOrders when initialQuoteId is passed, and zero hex colors or Hỏi Dy', () => {
    const q1 = makeQuoteSummary(QUOTE_1_ID, { status: 'draft', total: '3300000' });
    const q2 = makeQuoteSummary(QUOTE_2_ID, { status: 'accepted', number: 'BG-2026-0002', total: '5500000' });
    const q1Detail = makeQuoteDetail(QUOTE_1_ID);

    testState.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], [q1, q2]);
    testState.queryClient.setQueryData(['crm', 'quotes', 'get', { quoteId: QUOTE_1_ID }], q1Detail);
    testState.queryClient.setQueryData(['crm', 'salesOrders', 'byDeal', { dealId: DEAL_ID }], [makeOrderSummary(ORDER_1_ID)]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <DealQuotes deal={sampleDeal} canEdit initialQuoteId={QUOTE_1_ID} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('role="group"');
    expect(html).toContain('data-testid="deal-quotes-kpi"');
    expect(html).toContain('data-testid="deal-quotes-kpi-accepted-total"');
    expect(html).toContain('data-testid="quote-row-total"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain('@container/quote-editor');
    expect(html).toContain('data-testid="quote-editor"');
    expect(html).toContain('data-testid="quote-editor-main"');
    expect(html).toContain('data-testid="quote-editor-sidebar"');
    expect(html).not.toContain('<aside');
    expect(html).toContain('data-testid="quote-totals"');
    expect(html).toContain('data-testid="quote-send"');
    expect(html).toContain('data-testid="quote-suggest"');
    expect(html).toContain('data-testid="quote-suggest-ask"');

    // QuoteEditor mounts directly beneath the quotes list and ABOVE DealOrders.
    const editorIdx = html.indexOf('data-testid="quote-editor"');
    const ordersIdx = html.indexOf('data-testid="deal-orders"');
    expect(editorIdx).toBeGreaterThan(-1);
    expect(ordersIdx).toBeGreaterThan(editorIdx);

    // No raw hex colors or coworker chat triggers.
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(html).not.toContain('Hỏi Dy');
  });

  it('ignores non-UUID initialQuoteId and keeps strictly one Tạo báo giá button in Empty state', () => {
    testState.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], []);
    testState.queryClient.setQueryData(['crm', 'salesOrders', 'byDeal', { dealId: DEAL_ID }], []);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <DealQuotes deal={sampleDeal} canEdit initialQuoteId="not-a-uuid" />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).not.toContain('data-testid="quote-editor"');
    expect(html).not.toContain('data-testid="deal-quotes-kpi"');
    expect(html).toContain(viMessages.quotes.empty);
    expect(html.split('>Tạo báo giá<').length - 1).toBe(1);
  });

  it('keeps draft QuoteEditor strictly read-only for viewers and blocks cross-deal ?quote deep links', () => {
    const q1 = makeQuoteSummary(QUOTE_1_ID, { status: 'draft' });
    const q1Detail = makeQuoteDetail(QUOTE_1_ID, { status: 'draft' });
    const otherDealQuoteId = '00000000-0000-4000-8000-000000000999';
    const otherDealQuote = makeQuoteDetail(otherDealQuoteId, { dealId: '00000000-0000-4000-8000-000000009999' });

    testState.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], [q1]);
    testState.queryClient.setQueryData(['crm', 'quotes', 'get', { quoteId: QUOTE_1_ID }], q1Detail);
    testState.queryClient.setQueryData(['crm', 'quotes', 'get', { quoteId: otherDealQuoteId }], otherDealQuote);
    testState.queryClient.setQueryData(['crm', 'salesOrders', 'byDeal', { dealId: DEAL_ID }], []);

    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <DealQuotes deal={sampleDeal} canEdit={false} initialQuoteId={QUOTE_1_ID} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(viewerHtml).toContain('data-testid="quote-editor"');
    expect(viewerHtml).not.toContain('data-testid="quote-suggest-ask"');
    expect(viewerHtml).not.toContain('data-testid="quote-send"');
    expect(viewerHtml).not.toContain(`>${viMessages.quotes.editor.save}<`);

    const crossDealHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <DealQuotes deal={sampleDeal} canEdit initialQuoteId={otherDealQuoteId} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(crossDealHtml).not.toContain('data-testid="quote-editor"');
  });

  it('updates opened QuoteEditor when initialQuoteId prop changes and closes cleanly', async () => {
    const q1 = makeQuoteSummary(QUOTE_1_ID, { status: 'draft', number: null });
    const q2 = makeQuoteSummary(QUOTE_2_ID, { status: 'sent', number: 'BG-2026-0002' });
    testState.quotesByDeal = [q1, q2];
    testState.quotesById = {
      [QUOTE_1_ID]: makeQuoteDetail(QUOTE_1_ID, { status: 'draft', number: null }),
      [QUOTE_2_ID]: makeQuoteDetail(QUOTE_2_ID, { status: 'sent', number: 'BG-2026-0002', version: 2 }),
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderWith = (initialQuoteId: string | null) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <DealQuotes deal={sampleDeal} canEdit initialQuoteId={initialQuoteId} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

    await renderWith(QUOTE_1_ID);
    await waitUntil(() => container.querySelector('[data-testid="quote-editor"]') !== null, 'first deep-linked quote opened');
    expect(container.querySelector('[data-testid="quote-editor"]')?.textContent).toContain(viMessages.quotes.editor.title);

    // Switching initialQuoteId opens the new quote cleanly.
    await renderWith(QUOTE_2_ID);
    await waitUntil(
      () => container.querySelector('[data-testid="quote-editor"]')?.textContent.includes('BG-2026-0002') ?? false,
      'second deep-linked quote opened',
    );

    // Clicking Close button unmounts QuoteEditor.
    const closeBtn = container
      .querySelector('[data-testid="quote-editor-sidebar"]')
      ?.querySelectorAll('button')
      .find((b) => b.textContent.trim() === viMessages.quotes.editor.close);
    expect(closeBtn).toBeDefined();
    await act(async () => {
      clickNode(closeBtn!);
    });
    expect(container.querySelector('[data-testid="quote-editor"]')).toBeNull();
  });

  it('enforces mutually exclusive single-active-panel switching in OrderRow with >= 44px mobile targets', async () => {
    testState.modules = ['finance'];
    testState.ordersByDeal = [makeOrderSummary(ORDER_1_ID)];
    testState.orderLinesById = { [ORDER_1_ID]: [] };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <DealOrders dealId={DEAL_ID} canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => container.querySelector('[data-testid="order-row"]') !== null, 'order row mounted');

    // Defaults to invoice panel open when Finance is active; all other panels are closed.
    expect(container.querySelector('[data-testid="order-invoice-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="order-delivery"]')).toBeNull();
    expect(container.querySelector('[data-testid="order-shipping-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="order-zns-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="order-cancel"]')).toBeNull();

    // Every tab trigger carries mobile >= 44px touch target class.
    for (const id of ['order-invoice-tab', 'order-delivery-open', 'order-shipping-open', 'order-zns-open']) {
      const btn = container.querySelector(`[data-testid="${id}"]`);
      expect(btn).not.toBeNull();
      expect(btn!.getAttribute('class') ?? '').toContain('max-md:min-h-11');
    }

    // Switching to Delivery closes Invoice.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-open"]')!);
    });
    expect(container.querySelector('[data-testid="order-delivery"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="order-invoice-panel"]')).toBeNull();

    // Switching to Shipping closes Delivery.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-shipping-open"]')!);
    });
    expect(container.querySelector('[data-testid="order-shipping-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="order-delivery"]')).toBeNull();

    // Switching to ZNS closes Shipping.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-zns-open"]')!);
    });
    expect(container.querySelector('[data-testid="order-zns-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="order-shipping-panel"]')).toBeNull();

    // Switching to Cancel closes ZNS.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-cancel-open"]')!);
    });
    expect(container.querySelector('[data-testid="order-cancel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="order-zns-panel"]')).toBeNull();

    // Clicking active Cancel tab again collapses it so zero panels remain open.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-cancel-open"]')!);
    });
    expect(container.querySelector('[data-testid="order-cancel"]')).toBeNull();
    expect(container.querySelector('[data-testid="order-invoice-panel"]')).toBeNull();
  });

  it('omits invoice tab and panel when Finance module is off while keeping operational tabs mutually exclusive', async () => {
    testState.modules = [];
    testState.ordersByDeal = [makeOrderSummary(ORDER_1_ID)];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <DealOrders dealId={DEAL_ID} canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => container.querySelector('[data-testid="order-row"]') !== null, 'order row without finance mounted');

    expect(container.querySelector('[data-testid="order-invoice-tab"]')).toBeNull();
    expect(container.querySelector('[data-testid="order-invoice-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="order-delivery"]')).toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-open"]')!);
    });
    expect(container.querySelector('[data-testid="order-delivery"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-shipping-open"]')!);
    });
    expect(container.querySelector('[data-testid="order-shipping-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="order-delivery"]')).toBeNull();
  });

  it('groups mixed accepted currencies without summing them and renders USD totals for global orgs (#11194)', () => {
    const grouped = summarizeDealQuotesByCurrency(
      [
        makeQuoteSummary(QUOTE_1_ID, { status: 'accepted', total: '1000.25', currency: 'USD' }),
        makeQuoteSummary(QUOTE_2_ID, { status: 'accepted', total: '500.00', currency: 'EUR' }),
        makeQuoteSummary('00000000-0000-4000-8000-000000000130', { status: 'accepted', total: '250.75', currency: 'USD' }),
      ],
      'USD',
    );
    expect(grouped).toEqual({
      totalCount: 3,
      draftCount: 0,
      sentCount: 0,
      acceptedCount: 3,
      acceptedByCurrency: [
        { currency: 'USD', count: 2, total: '1251' },
        { currency: 'EUR', count: 1, total: '500' },
      ],
    });

    setActiveLocale('en');
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', members: [], baseCurrency: 'USD', localizationPack: 'global' });
    testState.queryClient.setQueryData(['crm', 'quotes', 'byDeal', { dealId: DEAL_ID }], [
      makeQuoteSummary(QUOTE_1_ID, { status: 'accepted', number: 'BG-2026-0001', total: '1000.25', currency: 'USD' }),
      makeQuoteSummary(QUOTE_2_ID, { status: 'accepted', number: 'BG-2026-0002', total: '500.00', currency: 'EUR' }),
    ]);
    testState.queryClient.setQueryData(['crm', 'salesOrders', 'byDeal', { dealId: DEAL_ID }], [
      makeOrderSummary(ORDER_1_ID, { total: '1000.25', currency: 'USD' }),
    ]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <DealQuotes deal={{ ...sampleDeal, currency: 'USD' }} canEdit />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('$1,000.25 · €500.00');
    expect(html).not.toContain('1,500.25');
    expect(html).not.toContain('₫');
  });

  it('preserves explicit VND deal currency on USD global orgs and resets QuoteSuggestions on QuoteEditor currency switch (#11549)', async () => {
    setActiveLocale('en');
    testState.saveCalls = [];
    testState.suggestCalls = [];
    testState.suggestResponses = [
      {
        ai: 'used',
        lines: [{ description: 'USD Seat', unit: 'seat', quantity: '2', unitPrice: '49.99', priceFrom: 'message', vatRate: '0%' }],
      },
    ];
    testState.org = { role: 'owner', members: [], baseCurrency: 'USD', localizationPack: 'global' };
    testState.queryClient.setQueryData(['org', 'get'], testState.org);
    testState.quotesByDeal = [];
    testState.ordersByDeal = [];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // 1. Explicit VND deal on a USD Global org must pass currency: 'VND' when creating a draft quote.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <DealQuotes deal={{ ...sampleDeal, currency: 'VND' }} canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelector('[data-testid="deal-quotes"]') !== null, 'deal quotes mounted');
    const buttons = container.querySelectorAll('button');
    const createBtn = buttons.find((b) => (b.textContent ?? '').includes(en.quotes.create));
    expect(createBtn).toBeDefined();
    await act(async () => {
      clickNode(createBtn!);
      await Promise.resolve();
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'crm.quotes.save called');
    expect(testState.saveCalls[0]).toEqual({ dealId: DEAL_ID, currency: 'VND', lines: [] });

    // 2. VND draft on a USD Global org must NOT show USD org presets even when defaults omits baseCurrency.
    const vndDraft = makeQuoteDetail(QUOTE_2_ID, { status: 'draft', currency: 'VND', lines: [] });
    const vndEditorHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <QuoteEditor
            quote={vndDraft}
            canEdit
            sent={null}
            onSent={() => undefined}
            onClose={() => undefined}
            fallbackCurrency="VND"
            orgBaseCurrency="USD"
            isGlobal
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(vndEditorHtml).not.toContain('quote-preset-select');

    // 3. Switching draft currency in QuoteEditor from USD to EUR remounts/resets QuoteSuggestions so USD prices vanish.
    const usdDraft = makeQuoteDetail(QUOTE_1_ID, { status: 'draft', currency: 'USD', lines: [] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <QuoteEditor quote={usdDraft} canEdit sent={null} onSent={() => undefined} onClose={() => undefined} fallbackCurrency="USD" isGlobal />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelector('[data-testid="quote-suggest-ask"]') !== null, 'quote editor mounted');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-suggest-ask"]')!);
    });
    await waitUntil(() => container.querySelector('[data-testid="quote-suggest-line"]') !== null, 'USD suggestion shown');
    expect(container.querySelector('[data-testid="quote-suggest-line"]')?.textContent).toContain('$49.99');

    const currencySelect = container.querySelector('[data-testid="quote-currency-select"]');
    expect(currencySelect).not.toBeNull();
    const selectValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    await act(async () => {
      selectValueSetter.call(currencySelect!, 'EUR');
      currencySelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="quote-suggest-line"]')).toBeNull();
    expect(container.querySelector('[data-testid="quote-suggest-state"]')).toBeNull();
  });

  it('clears an applied price-list price when the quote currency switches, so VND figures are never saved as USD (#12659)', async () => {
    setActiveLocale('en');
    testState.saveCalls = [];
    testState.suggestCalls = [];
    testState.suggestResponses = [
      {
        ai: 'used',
        lines: [{ description: 'Oolong tea', unit: 'box', quantity: '1', unitPrice: '100000', priceFrom: 'price_list', vatRate: '0%' }],
      },
    ];
    testState.org = { role: 'owner', members: [], baseCurrency: 'VND', localizationPack: 'vn' };
    testState.queryClient.setQueryData(['org', 'get'], testState.org);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const draft = makeQuoteDetail(QUOTE_1_ID, { status: 'draft', currency: 'VND', lines: [] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <QuoteEditor quote={draft} canEdit sent={null} onSent={() => undefined} onClose={() => undefined} fallbackCurrency="VND" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelector('[data-testid="quote-suggest-ask"]') !== null, 'quote editor mounted');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-suggest-ask"]')!);
    });
    await waitUntil(() => container.querySelector('[data-testid="quote-suggest-line"]') !== null, 'price-list suggestion shown');
    const applyBtn = container
      .querySelector('[data-testid="quote-suggest-line"]')!
      .querySelectorAll('button')
      .find((b) => (b.textContent ?? '').trim() === en.quotes.suggest.apply);
    expect(applyBtn).toBeDefined();
    await act(async () => {
      clickNode(applyBtn!);
    });
    const lineValues = () =>
      container
        .querySelector('[data-testid="quote-line"]')!
        .querySelectorAll('input')
        .map((input) => String(input.value ?? ''));
    await waitUntil(() => container.querySelector('[data-testid="quote-line"]') !== null, 'suggested line applied');
    expect(lineValues()).toContain('100000');

    const currencySelect = container.querySelector('[data-testid="quote-currency-select"]');
    const selectValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    await act(async () => {
      selectValueSetter.call(currencySelect!, 'USD');
      currencySelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(lineValues()).not.toContain('100000');
    expect(lineValues()).toContain('Oolong tea');

    // Saved and reopened, the line no longer says where its price came from: the switch still clears it.
    const saved = makeQuoteDetail(QUOTE_2_ID, { status: 'draft', currency: 'VND' });
    const savedPrice = saved.lines[0]!.unitPrice!;
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <QuoteEditor key="reopened" quote={saved} canEdit sent={null} onSent={() => undefined} onClose={() => undefined} fallbackCurrency="VND" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelector('[data-testid="quote-line"]') !== null, 'saved draft reopened');
    expect(lineValues()).toContain(savedPrice);
    const reopenedSelect = container.querySelector('[data-testid="quote-currency-select"]');
    await act(async () => {
      selectValueSetter.call(reopenedSelect!, 'USD');
      reopenedSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(lineValues()).not.toContain(savedPrice);
  });
});
