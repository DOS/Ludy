// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for InboxDirectOrderSection (Wave D1 Chat Commerce, #12121):
// - Works 100% with AI off: opens the direct order form, computes decimal.js totals live, submits
//   crm.salesOrders.createDirect with idempotencyKey, and shows the confirmed DH-YYYY-NNNN notice.
// - Optional Dy tainted order-draft suggestion runs only on user click (never auto-runs), renders
//   inside ProposalSurface, and pre-fills the editable form without auto-submitting an order.
// - Zero "Hỏi Dy" / "Ask Dy" conversational chat UI anywhere in the section; action buttons carry min-h-11.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatOrderSuggested, SalesOrder, SalesOrderSummary } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CONV_ID = '00000000-0000-4000-8000-000000000051';
const PARTY_ID = '00000000-0000-4000-8000-000000000052';
const ORDER_ID = '00000000-0000-4000-8000-000000000053';
const MSG_ID = '00000000-0000-4000-8000-000000000054';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  orders: [] as SalesOrderSummary[],
  baseCurrency: 'VND',
  localizationPack: 'vn' as 'vn' | 'global',
  defaultVat: '10%',
  createDirectCalls: [] as Array<Record<string, unknown>>,
  createDirectError: null as unknown,
  chatSuggestCalls: [] as Array<Record<string, unknown>>,
  handoffCalls: [] as Array<Record<string, unknown>>,
  suggestResponse: null as ChatOrderSuggested | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['crm', 'finance'] }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) => {
      const href = params?.slug && typeof to === 'string' ? to.replace('$slug', params.slug) : to;
      return h('a', { href, ...rest }, children as never);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'org.get') return { id: 'org-1', slug: 'acme', name: 'ACME', baseCurrency: testState.baseCurrency, localizationPack: testState.localizationPack };
              if (route === 'crm.quotes.setting') return { defaultVat: testState.defaultVat, validDays: 14, defaultTerms: null, phone: null, email: null, bankNote: null, logoFileId: null };
              if (route === 'crm.salesOrders.list') return { items: testState.orders, next: null };
              if (route === 'crm.salesOrders.handoff') {
                testState.handoffCalls.push((opts?.input ?? {}) as Record<string, unknown>);
                return { lines: [] };
              }
              return {};
            },
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
      apply: async (_t, _thisArg, args: unknown[]) => {
        const route = path.join('.');
        const input = (args[0] ?? {}) as Record<string, unknown>;
        if (route === 'crm.salesOrders.createDirect') {
          testState.createDirectCalls.push(input);
          if (testState.createDirectError !== null) {
            const err = testState.createDirectError;
            testState.createDirectError = null;
            throw err;
          }
          const created: SalesOrder = {
            id: ORDER_ID,
            number: 'DH-2026-0001',
            quoteId: null,
            quoteNumber: null,
            dealId: null,
            dealTitle: null,
            partyId: PARTY_ID,
            buyerName: String(input.buyerName ?? 'Chị Lan'),
            orderDate: '2026-12-23',
            status: 'confirmed',
            subtotal: '500000',
            vatAmount: '50000',
            total: '550000',
            lineCount: 1,
            version: 1,
            confirmedAt: '2026-12-23T02:00:00.000Z',
            cancelledAt: null,
            acceptedVia: 'chat',
            conversationId: CONV_ID,
            sourceChannel: 'zalo_oa',
            issuerEntityId: '00000000-0000-4000-8000-000000000001',
            currency: 'VND',
            buyer: { kind: 'consumer', name: String(input.buyerName ?? 'Chị Lan'), taxCode: null, address: null, email: null },
            cancelReason: null,
            lines: [],
            deliveries: [],
            deliveryTotals: [],
          };
          return created;
        }
        if (route === 'crm.salesOrders.chatSuggest') {
          testState.chatSuggestCalls.push(input);
          return (
            testState.suggestResponse ?? {
              ai: 'off',
              tainted: true,
              buyerName: null,
              buyerPhone: null,
              buyerAddress: null,
              citedMessageId: null,
              lines: [],
            }
          );
        }
        return {};
      },
    });

  return {
    orpc: makeApi([]),
    client: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => describeError(e, translator(), activeLocale()),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { InboxDirectOrderSection } = await import('../src/components/inbox-direct-order.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

describe('InboxDirectOrderSection (#12121)', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    testState.orders = [];
    testState.baseCurrency = 'VND';
    testState.localizationPack = 'vn';
    testState.defaultVat = '10%';
    testState.createDirectCalls = [];
    testState.createDirectError = null;
    testState.chatSuggestCalls = [];
    testState.handoffCalls = [];
    testState.suggestResponse = null;
    testState.queryClient.clear();
    setActiveLocale('vi');
    dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  async function mount(node: ReactNode): Promise<void> {
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
  }

  it('creates a direct sales order from Inbox with AI off, live decimal totals, 44px touch targets, and zero chatbot UI', async () => {
    await mount(
      <InboxDirectOrderSection
        conversationId={CONV_ID}
        partyId={null}
        defaultBuyerName="Chị Lan"
        canWrite={true}
      />,
    );

    // Expand DisclosureCard if collapsed, then open the direct order form.
    const disclosureBtn = container.querySelector('button[aria-expanded]');
    if (disclosureBtn && disclosureBtn.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        clickNode(disclosureBtn);
        await flushAsync();
      });
    }

    const openBtn = findByTestId(container, 'inbox-order-open-form');
    expect(openBtn).not.toBeNull();
    expect(openBtn!.getAttribute('class') ?? '').toContain('min-h-11');

    await act(async () => {
      clickNode(openBtn!);
      await flushAsync();
    });

    // Never auto-runs Dy AI suggestion when opening the form.
    expect(testState.chatSuggestCalls).toHaveLength(0);
    // Zero "Hỏi Dy" / "Ask Dy" conversational buttons anywhere in the section.
    expect(container.textContent).not.toMatch(/Hỏi Dy|Ask Dy/i);

    const descInput = findByTestId(container, 'inbox-order-line-desc-0')!;
    const qtyInput = findByTestId(container, 'inbox-order-line-qty-0')!;
    const priceInput = findByTestId(container, 'inbox-order-line-price-0')!;
    await act(async () => {
      setFakeInputValue(descInput, 'Áo thun trắng size M');
      setFakeInputValue(qtyInput, '2');
      setFakeInputValue(priceInput, '250.000');
      await flushAsync();
    });

    const vatText = findByTestId(container, 'inbox-order-vat-value')?.textContent ?? '';
    expect(vatText).toContain('50.000');
    const totalText = findByTestId(container, 'inbox-order-total-value')?.textContent ?? '';
    expect(totalText).toContain('550.000');

    const form = findByTestId(container, 'inbox-direct-order-form')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(testState.createDirectCalls).toHaveLength(1);
    expect(testState.createDirectCalls[0]).toMatchObject({
      conversationId: CONV_ID,
      buyerName: 'Chị Lan',
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Áo thun trắng size M',
          quantity: '2',
          unitPrice: '250000',
          vatRate: '10%',
        },
      ],
    });
    expect(typeof testState.createDirectCalls[0]?.idempotencyKey).toBe('string');
    expect(findByTestId(container, 'inbox-order-created-status')?.textContent).toContain('DH-2026-0001');
  });

  it('requests Dy tainted order draft only on click and pre-fills the editable form without auto-submitting', async () => {
    testState.suggestResponse = {
      ai: 'used',
      tainted: true,
      buyerName: 'Nguyễn Thị Lan',
      buyerPhone: '0912345678',
      buyerAddress: '12 Lê Lợi, Q1',
      citedMessageId: MSG_ID,
      lines: [
        {
          description: 'Bánh Trung thu',
          unit: 'hộp',
          quantity: '3',
          unitPrice: '200000',
          priceFrom: 'message',
          vatRate: '8%',
          stockWarning: 'low_stock',
        },
      ],
    };

    await mount(
      <InboxDirectOrderSection
        conversationId={CONV_ID}
        partyId={null}
        defaultBuyerName="Chị Lan"
        canWrite={true}
      />,
    );

    const disclosureBtn = container.querySelector('button[aria-expanded]');
    if (disclosureBtn && disclosureBtn.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        clickNode(disclosureBtn);
        await flushAsync();
      });
    }

    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-open-form')!);
      await flushAsync();
    });
    expect(testState.chatSuggestCalls).toHaveLength(0);

    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-suggest-button')!);
      await flushAsync();
    });

    expect(testState.chatSuggestCalls).toEqual([{ conversationId: CONV_ID, currency: 'VND' }]);
    const card = findByTestId(container, 'inbox-order-suggest-card');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('Bánh Trung thu');
    expect(card!.textContent).toContain('Nguyễn Thị Lan');
    expect(testState.createDirectCalls).toHaveLength(0);

    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-suggest-apply')!);
      await flushAsync();
    });

    // Pre-filled the form inputs, still never auto-submitted.
    expect(testState.createDirectCalls).toHaveLength(0);
    expect(findByTestId(container, 'inbox-order-buyer-name')?.value).toBe('Nguyễn Thị Lan');
    expect(findByTestId(container, 'inbox-order-buyer-phone')?.value).toBe('0912345678');
    expect(findByTestId(container, 'inbox-order-buyer-address')?.value).toBe('12 Lê Lợi, Q1');
    expect(findByTestId(container, 'inbox-order-line-desc-0')?.value).toBe('Bánh Trung thu');
    expect(findByTestId(container, 'inbox-order-line-qty-0')?.value).toBe('3');
    expect(findByTestId(container, 'inbox-order-line-price-0')?.value).toBe('200000');
  });

  it('hides buyerPhone when contact is already linked and avoids eager handoff queries for listed orders', async () => {
    testState.orders = [
      {
        id: ORDER_ID,
        number: 'DH-2026-0009',
        quoteId: null,
        quoteNumber: null,
        dealId: null,
        dealTitle: null,
        partyId: PARTY_ID,
        buyerName: 'Chị Lan',
        orderDate: '2026-12-23',
        status: 'confirmed',
        currency: 'VND',
        subtotal: '300000',
        vatAmount: '30000',
        total: '330000',
        lineCount: 1,
        version: 1,
        confirmedAt: '2026-12-23T02:00:00.000Z',
        cancelledAt: null,
        acceptedVia: 'chat',
        conversationId: CONV_ID,
        sourceChannel: 'zalo_oa',
      },
    ];

    await mount(
      <InboxDirectOrderSection
        conversationId={CONV_ID}
        partyId={PARTY_ID}
        defaultBuyerName="Chị Lan"
        canWrite={true}
      />,
    );

    const disclosureBtn = container.querySelector('button[aria-expanded]');
    if (disclosureBtn && disclosureBtn.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        clickNode(disclosureBtn);
        await flushAsync();
      });
    }

    expect(findByTestId(container, 'inbox-order-row')?.textContent).toContain('DH-2026-0009');
    expect(testState.handoffCalls).toHaveLength(0);

    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-open-form')!);
      await flushAsync();
    });
    expect(findByTestId(container, 'inbox-order-buyer-phone')).toBeNull();
  });

  it('preserves 3-decimal unit prices (0.125 and 1.125) in USD without 1000x inflation for manual entry and Dy suggestions, and rejects ambiguous grouped quantity 1.000', async () => {
    testState.baseCurrency = 'USD';
    testState.localizationPack = 'global';
    testState.defaultVat = '0%';
    testState.suggestResponse = {
      ai: 'used',
      tainted: true,
      buyerName: 'Alex',
      buyerPhone: null,
      buyerAddress: null,
      citedMessageId: MSG_ID,
      lines: [
        {
          description: 'API Token Pack',
          unit: 'pack',
          quantity: '2',
          unitPrice: '0.125',
          priceFrom: 'preset',
          vatRate: '0%',
        },
        {
          description: 'Sticker Sheet',
          unit: 'sheet',
          quantity: '4',
          unitPrice: '1.125',
          priceFrom: 'message',
          vatRate: '0%',
        },
      ],
    };

    await mount(
      <InboxDirectOrderSection
        conversationId={CONV_ID}
        partyId={null}
        defaultBuyerName="Alex"
        canWrite={true}
      />,
    );

    const disclosureBtn = container.querySelector('button[aria-expanded]');
    if (disclosureBtn && disclosureBtn.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        clickNode(disclosureBtn);
        await flushAsync();
      });
    }
    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-open-form')!);
      await flushAsync();
    });

    // Apply Dy suggestion containing canonical 0.125 and 1.125 USD unit prices: total must be 2*0.125 + 4*1.125 = 4.75 USD (NOT 4,750).
    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-suggest-button')!);
      await flushAsync();
    });
    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-suggest-apply')!);
      await flushAsync();
    });

    const totalBeforeSubmit = findByTestId(container, 'inbox-order-total-value')?.textContent ?? '';
    expect(totalBeforeSubmit).toMatch(/4[.,]75/);
    expect(totalBeforeSubmit).not.toMatch(/4[.,]750/);

    // Ambiguous grouped quantity "1.000" is rejected instead of silently turning into 1.
    const qtyInput = findByTestId(container, 'inbox-order-line-qty-0')!;
    await act(async () => {
      setFakeInputValue(qtyInput, '1.000');
      await flushAsync();
    });
    const form = findByTestId(container, 'inbox-direct-order-form')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(testState.createDirectCalls).toHaveLength(0);

    // Fix quantity back to "2" and manually re-enter "1.125" on line 1 -> submits exact decimal strings "0.125" and "1.125".
    const priceInput1 = findByTestId(container, 'inbox-order-line-price-1')!;
    await act(async () => {
      setFakeInputValue(qtyInput, '2');
      setFakeInputValue(priceInput1, '1.125');
      await flushAsync();
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(testState.createDirectCalls).toHaveLength(1);
    expect(testState.createDirectCalls[0]?.lines).toEqual([
      expect.objectContaining({ description: 'API Token Pack', quantity: '2', unitPrice: '0.125', vatRate: '0%' }),
      expect.objectContaining({ description: 'Sticker Sheet', quantity: '4', unitPrice: '1.125', vatRate: '0%' }),
    ]);
  });

  it('keeps a system-filled VND decimal unit price as a decimal instead of reading the dot as thousands (#12309)', async () => {
    testState.suggestResponse = {
      ai: 'used',
      tainted: true,
      buyerName: 'Chị Lan',
      buyerPhone: null,
      buyerAddress: null,
      citedMessageId: MSG_ID,
      lines: [{ description: 'Dây thun', unit: 'm', quantity: '1000', unitPrice: '1.125', priceFrom: 'catalog', vatRate: '0%' }],
    };
    await mount(<InboxDirectOrderSection conversationId={CONV_ID} partyId={null} defaultBuyerName="Chị Lan" canWrite={true} />);
    const disclosureBtn = container.querySelector('button[aria-expanded]');
    if (disclosureBtn && disclosureBtn.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        clickNode(disclosureBtn);
        await flushAsync();
      });
    }
    for (const id of ['inbox-order-open-form', 'inbox-order-suggest-button', 'inbox-order-suggest-apply']) {
      await act(async () => {
        clickNode(findByTestId(container, id)!);
        await flushAsync();
      });
    }
    // Editing and then undoing the edit must not change what the same text means.
    const price = findByTestId(container, 'inbox-order-line-price-0')!;
    for (const value of ['1.1259', '1.125']) {
      await act(async () => {
        setFakeInputValue(price, value);
        await flushAsync();
      });
    }
    await act(async () => {
      findByTestId(container, 'inbox-direct-order-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(testState.createDirectCalls[0]?.lines).toEqual([expect.objectContaining({ quantity: '1000', unitPrice: '1.125' })]);
  });

  it('recomputes stock warning dynamically when line quantity changes against stockOnHand', async () => {
    testState.suggestResponse = {
      ai: 'used',
      tainted: true,
      buyerName: 'Chị Lan',
      buyerPhone: null,
      buyerAddress: null,
      citedMessageId: MSG_ID,
      lines: [
        {
          description: 'Cà phê 500g',
          unit: 'gói',
          quantity: '2',
          unitPrice: '150000',
          priceFrom: 'catalog',
          vatRate: '10%',
          stockItemId: '00000000-0000-4000-8000-000000000099',
          stockSku: 'CF-500',
          stockOnHand: '5',
          stockWarning: null,
        },
      ],
    };

    await mount(
      <InboxDirectOrderSection
        conversationId={CONV_ID}
        partyId={PARTY_ID}
        defaultBuyerName="Chị Lan"
        canWrite={true}
      />,
    );

    const disclosureBtn = container.querySelector('button[aria-expanded]');
    if (disclosureBtn && disclosureBtn.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        clickNode(disclosureBtn);
        await flushAsync();
      });
    }
    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-open-form')!);
      await flushAsync();
    });
    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-suggest-button')!);
      await flushAsync();
    });
    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-suggest-apply')!);
      await flushAsync();
    });

    // Qty 2 <= onHand 5: no warning badge.
    expect(findByTestId(container, 'inbox-order-line-stock-warning-0')).toBeNull();

    // Raise qty to 8 > onHand 5: low_stock warning appears dynamically.
    const qtyInput = findByTestId(container, 'inbox-order-line-qty-0')!;
    await act(async () => {
      setFakeInputValue(qtyInput, '8');
      await flushAsync();
    });
    expect(findByTestId(container, 'inbox-order-line-stock-warning-0')).not.toBeNull();

    // Lower qty back to 3 <= onHand 5: warning clears immediately.
    await act(async () => {
      setFakeInputValue(qtyInput, '3');
      await flushAsync();
    });
    expect(findByTestId(container, 'inbox-order-line-stock-warning-0')).toBeNull();
  });

  it('reuses the exact idempotencyKey and original body on retry after a lost response even when partyId refreshes', async () => {
    testState.createDirectError = new Error('Network connection lost');

    await mount(
      <InboxDirectOrderSection
        conversationId={CONV_ID}
        partyId={null}
        defaultBuyerName="Chị Lan"
        canWrite={true}
      />,
    );

    const disclosureBtn = container.querySelector('button[aria-expanded]');
    if (disclosureBtn && disclosureBtn.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        clickNode(disclosureBtn);
        await flushAsync();
      });
    }
    await act(async () => {
      clickNode(findByTestId(container, 'inbox-order-open-form')!);
      await flushAsync();
    });

    await act(async () => {
      setFakeInputValue(findByTestId(container, 'inbox-order-buyer-phone')!, '0912345678');
      setFakeInputValue(findByTestId(container, 'inbox-order-line-desc-0')!, 'Áo thun');
      setFakeInputValue(findByTestId(container, 'inbox-order-line-price-0')!, '250000');
      await flushAsync();
    });

    const form = findByTestId(container, 'inbox-direct-order-form')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(testState.createDirectCalls).toHaveLength(1);
    const firstCall = testState.createDirectCalls[0]!;
    expect(firstCall.partyId).toBeUndefined();
    expect(firstCall.buyerPhone).toBe('0912345678');

    // Simulate ContactPanel refetching after server auto-linked the thread while the first response was lost.
    await mount(
      <InboxDirectOrderSection
        conversationId={CONV_ID}
        partyId={PARTY_ID}
        defaultBuyerName="Chị Lan"
        canWrite={true}
      />,
    );

    await act(async () => {
      findByTestId(container, 'inbox-direct-order-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(testState.createDirectCalls).toHaveLength(2);
    expect(testState.createDirectCalls[1]).toEqual(firstCall);
  });
});
