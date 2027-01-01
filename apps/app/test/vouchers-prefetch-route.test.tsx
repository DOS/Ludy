// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM route tests verifying VouchersPage + real VoucherPrintSheet hover/focus-intent
// prefetching, top-2 idle warming, viewer copy-guard, stream invalidation, and router.tsx
// voucherPrintRoute loader wiring (#14236).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CashVoucherPage,
  CashVoucherView,
  FinanceVoucherPrintPayloadResult,
  LegalEntity,
} from '@ludy/kernel-contract';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';
const V3 = '33333333-3333-4333-8333-333333333333';
const J1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const J2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const J3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const E1 = '0190a000-0000-7000-8000-000000000001';
const E2 = '0190a000-0000-7000-8000-000000000002';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'acme',
  currentOrg: 'acme' as string | null,
  role: 'owner' as string,
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  search: {} as Record<string, string | undefined>,
  page: { items: [] as CashVoucherView[], more: false } as CashVoucherPage,
  printPayloadCalls: [] as Array<Record<string, unknown>>,
  voucherGetCalls: [] as Array<Record<string, unknown>>,
  journalGetCalls: [] as Array<Record<string, unknown>>,
}));

function makePrintPayload(id: string): FinanceVoucherPrintPayloadResult {
  return {
    template: '01-TT',
    companyName: 'Cong ty TNHH Acme',
    companyTaxCode: '0312345678',
    companyAddress: '123 Le Loi, Q1, TP.HCM',
    voucherCode: `PT-${id.slice(0, 4)}`,
    voucherDate: '2026-12-01',
    partyName: 'Cong ty A',
    partyAddress: '456 Nguyen Hue, Q1',
    reason: 'Thu tien hang',
    totalAmount: '1500000',
    currency: 'VND',
    amountInWords: 'Mot trieu nam tram nghin dong',
    lines: [{ debitAccount: '1111', creditAccount: '131', amount: '1500000', currency: 'VND', memo: 'Thu' }],
    signatures: ['Giam doc', 'Ke toan truong'],
    draftWatermark: false,
  };
}

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => testState.search,
    useNavigate: () => () => undefined,
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) => {
      let href = to ?? '#';
      if (params) {
        for (const [key, value] of Object.entries(params)) {
          href = href.replace(`$${key}`, encodeURIComponent(value));
        }
      }
      return <a href={href} {...rest}>{children}</a>;
    },
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: [] as LegalEntity[],
  }),
}));

vi.mock('../src/components/unbooked-ad-invoices-strip.tsx', () => ({
  UnbookedAdInvoicesStrip: () => null,
}));

vi.mock('../src/components/misa-check-panel.tsx', () => ({
  MisaCheckPanel: () => null,
}));

