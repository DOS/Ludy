// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted UI tests for Wave 24-1 (#12876):
// - Fail-closed orgMatchesSlug gating on recoveryQuery, CSV export, and handleRecreate (saveLyVoucherPrefill)
// - Clean org.get error recovery with retry button
// - Synchronous [slug, entity.legalEntityId] state reset (days, activeKind, searchQuery, sortBy, copiedId, csvStatus)
// - Exact decimal.js multi-currency exposure totals across 0dp (VND/JPY), 2dp (USD/EUR), and 3dp (KWD/BHD)
// - Deterministic exposure/date sort (largestAmount / newestReversed / voucherDate) synced 1:1 with CSV export
// - Live synchronous DOM search read at CSV click time + Global-aware local calendar ISO filename date
// - WCAG 2.5.3 Label-in-Name verbatim visible-text prefix in EN & VI, Desktop 1440px / Mobile 375px layout,
//   min-h-11 targets, tabular-nums, AI-off & Vy-only guardrails, and zero DOS/An Nhan branding.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type FinanceRecoveryVoidedListResult,
  type VoucherRecoveryItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS,
  VOUCHER_RECOVERY_CSV_UTF8_BOM,
  VOUCHER_RECOVERY_SORT_KEYS,
  normalizeVoucherRecoveryCurrency,
  resolveVoucherRecoveryCsvDate,
  sortVoucherRecoveryItems,
  summarizeVoucherRecoveryExposure,
  voucherRecoveryCsvFilename,
  voucherRecoveryCurrencyMinorUnits,
} from '../src/lib/voucher-recovery-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface MockOrgPayload {
  slug: string;
  localizationPack?: 'vn' | 'global';
  baseCurrency?: string;
}

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'org-alpha',
  entityReady: true,
  legalEntityId: '0190a000-0000-7000-8000-000000000001' as string | undefined,
  orgData: {
    slug: 'org-alpha',
    localizationPack: 'vn',
    baseCurrency: 'VND',
  } as MockOrgPayload | null,
  orgShouldThrow: false,
  orgFetchCount: 0,
  recoveryFetchCount: 0,
  recoveryByScope: new Map<string, FinanceRecoveryVoidedListResult>(),
  navigateSpy: vi.fn(),
  savePrefillSpy: vi.fn(),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
    useNavigate: () => testState.navigateSpy,
    Link: ({
      children,
      to,
      hash,
      className,
      'aria-label': ariaLabel,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      hash?: string | undefined;
      className?: string;
      'aria-label'?: string;
      'data-testid'?: string;
    }) => {
      const baseHref = typeof to === 'string' ? to : '#';
      const href = hash ? `${baseHref}#${hash}` : baseHref;
      return (
        <a
          href={href}
          className={className}
          aria-label={ariaLabel}
          data-hash={hash ?? ''}
          data-testid={testId}
        >
          {children}
        </a>
      );
    },
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: testState.entityReady,
    legalEntityId: testState.legalEntityId,
    entities: [],
  }),
}));

