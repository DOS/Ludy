// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM route tests verifying VouchersPage hover/focus-intent prefetching, top-2 idle warming,
// and router.tsx voucherPrintRoute loader wiring (#14236).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CashVoucherPage, CashVoucherView, LegalEntity } from '@ludy/kernel-contract';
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
  voucherGetCalls: [] as Array<Record<string, unknown>>,
  journalGetCalls: [] as Array<Record<string, unknown>>,
}));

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

vi.mock('../src/components/voucher-print-sheet.tsx', () => ({
  VoucherPrintSheet: ({ id, label }: { id: string; label: string }) => (
    <button type="button" data-testid={`voucher-print-sheet-${id}`}>
      {label}
    </button>
  ),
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

describe('VouchersPage hover/focus-intent and idle top-2 prefetch wiring (#14236)', () => {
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
    testState.voucherGetCalls = [];
    testState.journalGetCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('warms top-2 eligible vouchers on idle, handles Copy/Print hover & focus intent, dedups, and refetches invalidated entries', async () => {
    testState.page = {
      items: [
        makeVoucher(V1, 'PT00001', J1),
        makeVoucher(V2, 'PC00002', J2, { type: 'cash_payment' }),
        makeVoucher(V3.toUpperCase(), 'PT00003', J3.toUpperCase()),
      ],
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
      () => mounted.container.querySelectorAll('[data-voucher-print-prefetch]').length === 3,
      '3 print wrappers rendered',
    );

    // Wait for setTimeout(300) idle warming fallback.
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    await waitUntil(
      () => testState.voucherGetCalls.length >= 2 && testState.journalGetCalls.length >= 2,
      'idle warm top 2 vouchers',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(testState.voucherGetCalls).toEqual([{ id: V1 }, { id: V2 }]);
    expect(testState.journalGetCalls).toEqual([{ id: J1 }, { id: J2 }]);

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
    expect(testState.voucherGetCalls).toHaveLength(2);
    expect(testState.journalGetCalls).toHaveLength(2);

    await act(async () => {
      onPrintEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onPrintLeave3?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.voucherGetCalls).toHaveLength(2);
    expect(testState.journalGetCalls).toHaveLength(2);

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
    expect(testState.voucherGetCalls).toHaveLength(2);
    expect(testState.journalGetCalls[2]).toEqual({ id: J3 });

    // Sustained Print hover on V3 warms normalized V3 without duplicating already-warmed J3.
    await act(async () => {
      onPrintEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.voucherGetCalls.length >= 3, 'Print hover warms V3');
    expect(testState.voucherGetCalls[2]).toEqual({ id: V3 });
    expect(testState.journalGetCalls).toHaveLength(3);

    // Invalidating V1 causes hover on Print V1 to refetch V1 only.
    await testState.queryClient.invalidateQueries({
      queryKey: ['vouchers', 'get', { input: { id: V1 }, type: 'query' }],
      exact: true,
    });
    const onPrintEnter1 = reactProps(printWrappers[0]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    await act(async () => {
      onPrintEnter1?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.voucherGetCalls.length >= 4, 'Print hover refetches invalidated V1');
    expect(testState.voucherGetCalls[3]).toEqual({ id: V1 });
    expect(testState.journalGetCalls).toHaveLength(3);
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
    expect(testState.voucherGetCalls).toEqual([]);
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
    await waitUntil(() => testState.voucherGetCalls.length >= 2, 'idle warm after becoming visible');

    // Epoch bump + org mismatch suppresses idle warm.
    testState.voucherGetCalls = [];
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
    expect(testState.voucherGetCalls).toEqual([]);
    expect(testState.journalGetCalls).toEqual([]);
  });

  it('wires voucherPrintRoute loader in router.tsx using normalizeVoucherUuid + defaultVoucherGetInput', () => {
    const routerSource = readFileSync(fileURLToPath(new URL('../src/router.tsx', import.meta.url)), 'utf8');
    expect(routerSource).toContain('export const voucherPrintRoute = createRoute({');
    expect(routerSource).toContain('const id = normalizeVoucherUuid(params.id);');
    expect(routerSource).toContain('prefetchActiveOrg(params.slug, orpc.vouchers.get.queryOptions({ input: defaultVoucherGetInput(id) }));');
  });
});
