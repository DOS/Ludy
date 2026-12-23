// SPDX-License-Identifier: AGPL-3.0-only
// UI, pure helper, keyboard navigation, currency-safety, Dy stock badge, and 1:1 EN/VI copy tests
// for Finance stock catalog picker in Quote Editor (#11934).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUOTE_STOCK_CATALOG_PAGE_SIZE,
  type Quote,
  type QuoteStockCatalogItem,
  type QuoteStockCatalogResult,
  type QuoteSuggested,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  suggest: vi.fn(),
  saveCalls: [] as unknown[],
  stockCatalogFetcher: null as ((input: Record<string, unknown>) => Promise<QuoteStockCatalogResult>) | null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, ...rest }: { children?: unknown }) => <a {...(rest as object)}>{children as never}</a>,
}));

vi.mock('../src/components/linked-meetings.tsx', () => ({
  meetingsInstalled: () => false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () => {
              const route = path.join('.');
              if (route === 'crm.quotes.stockCatalog' && testState.stockCatalogFetcher) {
                return testState.stockCatalogFetcher((opts?.input ?? {}) as Record<string, unknown>);
              }
              return Promise.reject(new Error('not fetched'));
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: { onSuccess?: (data: unknown) => void }) => ({
            mutationFn: async (input: unknown) => {
              if (path.join('.') === 'crm.quotes.save') {
                testState.saveCalls.push(input);
              }
              opts?.onSuccess?.({});
              return {};
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      crm: {
        quotes: {
          suggest: (...args: unknown[]) => testState.suggest(...args),
        },
      },
    },
    queryClient: testState.client,
    errorMessage: (e: unknown) => String(e),
    apiFetch: () => Promise.reject(new Error('not fetched')),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { QuoteStockPicker, buildStockLineDraft, computeLineStockWarning, isStockOutOfStock } = await import(
  '../src/components/quote-stock-picker.tsx'
);
const { QuoteEditor, QuoteSuggestions } = await import('../src/components/deal-quotes.tsx');

const PARTY_ID = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f01';
const DEAL_ID = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f02';
const QUOTE_ID = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f03';
const ITEM_1: QuoteStockCatalogItem = {
  id: '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f11',
  sku: 'BANH-01',
  name: 'Bánh trung thu',
  unit: 'hộp',
  onHand: '12',
  lastSoldPrice: '120000',
  currency: 'VND',
  provisional: true,
};
const ITEM_2: QuoteStockCatalogItem = {
  id: '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f22',
  sku: 'TRA-02',
  name: 'Trà sen cao cấp',
  unit: 'hộp',
  onHand: '0',
  lastSoldPrice: '45.5',
  currency: 'USD',
  provisional: true,
};

const domHarness = createScopedDomHarness();

beforeEach(() => {
  testState.client.clear();
  testState.suggest.mockReset();
  testState.saveCalls = [];
  testState.stockCatalogFetcher = null;
  setActiveLocale('vi');
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  setActiveLocale('vi');
});

function setCatalogData(currency: string, result: QuoteStockCatalogResult) {
  testState.client.setQueryData(
    [
      'crm',
      'quotes',
      'stockCatalog',
      {
        partyId: PARTY_ID,
        currency,
        limit: QUOTE_STOCK_CATALOG_PAGE_SIZE,
        offset: 0,
      },
    ],
    result,
  );
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('Quote stock picker helpers (#11934)', () => {
  it('fills unitPrice only when last-sold currency matches quote currency and surfaces mismatch context otherwise', () => {
    const matchedVnd = buildStockLineDraft(ITEM_1, 'VND', '8%');
    expect(matchedVnd).toMatchObject({
      stockItemId: ITEM_1.id,
      stockSku: 'BANH-01',
      stockUnit: 'hộp',
      description: 'Bánh trung thu',
      unit: 'hộp',
      quantity: '1',
      unitPrice: '120000',
      vatRate: '8%',
      stockOnHand: '12',
      stockWarning: null,
      stockPriceCurrency: 'VND',
      stockPriceMismatch: null,
    });

    // VND last-sold price must NEVER silently paste into a USD quote.
    const mismatchUsd = buildStockLineDraft(ITEM_1, 'USD', '0%');
    expect(mismatchUsd.unitPrice).toBe('');
    expect(mismatchUsd.stockPriceCurrency).toBeNull();
    expect(mismatchUsd.stockPriceMismatch).toEqual({ price: '120000', currency: 'VND' });

    // USD last-sold price must NEVER silently paste into a VND quote, and out-of-stock flag triggers.
    const mismatchVnd = buildStockLineDraft(ITEM_2, 'VND', '10%');
    expect(mismatchVnd.unitPrice).toBe('');
    expect(mismatchVnd.stockPriceMismatch).toEqual({ price: '45.5', currency: 'USD' });
    expect(mismatchVnd.stockWarning).toBe('out_of_stock');

    // Matching USD quote populates decimal string cleanly.
    const matchedUsd = buildStockLineDraft(ITEM_2, 'USD', '0%');
    expect(matchedUsd.unitPrice).toBe('45.5');
    expect(matchedUsd.stockPriceMismatch).toBeNull();

    // Null lastSoldPrice leaves unitPrice empty with no mismatch notice.
    const noPrice = buildStockLineDraft({ ...ITEM_1, lastSoldPrice: null, currency: null }, 'VND', '10%');
    expect(noPrice.unitPrice).toBe('');
    expect(noPrice.stockPriceMismatch).toBeNull();
  });

  it('computes decimal-safe stock availability warnings', () => {
    expect(isStockOutOfStock('0')).toBe(true);
    expect(isStockOutOfStock('-2.5')).toBe(true);
    expect(isStockOutOfStock('0.5')).toBe(false);
    expect(computeLineStockWarning('2.5', '2.25')).toBe('low_stock');
    expect(computeLineStockWarning('2.25', '2.25')).toBeNull();
    expect(computeLineStockWarning('1', '0')).toBe('out_of_stock');
    expect(computeLineStockWarning('1', '-1')).toBe('out_of_stock');
    expect(computeLineStockWarning('1', null)).toBeNull();
  });
});

describe('QuoteStockPicker UI & keyboard accessibility (#11934)', () => {
  it('renders SKU, provisional stock badge, currency-safe prices, and 44px touch targets; hides cleanly when Finance is off', () => {
    setActiveLocale('vi');
    setCatalogData('VND', {
      financeEnabled: false,
      orgBaseCurrency: 'VND',
      items: [],
      hasMore: false,
    });
    const offHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.client}>
        <I18nProvider>
          <QuoteStockPicker partyId={PARTY_ID} currency="VND" room={10} onInsert={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(offHtml).toBe('');

    setCatalogData('VND', {
      financeEnabled: true,
      orgBaseCurrency: 'VND',
      items: [],
      hasMore: false,
    });
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.client}>
        <I18nProvider>
          <QuoteStockPicker partyId={PARTY_ID} currency="VND" room={10} onInsert={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain('data-testid="quote-stock-picker-empty"');
    expect(emptyHtml).toContain(viMessages.quotes.stockPicker.emptyCatalog);

    setCatalogData('VND', {
      financeEnabled: true,
      orgBaseCurrency: 'VND',
      items: [ITEM_1, ITEM_2],
      hasMore: false,
    });
    const populatedHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.client}>
        <I18nProvider>
          <QuoteStockPicker partyId={PARTY_ID} currency="VND" room={10} onInsert={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(populatedHtml).toContain('role="combobox"');
    expect(populatedHtml).toContain('role="listbox"');
    expect(populatedHtml).toContain('role="option"');
    expect(populatedHtml).toContain('min-h-11');
    expect(populatedHtml).toContain('BANH-01');
    expect(populatedHtml).toContain('TRA-02');
    expect(populatedHtml).toContain('data-testid="quote-stock-picker-price"');
    expect(populatedHtml).toContain('data-testid="quote-stock-picker-currency-mismatch"');
    expect(populatedHtml).toContain(viMessages.quotes.stockPicker.outOfStockProvisional);
    expect(populatedHtml).not.toContain('unitCost');
    expect(populatedHtml).not.toContain('margin');
    expect(populatedHtml).not.toContain('Hỏi Dy');
  });

  it('supports keyboard ArrowDown + Enter selection without submitting parent form', async () => {
    setActiveLocale('en');
    setCatalogData('VND', {
      financeEnabled: true,
      orgBaseCurrency: 'VND',
      items: [ITEM_1, ITEM_2],
      hasMore: false,
    });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const onInsert = vi.fn();
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <QuoteStockPicker partyId={PARTY_ID} currency="VND" room={10} onInsert={onInsert} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });

    const input = container.querySelector('[data-testid="quote-stock-picker-search"]');
    expect(input).not.toBeNull();
    const getProps = (node: FakeDomNode) =>
      Object.entries(node as unknown as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'))?.[1] as
        | { onKeyDown?: (e: { key: string; preventDefault: () => void }) => void }
        | undefined;

    let prevented = false;
    await act(async () => {
      getProps(input!)?.onKeyDown?.({ key: 'ArrowDown', preventDefault: () => { prevented = true; } });
    });
    expect(prevented).toBe(true);

    let enterPrevented = false;
    await act(async () => {
      getProps(input!)?.onKeyDown?.({ key: 'Enter', preventDefault: () => { enterPrevented = true; } });
    });
    expect(enterPrevented).toBe(true);
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onInsert).toHaveBeenCalledWith(ITEM_2);

    await act(async () => {
      root.unmount();
    });
  });

  it('ignores Enter and hides stale options while search debounce or placeholder fetch is pending', async () => {
    setActiveLocale('en');
    let resolveFiltered: ((value: QuoteStockCatalogResult) => void) | null = null;
    testState.stockCatalogFetcher = (input) => {
      if (input.search === 'TRA-02') {
        return new Promise<QuoteStockCatalogResult>((resolve) => {
          resolveFiltered = resolve;
        });
      }
      return Promise.resolve({
        financeEnabled: true,
        orgBaseCurrency: 'VND',
        items: [ITEM_1, ITEM_2],
        hasMore: false,
      });
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const onInsert = vi.fn();
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <QuoteStockPicker partyId={PARTY_ID} currency="VND" room={10} onInsert={onInsert} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });

    expect(container.querySelectorAll('[data-testid="quote-stock-picker-option"]')).toHaveLength(2);
    const getInputProps = () => {
      const node = container.querySelector('[data-testid="quote-stock-picker-search"]')!;
      return Object.entries(node as unknown as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'))?.[1] as
        | {
            onChange?: (e: { target: { value: string } }) => void;
            onKeyDown?: (e: { key: string; preventDefault: () => void }) => void;
          }
        | undefined;
    };

    // 1. Type "TRA-02" and press Enter immediately (during 200ms debounce): must NOT insert stale ITEM_1.
    await act(async () => {
      getInputProps()?.onChange?.({ target: { value: 'TRA-02' } });
    });
    expect(container.querySelectorAll('[data-testid="quote-stock-picker-option"]')).toHaveLength(0);
    let preventedDuringDebounce = false;
    await act(async () => {
      getInputProps()?.onKeyDown?.({ key: 'Enter', preventDefault: () => { preventedDuringDebounce = true; } });
    });
    expect(preventedDuringDebounce).toBe(true);
    expect(onInsert).not.toHaveBeenCalled();

    // 2. Wait past 200ms debounce while filtered query is still in flight (isPlaceholderData === true): still must NOT insert stale ITEM_1.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
      await flushAsync();
    });
    expect(resolveFiltered).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="quote-stock-picker-option"]')).toHaveLength(0);
    let preventedDuringFetch = false;
    await act(async () => {
      getInputProps()?.onKeyDown?.({ key: 'Enter', preventDefault: () => { preventedDuringFetch = true; } });
    });
    expect(preventedDuringFetch).toBe(true);
    expect(onInsert).not.toHaveBeenCalled();

    // 3. Resolve fresh "TRA-02" results: Enter now inserts ITEM_2.
    await act(async () => {
      resolveFiltered?.({
        financeEnabled: true,
        orgBaseCurrency: 'VND',
        items: [ITEM_2],
        hasMore: false,
      });
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="quote-stock-picker-option"]')).toHaveLength(1);
    await act(async () => {
      getInputProps()?.onKeyDown?.({ key: 'Enter', preventDefault: () => undefined });
    });
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onInsert).toHaveBeenCalledWith(ITEM_2);

    await act(async () => {
      root.unmount();
    });
  });

  it('unlinks stockItemId in QuoteEditor when a saved/reopened stock-linked line unit is changed', async () => {
    setActiveLocale('en');
    const savedQuote: Quote = {
      id: QUOTE_ID,
      dealId: DEAL_ID,
      dealTitle: 'Beverage deal',
      partyId: PARTY_ID,
      partyName: 'Acme Buyer',
      number: null,
      revision: 1,
      revisesId: null,
      status: 'draft',
      expired: false,
      validUntil: '2026-12-31',
      currency: 'VND',
      subtotal: '240000',
      vatAmount: '19200',
      total: '259200',
      lineCount: 1,
      sentAt: null,
      sentVia: null,
      firstViewedAt: null,
      version: 2,
      createdBy: '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f99',
      createdAt: '2026-11-15T02:00:00.000Z',
      updatedAt: '2026-11-15T02:00:00.000Z',
      actorOrigin: 'ui',
      tainted: false,
      notes: null,
      terms: null,
      buyer: null,
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Bottled tea',
          unit: 'chai',
          quantity: '2',
          unitPrice: '120000',
          discountPercent: '0',
          vatRate: '8%',
          amount: '240000',
          vatAmount: '19200',
          stockItemId: ITEM_1.id,
          optional: false,
          selected: true,
        },
      ],
      links: [],
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <QuoteEditor quote={savedQuote} canEdit sent={null} onSent={() => undefined} onClose={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });

    // Saved stock link badge is initially shown on the reopened line.
    expect(container.querySelector('[data-testid="quote-line-stock-sku"]')).not.toBeNull();

    // Locate the unit input ("chai") inside the first quote line.
    const findUnitProps = () => {
      const lineEl = container.querySelector('[data-testid="quote-line"]')!;
      const unitInput = lineEl.querySelectorAll('input')[2];
      return Object.entries(unitInput as unknown as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'))?.[1] as
        | { value?: string; onChange?: (e: { target: { value: string } }) => void; onBlur?: () => void }
        | undefined;
    };
    expect(findUnitProps()?.value).toBe('chai');

    // Clearing and retyping "chai" mid-keystroke must NOT destroy the stock link.
    await act(async () => {
      findUnitProps()?.onChange?.({ target: { value: 'c' } });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-line-stock-sku"]')).toBeNull();
    await act(async () => {
      findUnitProps()?.onChange?.({ target: { value: 'chai' } });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-line-stock-sku"]')).not.toBeNull();

    // Changing to a mismatched unit ("thùng") hides the stock badge and unlinks on blur + submit.
    await act(async () => {
      findUnitProps()?.onChange?.({ target: { value: 'thùng' } });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-line-stock-sku"]')).toBeNull();
    await act(async () => {
      findUnitProps()?.onBlur?.();
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-line-stock-sku"]')).toBeNull();

    // Submitting the form sends stockItemId: null for the edited line.
    const form = container.querySelector('form')!;
    const formProps = Object.entries(form as unknown as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'))?.[1] as
      | { onSubmit?: (e: { preventDefault: () => void; currentTarget: unknown }) => void }
      | undefined;
    await act(async () => {
      formProps?.onSubmit?.({
        preventDefault: () => undefined,
        currentTarget: { querySelectorAll: () => [] },
      });
      await flushAsync();
    });

    expect(testState.saveCalls).toHaveLength(1);
    const savedPayload = testState.saveCalls[0] as { lines: Array<{ unit: string | null; stockItemId: string | null }> };
    expect(savedPayload.lines[0]).toMatchObject({ unit: 'thùng', stockItemId: null });

    await act(async () => {
      root.unmount();
    });
  });

  it('renders Dy stock badges/warnings in QuoteSuggestions and forwards quoteId and stockItemId on Apply', async () => {
    setActiveLocale('en');
    const payload: QuoteSuggested = {
      ai: 'used',
      lines: [
        {
          description: 'Bánh trung thu',
          unit: 'hộp',
          quantity: '15',
          unitPrice: '120000',
          priceFrom: 'earlier',
          vatRate: '8%',
          stockItemId: ITEM_1.id,
          stockSku: ITEM_1.sku,
          stockOnHand: '12',
          stockWarning: 'low_stock',
          stockProvisional: true,
        },
      ],
    };
    testState.suggest.mockResolvedValueOnce(payload);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const onApply = vi.fn();
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <QuoteSuggestions dealId={DEAL_ID} quoteId={QUOTE_ID} room={10} vat="10%" currency="VND" onApply={onApply} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });

    const askBtn = container.querySelector('[data-testid="quote-suggest-ask"]');
    expect(askBtn).not.toBeNull();
    const clickNode = async (node: FakeDomNode) => {
      const props = Object.entries(node as unknown as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'))?.[1] as
        | { onClick?: () => void }
        | undefined;
      await act(async () => {
        props?.onClick?.();
        await flushAsync();
      });
    };

    await clickNode(askBtn!);
    expect(testState.suggest).toHaveBeenCalledWith({ dealId: DEAL_ID, quoteId: QUOTE_ID, currency: 'VND' });
    expect(container.querySelector('[data-testid="quote-suggest-stock-sku"]')?.textContent).toContain('BANH-01');
    expect(container.querySelector('[data-testid="quote-suggest-stock-onhand"]')?.textContent).toContain('12');
    expect(container.querySelector('[data-testid="quote-suggest-stock-warning"]')?.textContent).toContain(
      enMessages.quotes.suggest.stockLowStock,
    );

    const applyBtn = container.querySelector('[aria-label="Use suggested line 1"]');
    expect(applyBtn).not.toBeNull();
    await clickNode(applyBtn!);

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]?.[0]?.[0]).toMatchObject({
      description: 'Bánh trung thu',
      stockItemId: ITEM_1.id,
      stockSku: 'BANH-01',
      stockOnHand: '12',
      stockWarning: 'low_stock',
      suggested: true,
    });

    await act(async () => {
      root.unmount();
    });
  });

  it('maintains 1:1 EN/VI copy parity for stockPicker, Dy stock warnings, and audit command without banned terms', () => {
    expect(Object.keys(enMessages.quotes.stockPicker).sort()).toEqual(
      Object.keys(viMessages.quotes.stockPicker).sort(),
    );
    expect(enMessages.commands.crm.quote.stock_catalog).toBeTruthy();
    expect(viMessages.commands.crm.quote.stock_catalog).toBeTruthy();

    const allStrings = [
      ...Object.values(enMessages.quotes.stockPicker),
      ...Object.values(viMessages.quotes.stockPicker),
      enMessages.quotes.suggest.stockSku,
      enMessages.quotes.suggest.stockOnHandProvisional,
      enMessages.quotes.suggest.stockOutOfStock,
      enMessages.quotes.suggest.stockLowStock,
      viMessages.quotes.suggest.stockSku,
      viMessages.quotes.suggest.stockOnHandProvisional,
      viMessages.quotes.suggest.stockOutOfStock,
      viMessages.quotes.suggest.stockLowStock,
    ];
    for (const s of allStrings) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s.toLowerCase()).not.toContain('assistant');
      expect(s.toLowerCase()).not.toContain('trợ lý');
      expect(s).not.toContain('Hỏi Dy');
    }
  });
});
