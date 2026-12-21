// SPDX-License-Identifier: AGPL-3.0-only
// Interactive 1-screen DOM test for Wave 1B-1 (#9222, Refs #9093):
// Completed eSign banner -> 1-click "Ghi nhận khách chấp nhận" (acceptedVia = 'esign', Vietnam completedAt date,
// acceptedEnvelopeId) -> immediate 1-screen "Lập hóa đơn" calling crm.salesOrders.handoff then einvoice.drafts.fromOrder.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignEnvelopeBySourceItem } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const QUOTE_ID = '01900000-0000-7000-8000-000000000101';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000901';
const ORDER_ID = '01900000-0000-7000-8000-000000000801';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['crm', 'sign', 'finance'] as string[],
  acceptCalls: [] as unknown[],
  acceptError: null as Error | null,
  handoffCalls: [] as unknown[],
  orderLinesCalls: [] as unknown[],
  draftFromOrderCalls: [] as unknown[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: unknown;
      to?: string;
      params?: Record<string, string>;
    }) => {
      const href = (to ?? '').replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
      return h('a', { href, ...rest }, children as never);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'crm.salesOrders.handoff') {
                return {
                  orderId: ORDER_ID,
                  orderNumber: 'DH-2026-0001',
                  orderDate: '2026-12-16',
                  legalEntityId: '01900000-0000-7000-8000-000000000005',
                  currency: 'VND',
                  buyer: { kind: 'business', name: 'Công ty ABC', taxCode: '0312345678', address: null, email: null },
                  lines: [
                    {
                      lineNo: 1,
                      kind: 'item',
                      stockItemId: null,
                      description: 'Gói phần mềm',
                      unit: 'gói',
                      quantity: '1',
                      unitPrice: '3000000',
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
              if (joined === 'einvoice.drafts.orderLines') {
                return { orders: [] };
              }
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
      apply: async (_t, _thisArg, args: unknown[]) => {
        const joined = path.join('.');
        const input = (args[0] ?? {}) as Record<string, unknown>;
        if (joined === 'crm.quotes.accept') {
          state.acceptCalls.push(input);
          if (state.acceptError) {
            const err = state.acceptError;
            state.acceptError = null;
            throw err;
          }
          return {
            quoteId: QUOTE_ID,
            status: 'accepted',
            orderId: ORDER_ID,
            orderNumber: 'DH-2026-0001',
          };
        }
        if (joined === 'crm.salesOrders.handoff') {
          state.handoffCalls.push(input);
          return {
            orderId: ORDER_ID,
            orderNumber: 'DH-2026-0001',
            orderDate: '2026-12-16',
            legalEntityId: '01900000-0000-7000-8000-000000000005',
            currency: 'VND',
            buyer: { kind: 'business', name: 'Công ty ABC', taxCode: '0312345678', address: null, email: null },
            lines: [
              {
                lineNo: 1,
                kind: 'item',
                stockItemId: null,
                description: 'Gói phần mềm',
                unit: 'gói',
                quantity: '1',
                unitPrice: '3000000',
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
        if (joined === 'einvoice.drafts.orderLines') {
          state.orderLinesCalls.push(input);
          return { orders: [] };
        }
        if (joined === 'einvoice.drafts.fromOrder') {
          state.draftFromOrderCalls.push(input);
          return { draftId: '01900000-0000-7000-8000-000000000999' };
        }
        return {};
      },
    });

  return {
    orpc: makeApi([]),
    client: makeApi([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => String(e),
    apiFetch: async () => Promise.reject(new Error('unused')),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { QuoteSignHandoff, QuoteSignedBanner } = await import('../src/components/quote-sign-handoff.tsx');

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

describe('QuoteSignedBanner 1-screen accept and invoice flow (#9222)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['crm', 'sign', 'finance'];
    state.acceptCalls = [];
    state.acceptError = null;
    state.handoffCalls = [];
    state.orderLinesCalls = [];
    state.draftFromOrderCalls = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it('accepts with acceptedVia=esign + Vietnam completion date + acceptedEnvelopeId, then hands off an invoice draft on the same banner', async () => {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const quote = {
      id: QUOTE_ID,
      number: 'BG-2026-0001',
      revision: 1,
      status: 'sent' as const,
      expired: false,
      dealTitle: 'Gói phần mềm năm',
      partyName: 'Công ty ABC',
      sentAt: '2025-01-10T02:00:00.000Z',
      updatedAt: '2025-01-10T02:00:00.000Z',
      version: 3,
    };
    const envelope: SignEnvelopeBySourceItem = {
      sourceId: QUOTE_ID,
      envelopeId: ENVELOPE_ID,
      title: 'Báo giá BG-2026-0001 - Công ty ABC',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-1B1',
      // 2025-01-15T18:30:00.000Z is 2025-01-16 01:30 in Vietnam calendar (UTC+7).
      completedAt: '2025-01-15T18:30:00.000Z',
      signerCount: 1,
      signedCount: 1,
      createdAt: '2025-01-11T01:00:00.000Z',
      updatedAt: '2025-01-15T18:30:00.000Z',
    };

    const node: ReactNode = (
      <QueryClientProvider client={state.queryClient}>
        <I18nProvider>
          <QuoteSignedBanner quote={quote} canEdit={true} signEnabled={true} envelope={envelope} />
        </I18nProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(node);
      await flushAsync();
    });

    const acceptBtn = container.querySelector('[data-testid="quote-signed-accept"]');
    expect(acceptBtn).not.toBeNull();

    await act(async () => {
      clickNode(acceptBtn!);
      await flushAsync();
    });

    await waitUntil(() => state.acceptCalls.length === 1, 'crm.quotes.accept called');
    expect(state.acceptCalls[0]).toEqual({
      quoteId: QUOTE_ID,
      version: 3,
      acceptedOn: '2025-01-16',
      acceptedVia: 'esign',
      acceptedEnvelopeId: ENVELOPE_ID,
    });

    await waitUntil(
      () => container.querySelector('[data-testid="quote-signed-invoice"]') !== null,
      '1-screen invoice button rendered',
    );
    expect(container.querySelector('[data-testid="quote-signed-order-number"]')?.textContent).toContain('DH-2026-0001');

    const invoiceBtn = container.querySelector('[data-testid="quote-signed-invoice"]')!;
    await act(async () => {
      clickNode(invoiceBtn);
      await flushAsync();
    });

    await waitUntil(() => state.draftFromOrderCalls.length === 1, 'einvoice.drafts.fromOrder called');
    expect(state.handoffCalls).toEqual([{ orderId: ORDER_ID }]);
    expect(state.orderLinesCalls).toEqual([{ orderIds: [ORDER_ID] }]);
    expect(state.draftFromOrderCalls[0]).toMatchObject({
      handoff: { orderId: ORDER_ID, orderNumber: 'DH-2026-0001' },
      idempotencyKey: expect.any(String),
    });

    await waitUntil(
      () => container.querySelector('[data-testid="quote-signed-invoice-done"]') !== null,
      'invoice done link rendered',
    );
    const doneNode = container.querySelector('[data-testid="quote-signed-invoice-done"]')!;
    expect(doneNode.textContent).toContain('Đã tạo bản nháp hóa đơn.');
    expect(doneNode.querySelector('a')?.getAttribute('href')).toBe('/acme/sales-invoices');
  });

  it('hides QuoteSignedBanner when sourceSha256 mismatches sentPdfSha256 without a seller logo (#9292)', async () => {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const quote = {
      id: QUOTE_ID,
      number: 'BG-2026-0001',
      revision: 1,
      status: 'sent' as const,
      expired: false,
      dealTitle: 'Gói phần mềm năm',
      partyName: 'Công ty ABC',
      sentAt: '2025-01-10T02:00:00.000Z',
      updatedAt: '2025-01-10T02:00:00.000Z',
      version: 3,
      sentPdfSha256: 'a'.repeat(64),
      hasSellerLogo: false,
    };
    const envelope: SignEnvelopeBySourceItem = {
      sourceId: QUOTE_ID,
      envelopeId: ENVELOPE_ID,
      title: 'Báo giá BG-2026-0001 - Công ty ABC',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-1B1',
      completedAt: '2025-01-15T18:30:00.000Z',
      signerCount: 1,
      signedCount: 1,
      createdAt: '2025-01-11T01:00:00.000Z',
      updatedAt: '2025-01-15T18:30:00.000Z',
      sourceSha256: 'b'.repeat(64),
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <QuoteSignedBanner quote={quote} canEdit={true} signEnabled={true} envelope={envelope} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="quote-signed-banner"]')).toBeNull();
  });

  it('unlocks eSign re-send in QuoteSignHandoff when server returns ACCEPT_ENVELOPE_PDF_MISMATCH (#9292)', async () => {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const quote = {
      id: QUOTE_ID,
      number: 'BG-2026-0002',
      revision: 1,
      status: 'sent' as const,
      expired: false,
      dealTitle: 'Gói có logo',
      partyName: 'Công ty ABC',
      sentAt: '2025-01-10T02:00:00.000Z',
      updatedAt: '2025-01-10T02:00:00.000Z',
      version: 4,
      sentPdfSha256: 'a'.repeat(64),
      hasSellerLogo: true,
    };
    const envelope: SignEnvelopeBySourceItem = {
      sourceId: QUOTE_ID,
      envelopeId: ENVELOPE_ID,
      title: 'Báo giá BG-2026-0002 - Công ty ABC',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-LOGO',
      completedAt: '2025-01-15T18:30:00.000Z',
      signerCount: 1,
      signedCount: 1,
      createdAt: '2025-01-11T01:00:00.000Z',
      updatedAt: '2025-01-15T18:30:00.000Z',
      sourceSha256: 'b'.repeat(64),
    };

    state.acceptError = Object.assign(new Error('PDF mismatch'), {
      code: 'ACCEPT_ENVELOPE_PDF_MISMATCH',
      status: 422,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <I18nProvider>
            <div>
              <QuoteSignHandoff quote={quote} canEdit={true} signEnabled={true} envelope={envelope} />
              <QuoteSignedBanner quote={quote} canEdit={true} signEnabled={true} envelope={envelope} />
            </div>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });

    // Initially a completed envelope hides the send button.
    expect(container.querySelector('[data-testid="quote-send-esign"]')).toBeNull();
    const acceptBtn = container.querySelector('[data-testid="quote-signed-accept"]');
    expect(acceptBtn).not.toBeNull();

    await act(async () => {
      clickNode(acceptBtn!);
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="quote-send-esign"]') !== null,
      'quote-send-esign re-send button rendered after ACCEPT_ENVELOPE_PDF_MISMATCH',
    );
    expect(container.querySelector('[data-testid="quote-sign-status"]')?.getAttribute('data-status')).toBe('stale');
    expect(container.querySelector('[data-testid="quote-signed-accept"]')).toBeNull();
    expect(container.textContent).toContain('PDF mismatch');
  });
});