vi.mock('../src/lib/ly-action-prefill.ts', () => ({
  saveLyVoucherPrefill: (...args: unknown[]) => testState.savePrefillSpy(...args),
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({
    value: '',
  });
  return {
    Tabs: ({
      value = '',
      onValueChange,
      children,
      ...rest
    }: {
      value?: string | undefined;
      onValueChange?: ((next: string) => void) | undefined;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value, onValueChange } },
        h('div', { 'data-slot': 'tabs', ...rest }, children),
      ),
    TabsList: ({
      children,
      variant: _variant,
      ...rest
    }: {
      children?: ReactNode;
      variant?: string;
      [k: string]: unknown;
    }) => h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          'data-slot': 'tabs-trigger',
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value
        ? h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children)
        : null;
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: async () => {
              if (path[0] === 'org' && path[1] === 'get') {
                testState.orgFetchCount += 1;
                if (testState.orgShouldThrow) {
                  throw new Error('org lookup failed');
                }
                return testState.orgData;
              }
              if (path[0] === 'financeRecovery' && path[1] === 'voidedList') {
                testState.recoveryFetchCount += 1;
                const input = (opts?.input ?? {}) as { legalEntityId?: string };
                const key = `${testState.slug}:${input.legalEntityId ?? ''}`;
                return testState.recoveryByScope.get(key) ?? makeSeedResult([]);
              }
              return null;
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: async () => ({}), ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VoucherRecoveryPage } = await import('../src/routes/voucher-recovery.tsx');

function makeItem(overrides: Partial<VoucherRecoveryItem>): VoucherRecoveryItem {
  return {
    id: '0190a000-0000-7000-8000-000000000101',
    kind: 'cash_voucher',
    reference: 'PC-2026-001',
    voucherDate: '2026-11-15',
    reversedDate: '2026-11-20',
    reversedAt: '2026-11-20T08:00:00.000Z',
    reversalEntryId: '0190a000-0000-7000-8000-000000000201',
    originalEntryId: '0190a000-0000-7000-8000-000000000301',
    amount: '1500000',
    currency: 'VND',
    partyId: null,
    partyName: 'Công ty TNHH Đà Nẵng',
    originalMemo: 'Chi tiền văn phòng phẩm tháng 11',
    reason: 'Nhập sai số tiền thuế GTGT',
    recoveryMemo: 'Lập lại từ PC-2026-001',
    direction: null,
    voucherType: 'cash_payment',
    cashAccount: '1111',
    ...overrides,
  };
}

function makeSeedResult(
  items: VoucherRecoveryItem[],
  legalEntityId = '0190a000-0000-7000-8000-000000000001',
): FinanceRecoveryVoidedListResult {
  return {
    legalEntityId,
    days: 90,
    kind: 'all',
    counts: {
      total: items.length,
      document: items.filter((item) => item.kind === 'document').length,
      cashVoucher: items.filter((item) => item.kind === 'cash_voucher').length,
      journalVoucher: items.filter((item) => item.kind === 'journal_voucher').length,
    },
    items,
  };
}

function findAllNodes(
  root: FakeDomNode,
  predicate: (node: FakeDomNode) => boolean,
  out: FakeDomNode[] = [],
): FakeDomNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes) {
    findAllNodes(child, predicate, out);
  }
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return findAllNodes(root, (n) => n.getAttribute('data-testid') === testId)[0] ?? null;
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function selectedOptionValue(node: FakeDomNode): string {
  const selected = node.options[node.selectedIndex];
  return selected ? selected.value : node.value;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.push([fullKey, value]);
    } else if (value && typeof value === 'object') {
      out.push(...collectLeafEntries(value as Record<string, unknown>, fullKey));
    }
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

describe('voucher recovery multi-currency exposure, deterministic sort, and Global CSV date (#12876)', () => {
  it('computes exact decimal.js exposure totals across 0dp (VND/JPY), 2dp (USD/EUR), and 3dp (KWD/BHD) currencies', () => {
    expect(normalizeVoucherRecoveryCurrency(' usd ')).toBe('USD');
    expect(normalizeVoucherRecoveryCurrency('', 'EUR')).toBe('EUR');
    expect(normalizeVoucherRecoveryCurrency('bad-code')).toBe('VND');
    expect(voucherRecoveryCurrencyMinorUnits('VND')).toBe(0);
    expect(voucherRecoveryCurrencyMinorUnits('JPY')).toBe(0);
    expect(voucherRecoveryCurrencyMinorUnits('USD')).toBe(2);
    expect(voucherRecoveryCurrencyMinorUnits('EUR')).toBe(2);
    expect(voucherRecoveryCurrencyMinorUnits('KWD')).toBe(3);
    expect(voucherRecoveryCurrencyMinorUnits('BHD')).toBe(3);

    const items: VoucherRecoveryItem[] = [
      makeItem({ id: '0190a000-0000-7000-8000-000000000101', currency: 'USD', amount: '0.10' }),
      makeItem({ id: '0190a000-0000-7000-8000-000000000102', currency: 'usd', amount: '0.20' }),
      makeItem({ id: '0190a000-0000-7000-8000-000000000103', currency: 'KWD', amount: '12.345' }),
      makeItem({ id: '0190a000-0000-7000-8000-000000000104', currency: 'KWD', amount: '-0.655' }),
      makeItem({ id: '0190a000-0000-7000-8000-000000000105', currency: 'JPY', amount: '12500' }),
      makeItem({ id: '0190a000-0000-7000-8000-000000000106', currency: 'VND', amount: '12345678901234567890.50' }),
      makeItem({ id: '0190a000-0000-7000-8000-000000000107', currency: 'VND', amount: '0.50' }),
    ];

    const summary = summarizeVoucherRecoveryExposure(items, items.slice(0, 3), {
      primaryCurrency: 'USD',
      isFiltered: true,
    });

    expect(summary.totalCount).toBe(7);
    expect(summary.filteredCount).toBe(3);
    expect(summary.isFiltered).toBe(true);
    expect(summary.hasUnparseableAmount).toBe(false);

    // Primary currency (USD) leads deterministically; KWD uses 3dp exact abs sum; VND preserves >53-bit precision
    expect(summary.totalByCurrency[0]).toEqual({
      currency: 'USD',
      minorUnits: 2,
      totalAmount: '0.30',
      count: 2,
    });
    expect(summary.totalByCurrency.find((entry) => entry.currency === 'KWD')).toEqual({
      currency: 'KWD',
      minorUnits: 3,
      totalAmount: '13.000',
      count: 2,
    });
    expect(summary.totalByCurrency.find((entry) => entry.currency === 'JPY')).toEqual({
      currency: 'JPY',
      minorUnits: 0,
      totalAmount: '12500',
      count: 1,
    });
    expect(summary.totalByCurrency.find((entry) => entry.currency === 'VND')).toEqual({
      currency: 'VND',
      minorUnits: 0,
      totalAmount: '12345678901234567891',
      count: 2,
    });

    expect(summary.filteredByCurrency).toEqual([
      { currency: 'USD', minorUnits: 2, totalAmount: '0.30', count: 2 },
      { currency: 'KWD', minorUnits: 3, totalAmount: '12.345', count: 1 },
    ]);

    const withBadAmount = summarizeVoucherRecoveryExposure(
      [makeItem({ amount: '=SUM(A1)', currency: 'USD' })],
      [],
      { primaryCurrency: 'USD' },
    );
    expect(withBadAmount.hasUnparseableAmount).toBe(true);
    expect(withBadAmount.totalByCurrency).toEqual([
      { currency: 'USD', minorUnits: 2, totalAmount: '0.00', count: 1 },
    ]);
  });

  it('sorts deterministically across largestAmount, newestReversed, and voucherDate without float drift or mutation', () => {
    expect(VOUCHER_RECOVERY_SORT_KEYS).toEqual(['newestReversed', 'largestAmount', 'voucherDate']);

    const hugePlusOne = makeItem({
      id: '0190a000-0000-7000-8000-000000000101',
      reference: 'INV-HUGE-1',
      amount: '10000000000000000001',
      voucherDate: '2026-10-01',
      reversedDate: '2026-11-10',
      reversedAt: '2026-11-10T09:00:00.000Z',
    });
    const hugeBase = makeItem({
      id: '0190a000-0000-7000-8000-000000000102',
      reference: 'INV-HUGE-0',
      amount: '10000000000000000000',
      voucherDate: '2026-11-18',
      reversedDate: '2026-11-22',
      reversedAt: '2026-11-22T12:00:00.000Z',
    });
    const smallNewestVoucher = makeItem({
      id: '0190a000-0000-7000-8000-000000000103',
      reference: 'INV-SMALL',
      amount: '250.75',
      currency: 'USD',
      voucherDate: '2026-11-25',
      reversedDate: '2026-11-22',
      reversedAt: '2026-11-22T18:30:00.000Z',
    });

    const input = [hugeBase, smallNewestVoucher, hugePlusOne];
    const snapshot = [...input];

    expect(sortVoucherRecoveryItems(input, 'largestAmount').map((i) => i.reference)).toEqual([
      'INV-HUGE-1',
      'INV-HUGE-0',
      'INV-SMALL',
    ]);
    expect(sortVoucherRecoveryItems(input, 'newestReversed').map((i) => i.reference)).toEqual([
      'INV-SMALL',
      'INV-HUGE-0',
      'INV-HUGE-1',
    ]);
    expect(sortVoucherRecoveryItems(input, 'voucherDate').map((i) => i.reference)).toEqual([
      'INV-SMALL',
      'INV-HUGE-0',
      'INV-HUGE-1',
    ]);
    // Input array was never mutated
    expect(input).toEqual(snapshot);

    // Identical instants in different timezone representations fall through to amount tie-breaker
    const sameInstantUtc = makeItem({
      id: '0190a000-0000-7000-8000-000000000104',
      reference: 'INV-SAME-SMALL',
      amount: '100',
      reversedDate: '2026-11-22',
      reversedAt: '2026-11-22T08:00:00.000Z',
    });
    const sameInstantPlus7 = makeItem({
      id: '0190a000-0000-7000-8000-000000000105',
      reference: 'INV-SAME-BIG',
      amount: '500',
      reversedDate: '2026-11-22',
      reversedAt: '2026-11-22T15:00:00.000+07:00',
    });
    expect(
      sortVoucherRecoveryItems([sameInstantUtc, sameInstantPlus7], 'newestReversed').map(
        (i) => i.reference,
      ),
    ).toEqual(['INV-SAME-BIG', 'INV-SAME-SMALL']);
  });

  it('uses local calendar ISO date for Global org CSV filenames while preserving vietnamToday() for VN orgs', () => {
    const sampleInstant = new Date('2026-12-25T18:30:00.000Z');
    const expectedLocal = `${String(sampleInstant.getFullYear()).padStart(4, '0')}-${String(
      sampleInstant.getMonth() + 1,
    ).padStart(2, '0')}-${String(sampleInstant.getDate()).padStart(2, '0')}`;
    const expectedVn = vietnamToday(sampleInstant);

    expect(
      resolveVoucherRecoveryCsvDate({ isGlobalPack: true, now: sampleInstant }),
    ).toBe(expectedLocal);
    expect(
      resolveVoucherRecoveryCsvDate({ isGlobalPack: false, now: sampleInstant }),
    ).toBe(expectedVn);
    expect(
      resolveVoucherRecoveryCsvDate({ now: sampleInstant }),
    ).toBe(expectedVn);

    expect(
      voucherRecoveryCsvFilename({
        orgSlug: 'acme-global',
        days: 90,
        kind: 'all',
        isGlobalPack: true,
        now: sampleInstant,
      }),
    ).toBe(`acme-global-voucher-recovery-all-90d-${expectedLocal}.csv`);

    expect(
      voucherRecoveryCsvFilename({
        orgSlug: 'vn-co',
        days: 30,
        kind: 'document',
        isGlobalPack: false,
        now: sampleInstant,
      }),
    ).toBe(`vn-co-voucher-recovery-document-30d-${expectedVn}.csv`);

    // Invalid calendar dates like Feb 31 safely fall back instead of leaking into filenames
    expect(
      resolveVoucherRecoveryCsvDate({
        isGlobalPack: true,
        dateStr: '2026-02-31',
        now: sampleInstant,
      }),
    ).toBe(expectedLocal);
  });
});

describe('VoucherRecoveryPage tenant hardening, state reset, exposure strip, synced sort, and UX gate (#12876)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    testState.qc.clear();
    testState.slug = 'org-alpha';
    testState.entityReady = true;
    testState.legalEntityId = '0190a000-0000-7000-8000-000000000001';
    testState.orgData = { slug: 'org-alpha', localizationPack: 'vn', baseCurrency: 'VND' };
    testState.orgShouldThrow = false;
    testState.orgFetchCount = 0;
    testState.recoveryFetchCount = 0;
    testState.recoveryByScope.clear();
    testState.navigateSpy.mockReset();
    testState.savePrefillSpy.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  it('fails closed on orgMatchesSlug mismatch and handles org.get error with clean retry recovery', async () => {
    const secretItem = makeItem({
      id: '0190a000-0000-7000-8000-000000000999',
      reference: 'SECRET-OTHER-ORG',
      partyName: 'Confidential Other Org',
      amount: '99999999',
    });

    // Stale cache from another org ("org-other") while route slug is "org-alpha"
    testState.slug = 'org-alpha';
    testState.orgData = { slug: 'org-other', localizationPack: 'vn', baseCurrency: 'VND' };
    testState.qc.setQueryData(['org', 'get'], testState.orgData);
    testState.qc.setQueryData(
      [
        'financeRecovery',
        'voidedList',
        { days: 90, kind: 'all', limit: 200, legalEntityId: testState.legalEntityId },
      ],
      makeSeedResult([secretItem]),
    );

    const mismatchHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <VoucherRecoveryPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(mismatchHtml).toContain('data-testid="recovery-loading-state"');
    expect(mismatchHtml).not.toContain('SECRET-OTHER-ORG');
    expect(mismatchHtml).not.toContain('Confidential Other Org');
    expect(testState.recoveryFetchCount).toBe(0);
    expect(testState.savePrefillSpy).not.toHaveBeenCalled();

    // org.get error renders clean error state and retry button refetches org.get
    testState.qc.clear();
    testState.orgShouldThrow = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <VoucherRecoveryPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    expect(findByTestId(rootNode, 'recovery-error-state')).not.toBeNull();
    expect(findByTestId(rootNode, 'recovery-error-state')!.textContent).toContain(
      en.voucherRecovery.errorLoadingOrg,
    );
    expect(testState.recoveryFetchCount).toBe(0);

    // Retry recovers when org.get succeeds
    testState.orgShouldThrow = false;
    testState.orgData = { slug: 'org-alpha', localizationPack: 'vn', baseCurrency: 'VND' };
    const alphaItem = makeItem({ reference: 'PC-ALPHA-001' });
    testState.recoveryByScope.set(`org-alpha:${testState.legalEntityId}`, makeSeedResult([alphaItem]));

    await act(async () => {
      clickNode(findByTestId(rootNode, 'recovery-retry-btn')!);
    });

    expect(findByTestId(rootNode, `recovery-item-cash_voucher-${alphaItem.id}`)).not.toBeNull();
    expect(testState.recoveryFetchCount).toBeGreaterThanOrEqual(1);

    // Recreate on matched org calls saveLyVoucherPrefill and navigates
    await act(async () => {
      clickNode(findByTestId(rootNode, `recovery-recreate-${alphaItem.id}`)!);
    });
    expect(testState.savePrefillSpy).toHaveBeenCalledTimes(1);
    expect(testState.savePrefillSpy.mock.calls[0]?.[0]).toBe('org-alpha');
    expect(testState.navigateSpy).toHaveBeenCalledWith({
      to: '/$slug/vouchers',
      params: { slug: 'org-alpha' },
    });

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('synchronously resets days, activeKind, searchQuery, sortBy, copiedId, and csvStatus on [slug, legalEntityId] change', async () => {
    vi.useFakeTimers();
    const docItem = makeItem({
      id: '0190a000-0000-7000-8000-000000000201',
      kind: 'document',
      direction: 'sale',
      voucherType: null,
      cashAccount: null,
      reference: 'HD-ENT1-001',
      partyName: 'Công ty An Khang',
      amount: '5000000',
    });
    const entity2Item = makeItem({
      id: '0190a000-0000-7000-8000-000000000202',
      kind: 'cash_voucher',
      reference: 'PC-ENT2-001',
      partyName: 'Chi nhánh Miền Nam',
      amount: '1200000',
    });
    const orgBetaItem = makeItem({
      id: '0190a000-0000-7000-8000-000000000203',
      kind: 'cash_voucher',
      reference: 'PC-BETA-001',
      partyName: 'Beta Corp',
      amount: '300.00',
      currency: 'USD',
    });

    const entity1Id = '0190a000-0000-7000-8000-000000000001';
    const entity2Id = '0190a000-0000-7000-8000-000000000002';
    testState.legalEntityId = entity1Id;
    testState.recoveryByScope.set(`org-alpha:${entity1Id}`, makeSeedResult([docItem], entity1Id));
    testState.recoveryByScope.set(`org-alpha:${entity2Id}`, makeSeedResult([entity2Item], entity2Id));
    testState.recoveryByScope.set(`org-beta:${entity2Id}`, makeSeedResult([orgBetaItem], entity2Id));
    testState.qc.setQueryData(['org', 'get'], testState.orgData);
    testState.qc.setQueryData(
      ['financeRecovery', 'voidedList', { days: 90, kind: 'all', limit: 200, legalEntityId: entity1Id }],
      makeSeedResult([docItem], entity1Id),
    );
    testState.qc.setQueryData(
      ['financeRecovery', 'voidedList', { days: 180, kind: 'all', limit: 200, legalEntityId: entity1Id }],
      makeSeedResult([docItem], entity1Id),
    );

    const origNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: writeTextSpy } },
      configurable: true,
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reset-test');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreate(tag) as unknown as FakeDomNode & { click?: () => void };
      if (tag.toLowerCase() === 'a') node.click = vi.fn();
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    try {
      const renderPage = async () => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={testState.qc}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <VoucherRecoveryPage />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      };

      await renderPage();
      const rootNode = container as unknown as FakeDomNode;

      // Dirty all local state on entity 1
      await act(async () => {
        setSelectValue(findByTestId(rootNode, 'recovery-days-select')!, '180');
        clickNode(findByTestId(rootNode, 'recovery-tab-document')!);
        setInputValue(findByTestId(rootNode, 'recovery-search-input')!, 'an khang');
        setSelectValue(findByTestId(rootNode, 'recovery-sort-select')!, 'largestAmount');
      });
      await act(async () => {
        clickNode(findByTestId(rootNode, 'recovery-export-csv')!);
        clickNode(findByTestId(rootNode, `recovery-recreate-${docItem.id}`)!);
      });

      expect(selectedOptionValue(findByTestId(rootNode, 'recovery-days-select')!)).toBe('180');
      expect(findByTestId(rootNode, 'recovery-tab-document')!.getAttribute('aria-selected')).toBe('true');
      expect(findByTestId(rootNode, 'recovery-search-input')!.value).toBe('an khang');
      expect(selectedOptionValue(findByTestId(rootNode, 'recovery-sort-select')!)).toBe('largestAmount');
      expect(findByTestId(rootNode, 'recovery-csv-status')).not.toBeNull();
      expect(findByTestId(rootNode, `recovery-recreate-${docItem.id}`)!.textContent).toContain(
        en.voucherRecovery.recreateCopied,
      );

      // Switch legalEntityId -> all local state resets synchronously
      testState.legalEntityId = entity2Id;
      testState.qc.setQueryData(
        ['financeRecovery', 'voidedList', { days: 90, kind: 'all', limit: 200, legalEntityId: entity2Id }],
        makeSeedResult([entity2Item], entity2Id),
      );
      await renderPage();

      expect(selectedOptionValue(findByTestId(rootNode, 'recovery-days-select')!)).toBe('90');
      expect(findByTestId(rootNode, 'recovery-tab-all')!.getAttribute('aria-selected')).toBe('true');
      expect(findByTestId(rootNode, 'recovery-search-input')!.value).toBe('');
      expect(selectedOptionValue(findByTestId(rootNode, 'recovery-sort-select')!)).toBe('newestReversed');
      expect(findByTestId(rootNode, 'recovery-csv-status')).toBeNull();
      expect(findByTestId(rootNode, `recovery-item-cash_voucher-${entity2Item.id}`)).not.toBeNull();

      // Dirty state again, then switch tenant slug -> fails closed until org.get matches, with reset state
      await act(async () => {
        setInputValue(findByTestId(rootNode, 'recovery-search-input')!, 'mien nam');
        setSelectValue(findByTestId(rootNode, 'recovery-sort-select')!, 'voucherDate');
        clickNode(findByTestId(rootNode, 'recovery-export-csv')!);
      });
      expect(findByTestId(rootNode, 'recovery-csv-status')).not.toBeNull();

      testState.slug = 'org-beta';
      await renderPage();
      // Stale org-alpha still in org.get -> fail closed, no entity2Item leaked, controls reset & disabled
      expect(findByTestId(rootNode, 'recovery-loading-state')).not.toBeNull();
      expect(findByTestId(rootNode, `recovery-item-cash_voucher-${entity2Item.id}`)).toBeNull();
      expect(findByTestId(rootNode, 'recovery-search-input')!.value).toBe('');
      expect(selectedOptionValue(findByTestId(rootNode, 'recovery-sort-select')!)).toBe('newestReversed');
      expect(findByTestId(rootNode, 'recovery-csv-status')).toBeNull();
      expect(findByTestId(rootNode, 'recovery-export-csv')!.disabled).toBe(true);

      // Sync org.get to org-beta -> beta rows load cleanly
      testState.orgData = { slug: 'org-beta', localizationPack: 'global', baseCurrency: 'USD' };
      testState.qc.setQueryData(['org', 'get'], testState.orgData);
      testState.qc.setQueryData(
        ['financeRecovery', 'voidedList', { days: 90, kind: 'all', limit: 200, legalEntityId: entity2Id }],
        makeSeedResult([orgBetaItem], entity2Id),
      );
      await renderPage();
      expect(findByTestId(rootNode, `recovery-item-cash_voucher-${orgBetaItem.id}`)).not.toBeNull();

      vi.advanceTimersByTime(VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS);
    } finally {
      if (origNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', origNavigatorDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
      await act(async () => {
        root.unmount();
      });
      harness.setMountedRoot(null);
    }
  });

  it('renders multi-currency exposure strip, syncs sort order 1:1 with CSV export, reads live search on click, and uses Global local calendar date', async () => {
    vi.useFakeTimers();
    testState.slug = 'global-co';
    testState.orgData = { slug: 'global-co', localizationPack: 'global', baseCurrency: 'USD' };
    testState.qc.setQueryData(['org', 'get'], testState.orgData);

    const usdBig = makeItem({
      id: '0190a000-0000-7000-8000-000000000301',
      reference: 'INV-USD-BIG',
      amount: '2500.50',
      currency: 'USD',
      voucherDate: '2026-10-05',
      reversedDate: '2026-11-10',
      reversedAt: '2026-11-10T10:00:00.000Z',
      partyName: 'Acme Corp',
    });
    const kwdMid = makeItem({
      id: '0190a000-0000-7000-8000-000000000302',
      reference: 'INV-KWD-MID',
      amount: '125.750',
      currency: 'KWD',
      voucherDate: '2026-11-24',
      reversedDate: '2026-11-25',
      reversedAt: '2026-11-25T14:00:00.000Z',
      partyName: 'Kuwait Trading',
    });
    const jpySmall = makeItem({
      id: '0190a000-0000-7000-8000-000000000303',
      reference: 'INV-JPY-TOP',
      amount: '90000',
      currency: 'JPY',
      voucherDate: '2026-11-12',
      reversedDate: '2026-11-18',
      reversedAt: '2026-11-18T11:00:00.000Z',
      partyName: 'Tokyo Supplies',
    });

    const seeded = makeSeedResult([usdBig, kwdMid, jpySmall]);
    testState.recoveryByScope.set(`global-co:${testState.legalEntityId}`, seeded);
    testState.qc.setQueryData(
      [
        'financeRecovery',
        'voidedList',
        { days: 90, kind: 'all', limit: 200, legalEntityId: testState.legalEntityId },
      ],
      seeded,
    );

    const capturedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return `blob:global-csv-${String(capturedBlobs.length)}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    let lastAnchor: (FakeDomNode & { download?: string; click?: () => void }) | null = null;
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreate(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = vi.fn();
        lastAnchor = node;
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <VoucherRecoveryPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;

    // Exposure strip shows all 3 currencies grouped cleanly
    expect(findByTestId(rootNode, 'recovery-exposure-total-currency-USD')).not.toBeNull();
    expect(findByTestId(rootNode, 'recovery-exposure-total-currency-KWD')).not.toBeNull();
    expect(findByTestId(rootNode, 'recovery-exposure-total-currency-JPY')).not.toBeNull();
    expect(findByTestId(rootNode, 'recovery-exposure-total-currency-KWD')!.textContent).toContain('125.750');

    const getDisplayedItemIds = () => {
      const list = findByTestId(rootNode, 'recovery-items-list')!;
      return findAllNodes(list, (n) => (n.getAttribute('data-testid') ?? '').startsWith('recovery-item-')).map(
        (n) => n.getAttribute('data-testid'),
      );
    };

    // Default sort (newestReversed): kwdMid (11-25) -> jpySmall (11-18) -> usdBig (11-10)
    expect(getDisplayedItemIds()).toEqual([
      `recovery-item-cash_voucher-${kwdMid.id}`,
      `recovery-item-cash_voucher-${jpySmall.id}`,
      `recovery-item-cash_voucher-${usdBig.id}`,
    ]);

    // Switch sort to largestAmount: jpySmall (90000) -> usdBig (2500.50) -> kwdMid (125.750)
    await act(async () => {
      setSelectValue(findByTestId(rootNode, 'recovery-sort-select')!, 'largestAmount');
    });
    expect(getDisplayedItemIds()).toEqual([
      `recovery-item-cash_voucher-${jpySmall.id}`,
      `recovery-item-cash_voucher-${usdBig.id}`,
      `recovery-item-cash_voucher-${kwdMid.id}`,
    ]);

    // Export CSV -> row order matches largestAmount 1:1 AND filename uses Global local calendar ISO date
    await act(async () => {
      clickNode(findByTestId(rootNode, 'recovery-export-csv')!);
    });
    const expectedGlobalDate = resolveVoucherRecoveryCsvDate({ isGlobalPack: true });
    expect((lastAnchor as { download?: string } | null)?.download).toBe(
      `global-co-voucher-recovery-all-90d-${expectedGlobalDate}.csv`,
    );

    const firstCsvBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
    expect(Array.from(firstCsvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const firstCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(firstCsvBytes);
    expect(firstCsv.startsWith(VOUCHER_RECOVERY_CSV_UTF8_BOM)).toBe(true);
    const dataRows = firstCsv.slice(1).split('\r\n').slice(1);
    expect(dataRows[0]).toContain('"INV-JPY-TOP"');
    expect(dataRows[1]).toContain('"INV-USD-BIG"');
    expect(dataRows[2]).toContain('"INV-KWD-MID"');

    // Live synchronous DOM search read at CSV click time (without waiting for state re-render)
    const searchInput = findByTestId(rootNode, 'recovery-search-input')!;
    fakeValueSetter.call(searchInput, 'kuwait');
    await act(async () => {
      clickNode(findByTestId(rootNode, 'recovery-export-csv')!);
    });
    const liveCsvBytes = new Uint8Array(await capturedBlobs[1]!.arrayBuffer());
    const liveCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(liveCsvBytes);
    const liveRows = liveCsv.slice(1).split('\r\n').slice(1);
    expect(liveRows).toHaveLength(1);
    expect(liveRows[0]).toContain('"INV-KWD-MID"');

    // Normal search input filters exposure strip (filtered changes, total stays unchanged)
    await act(async () => {
      setInputValue(searchInput, 'acme');
    });
    expect(findByTestId(rootNode, 'recovery-exposure-filtered-currency-USD')).not.toBeNull();
    expect(findByTestId(rootNode, 'recovery-exposure-filtered-currency-KWD')).toBeNull();
    expect(findByTestId(rootNode, 'recovery-exposure-total-currency-KWD')).not.toBeNull();

    vi.advanceTimersByTime(VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS);
    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('enforces WCAG 2.5.3 Label-in-Name verbatim visible-text prefix in EN & VI, responsive classes, and AGPL/Vy-only guardrails', () => {
    const item = makeItem({ reference: 'PC-2026-777' });
    const seeded = makeSeedResult([item]);
    testState.qc.setQueryData(['org', 'get'], testState.orgData);
    testState.qc.setQueryData(
      [
        'financeRecovery',
        'voidedList',
        { days: 90, kind: 'all', limit: 200, legalEntityId: testState.legalEntityId },
      ],
      seeded,
    );

    for (const locale of ['en', 'vi'] as const) {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <VoucherRecoveryPage />
          </IntlProvider>
        </QueryClientProvider>,
      );

      // Verify every text-labelled button/link with aria-label starts verbatim with its visible text (WCAG 2.5.3);
      // icon-only InfoPopover triggers intentionally carry no visible text and are labelled via aria-label (WCAG 4.1.2).
      const labelledControls = [
        ...html.matchAll(/<(button|a)\b([^>]*aria-label="([^"]+)"[^>]*)>([\s\S]*?)<\/\1>/g),
      ].filter((match) => !match[2]!.includes('data-slot="info-popover-trigger"'));
      expect(labelledControls.length).toBeGreaterThanOrEqual(3);
      for (const match of labelledControls) {
        const ariaLabel = match[3]!.trim();
        const visibleText = match[4]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        expect(visibleText.length).toBeGreaterThan(0);
        expect(ariaLabel.startsWith(visibleText)).toBe(true);
      }

      // Desktop 1440px / Mobile 375px layout hygiene
      expect(html).toContain('data-testid="recovery-exposure-strip"');
      expect(html).toContain('grid-cols-1 sm:grid-cols-2');
      expect(html).toContain('basis-full sm:w-auto sm:flex-1 sm:basis-0');
      expect(html).toContain('data-testid="recovery-sort-select"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('tabular-nums');
      expect(html).toContain('break-words');
    }

    // Full EN/VI i18n parity, zero em dashes, zero coworker chat / vendor strings
    const enLeaves = collectLeafEntries(en.voucherRecovery as Record<string, unknown>);
    const viLeaves = collectLeafEntries(viMessages.voucherRecovery as Record<string, unknown>);
    expect(viLeaves.map(([k]) => k)).toEqual(enLeaves.map(([k]) => k));
    for (let i = 0; i < enLeaves.length; i += 1) {
      const [, enVal] = enLeaves[i]!;
      const [, viVal] = viLeaves[i]!;
      expect(placeholdersOf(viVal)).toEqual(placeholdersOf(enVal));
      expect(enVal).not.toContain('\u2014');
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|An Nhàn|\bDOS\b/i);
      expect(viVal).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|An Nhàn|\bDOS\b/i);
    }

    // Source-level erasable TS & guardrail checks
    const routeSrc = readFileSync(
      resolve(import.meta.dirname, '../src/routes/voucher-recovery.tsx'),
      'utf8',
    );
    const libSrc = readFileSync(
      resolve(import.meta.dirname, '../src/lib/voucher-recovery-csv.ts'),
      'utf8',
    );
    for (const src of [routeSrc, libSrc]) {
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/\benum\s+\w+|\bnamespace\s+\w+/);
      expect(src).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|An Nhàn|\bDOS\b/);
    }
  });
});