vi.mock('../src/components/export-template-drawer.tsx', () => ({
  ExportTemplateDrawer: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = opts?.input;
            return {
              queryKey: input === undefined ? path : [...path, { input, type: 'query' }],
              queryFn: async () => {
                if (route === 'org.get') {
                  return {
                    slug: testState.slug,
                    role: testState.role,
                    localizationPack: 'vn',
                    baseCurrency: 'VND',
                  };
                }
                if (route === 'vouchers.printPayload') {
                  testState.printPayloadCalls.push(input ?? {});
                  const id = String(input?.id ?? '').toLowerCase();
                  return makePrintPayload(id);
                }
                if (route === 'vouchers.get') {
                  testState.voucherGetCalls.push(input ?? {});
                  const id = String(input?.id ?? '').toLowerCase();
                  return { id, reversal: null };
                }
                if (route === 'journal.get') {
                  testState.journalGetCalls.push(input ?? {});
                  const id = String(input?.id ?? '').toLowerCase();
                  return { id, lines: [] };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (pageParam: unknown) => unknown;
            initialPageParam: unknown;
            getNextPageParam: (lastPage: CashVoucherPage) => unknown;
            placeholderData?: unknown;
          }) => ({
            queryKey: [...path, opts.input(opts.initialPageParam)],
            queryFn: async () => testState.page,
            initialPageParam: opts.initialPageParam,
            getNextPageParam: opts.getNextPageParam,
            placeholderData: opts.placeholderData,
          });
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
    apiFetch: vi.fn(),
    getCurrentOrg: () => testState.currentOrg,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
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
const { VouchersPage } = await import('../src/routes/vouchers.tsx');

function makeVoucher(
  id: string,
  code: string,
  journalEntryId: string | null,
  over: Partial<CashVoucherView> = {},
): CashVoucherView {
  return {
    id,
    type: 'cash_receipt',
    number: 1,
    code,
    date: '2026-12-01',
    cashAccount: '1111',
    party: { id: '99999999-9999-4999-8999-999999999999', name: 'Cong ty A', taxCode: '0312345678' },
    personName: null,
    description: `Phieu ${code}`,
    amount: '1500000',
    journalEntryId,
    reversal: null,
    proposalId: null,
    ...over,
  };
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

const reactProps = (node: FakeDomNode): Record<string, unknown> => {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
};

describe('VouchersPage + real VoucherPrintSheet hover/focus-intent and idle top-2 prefetch wiring (#14236)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.slug = 'acme';
    testState.currentOrg = 'acme';
    testState.role = 'owner';
    testState.legalEntityId = E1;
    testState.search = {};
    testState.page = { items: [], more: false };
    testState.printPayloadCalls = [];
    testState.voucherGetCalls = [];
    testState.journalGetCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('warms printPayload + journal.get on idle, serves real VoucherPrintSheet click from cache with 0 extra requests, and handles hover/focus intent', async () => {
    testState.page = {
      items: [
        makeVoucher(V1, 'PT00001', J1),
        makeVoucher(V2, 'PC00002', J2, { type: 'cash_payment' }),
        makeVoucher(V3.toUpperCase(), 'PT00003', J3.toUpperCase()),
      ],
      more: false,
    };
    const mounted = mountIntoScopedDom(domHarness);
    const printSpy = vi.fn();
    (globalThis as Record<string, unknown>).print = printSpy;
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = false;

    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <VouchersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-voucher-print-prefetch]').length === 3,
      '3 print wrappers rendered',
    );

    // Wait for setTimeout(300) idle warming fallback.
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    await waitUntil(
      () => testState.printPayloadCalls.length >= 2 && testState.journalGetCalls.length >= 2,
      'idle warm top 2 vouchers',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(testState.printPayloadCalls).toEqual([{ id: V1 }, { id: V2 }]);
    expect(testState.journalGetCalls).toEqual([{ id: J1 }, { id: J2 }]);
    expect(testState.voucherGetCalls).toEqual([]);

    // Clicking the REAL VoucherPrintSheet trigger for warmed V1 hits cache with ZERO extra requests.
    const printButtons = mounted.container.querySelectorAll('[data-testid="voucher-print-trigger"]');
    expect(printButtons).toHaveLength(3);
    await act(async () => {
      printButtons[0]!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
    });
    expect(testState.printPayloadCalls).toHaveLength(2);
    expect(printSpy).toHaveBeenCalledTimes(1);

    // Hovering Print on V3 ignores touch and cancels on early leave.
    const printWrappers = mounted.container.querySelectorAll('[data-voucher-print-prefetch]');
    const onPrintEnter3 = reactProps(printWrappers[2]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    const onPrintLeave3 = reactProps(printWrappers[2]!).onPointerLeave as (() => void) | undefined;
    const copyButtons = mounted.container.querySelectorAll('[data-testid="voucher-copy"]');
    const onCopyFocus3 = reactProps(copyButtons[2]!).onFocus as ((e: { currentTarget: FakeDomNode; relatedTarget: FakeDomNode | null }) => void) | undefined;
    const onCopyBlur3 = reactProps(copyButtons[2]!).onBlur as ((e: { currentTarget: FakeDomNode; relatedTarget: FakeDomNode | null }) => void) | undefined;

    await act(async () => {
      onPrintEnter3?.({ pointerType: 'touch' });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.printPayloadCalls).toHaveLength(2);

    await act(async () => {
      onPrintEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onPrintLeave3?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.printPayloadCalls).toHaveLength(2);

    // Focus-intent on Copy warms ONLY journal.get (normalized lowercase UUID).
    await act(async () => {
      onCopyFocus3?.({ currentTarget: copyButtons[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onCopyBlur3?.({ currentTarget: copyButtons[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.journalGetCalls).toHaveLength(2);

    await act(async () => {
      onCopyFocus3?.({ currentTarget: copyButtons[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.journalGetCalls.length >= 3, 'Copy focus warms J3');
    expect(testState.printPayloadCalls).toHaveLength(2);
    expect(testState.journalGetCalls[2]).toEqual({ id: J3 });

    // Sustained Print hover on V3 warms ONLY normalized V3 printPayload.
    await act(async () => {
      onPrintEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.printPayloadCalls.length >= 3, 'Print hover warms V3 printPayload');
    expect(testState.printPayloadCalls[2]).toEqual({ id: V3 });
    expect(testState.journalGetCalls).toHaveLength(3);
    expect(testState.voucherGetCalls).toEqual([]);

    // Invalidating V1 printPayload causes hover on Print V1 to refetch it.
    await testState.queryClient.invalidateQueries({
      queryKey: ['vouchers', 'printPayload', { input: { id: V1 }, type: 'query' }],
      exact: true,
    });
    const onPrintEnter1 = reactProps(printWrappers[0]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    await act(async () => {
      onPrintEnter1?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.printPayloadCalls.length >= 4, 'Print hover refetches invalidated V1');
    expect(testState.printPayloadCalls[3]).toEqual({ id: V1 });
    expect(testState.journalGetCalls).toHaveLength(3);
  });

  it('skips journal.get idle warming for read-only viewers who cannot copy', async () => {
    testState.role = 'viewer';
    testState.page = {
      items: [makeVoucher(V1, 'PT00001', J1), makeVoucher(V2, 'PT00002', J2)],
      more: false,
    };
    const mounted = mountIntoScopedDom(domHarness);
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = false;

    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <VouchersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-voucher-print-prefetch]').length === 2,
      '2 print wrappers rendered for viewer',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    await waitUntil(() => testState.printPayloadCalls.length >= 2, 'viewer warms printPayload');
    expect(testState.printPayloadCalls).toEqual([{ id: V1 }, { id: V2 }]);
    expect(testState.journalGetCalls).toEqual([]);
    expect(testState.voucherGetCalls).toEqual([]);
  });

  it('suppresses idle warm on hidden tab, org mismatch, and epoch bump, and re-arms on entity change', async () => {
    testState.page = {
      items: [makeVoucher(V1, 'PT00001', J1), makeVoucher(V2, 'PT00002', J2)],
      more: false,
    };
    const mounted = mountIntoScopedDom(domHarness);
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'hidden';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = true;

    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <VouchersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-voucher-print-prefetch]').length === 2,
      '2 print wrappers rendered while hidden',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    expect(testState.printPayloadCalls).toEqual([]);
    expect(testState.journalGetCalls).toEqual([]);

    // Become visible and switch entity: idle warm should run for the newly visible entity.
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = false;
    testState.legalEntityId = E2;
    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <VouchersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    await waitUntil(() => testState.printPayloadCalls.length >= 2, 'idle warm after becoming visible');

    // Epoch bump + org mismatch suppresses idle warm.
    testState.printPayloadCalls = [];
    testState.journalGetCalls = [];
    testState.currentOrg = 'other';
    bumpCacheEpoch(testState.queryClient);
    testState.search = { from: '2026-12-01' };
    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <VouchersPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    expect(testState.printPayloadCalls).toEqual([]);
    expect(testState.journalGetCalls).toEqual([]);
  });

  it('wires voucherPrintRoute loader in router.tsx and invalidates vouchers.printPayload in stream.ts', () => {
    const routerSource = readFileSync(fileURLToPath(new URL('../src/router.tsx', import.meta.url)), 'utf8');
    expect(routerSource).toContain('export const voucherPrintRoute = createRoute({');
    expect(routerSource).toContain('const id = normalizeVoucherUuid(params.id);');
    expect(routerSource).toContain('prefetchActiveOrg(params.slug, orpc.vouchers.get.queryOptions({ input: defaultVoucherGetInput(id) }));');

    const streamSource = readFileSync(fileURLToPath(new URL('../src/lib/stream.ts', import.meta.url)), 'utf8');
    expect(streamSource).toContain("path === 'vouchers.printPayload' ||");
  });
});
