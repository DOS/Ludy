// SPDX-License-Identifier: AGPL-3.0-only
// Mounted browser-like DOM tests for sales order delivery confirmation, partial delivery & re-delivery (#2848, #11937):
// - First click opens the accessible alertdialog confirmation with quantity pre-filled to full remaining quantity without firing crm.salesOrders.deliver or stock.moveFromOrderLine
// - Focus moves into the confirmation dialog and restores cleanly to the trigger on Cancel or Escape (with Escape stopping propagation)
// - Bilingual Vietnamese and English confirmation text explains partial delivery and per-batch reversal without color-only cues
// - All delivery action buttons carry >= 44 px touch target classes (min-h-11)
// - Confirming submits crm.salesOrders.deliver (with validated decimal quantity, triggering stock.moveFromOrderLine when finance is active and full quantity is reached), surfaces errors inline, supports reversing a specific delivery batch by deliveryId and re-delivering afterward, and moves focus cleanly
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { money } from '@ludy/l10n-vn';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORDER_ID = '00000000-0000-4000-8000-000000000020';

type MockDelivery = { id: string; lineNo: number; quantity: string; deliveredOn: string; reversed: boolean };

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['finance'] as string[],
  deliveries: [] as MockDelivery[],
  nextSeq: 1,
  deliverCalls: [] as Array<{ orderId: string; lineNo: number; quantity?: string; idempotencyKey?: string }>,
  undeliverCalls: [] as Array<{ orderId: string; lineNo: number; deliveryId?: string }>,
  handoffCalls: [] as Array<{ orderId: string }>,
  stockCalls: [] as Array<Record<string, unknown>>,
  deliverError: null as unknown,
  stockError: null as unknown,
  stockStatus: 'moved' as 'moved' | 'already_moved' | 'returned' | 'already_returned' | 'service',
  stockGate: null as Promise<void> | null,
  everFullyDelivered: null as boolean | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) => {
      const href = to === '/$slug/stock' && params ? `/${params.slug}/stock` : to;
      return h('a', { href, ...rest }, children as never);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  const { deliveryTotalsOf } = await import('./order-delivery-totals.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const orderData = () => ({
    id: ORDER_ID,
    number: 'DH-2026-0001',
    status: 'confirmed',
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Gói kế toán năm',
        unit: 'gói',
        quantity: '2',
        unitPrice: '1500000',
        discountPercent: '0',
        vatRate: '10%',
        amount: '3000000',
        vatAmount: '300000',
        stockItemId: null,
      },
    ],
    deliveries: testState.deliveries.map((d) => ({ ...d })),
    deliveryTotals: deliveryTotalsOf([{ lineNo: 1, kind: 'item', quantity: '2' }], testState.deliveries).map((t) =>
      testState.everFullyDelivered === null ? t : { ...t, everFullyDelivered: testState.everFullyDelivered },
    ),
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              if (path.join('.') === 'crm.salesOrders.get') return orderData();
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>) => {
                if (route === 'crm.salesOrders.deliver') {
                  const payload = input as { orderId: string; lineNo: number; quantity?: string; idempotencyKey?: string };
                  testState.deliverCalls.push(payload);
                  if (testState.deliverError) throw testState.deliverError;
                  const activeBefore = testState.deliveries
                    .filter((d) => d.lineNo === payload.lineNo && !d.reversed)
                    .reduce((acc, d) => acc.plus(money(d.quantity)), money('0'));
                  const lineQty = money('2');
                  const qty = payload.quantity !== undefined ? money(payload.quantity) : lineQty.minus(activeBefore);
                  const id = `00000000-0000-4000-8000-${String(testState.nextSeq++).padStart(12, '0')}`;
                  const delivery: MockDelivery = { id, lineNo: payload.lineNo, quantity: qty.toFixed(), deliveredOn: '2026-11-29', reversed: false };
                  testState.deliveries = [...testState.deliveries, delivery];
                  const deliveredQuantity = activeBefore.plus(qty).toFixed();
                  const rem = lineQty.minus(activeBefore.plus(qty));
                  const remainingQuantity = (rem.lessThan(0) ? money('0') : rem).toFixed();
                  return { orderId: payload.orderId, lineNo: payload.lineNo, delivery, deliveredQuantity, remainingQuantity };
                }
                if (route === 'crm.salesOrders.undeliver') {
                  const payload = input as { orderId: string; lineNo: number; deliveryId?: string };
                  testState.undeliverCalls.push(payload);
                  const target =
                    payload.deliveryId !== undefined
                      ? testState.deliveries.find((d) => d.id === payload.deliveryId)
                      : testState.deliveries.find((d) => d.lineNo === payload.lineNo && !d.reversed);
                  if (!target) throw new Error('delivery not found');
                  target.reversed = true;
                  const activeAfter = testState.deliveries
                    .filter((d) => d.lineNo === payload.lineNo && !d.reversed)
                    .reduce((acc, d) => acc.plus(money(d.quantity)), money('0'));
                  const rem = money('2').minus(activeAfter);
                  return {
                    orderId: payload.orderId,
                    lineNo: payload.lineNo,
                    delivery: { ...target },
                    deliveredQuantity: activeAfter.toFixed(),
                    remainingQuantity: (rem.lessThan(0) ? money('0') : rem).toFixed(),
                    everFullyDelivered: testState.everFullyDelivered ?? deliveryTotalsOf([{ lineNo: 1, kind: 'item', quantity: '2' }], testState.deliveries)[0]!.everFullyDelivered,
                  };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
      apply: async (_t, _thisArg, args: unknown[]) => {
        const route = path.join('.');
        const input = (args[0] ?? {}) as Record<string, unknown>;
        if (route === 'crm.salesOrders.handoff') {
          testState.handoffCalls.push(input as { orderId: string });
          return {
            orderId: ORDER_ID,
            orderNumber: 'DH-2026-0001',
            orderDate: '2026-11-08',
            legalEntityId: '00000000-0000-4000-8000-000000000001',
            currency: 'VND',
            buyer: { kind: 'business', name: 'Công ty Mua Thử', taxCode: '0100109100', address: '1 Phố Thử', email: null },
            lines: [
              {
                lineNo: 1,
                kind: 'item',
                stockItemId: null,
                description: 'Gói kế toán năm',
                unit: 'gói',
                quantity: '2',
                unitPrice: '1500000',
                discountPercent: '0',
                discountAmount: '0',
                amount: '3000000',
                vatRate: '10%',
                vatAmount: '300000',
              },
            ],
            subtotal: '3000000',
            vatAmount: '300000',
            total: '3300000',
          };
        }
        if (route === 'stock.moveFromOrderLine') {
          testState.stockCalls.push(input);
          if (testState.stockGate) await testState.stockGate;
          if (testState.stockError) throw testState.stockError;
          return { status: testState.stockStatus, moveId: '00000000-0000-4000-8000-000000000099' };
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

// Install scoped DOM before importing react-dom/client so React 19 registers event listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { DeliveryPanel } = await import('../src/components/deal-orders.tsx');

const activeElement = () => (globalThis.document as unknown as { activeElement: unknown }).activeElement;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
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

describe('DeliveryPanel confirmation step and focus management (#2848)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.modules = ['finance'];
    testState.deliveries = [];
    testState.nextSeq = 1;
    testState.deliverCalls = [];
    testState.undeliverCalls = [];
    testState.handoffCalls = [];
    testState.stockCalls = [];
    testState.deliverError = null;
    testState.stockError = null;
    testState.stockStatus = 'moved';
    testState.stockGate = null;
    testState.everFullyDelivered = null;
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountPanel(locale: 'vi' | 'en' = 'vi', onParentKeyDown?: (e: unknown) => void, includeExternalSibling = false): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const wrapper = new FakeDomNode(1, 'div');
    if (onParentKeyDown) wrapper.addEventListener('keydown', onParentKeyDown);
    const container = new FakeDomNode(1, 'div');
    wrapper.appendChild(container);
    body.appendChild(wrapper);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <DeliveryPanel orderId={ORDER_ID} canEdit />
          {includeExternalSibling && (
            <button type="button" data-testid="external-focus-target">
              Outside
            </button>
          )}
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await flushAsync();
    });
    return container;
  }

  it('requires explicit confirmation before delivering, manages focus across Cancel and Escape, and exposes 44 px buttons in Vietnamese', async () => {
    const parentEscapes: unknown[] = [];
    const container = await mountPanel('vi', (e) => {
      if ((e as { key?: string }).key === 'Escape') parentEscapes.push(e);
    });

    await waitUntil(() => container.querySelector('[data-testid="order-delivery-mark"]') !== null, 'deliver trigger rendered');
    const trigger = container.querySelector('[data-testid="order-delivery-mark"]')!;
    expect(trigger.className).toContain('min-h-11');
    expect(trigger.className).toContain('min-w-11');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-label')).toBe(viMessages.quotes.orders.delivery.markOf.replace('{no}', '1').replace('{description}', 'Gói kế toán năm'));
    expect(container.querySelector('[data-testid="order-delivery-confirm"]')).toBeNull();

    // First click opens alertdialog confirmation without submitting delivery or stock moves; focus moves inside dialog.
    trigger.focus();
    await act(async () => {
      clickNode(trigger);
    });
    expect(testState.deliverCalls).toEqual([]);
    expect(testState.stockCalls).toEqual([]);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const dialog = container.querySelector('[data-testid="order-delivery-confirm"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.textContent).toContain(viMessages.quotes.orders.delivery.confirmBadge);
    expect(dialog.textContent).toContain(viMessages.quotes.orders.delivery.confirmBodyWithStock);
    expect(dialog.textContent).toContain(viMessages.quotes.orders.delivery.confirmPartialHint);

    const qtyInput = container.querySelector('[data-testid="order-delivery-quantity-input"]')!;
    expect(qtyInput).not.toBeNull();
    expect(qtyInput.value).toBe('2');

    const titleId = dialog.getAttribute('aria-labelledby');
    const descId = dialog.getAttribute('aria-describedby');
    expect(titleId).toBeTruthy();
    expect(descId).toBeTruthy();
    expect(container.querySelector(`[id="${titleId}"]`)?.textContent).toContain('Gói kế toán năm');
    expect(container.querySelector(`[id="${descId}"]`)?.textContent).toContain('hoàn giao từng lần');

    const submitBtn = container.querySelector('[data-testid="order-delivery-confirm-submit"]')!;
    const cancelBtn = container.querySelector('[data-testid="order-delivery-confirm-cancel"]')!;
    expect(submitBtn.className).toContain('min-h-11');
    expect(submitBtn.className).toContain('min-w-11');
    expect(cancelBtn.className).toContain('min-h-11');
    expect(cancelBtn.className).toContain('min-w-11');
    expect(activeElement()).toBe(cancelBtn);

    // Cancel closes the confirmation without submitting and restores focus to the trigger button.
    await act(async () => {
      clickNode(cancelBtn);
    });
    expect(testState.deliverCalls).toEqual([]);
    expect(container.querySelector('[data-testid="order-delivery-confirm"]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(activeElement()).toBe(trigger);

    // Reopen and press Escape: closes without bubbling Escape to parent sheet, and restores focus cleanly.
    await act(async () => {
      clickNode(trigger);
    });
    const reopenedDialog = container.querySelector('[data-testid="order-delivery-confirm"]')!;
    await act(async () => {
      reopenedDialog.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(parentEscapes).toEqual([]);
    expect(testState.deliverCalls).toEqual([]);
    expect(container.querySelector('[data-testid="order-delivery-confirm"]')).toBeNull();
    expect(activeElement()).toBe(trigger);

    // Pressing Escape when confirmation is closed still bubbles to the parent sheet.
    await act(async () => {
      trigger.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(parentEscapes).toHaveLength(1);
  });

  it('submits delivery and stock move on confirm, surfaces errors inside the dialog, and shows English copy without finance', async () => {
    testState.modules = [];
    const container = await mountPanel('en');
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-mark"]') !== null, 'english deliver button ready');

    const trigger = container.querySelector('[data-testid="order-delivery-mark"]')!;
    await act(async () => {
      clickNode(trigger);
    });
    const dialog = container.querySelector('[data-testid="order-delivery-confirm"]')!;
    expect(dialog.textContent).toContain(en.quotes.orders.delivery.confirmBadge);
    expect(dialog.textContent).toContain(en.quotes.orders.delivery.confirmBody);
    expect(dialog.textContent).toContain(en.quotes.orders.delivery.confirmPartialHint);

    // Server refusal keeps confirmation open and displays error inside the dialog.
    testState.deliverError = Object.assign(new Error('Over delivery'), { code: 'ORDER_LINE_OVER_DELIVERY', status: 422 });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    expect(testState.deliverCalls).toHaveLength(1);
    const dialogWithError = container.querySelector('[data-testid="order-delivery-confirm"]')!;
    expect(dialogWithError.textContent).toContain(en.kernelErrors.codes.ORDER_LINE_OVER_DELIVERY);

    // Retrying after clearing error succeeds without stock move when finance is off, and moves focus to undo button.
    testState.deliverError = null;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]') !== null, 'undo button rendered without finance');
    expect(testState.deliverCalls).toHaveLength(2);
    expect(testState.deliverCalls[0]?.idempotencyKey).toEqual(expect.any(String));
    expect(testState.deliverCalls[1]?.idempotencyKey).toBe(testState.deliverCalls[0]?.idempotencyKey);
    expect(testState.stockCalls).toEqual([]);
    const nonFinanceUndo = container.querySelector('[data-testid="order-delivery-undo"]')!;
    expect(activeElement()).toBe(nonFinanceUndo);

    // With finance active, confirming delivery triggers crm.salesOrders.deliver followed by stock.moveFromOrderLine.
    await domHarness.teardownScopedDom();
    testState.queryClient.clear();
    testState.modules = ['finance'];
    testState.deliveries = [];
    testState.deliverCalls = [];
    testState.handoffCalls = [];
    testState.stockCalls = [];
    testState.deliverError = null;

    const financeContainer = await mountPanel('en');
    await waitUntil(() => financeContainer.querySelector('[data-testid="order-delivery-mark"]') !== null, 'finance deliver button ready');
    await act(async () => {
      clickNode(financeContainer.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    await act(async () => {
      clickNode(financeContainer.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => financeContainer.querySelector('[data-testid="order-delivery-undo"]') !== null, 'undo button rendered after delivery');

    expect(testState.deliverCalls).toEqual([{ orderId: ORDER_ID, lineNo: 1, quantity: '2', idempotencyKey: expect.any(String) }]);
    expect(testState.handoffCalls).toEqual([{ orderId: ORDER_ID }]);
    expect(testState.stockCalls).toHaveLength(1);
    expect(testState.stockCalls[0]).toMatchObject({ lineNo: 1, date: '2026-11-29', action: 'deliver' });
    expect(financeContainer.querySelector('[data-testid="order-delivery-confirm"]')).toBeNull();
    const undoBtn = financeContainer.querySelector('[data-testid="order-delivery-undo"]')!;
    expect(undoBtn.className).toContain('min-h-11');
    expect(undoBtn.className).toContain('min-w-11');
    expect(activeElement()).toBe(undoBtn);
  });

  it('supports partial delivery, defers stock-out until full quantity, reverses a specific deliveryId, and allows re-delivery (#11937)', async () => {
    const container = await mountPanel('en');
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-mark"]') !== null, 'deliver trigger ready');

    // Open confirm dialog: default is full remaining quantity '2'.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    const qtyInput = container.querySelector('[data-testid="order-delivery-quantity-input"]')!;
    expect(qtyInput.value).toBe('2');

    // Client-side validation blocks over-delivery before hitting the server.
    await act(async () => {
      setFakeInputValue(qtyInput, '3');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    expect(testState.deliverCalls).toEqual([]);
    expect(container.querySelector('[data-testid="order-delivery-confirm"]')!.textContent).toContain('cannot exceed');

    // Partial delivery of '0.75': records batch without triggering Finance stock-out yet.
    await act(async () => {
      setFakeInputValue(qtyInput, '0.75');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-progress"]') !== null, 'partial progress shown');
    expect(testState.deliverCalls).toEqual([{ orderId: ORDER_ID, lineNo: 1, quantity: '0.75', idempotencyKey: expect.any(String) }]);
    expect(testState.stockCalls).toEqual([]);
    expect(container.querySelector('[data-testid="order-delivery-stock-partial"]')?.textContent).toContain(en.quotes.orders.delivery.stockWaitFull);
    expect(container.querySelector('[data-testid="order-delivery-progress"]')?.textContent).toContain('0.75/2');
    expect(container.querySelector('[data-testid="order-delivery-progress"]')?.textContent).toContain('1.25');
    expect(container.querySelector('[data-testid="order-delivery-mark"]')?.getAttribute('aria-label')).toBe(
      en.quotes.orders.delivery.markMoreOf.replace('{no}', '1').replace('{description}', 'Gói kế toán năm'),
    );

    // Reverse that exact batch by deliveryId: does NOT auto-return stock, does NOT show a bogus stock return button, and re-enables full '2' delivery.
    const batchId1 = testState.deliveries[0]!.id;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-undo"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]') === null, 'batch reversed');
    expect(testState.undeliverCalls).toEqual([{ orderId: ORDER_ID, lineNo: 1, deliveryId: batchId1 }]);
    expect(testState.stockCalls).toEqual([]);
    expect(container.querySelector('[data-testid="order-delivery-stock"]')).toBeNull();
    expect(container.querySelector('[data-testid="order-delivery-stock-retry"]')).toBeNull();
    expect(activeElement()).toBe(container.querySelector('[data-testid="order-delivery-mark"]'));

    // Multi-batch full delivery (1.25 + 0.75 = 2) triggers stock-out when reaching full quantity.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    expect(container.querySelector('[data-testid="order-delivery-quantity-input"]')!.value).toBe('2');
    await act(async () => {
      setFakeInputValue(container.querySelector('[data-testid="order-delivery-quantity-input"]')!, '1.25');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-progress"]')?.textContent?.includes('1.25/2') === true, '1.25 partial delivered');
    expect(testState.deliverCalls[1]).toEqual({ orderId: ORDER_ID, lineNo: 1, quantity: '1.25', idempotencyKey: expect.any(String) });
    expect(testState.deliverCalls[1]?.idempotencyKey).not.toBe(testState.deliverCalls[0]?.idempotencyKey);
    expect(testState.stockCalls).toEqual([]);

    // Deliver the remaining 0.75 -> completes line and triggers Finance stock-out.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    expect(container.querySelector('[data-testid="order-delivery-quantity-input"]')!.value).toBe('0.75');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-mark"]') === null, 'line fully delivered');
    expect(testState.stockCalls).toHaveLength(1);
    expect(testState.stockCalls[0]).toMatchObject({ lineNo: 1, action: 'deliver' });

    // Undoing the 0.75 batch while 1.25 remains active MUST NOT call whole-line stock return (avoiding over-returning 1.25 still with customer).
    // Instead it shows persistent reload-safe partial-undo Inventory guidance and focuses deliver-more cleanly.
    const undoButtons = container.querySelectorAll('[data-testid="order-delivery-undo"]');
    expect(undoButtons).toHaveLength(2);
    await act(async () => {
      clickNode(undoButtons[1]!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-mark"]') !== null, 'deliver more re-enabled after undo');
    expect(testState.stockCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="order-delivery-stock-partial-undo"]')?.textContent).toContain(en.quotes.orders.delivery.stockPartialUndoManual);
    expect(container.querySelector('[data-testid="order-delivery-stock-open"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="order-delivery-stock-partial"]')).toBeNull();
    expect(activeElement()).toBe(container.querySelector('[data-testid="order-delivery-mark"]'));

    // Re-delivering 0.75 after partial undo gets already_moved from Finance: remind user to verify manual Inventory adjustments.
    testState.stockStatus = 'already_moved';
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-stock-already-moved"]') !== null, 'already_moved check shown');
    expect(container.querySelector('[data-testid="order-delivery-stock-already-moved"]')?.textContent).toContain(en.quotes.orders.delivery.stockAlreadyMovedCheck);

    // Undoing ALL active batches of a multi-batch full delivery (0.75 then 1.25 -> 0 active) triggers automatic whole-line stock return on the final undo.
    testState.stockStatus = 'returned';
    const multiUndoButtons = container.querySelectorAll('[data-testid="order-delivery-undo"]');
    expect(multiUndoButtons).toHaveLength(2);
    await act(async () => {
      clickNode(multiUndoButtons[1]!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="order-delivery-undo"]').length === 1, 'first of two active batches undone');
    expect(testState.stockCalls).toHaveLength(2);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-undo"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="order-delivery-undo"]').length === 0, 'all active batches undone');
    expect(testState.stockCalls).toHaveLength(3);
    expect(testState.stockCalls[2]).toMatchObject({ lineNo: 1, action: 'return' });

    // Undoing all remaining active batches back to 0 when Finance previously returned stock -> re-delivery hits ORDER_LINE_RETURNED:
    // show manual stock-out guidance and suppress futile retry button.
    testState.stockStatus = 'moved';
    testState.deliveries = [];
    testState.stockCalls = [];
    testState.deliverCalls = [];
    testState.queryClient.clear();
    await domHarness.teardownScopedDom();
    const returnedContainer = await mountPanel('en');
    await waitUntil(() => returnedContainer.querySelector('[data-testid="order-delivery-mark"]') !== null, 'full single-batch deliver ready');
    await act(async () => {
      clickNode(returnedContainer.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    await act(async () => {
      clickNode(returnedContainer.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => returnedContainer.querySelector('[data-testid="order-delivery-undo"]') !== null, 'single full batch delivered');
    expect(testState.stockCalls).toHaveLength(1);
    expect(testState.stockCalls[0]).toMatchObject({ lineNo: 1, action: 'deliver' });

    // Undoing the sole full batch drops active qty to 0 -> triggers automatic whole-line stock return.
    await act(async () => {
      clickNode(returnedContainer.querySelector('[data-testid="order-delivery-undo"]')!);
      await flushAsync();
    });
    await waitUntil(() => returnedContainer.querySelector('[data-testid="order-delivery-mark"]') !== null, 'single full batch undone');
    expect(testState.stockCalls).toHaveLength(2);
    expect(testState.stockCalls[1]).toMatchObject({ lineNo: 1, action: 'return' });

    // Re-delivering full 2 after stock was returned hits ORDER_LINE_RETURNED -> shows manual guidance and hides retry.
    testState.stockError = Object.assign(new Error('Already returned'), { code: 'ORDER_LINE_RETURNED', status: 409 });
    await act(async () => {
      clickNode(returnedContainer.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    await act(async () => {
      clickNode(returnedContainer.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => returnedContainer.querySelector('[data-testid="order-delivery-stock-returned-manual"]') !== null, 'manual stock guidance shown');
    expect(returnedContainer.querySelector('[data-testid="order-delivery-stock-returned-manual"]')?.textContent).toContain(en.quotes.orders.delivery.stockReturnedManual);
    expect(returnedContainer.querySelector('[data-testid="order-delivery-stock-retry"]')).toBeNull();

    // Undoing that re-delivery receives already_returned from Finance (nothing new written): warn user to reverse any manual stock-out in Inventory.
    testState.stockError = null;
    testState.stockStatus = 'already_returned';
    await act(async () => {
      clickNode(returnedContainer.querySelector('[data-testid="order-delivery-undo"]')!);
      await flushAsync();
    });
    await waitUntil(() => returnedContainer.querySelector('[data-testid="order-delivery-stock-already-returned"]') !== null, 'already_returned manual warning shown');
    expect(returnedContainer.querySelector('[data-testid="order-delivery-stock-already-returned"]')?.textContent).toContain(en.quotes.orders.delivery.stockAlreadyReturnedManual);
    expect(returnedContainer.querySelector('[data-testid="order-delivery-stock-open"]')).not.toBeNull();
  });

  it('returns whole-line stock when the last batch is taken back after a page reload between two reversals (#12061)', async () => {
    const batch = (n: number, quantity: string, reversed: boolean): MockDelivery => ({ id: `00000000-0000-4000-8000-0000000009${n}0`, lineNo: 1, quantity, deliveredOn: '2026-11-29', reversed });
    // The first batch was taken back before this page was opened: the browser has never seen the line fully delivered.
    testState.deliveries = [batch(1, '0.8', true), batch(2, '1.2', false)];
    testState.stockStatus = 'returned';
    const container = await mountPanel('en');
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]') !== null, 'last active batch listed');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-undo"]')!);
      await flushAsync();
    });
    await waitUntil(() => testState.stockCalls.length === 1, 'stock return sent');
    expect(testState.stockCalls[0]).toMatchObject({ lineNo: 1, action: 'return' });
  });

  it('does not ask for a stock return when the line was never fully delivered (#12061)', async () => {
    testState.deliveries = [{ id: '00000000-0000-4000-8000-000000000910', lineNo: 1, quantity: '0.8', deliveredOn: '2026-11-29', reversed: false }];
    testState.everFullyDelivered = false;
    const container = await mountPanel('en');
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]') !== null, 'partial batch listed');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-undo"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]') === null, 'partial batch taken back');
    expect(testState.undeliverCalls).toHaveLength(1);
    expect(testState.stockCalls).toEqual([]);
  });

  async function startPendingStockDelivery(includeExternalSibling = false) {
    let releaseStock = () => {};
    testState.stockGate = new Promise<void>((resolve) => {
      releaseStock = resolve;
    });

    const container = await mountPanel('en', undefined, includeExternalSibling);
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-mark"]') !== null, 'deliver trigger rendered');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-mark"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]') !== null, 'disabled undo rendered while stock pending');
    const docBody = (globalThis.document as unknown as { body: FakeDomNode }).body;
    const rowNode = container.querySelector('[data-testid="order-delivery-line"]')!;
    return { container, docBody, rowNode, releaseStock };
  }

  it('keeps focus out of document.body while stock move is pending and moves focus to order-delivery-undo once settled', async () => {
    const { container, docBody, rowNode, releaseStock } = await startPendingStockDelivery();

    // crm.salesOrders.get settles while stock.moveFromOrderLine is still pending: undo renders disabled, focus stays on row (not document.body).
    expect(container.querySelector('[data-testid="order-delivery-undo"]')!.disabled).toBe(true);
    expect(container.querySelector('[data-testid="order-delivery-stock"]')?.textContent).toContain(en.quotes.orders.delivery.stockWriting);
    expect(activeElement()).not.toBe(docBody);
    expect(activeElement()).toBe(rowNode);

    // An intermediate order refetch while stock is still pending keeps focus anchored on the row instead of dropping to body.
    await act(async () => {
      await testState.queryClient.invalidateQueries({ queryKey: ['crm', 'salesOrders'] });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="order-delivery-undo"]')!.disabled).toBe(true);
    expect(activeElement()).not.toBe(docBody);
    expect(activeElement()).toBe(rowNode);

    // Once stock.moveFromOrderLine settles, undo becomes enabled and receives focus cleanly.
    await act(async () => {
      releaseStock();
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]')?.disabled === false, 'undo enabled after stock settles');
    const enabledUndo = container.querySelector('[data-testid="order-delivery-undo"]')!;
    expect(activeElement()).toBe(enabledUndo);
    expect(container.querySelector('[data-testid="order-delivery-stock"]')?.textContent).toContain(en.quotes.orders.delivery.stockDone);
  });

  it('moves focus to order-delivery-undo when stock settles if focus fell back to document.body', async () => {
    const { container, docBody, releaseStock } = await startPendingStockDelivery();

    docBody.focus();
    expect(activeElement()).toBe(docBody);

    await act(async () => {
      releaseStock();
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]')?.disabled === false, 'undo enabled after stock settles');
    const enabledUndo = container.querySelector('[data-testid="order-delivery-undo"]')!;
    expect(activeElement()).toBe(enabledUndo);
  });

  it('does not steal focus from an external element during pending refetch or when stock settles', async () => {
    const { container, rowNode, releaseStock } = await startPendingStockDelivery(true);
    expect(activeElement()).toBe(rowNode);

    const externalBtn = container.querySelector('[data-testid="external-focus-target"]')!;
    externalBtn.focus();
    expect(activeElement()).toBe(externalBtn);

    // Intermediate order refetch while stock is still pending leaves external focus untouched.
    await act(async () => {
      await testState.queryClient.invalidateQueries({ queryKey: ['crm', 'salesOrders'] });
      await flushAsync();
    });
    expect(activeElement()).toBe(externalBtn);

    // Settling stock move must not pull focus back to the row's undo button.
    await act(async () => {
      releaseStock();
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]')?.disabled === false, 'undo enabled after stock settles');
    expect(activeElement()).toBe(externalBtn);
    expect(container.querySelector('[data-testid="order-delivery-stock"]')?.textContent).toContain(en.quotes.orders.delivery.stockDone);
  });
});
