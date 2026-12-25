// SPDX-License-Identifier: AGPL-3.0-only
// Unit and UI tests for Wave 21-6 (#12744):
// Low-Stock Reorder Urgency Triage, Live-Edited Supplier & Consolidated PO Reorder CSV,
// Stock Costing Tenant Hardening, 44px Mobile Touch Targets, WCAG 2.5.3, and 1:1 EN/VI i18n Parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday, type StockCostingView, type StockLowItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  STOCK_REORDER_CSV_REVOKE_DELAY_MS,
  STOCK_REORDER_CSV_UTF8_BOM,
  buildStockReorderPoCsv,
  classifyLowStockUrgency,
  criticalCoverThresholdDays,
  downloadStockReorderCsv,
  escapeStockReorderCsvCell,
  filterLowStockByUrgency,
  formatStockReorderDecimalCell,
  getBookCurrencyMinorUnits,
  isValidReorderQuantity,
  neutralizeStockReorderCsvFormula,
  sanitizeStockReorderCsvFilename,
  stockReorderPoCsvFilename,
  summarizeLowStockTriage,
  type StockReorderPoCsvLabels,
} from '../src/lib/stock-reorder-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  lowFetchCount: 0,
  costingFetchCount: 0,
  explainCalls: [] as Array<Record<string, unknown>>,
  saveCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: () => {
                if (joined === 'stock.low') testState.lowFetchCount += 1;
                if (joined === 'stock.costing.get') testState.costingFetchCount += 1;
                return Promise.reject(new Error('not fetched'));
              },
              retryOnMount: false,
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const client = {
    stock: {
      reorderDraft: async () => ({ ai: 'off' as const, supplier: null, text: 'Draft reorder template' }),
      costing: {
        set: async (input: Record<string, unknown>) => {
          testState.saveCalls.push(input);
          return { ok: true };
        },
        explain: async (input: Record<string, unknown>) => {
          testState.explainCalls.push(input);
          return { ai: 'off' as const, explanation: `Deterministic explanation for ${String(input.method)}` };
        },
      },
    },
  };
  return {
    orpc: node([]),
    client,
    queryClient: testState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { LowStock } = await import('../src/components/stock-ai.tsx');
const { StockCostingCard } = await import('../src/components/stock-costing.tsx');

const ENTITY_A = '00000000-0000-4000-8000-0000000000e1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000e2';
const SUPPLIER_1 = '00000000-0000-4000-8000-0000000000a1';
const SUPPLIER_2 = '00000000-0000-4000-8000-0000000000a2';

const LOW_ITEMS: readonly StockLowItem[] = [
  {
    itemId: '00000000-0000-4000-8000-000000000001',
    legalEntityId: ENTITY_A,
    code: 'SKU-OOS',
    name: 'Arabica Beans 1kg',
    unit: 'bag',
    onHand: '0',
    dailyOut: '4.5',
    coverDays: 0,
    suggestedQuantity: '126',
    supplier: { partyId: SUPPLIER_1, name: 'Highland Roasters Co.', email: 'orders@highland.example' },
    byWarehouse: [
      { warehouseId: '00000000-0000-4000-8000-0000000000w1', code: 'MAIN', name: 'Main', onHand: '0' },
      { warehouseId: '00000000-0000-4000-8000-0000000000w2', code: 'NORTH', name: 'North', onHand: '0' },
    ],
  },
  {
    itemId: '00000000-0000-4000-8000-000000000002',
    legalEntityId: ENTITY_A,
    code: 'SKU-CRIT',
    name: '=SUM(A1:A2) Paper Cups',
    unit: 'box',
    onHand: '12.5',
    dailyOut: '3.125',
    coverDays: 4,
    suggestedQuantity: '75.125',
    supplier: { partyId: SUPPLIER_1, name: 'Highland Roasters Co.', email: 'orders@highland.example' },
  },
  {
    itemId: '00000000-0000-4000-8000-000000000003',
    legalEntityId: ENTITY_A,
    code: 'SKU-LOW',
    name: '\u200B+CMD() Oat Milk',
    unit: 'carton',
    onHand: '30',
    dailyOut: '3',
    coverDays: 10,
    suggestedQuantity: '54.875',
    supplier: { partyId: SUPPLIER_2, name: '  -Apex Dairy Ltd', email: null },
  },
];

const EN_CSV_LABELS: StockReorderPoCsvLabels = {
  headers: en.stock.low.csv.headers,
  urgency: en.stock.low.triage.badges,
  unknownSupplier: en.stock.low.noSupplier,
  cappedRowLabel: en.stock.low.csv.cappedRowLabel,
  cappedNotice: 'Showing the first 200 low-stock items.',
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <OrgCurrencyProvider currency={currency}>
        <I18nProvider>{node}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

async function flushDom(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, value: string): void {
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function selectedOptionValue(node: FakeDomNode): string {
  const selected = node.options[node.selectedIndex];
  return selected ? selected.value : node.value;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function collectNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (n: FakeDomNode) => {
    if (predicate(n)) out.push(n);
    for (const child of n.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return collectNodes(root, (n) => n.getAttribute('data-testid') === testId)[0] ?? null;
}

function findAllByTestId(root: FakeDomNode, testId: string): FakeDomNode[] {
  return collectNodes(root, (n) => n.getAttribute('data-testid') === testId);
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out[key] = v;
    else if (v && typeof v === 'object') Object.assign(out, flattenKeys(v as Record<string, unknown>, key));
  }
  return out;
}

function extractPlaceholders(str: string): string[] {
  const names = new Set<string>();
  for (const match of str.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)) {
    names.add(match[1]!);
  }
  return [...names].sort();
}

describe('Low-stock urgency triage & decimal.js engine (#12744)', () => {
  it('classifies out_of_stock, critical, and low deterministically with decimal.js across lead days', () => {
    expect(criticalCoverThresholdDays(14)).toBe(7);
    expect(criticalCoverThresholdDays(7)).toBe(3);
    expect(criticalCoverThresholdDays(1)).toBe(0);

    expect(classifyLowStockUrgency({ onHand: '0', coverDays: 0 }, 14)).toBe('out_of_stock');
    expect(classifyLowStockUrgency({ onHand: '0.000', coverDays: 5 }, 14)).toBe('out_of_stock');
    expect(classifyLowStockUrgency({ onHand: '-3.5', coverDays: 0 }, 14)).toBe('out_of_stock');
    expect(classifyLowStockUrgency({ onHand: '0.5', coverDays: 0 }, 14)).toBe('critical');
    expect(classifyLowStockUrgency({ onHand: '12.5', coverDays: 7 }, 14)).toBe('critical');
    expect(classifyLowStockUrgency({ onHand: '12.5', coverDays: 8 }, 14)).toBe('low');
    expect(classifyLowStockUrgency({ onHand: '10', coverDays: 4 }, 7)).toBe('low');
    expect(classifyLowStockUrgency({ onHand: '10', coverDays: 3 }, 7)).toBe('critical');
  });

  it('filters by urgency pill and computes exact decimal.js totals without JS float drift', () => {
    expect(filterLowStockByUrgency(LOW_ITEMS, 'all', 14)).toHaveLength(3);
    expect(filterLowStockByUrgency(LOW_ITEMS, 'out_of_stock', 14).map((i) => i.code)).toEqual(['SKU-OOS']);
    expect(filterLowStockByUrgency(LOW_ITEMS, 'critical', 14).map((i) => i.code)).toEqual(['SKU-CRIT']);

    const summaryDefault = summarizeLowStockTriage(LOW_ITEMS, 14);
    expect(summaryDefault.totalCount).toBe(3);
    expect(summaryDefault.outOfStockCount).toBe(1);
    expect(summaryDefault.criticalCount).toBe(1);
    expect(summaryDefault.lowCount).toBe(1);
    expect(summaryDefault.supplierCount).toBe(2);
    // Exact decimal.js: 126 + 75.125 + 54.875 = 256, plus per-unit subtotals.
    expect(summaryDefault.totalOrderQuantity).toBe('256');
    expect(summaryDefault.orderQuantityByUnit).toEqual([
      { unit: 'bag', quantity: '126' },
      { unit: 'box', quantity: '75.125' },
      { unit: 'carton', quantity: '54.875' },
    ]);
    expect(summaryDefault.editedCount).toBe(0);
    expect(summaryDefault.invalidQuantityCount).toBe(0);

    const summaryEdited = summarizeLowStockTriage(LOW_ITEMS, 14, {
      [LOW_ITEMS[0]!.itemId]: '200.1',
      [LOW_ITEMS[1]!.itemId]: '0.2',
      [LOW_ITEMS[2]!.itemId]: '0', // invalid zero quantity
    });
    // Exact decimal.js: 200.1 + 0.2 = 200.3 (never 200.30000000000001)
    expect(summaryEdited.totalOrderQuantity).toBe('200.3');
    expect(summaryEdited.editedCount).toBe(3);
    expect(summaryEdited.invalidQuantityCount).toBe(1);

    expect(isValidReorderQuantity('10.123456')).toBe(true);
    expect(isValidReorderQuantity('0')).toBe(false);
    expect(isValidReorderQuantity('0.000000')).toBe(false);
    expect(isValidReorderQuantity('-5')).toBe(false);
    expect(isValidReorderQuantity('=1+1')).toBe(false);
  });

  it('uses ISO 4217 CURRENCY_MINOR_UNITS precision for VND (0dp), USD/EUR (2dp), and KWD (3dp)', () => {
    expect(getBookCurrencyMinorUnits('VND')).toBe(0);
    expect(getBookCurrencyMinorUnits('JPY')).toBe(0);
    expect(getBookCurrencyMinorUnits('USD')).toBe(2);
    expect(getBookCurrencyMinorUnits('EUR')).toBe(2);
    expect(getBookCurrencyMinorUnits('KWD')).toBe(3);

    expect(formatStockReorderDecimalCell('12500.5', 'VND')).toBe('12501');
    expect(formatStockReorderDecimalCell('19.995', 'USD')).toBe('20.00');
    expect(formatStockReorderDecimalCell('4.1235', 'KWD')).toBe('4.124');
    expect(formatStockReorderDecimalCell('-0.00', 'USD')).toBe('0.00');
  });
});

describe('Formula-safe UTF-8 BOM PO Reorder CSV builder (#12744)', () => {
  it('neutralizes leading =, +, -, @, tab, CR, LF, whitespace, and invisible Unicode controls', () => {
    expect(neutralizeStockReorderCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeStockReorderCsvFormula('   +1+1')).toBe("'   +1+1");
    expect(neutralizeStockReorderCsvFormula('\u200B\u3164@CMD')).toBe("'\u200B\u3164@CMD");
    expect(neutralizeStockReorderCsvFormula('\u2800-50')).toBe("'\u2800-50");
    expect(neutralizeStockReorderCsvFormula('\u202E=HYPERLINK("x")')).toBe('\'\u202E=HYPERLINK("x")');
    expect(neutralizeStockReorderCsvFormula('\t=1')).toBe("'\t=1");
    expect(neutralizeStockReorderCsvFormula('\r=1')).toBe("'\r=1");
    expect(neutralizeStockReorderCsvFormula('\n=1')).toBe("'\n=1");
    expect(escapeStockReorderCsvCell('Acme "Co", Ltd')).toBe('"Acme ""Co"", Ltd"');
    expect(formatStockReorderDecimalCell('=1+1')).toBe('"\'=1+1"');
  });

  it('builds UTF-8 BOM CRLF CSV with live edited quantities, book currency, minor-unit totals, and capped notice', () => {
    const csv = buildStockReorderPoCsv({
      items: LOW_ITEMS,
      leadDays: 14,
      bookCurrency: 'USD',
      liveQuantities: {
        [LOW_ITEMS[0]!.itemId]: '150',
        [LOW_ITEMS[1]!.itemId]: '80.5',
      },
      unitCostByItemId: {
        [LOW_ITEMS[0]!.itemId]: '12.345',
      },
      capped: true,
      labels: EN_CSV_LABELS,
    });

    expect(csv.startsWith(STOCK_REORDER_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain('\r\n');
    // Live edited quantity 150 replaces suggested 126; 150 * 12.345 = 1851.75 in USD (2dp).
    expect(csv).toContain(',126,150,"USD",12.35,1851.75,"MAIN: 0 · NORTH: 0",');
    // Formula payloads neutralized in item name & supplier name.
    expect(csv).toContain('"\'=SUM(A1:A2) Paper Cups"');
    expect(csv).toContain('"\'\u200B+CMD() Oat Milk"');
    expect(csv).toContain('"\'  -Apex Dairy Ltd"');
    // Edited qty 80.5 reflected for item 2.
    expect(csv).toContain(',75.125,80.5,"USD",');
    // Capped disclosure row present.
    expect(csv).toContain('"Notice: partial list"');
  });

  it('sanitizes filenames against traversal, BiDi controls, diacritics, and Windows reserved names', () => {
    expect(sanitizeStockReorderCsvFilename('../CON\u202E.csv')).toBe('_con.csv');
    expect(
      stockReorderPoCsvFilename({
        orgSlug: 'Cà Phê / VN',
        supplierName: 'Công ty Đông Dương',
        filter: 'out_of_stock',
      }),
    ).toBe('ca-phe-vn-stock-reorder-po-cong-ty-dong-duong-out-of-stock.csv');
    expect(
      stockReorderPoCsvFilename({
        orgSlug: 'acme-global',
        filter: 'critical',
        capped: true,
      }),
    ).toBe('acme-global-stock-reorder-po-critical-partial.csv');
  });

  it('returns false safely in SSR when document is absent', () => {
    expect(downloadStockReorderCsv('test.csv', 'a,b')).toBe(false);
  });
});

describe('LowStock & StockCostingCard UI, live CSV export, tenant hardening, and a11y (#12744)', () => {
  beforeEach(() => {
    testState.qc.clear();
    testState.lowFetchCount = 0;
    testState.costingFetchCount = 0;
    testState.explainCalls.length = 0;
    testState.saveCalls.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders urgency KPI strip, filter pills, 44px targets, and book currency for both Global (USD) and VN (VND) orgs with zero coworker chat UI', () => {
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'acme-global',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.qc.setQueryData(['stock', 'low', { legalEntityId: ENTITY_A, limit: 200 }], [...LOW_ITEMS]);
    testState.qc.setQueryData(['stock', 'settings', 'get'], { leadDays: 14 });

    const globalHtml = renderStatic(
      <LowStock slug="acme-global" legalEntityId={ENTITY_A} ready canWrite />,
      'en',
      'USD',
    );
    expect(globalHtml).toContain('data-testid="stock-low-triage-kpi"');
    expect(globalHtml).toContain('data-testid="stock-low-filter-all"');
    expect(globalHtml).toContain('data-testid="stock-low-filter-out_of_stock"');
    expect(globalHtml).toContain('data-testid="stock-low-filter-critical"');
    expect(globalHtml).toContain('data-testid="stock-low-export-all-csv"');
    expect(globalHtml).toContain('data-testid="stock-low-export-supplier-csv"');
    expect(globalHtml).toContain('data-testid="stock-low-book-currency">USD<');
    expect(globalHtml).toContain('min-h-11');
    expect(globalHtml).not.toContain('Hỏi Ly');
    expect(globalHtml).not.toContain('An Nhan');

    // VN VND zero-regression.
    testState.qc.clear();
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'vn-cafe',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    testState.qc.setQueryData(['stock', 'low', { legalEntityId: ENTITY_A, limit: 200 }], [...LOW_ITEMS]);
    testState.qc.setQueryData(['stock', 'settings', 'get'], { leadDays: 14 });

    const vnHtml = renderStatic(
      <LowStock slug="vn-cafe" legalEntityId={ENTITY_A} ready canWrite />,
      'vi',
      'VND',
    );
    expect(vnHtml).toContain('data-testid="stock-low-book-currency">VND<');
    expect(vnHtml).toContain('Đã hết hàng');
    expect(vnHtml).toContain('Sắp cạn gấp');
    expect(vnHtml).toContain('Xuất CSV đặt hàng');
    expect(vnHtml).toContain('Xuất CSV nhà cung cấp');
    expect(vnHtml).not.toContain('Hỏi Ly');
  });

  it('fails closed when org slug mismatches or org is pending in both LowStock and StockCostingCard', () => {
    const year = Number(vietnamToday().slice(0, 4));
    const view: StockCostingView = {
      legalEntityId: ENTITY_A,
      fiscalYear: year,
      method: 'fifo',
      locked: false,
      closedMonthsCount: 0,
      firstClosedMonth: null,
      isHousehold: false,
    };

    // Cached stale org from previous tenant.
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'old-tenant',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.qc.setQueryData(['stock', 'low', { legalEntityId: ENTITY_A, limit: 200 }], [...LOW_ITEMS]);
    testState.qc.setQueryData(['stock', 'costing', 'get', { legalEntityId: ENTITY_A, fiscalYear: year }], view);

    expect(
      renderStatic(<LowStock slug="new-tenant" legalEntityId={ENTITY_A} ready canWrite />, 'en', 'USD'),
    ).toBe('');
    expect(
      renderStatic(<StockCostingCard slug="new-tenant" legalEntityId={ENTITY_A} ready canManage />, 'en', 'USD'),
    ).toBe('');

    // Pending org (org.data === undefined) with explicit route slug -> also fails closed.
    testState.qc.removeQueries({ queryKey: ['org', 'get'] });
    expect(
      renderStatic(<LowStock slug="new-tenant" legalEntityId={ENTITY_A} ready canWrite />, 'en', 'USD'),
    ).toBe('');
    expect(
      renderStatic(<StockCostingCard slug="new-tenant" legalEntityId={ENTITY_A} ready canManage />, 'en', 'USD'),
    ).toBe('');
  });

  it('exports consolidated & per-supplier PO CSV with live edited quantities synchronously and resets state on [slug, legalEntityId] switch', async () => {
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const downloaded: Array<{ filename: string; href: string }> = [];
    const blobContents = new Map<string, Promise<string>>();
    const createObjectURL = vi.fn((blob: Blob) => {
      const id = `blob:reorder-${blobContents.size + 1}`;
      blobContents.set(
        id,
        blob.arrayBuffer().then((buf) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf)),
      );
      return id;
    });
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        href?: string;
        download?: string;
        click?: () => void;
      };
      if (tag === 'a') {
        el.click = () => {
          downloaded.push({ filename: String(el.download ?? ''), href: String(el.href ?? '') });
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);

    try {
      setActiveLocale('en');
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      testState.qc.setQueryData(['stock', 'low', { legalEntityId: ENTITY_A, limit: 200 }], [...LOW_ITEMS]);
      testState.qc.setQueryData(['stock', 'low', { legalEntityId: ENTITY_B, limit: 200 }], [
        { ...LOW_ITEMS[0]!, legalEntityId: ENTITY_B },
      ]);
      testState.qc.setQueryData(['stock', 'settings', 'get'], { leadDays: 14 });

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <LowStock slug="acme-global" legalEntityId={ENTITY_A} ready canWrite />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();

      // Edit first SKU quantity from 126 -> 250.5 and verify KPI updates live with decimal.js.
      const qtyInputs = findAllByTestId(container, 'stock-low-quantity');
      expect(qtyInputs).toHaveLength(3);
      await act(async () => setInputValue(qtyInputs[0]!, '250.5'));
      await flushDom();

      // Per-unit decimal.js subtotals shown cleanly (never summing bags + boxes + cartons blindly).
      const orderQtyText = findByTestId(container, 'stock-low-kpi-order-qty')!.textContent;
      expect(orderQtyText).toContain('250.5 bag');
      expect(orderQtyText).toContain('75.125 box');
      expect(orderQtyText).toContain('54.875 carton');
      expect(findByTestId(container, 'stock-low-kpi-edited')!.textContent).toContain('1 edited');

      // Mutate DOM input value right before click without waiting for any async state cycle -> synchronous read!
      fakeValueSetter.call(qtyInputs[0]!, '300.25');
      const exportAllBtn = findByTestId(container, 'stock-low-export-all-csv')!;
      await act(async () => clickNode(exportAllBtn));
      await flushDom();

      expect(downloaded).toHaveLength(1);
      expect(downloaded[0]!.filename).toBe('acme-global-stock-reorder-po.csv');
      const allCsv = await blobContents.get(downloaded[0]!.href)!;
      expect(allCsv.startsWith(STOCK_REORDER_CSV_UTF8_BOM)).toBe(true);
      expect(allCsv).toContain(',126,300.25,"USD",');
      expect(allCsv).toContain('"\'=SUM(A1:A2) Paper Cups"');
      expect(allCsv).toContain('"\'  -Apex Dairy Ltd"');

      // Synchronous DOM read on per-supplier CSV click as well (after React re-rendered controlled inputs on setExportedStatus).
      fakeValueSetter.call(qtyInputs[0]!, '310.75');
      const supplierExportBtns = findAllByTestId(container, 'stock-low-export-supplier-csv');
      expect(supplierExportBtns).toHaveLength(2);
      await act(async () => clickNode(supplierExportBtns[0]!));
      await flushDom();

      expect(downloaded).toHaveLength(2);
      expect(downloaded[1]!.filename).toBe('acme-global-stock-reorder-po-highland-roasters-co.csv');
      const supplierCsv = await blobContents.get(downloaded[1]!.href)!;
      expect(supplierCsv).toContain(',126,310.75,"USD",');
      expect(supplierCsv).not.toContain('SKU-LOW');

      // Deferred Blob URL revoke scheduled.
      expect(
        setTimeoutSpy.mock.calls.some((call) => call[1] === STOCK_REORDER_CSV_REVOKE_DELAY_MS),
      ).toBe(true);

      // Filter to Out of stock -> only 1 item shown.
      const oosPill = findByTestId(container, 'stock-low-filter-out_of_stock')!;
      await act(async () => clickNode(oosPill));
      await flushDom();
      expect(findAllByTestId(container, 'stock-low-item')).toHaveLength(1);
      expect(oosPill.getAttribute('aria-pressed')).toBe('true');

      // Switch legalEntityId -> resets urgency filter back to 'all' and wipes edited quantities!
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <LowStock slug="acme-global" legalEntityId={ENTITY_B} ready canWrite />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();
      expect(findByTestId(container, 'stock-low-filter-all')!.getAttribute('aria-pressed')).toBe('true');
      expect(findByTestId(container, 'stock-low-kpi-edited')).toBeNull();
      expect(findByTestId(container, 'stock-low-kpi-order-qty')!.textContent).toBe('126 bag');

      await act(async () => root.unmount());
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('resets fiscalYear, unsaved method draft, and explanation card on [slug, legalEntityId] switch in StockCostingCard', async () => {
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const currentYear = Number(vietnamToday().slice(0, 4));
    const prevYear = currentYear - 1;
    const viewA: StockCostingView = {
      legalEntityId: ENTITY_A,
      fiscalYear: currentYear,
      method: 'monthly_weighted_average',
      locked: false,
      closedMonthsCount: 0,
      firstClosedMonth: null,
      isHousehold: false,
    };
    const viewAPrev: StockCostingView = { ...viewA, fiscalYear: prevYear };
    const viewB: StockCostingView = {
      legalEntityId: ENTITY_B,
      fiscalYear: currentYear,
      method: 'moving_average',
      locked: false,
      closedMonthsCount: 0,
      firstClosedMonth: null,
      isHousehold: true,
    };

    try {
      setActiveLocale('en');
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      testState.qc.setQueryData(
        ['stock', 'costing', 'get', { legalEntityId: ENTITY_A, fiscalYear: currentYear }],
        viewA,
      );
      testState.qc.setQueryData(
        ['stock', 'costing', 'get', { legalEntityId: ENTITY_A, fiscalYear: prevYear }],
        viewAPrev,
      );
      testState.qc.setQueryData(
        ['stock', 'costing', 'get', { legalEntityId: ENTITY_B, fiscalYear: currentYear }],
        viewB,
      );

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <StockCostingCard slug="acme-global" legalEntityId={ENTITY_A} ready canManage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();

      // Verify >= 44px mobile touch targets on all interactive controls (including NativeSelect wrapper applying [&_select]:min-h-11).
      const yearSelect = findByTestId(container, 'stock-costing-year')!;
      const methodSelect = findByTestId(container, 'stock-costing-method')!;
      const saveBtn = findByTestId(container, 'stock-costing-save')!;
      const explainBtn = findByTestId(container, 'stock-costing-explain-btn')!;
      expect(yearSelect.parentNode!.className).toContain('[&_select]:min-h-11');
      expect(methodSelect.parentNode!.className).toContain('[&_select]:min-h-11');
      expect(saveBtn.className).toContain('min-h-11');
      expect(explainBtn.className).toContain('min-h-11');

      // Change fiscal year, set unsaved draft method to FIFO, and request explanation.
      await act(async () => setSelectValue(yearSelect, String(prevYear)));
      await flushDom();
      await act(async () => setSelectValue(findByTestId(container, 'stock-costing-method')!, 'fifo'));
      await flushDom();
      await act(async () => clickNode(findByTestId(container, 'stock-costing-explain-btn')!));
      await flushDom();

      expect(findByTestId(container, 'stock-costing-explain-card')).not.toBeNull();
      expect(selectedOptionValue(findByTestId(container, 'stock-costing-year')!)).toBe(String(prevYear));
      expect(selectedOptionValue(findByTestId(container, 'stock-costing-method')!)).toBe('fifo');

      // Switch legalEntityId -> fiscalYear resets to currentYear, draft resets to Entity B's saved method, explain card clears!
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <StockCostingCard slug="acme-global" legalEntityId={ENTITY_B} ready canManage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();

      expect(selectedOptionValue(findByTestId(container, 'stock-costing-year')!)).toBe(String(currentYear));
      expect(selectedOptionValue(findByTestId(container, 'stock-costing-method')!)).toBe('moving_average');
      expect(findByTestId(container, 'stock-costing-explain-card')).toBeNull();
      expect(findByTestId(container, 'stock-costing-household-notice')).not.toBeNull();

      await act(async () => root.unmount());
    } finally {
      await dom.teardownScopedDom();
    }
  });
});

describe('1:1 EN/VI i18n parity, WCAG 2.5.3 verbatim prefixes, and copy hygiene (#12744)', () => {
  it('maintains 1:1 key & ICU placeholder parity across stock.low.{triage,csv}', () => {
    const namespaces = [
      ['stock.low.triage', en.stock.low.triage, viMessages.stock.low.triage],
      ['stock.low.csv', en.stock.low.csv, viMessages.stock.low.csv],
    ] as const;

    for (const [name, enNs, viNs] of namespaces) {
      const enFlat = flattenKeys(enNs as unknown as Record<string, unknown>);
      const viFlat = flattenKeys(viNs as unknown as Record<string, unknown>);
      expect(Object.keys(viFlat).sort(), `${name} keys`).toEqual(Object.keys(enFlat).sort());
      for (const [key, enVal] of Object.entries(enFlat)) {
        const viVal = viFlat[key]!;
        expect(enVal.trim().length, `${name}.${key} en`).toBeGreaterThan(0);
        expect(viVal.trim().length, `${name}.${key} vi`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${name}.${key} placeholders`).toEqual(
          extractPlaceholders(enVal),
        );
        expect(enVal, `${name}.${key} en em-dash`).not.toContain('\u2014');
        expect(viVal, `${name}.${key} vi em-dash`).not.toContain('\u2014');
        expect(viVal.length, `${name}.${key} vi <= 140 chars`).toBeLessThanOrEqual(140);
        expect(enVal, `${name}.${key} en no DOS`).not.toMatch(/\b(DOS|An Nhan)\b/i);
        expect(viVal, `${name}.${key} vi no DOS`).not.toMatch(/\b(DOS|An Nhan)\b/i);
      }
    }
  });

  it('enforces WCAG 2.5.3 verbatim visible-text prefix on all CSV export buttons in both EN and VI', () => {
    for (const [locale, catalog] of [
      ['en', en],
      ['vi', viMessages],
    ] as const) {
      const c = catalog.stock.low.csv;
      expect(c.exportAllAria.startsWith(c.exportAll), `${locale} stock.low.csv.exportAllAria`).toBe(true);
      expect(
        c.exportSupplierAria.startsWith(c.exportSupplier),
        `${locale} stock.low.csv.exportSupplierAria`,
      ).toBe(true);
    }
  });
});
