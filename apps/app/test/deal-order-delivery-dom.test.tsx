// SPDX-License-Identifier: AGPL-3.0-only
// Mounted browser-like DOM tests for sales order delivery confirmation (#2848):
// - First click opens the accessible alertdialog confirmation without firing crm.salesOrders.deliver or stock.moveFromOrderLine
// - Focus moves into the confirmation dialog and restores cleanly to the trigger on Cancel or Escape (with Escape stopping propagation)
// - Bilingual Vietnamese and English confirmation text explains permanent reversal / non-redelivery without color-only cues
// - All delivery action buttons carry >= 44 px touch target classes (min-h-11)
// - Confirming submits crm.salesOrders.deliver (and stock.moveFromOrderLine when finance is active), surfaces server errors inline, and moves focus cleanly after delivery
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORDER_ID = '00000000-0000-4000-8000-000000000020';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['finance'] as string[],
  deliveries: [] as Array<{ lineNo: number; deliveredOn: string; reversed: boolean }>,
  deliverCalls: [] as Array<{ orderId: string; lineNo: number }>,
  handoffCalls: [] as Array<{ orderId: string }>,
  stockCalls: [] as Array<Record<string, unknown>>,
  deliverError: null as unknown,
  stockGate: null as Promise<void> | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) => {
      const href = to === '/o/$slug/stock' && params ? `/o/${params.slug}/stock` : to;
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
                  const payload = input as { orderId: string; lineNo: number };
                  testState.deliverCalls.push(payload);
                  if (testState.deliverError) throw testState.deliverError;
                  const delivery = { lineNo: payload.lineNo, deliveredOn: '2026-11-29', reversed: false };
                  testState.deliveries = [delivery];
                  return { orderId: payload.orderId, lineNo: payload.lineNo, delivery };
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
          return { status: 'moved', moveId: '00000000-0000-4000-8000-000000000099' };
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
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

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
    testState.deliverCalls = [];
    testState.handoffCalls = [];
    testState.stockCalls = [];
    testState.deliverError = null;
    testState.stockGate = null;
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
    expect(dialog.textContent).toContain(viMessages.quotes.orders.delivery.confirmIrreversible);

    const titleId = dialog.getAttribute('aria-labelledby');
    const descId = dialog.getAttribute('aria-describedby');
    expect(titleId).toBeTruthy();
    expect(descId).toBeTruthy();
    expect(container.querySelector(`[id="${titleId}"]`)?.textContent).toContain('Gói kế toán năm');
    expect(container.querySelector(`[id="${descId}"]`)?.textContent).toContain('hoàn trả vĩnh viễn');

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
    expect(dialog.textContent).toContain(en.quotes.orders.delivery.confirmIrreversible);

    // Server refusal keeps confirmation open and displays error inside the dialog.
    testState.deliverError = Object.assign(new Error('Reversed'), { code: 'ORDER_LINE_DELIVERY_REVERSED', status: 409 });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    expect(testState.deliverCalls).toHaveLength(1);
    const dialogWithError = container.querySelector('[data-testid="order-delivery-confirm"]')!;
    expect(dialogWithError.textContent).toContain(en.kernelErrors.codes.ORDER_LINE_DELIVERY_REVERSED);

    // Retrying after clearing error succeeds without stock move when finance is off, and moves focus to undo button.
    testState.deliverError = null;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="order-delivery-confirm-submit"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="order-delivery-undo"]') !== null, 'undo button rendered without finance');
    expect(testState.deliverCalls).toHaveLength(2);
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

    expect(testState.deliverCalls).toEqual([{ orderId: ORDER_ID, lineNo: 1 }]);
    expect(testState.handoffCalls).toEqual([{ orderId: ORDER_ID }]);
    expect(testState.stockCalls).toHaveLength(1);
    expect(testState.stockCalls[0]).toMatchObject({ lineNo: 1, date: '2026-11-29', action: 'deliver' });
    expect(financeContainer.querySelector('[data-testid="order-delivery-confirm"]')).toBeNull();
    const undoBtn = financeContainer.querySelector('[data-testid="order-delivery-undo"]')!;
    expect(undoBtn.className).toContain('min-h-11');
    expect(undoBtn.className).toContain('min-w-11');
    expect(activeElement()).toBe(undoBtn);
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
