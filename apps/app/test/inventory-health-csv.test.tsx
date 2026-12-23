// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and interactive DOM tests for Inventory Capital Health formula-safe CSV export
// and Global pack UX parity (Wave 12-3, issue #12204).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INVENTORY_PROVISION_LEGAL_CITATION_ID,
  JOURNAL_VOUCHER_COMMAND,
  type FinanceInventoryHealthOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  INVENTORY_HEALTH_CSV_UTF8_BOM,
  buildInventorySlowDeadCsv,
  downloadInventoryHealthCsv,
  formatInventoryHealthDecimalCell,
  inventorySlowDeadCsvFilename,
  sanitizeInventoryCsvFilename,
  sanitizeInventoryCsvFilenameSegment,
  sanitizeInventoryHealthCsvCell,
  type InventorySlowDeadCsvLabels,
} from '../src/lib/inventory-health-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_ID = '0195b000-0000-7000-8000-0000000000e1';
const ITEM_DEAD_ID = '0195b000-0000-7000-8000-000000000101';
const ITEM_SLOW_ID = '0195b000-0000-7000-8000-000000000102';
const PROPOSAL_ID = '0195b000-0000-7000-8000-000000000999';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  aiStatus: 'off' as 'unknown' | 'ready' | 'off' | 'budgetStop',
  workbench: null as FinanceInventoryHealthOut | null,
  org: null as {
    slug: string;
    localizationPack: 'vn' | 'global';
    baseCurrency: string;
    role: string;
  } | null,
  booksRegime: { regime: 'tt133' } as { regime: string } | null,
  booksRegimeError: null as Error | null,
  requests: [] as Array<unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    search,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    search?: Record<string, string>;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: state.aiStatus, resetAt: null, percent: null }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'financeInventoryHealth.workbench') return state.workbench;
              if (joined === 'org.get') return state.org;
              if (joined === 'booksRegime.effective') {
                if (state.booksRegimeError) throw state.booksRegimeError;
                return state.booksRegime;
              }
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      inbox: {
        request: async (payload: unknown) => {
          state.requests.push(payload);
          return { proposalId: PROPOSAL_ID };
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="sheet-root">{children}</div> : null,
  SheetContent: ({
    children,
    closeLabel: _closeLabel,
    finalFocus: _finalFocus,
    'data-peek-sheet': peekId,
    ...rest
  }: {
    children: ReactNode;
    closeLabel?: string;
    finalFocus?: unknown;
    'data-peek-sheet'?: string;
  } & Record<string, unknown>) => (
    <div data-peek-sheet={peekId} {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetBody: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-body" {...rest}>
      {children}
    </div>
  ),
  SheetFooter: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-footer" {...rest}>
      {children}
    </div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ id, children }: { id?: string; children: ReactNode }) => (
    <p id={id}>{children}</p>
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  InventoryHealthWorkbench,
  buildInventoryProvisionDraft,
  isBalancedProvisionDraft,
  normalizeProvisionTarget,
  provisionCurrencyScale,
} = await import('../src/components/finance/inventory-health-workbench.tsx');

function sampleWorkbench(
  overrides: Partial<FinanceInventoryHealthOut> = {},
): FinanceInventoryHealthOut {
  return {
    period: '2026-11',
    from: '2026-11-01',
    to: '2026-11-30',
    flowTo: '2026-11-30',
    asOf: '2026-11-30',
    legalEntityId: ENTITY_ID,
    regime: 'tt99',
    costingMethod: 'monthly_weighted_average',
    gl: {
      gl152: '500.00',
      gl153: '100.00',
      gl155: '0',
      gl156: '2400.00',
      glInventoryGross: '3000.00',
      existingProvision2294: '25.25',
      negative2294Anomaly: false,
      glInventoryNet: '2974.75',
      waitingShortage1381: '0',
      subledger156Value: '2400.00',
      subledgerTotalValue: '3000.00',
      reconciliationGap156: '0',
      glSubledgerMismatch: false,
      periodCogs: '1800.00',
      periodDays: 30,
      dioDays: '50.0',
    },
    aging: {
      buckets: {
        active_0_59: { skuCount: 8, closingValue: '1900.00', sharePct: '63.33' },
        slow_60_89: { skuCount: 1, closingValue: '300.00', sharePct: '10.00' },
        stagnant_90_179: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        dead_180_plus: { skuCount: 1, closingValue: '800.00', sharePct: '26.67' },
        unknown_age: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
      },
      positiveSkuCount: 10,
      positiveStockValue: '3000.00',
      slowDeadTotalCount: 2,
      slowDeadReturnedCount: 2,
      slowDeadTruncated: false,
      slowDeadTotalValue: '1100.00',
      stagnantAndDeadValue: '800.00',
      dead180PlusValue: '800.00',
      neverSoldCount: 1,
      neverSoldValue: '800.00',
    },
    slowDeadSkus: [
      {
        itemId: ITEM_DEAD_ID,
        code: 'SP-DEAD-01',
        name: 'Legacy component 2025',
        unit: 'pcs',
        stockAccount: '156',
        closingQuantity: '40.5',
        closingValue: '800.00',
        unitCost: '19.7531',
        lastOutDate: null,
        lastInDate: '2026-04-01',
        daysIdle: 243,
        neverSold: true,
        bucket: 'dead_180_plus',
      },
      {
        itemId: ITEM_SLOW_ID,
        code: 'SP-SLOW-02',
        name: 'Seasonal carton',
        unit: 'box',
        stockAccount: '156',
        closingQuantity: '100',
        closingValue: '300.00',
        unitCost: '3.00',
        lastOutDate: '2026-09-20',
        lastInDate: '2026-08-01',
        daysIdle: 71,
        neverSold: false,
        bucket: 'slow_60_89',
      },
    ],
    negativeStockSkus: [],
    unpricedSkus: [],
    cogsHealth: {
      status: 'healthy',
      negativeStockCount: 0,
      negativeStockReturnedCount: 0,
      negativeStockTruncated: false,
      totalEstimatedUnderstatedCogsVnd: '0',
      unpricedCount: 0,
      unpricedReturnedCount: 0,
      unpricedTruncated: false,
      lastClosedMonth: '2026-10',
      unclosedMonths: [],
      unpostedProvisionalCogsVnd: '0',
    },
    provisionHint: {
      legalCitationId: INVENTORY_PROVISION_LEGAL_CITATION_ID,
      existing2294Balance: '25.25',
      stagnantAndDeadValue: '800.00',
      dead180PlusValue: '800.00',
      prerequisites: {
        hasNegativeStock: false,
        hasUnpricedMoves: false,
        hasUnclosedPriorPeriods: false,
        waitingShortage1381: '0',
        hasWaitingShortage1381: false,
        periodLockedForAsOf: false,
        negative2294Anomaly: false,
        readyForProposal: true,
      },
      proposalTag: '[DPHTK:2026-11-30]',
      pendingProposalId: null,
      accounts: {
        expense: '632',
        provision: '2294',
      },
      requiresHumanApproval: true,
    },
    itemsScanned: 10,
    itemsTruncated: false,
    ...overrides,
  };
}

const EN_LABELS: InventorySlowDeadCsvLabels = {
  headers: {
    period: en.stock.health.export.csv.colPeriod,
    asOf: en.stock.health.export.csv.colAsOf,
    skuCode: en.stock.health.export.csv.colSkuCode,
    skuName: en.stock.health.export.csv.colSkuName,
    stockAccount: en.stock.health.export.csv.colStockAccount,
    bucket: en.stock.health.export.csv.colBucket,
    daysIdle: en.stock.health.export.csv.colDaysIdle,
    closingQuantity: en.stock.health.export.csv.colClosingQty,
    unit: en.stock.health.export.csv.colUnit,
    unitCost: en.stock.health.export.csv.colUnitCost,
    closingValue: en.stock.health.export.csv.colClosingValue,
    currency: en.stock.health.export.csv.colCurrency,
    lastOutDate: en.stock.health.export.csv.colLastOutDate,
    lastInDate: en.stock.health.export.csv.colLastInDate,
    neverSold: en.stock.health.export.csv.colNeverSold,
    notes: en.stock.health.export.csv.colNotes,
  },
  buckets: {
    slow_60_89: en.stock.health.aging.buckets.slow_60_89,
    stagnant_90_179: en.stock.health.aging.buckets.stagnant_90_179,
    dead_180_plus: en.stock.health.aging.buckets.dead_180_plus,
  },
  yes: en.stock.health.export.csv.yes,
  no: en.stock.health.export.csv.no,
  itemsTruncatedRowLabel: en.stock.health.export.csv.rowItemsTruncated,
  itemsTruncatedNotice: en.stock.health.export.csv.itemsTruncatedBody.replace('{count}', '2000'),
  slowDeadTruncatedRowLabel: en.stock.health.export.csv.rowSlowDeadTruncated,
  slowDeadTruncatedNotice: en.stock.health.export.csv.slowDeadTruncatedBody
    .replace('{returned}', '50')
    .replace('{total}', '80'),
};

function collectKeyPaths(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string') return [prefix];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>)
    .flatMap(([k, v]) => collectKeyPaths(v, prefix ? `${prefix}.${k}` : k))
    .sort();
}

function renderSsr(opts: {
  workbench: FinanceInventoryHealthOut;
  slug?: string;
  locale?: 'vi' | 'en';
  currency?: string;
  org?: typeof state.org;
  booksRegime?: { regime: string } | null;
  isGlobalPack?: boolean;
}): string {
  state.qc.clear();
  state.aiStatus = 'off';
  state.workbench = opts.workbench;
  state.org = opts.org ?? null;
  state.booksRegime = opts.booksRegime === undefined ? { regime: 'tt133' } : opts.booksRegime;
  state.qc.setQueryData(['financeInventoryHealth', 'workbench'], opts.workbench);
  if (opts.org !== undefined) {
    state.qc.setQueryData(['org', 'get'], opts.org);
  }
  if (state.booksRegime !== null) {
    state.qc.setQueryData(['booksRegime', 'effective'], state.booksRegime);
  }
  const locale = opts.locale ?? 'en';
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <OrgCurrencyProvider currency={opts.currency ?? 'VND'}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
          <InventoryHealthWorkbench
            slug={opts.slug ?? 'global-co'}
            legalEntityId={ENTITY_ID}
            ready
            role="owner"
            orgLoaded
            isGlobalPack={opts.isGlobalPack}
          />
        </IntlProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeInput(node: FakeDomNode, value: string): void {
  (node as unknown as { value: string }).value = value;
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? ((node as unknown as Record<string, unknown>)[propsKey] as {
        onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
      })
    : undefined;
  if (reactProps?.onChange) {
    reactProps.onChange({ target: { value }, currentTarget: { value } });
    return;
  }
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

beforeEach(() => {
  state.qc?.clear();
  state.aiStatus = 'off';
  state.workbench = null;
  state.org = null;
  state.booksRegime = { regime: 'tt133' };
  state.booksRegimeError = null;
  state.requests.length = 0;
});

describe('inventory-health-csv helpers (#12204)', () => {
  it('neutralizes formula injection raw, after leading whitespace, and after invisible chars with RFC 4180 quoting', () => {
    expect(sanitizeInventoryHealthCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(sanitizeInventoryHealthCsvCell('+1+1')).toBe("'+1+1");
    expect(sanitizeInventoryHealthCsvCell('-2+3')).toBe("'-2+3");
    expect(sanitizeInventoryHealthCsvCell('@CMD()')).toBe("'@CMD()");
    expect(sanitizeInventoryHealthCsvCell('\t=1')).toBe('"\'\t=1"');
    expect(sanitizeInventoryHealthCsvCell('\r=1')).toBe('"\'\r=1"');
    expect(sanitizeInventoryHealthCsvCell('   =HYPERLINK("https://evil.example")')).toBe(
      '"\'   =HYPERLINK(""https://evil.example"")"',
    );
    expect(sanitizeInventoryHealthCsvCell('\u200b=1+1')).toBe("'\u200b=1+1");
    expect(sanitizeInventoryHealthCsvCell('\ufeff\u2060+CMD()')).toBe("'\ufeff\u2060+CMD()");
    expect(sanitizeInventoryHealthCsvCell('\u00a0\u3164@SUM(A1)')).toBe("'\u00a0\u3164@SUM(A1)");
    expect(sanitizeInventoryHealthCsvCell('Plain, "quoted"; text')).toBe(
      '"Plain, ""quoted""; text"',
    );
  });

  it('preserves high-precision decimal.js strings without float drift and neutralizes hostile numeric cells', () => {
    expect(formatInventoryHealthDecimalCell('12345678901234567890.125')).toBe(
      '12345678901234567890.125',
    );
    expect(formatInventoryHealthDecimalCell('-0.00')).toBe('0.00');
    expect(formatInventoryHealthDecimalCell('1e5')).toBe('100000');
    expect(formatInventoryHealthDecimalCell(null)).toBe('');
    expect(formatInventoryHealthDecimalCell('=1+1')).toBe("'=1+1");
    expect(formatInventoryHealthDecimalCell('  +SUM(A1)')).toBe("'  +SUM(A1)");
    expect(formatInventoryHealthDecimalCell('\u200b=CMD()')).toBe("'\u200b=CMD()");
  });

  it('builds UTF-8 BOM CRLF CSV with exact columns, formula-safe rows, zero UUID leakage, and explicit truncation rows', () => {
    const complete = sampleWorkbench({
      itemsTruncated: false,
      slowDeadSkus: [
        {
          itemId: ITEM_DEAD_ID,
          code: '  =SKU-1',
          name: '\u200b+Widget, "Deluxe"',
          unit: 'pcs',
          stockAccount: '156',
          closingQuantity: '12345678901234567890.125',
          closingValue: '99999999999999999.75',
          unitCost: '19.7531',
          lastOutDate: null,
          lastInDate: '2026-04-01',
          daysIdle: 243,
          neverSold: true,
          bucket: 'dead_180_plus',
        },
      ],
    });
    const csv = buildInventorySlowDeadCsv({
      data: complete,
      rows: complete.slowDeadSkus,
      bookCurrency: 'USD',
      labels: EN_LABELS,
    });
    expect(csv.startsWith(INVENTORY_HEALTH_CSV_UTF8_BOM)).toBe(true);
    expect(csv).not.toContain(ITEM_DEAD_ID);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      'Period,As-of date,SKU,Item name,Stock account,Aging bucket,Days idle,Closing qty,Unit,Unit cost,Closing value,Currency,Last sales issue,Last receipt,Never sold,Notes',
    );
    expect(lines[1]).toBe(
      '2026-11,2026-11-30,\'  =SKU-1,"\'\u200b+Widget, ""Deluxe""",156,180+ days (Dead stock),243,12345678901234567890.125,pcs,19.7531,99999999999999999.75,USD,,2026-04-01,Yes,',
    );
    expect(csv).not.toContain('Metadata:');

    // Global pack blanks legacy VN stockAccount codes (152-156) while keeping Global COA codes intact
    const globalCsv = buildInventorySlowDeadCsv({
      data: complete,
      rows: [
        complete.slowDeadSkus[0]!,
        { ...complete.slowDeadSkus[0]!, itemId: ITEM_SLOW_ID, code: 'SKU-2', stockAccount: '1200' },
      ],
      bookCurrency: 'USD',
      labels: EN_LABELS,
      isGlobalPack: true,
    });
    const globalLines = globalCsv.slice(1).split('\r\n');
    expect(globalLines[1]).toContain(',,180+ days (Dead stock),');
    expect(globalLines[2]).toContain(',1200,180+ days (Dead stock),');

    // Both itemsTruncated and slowDeadTruncated append explicit disclosure rows
    const truncated = sampleWorkbench({
      itemsScanned: 2000,
      itemsTruncated: true,
      aging: {
        ...sampleWorkbench().aging,
        slowDeadTruncated: true,
        slowDeadReturnedCount: 50,
        slowDeadTotalCount: 80,
      },
    });
    const truncLines = buildInventorySlowDeadCsv({
      data: truncated,
      rows: truncated.slowDeadSkus,
      bookCurrency: 'USD',
      labels: EN_LABELS,
    })
      .slice(1)
      .split('\r\n');
    // 1 header + 2 SKU rows + 2 truncation disclosure rows
    expect(truncLines).toHaveLength(5);
    expect(truncLines[3]).toContain('Metadata: Partial catalog scan (truncated)');
    expect(truncLines[3]).toContain('2000 items scanned');
    expect(truncLines[4]).toContain('Metadata: Partial slow/dead list (display limit)');
    expect(truncLines[4]).toContain('top 50 of 80');
  });

  it('sanitizes filenames against diacritics/traversal and revokes Blob URLs after deferred delay', () => {
    expect(sanitizeInventoryCsvFilenameSegment('../../Công ty Đỏ/2026', 'fallback')).toBe(
      'cong-ty-do-2026',
    );
    expect(sanitizeInventoryCsvFilenameSegment('///', 'fallback')).toBe('fallback');
    expect(sanitizeInventoryCsvFilename('../evil\\name\r\n.csv')).toBe('evil-name.csv');
    expect(inventorySlowDeadCsvFilename('2026-11', '2026-11-30', 'all', 'Công ty Đỏ')).toBe(
      'cong-ty-do-inventory-slow-dead-2026-11-2026-11-30.csv',
    );
    expect(inventorySlowDeadCsvFilename('2026-11', '2026-11-30', 'dead_180_plus', 'acme')).toBe(
      'acme-inventory-slow-dead-2026-11-2026-11-30-dead-180-plus.csv',
    );

    vi.useFakeTimers();
    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const clicked: boolean[] = [];
    const createdBlobs: Blob[] = [];
    const revokedUrls: string[] = [];

    const fakeAnchor = {
      href: '',
      download: '',
      style: { display: '' },
      parentNode: {
        removeChild: (node: unknown) => {
          removed.push(node);
        },
      },
      click: () => {
        clicked.push(true);
      },
    };
    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: (tag: string) => {
          expect(tag).toBe('a');
          return fakeAnchor;
        },
        body: {
          appendChild: (node: unknown) => {
            appended.push(node);
          },
        },
      },
    });
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:inventory-health-test';
    };
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      const ok = downloadInventoryHealthCsv(
        '../unsafe/slow-dead 2026.csv',
        `${INVENTORY_HEALTH_CSV_UTF8_BOM}a,b\r\n1,2`,
      );
      expect(ok).toBe(true);
      expect(fakeAnchor.download).toBe('unsafe-slow-dead-2026.csv');
      expect(fakeAnchor.href).toBe('blob:inventory-health-test');
      expect(appended).toHaveLength(1);
      expect(clicked).toHaveLength(1);
      expect(removed).toHaveLength(1);
      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0]?.type).toBe('text/csv;charset=utf-8');
      expect(revokedUrls).toHaveLength(0);
      vi.advanceTimersByTime(1000);
      expect(revokedUrls).toEqual(['blob:inventory-health-test']);
    } finally {
      if (origDocument === undefined) {
        Reflect.deleteProperty(globalThis, 'document');
      } else {
        Object.defineProperty(globalThis, 'document', {
          configurable: true,
          value: origDocument,
        });
      }
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });
});

describe('Currency-aware provision validation & Global pack parity (#12204)', () => {
  it('validates decimal provision targets per currency/locale while preserving whole-VND strictness', () => {
    expect(provisionCurrencyScale('VND')).toBe(0);
    expect(provisionCurrencyScale('JPY')).toBe(0);
    expect(provisionCurrencyScale('USD')).toBe(2);
    expect(provisionCurrencyScale('EUR')).toBe(2);
    expect(provisionCurrencyScale('KWD')).toBe(3);

    // USD in English locale
    expect(normalizeProvisionTarget('0', 'en', 'USD')).toBe('0');
    expect(normalizeProvisionTarget('0.00', 'en', 'USD')).toBe('0');
    expect(normalizeProvisionTarget('1,250.50', 'en', 'USD')).toBe('1250.5');
    expect(normalizeProvisionTarget('1 250.25', 'en', 'USD')).toBe('1250.25');
    expect(normalizeProvisionTarget('12.345', 'en', 'USD')).toBeNull();
    expect(normalizeProvisionTarget('1.250,50', 'en', 'USD')).toBeNull();
    expect(normalizeProvisionTarget('-10.50', 'en', 'USD')).toBeNull();

    // USD in Vietnamese locale
    expect(normalizeProvisionTarget('1.250,50', 'vi', 'USD')).toBe('1250.5');
    expect(normalizeProvisionTarget('1 250,25', 'vi', 'USD')).toBe('1250.25');
    expect(normalizeProvisionTarget('1,250.50', 'vi', 'USD')).toBeNull();

    // VND remains whole-unit only
    expect(normalizeProvisionTarget('12.5', 'en', 'VND')).toBeNull();
    expect(normalizeProvisionTarget('35.000.000', 'vi', 'VND')).toBe('35000000');

    // Global USD top-up draft: existing 25.25 -> target 125.75 => delta 100.5
    const usdTopUp = buildInventoryProvisionDraft({
      asOf: '2026-11-30',
      legalEntityId: ENTITY_ID,
      proposalTag: '[DPHTK:2026-11-30]',
      existing2294Balance: '25.25',
      negative2294Anomaly: false,
      targetProvisionText: '125.75',
      note: 'Q4 NRV review',
      accounts: { expense: '632', provision: '2294' },
      locale: 'en',
      bookCurrency: 'USD',
      isGlobalPack: true,
    });
    expect(usdTopUp.ok).toBe(true);
    if (usdTopUp.ok) {
      expect(usdTopUp.direction).toBe('top_up');
      expect(usdTopUp.amount).toBe('100.5');
      expect(usdTopUp.currency).toBe('USD');
      expect(usdTopUp.lines[0]).toMatchObject({ debit: '100.5', credit: '0' });
      expect(usdTopUp.lines[1]).toMatchObject({ debit: '0', credit: '100.5' });
      expect(usdTopUp.description.startsWith('[DPHTK:2026-11-30]')).toBe(true);
      expect(usdTopUp.description).toContain('USD');
      expect(usdTopUp.description).not.toMatch(/Circular 48|TT 48|TK 2294|TK 632|VND/);
      expect(isBalancedProvisionDraft(usdTopUp, '[DPHTK:2026-11-30]', 'USD')).toBe(true);
      // Fails whole-VND validator because of fractional cents
      expect(isBalancedProvisionDraft(usdTopUp, '[DPHTK:2026-11-30]', 'VND')).toBe(false);
    }

    // Global USD full reversal: existing 25.25 -> target 0 => reversal 25.25
    const usdReversal = buildInventoryProvisionDraft({
      asOf: '2026-11-30',
      legalEntityId: ENTITY_ID,
      proposalTag: '[DPHTK:2026-11-30]',
      existing2294Balance: '25.25',
      negative2294Anomaly: false,
      targetProvisionText: '0',
      accounts: { expense: '632', provision: '2294' },
      locale: 'en',
      bookCurrency: 'USD',
      isGlobalPack: true,
    });
    expect(usdReversal.ok).toBe(true);
    if (usdReversal.ok) {
      expect(usdReversal.direction).toBe('reversal');
      expect(usdReversal.amount).toBe('25.25');
      expect(isBalancedProvisionDraft(usdReversal, '[DPHTK:2026-11-30]', 'USD')).toBe(true);
    }
  });

  it('renders Global pack with zero VN TK 152-156 / TK 2294 / TT 48 leakage, guards org switch by slug, and enables/disables CSV export', () => {
    const mismatchWb = sampleWorkbench({
      itemsTruncated: true,
      gl: {
        ...sampleWorkbench().gl,
        waitingShortage1381: '50.00',
        subledger156Value: '2300.00',
        reconciliationGap156: '100.00',
        glSubledgerMismatch: true,
      },
      cogsHealth: {
        ...sampleWorkbench().cogsHealth,
        status: 'warning',
      },
      provisionHint: {
        ...sampleWorkbench().provisionHint,
        prerequisites: {
          ...sampleWorkbench().provisionHint.prerequisites,
          waitingShortage1381: '50.00',
          hasWaitingShortage1381: true,
          readyForProposal: false,
        },
      },
    });

    // Global org in English and Vietnamese
    for (const locale of ['en', 'vi'] as const) {
      const html = renderSsr({
        workbench: mismatchWb,
        slug: 'global-co',
        locale,
        currency: 'USD',
        org: { slug: 'global-co', localizationPack: 'global', baseCurrency: 'USD', role: 'owner' },
      });
      expect(html).toContain('data-testid="inventory-health-export-csv"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('data-testid="inventory-health-intl-nrv-badge"');
      expect(html).not.toContain('data-testid="inventory-health-legal-citation-btn"');
      expect(html).not.toContain('vn/tt/48-2019-btc/art-4');
      expect(html).not.toMatch(/TK\s*15[2356]|TK\s*2294|TK\s*632|TK\s*1381|TT\s*48|Circular\s*48|TT133|TT99/);
      expect(html).not.toContain('account=156');
      expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
    }

    // Even when AI is ready, Global orgs stay on neutral fallback so VN TK 152-156 / TK 2294 prompts never leak
    state.qc.clear();
    state.aiStatus = 'ready';
    state.qc.setQueryData(['financeInventoryHealth', 'workbench'], mismatchWb);
    state.qc.setQueryData(['org', 'get'], {
      slug: 'global-co',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    });
    state.qc.setQueryData(['booksRegime', 'effective'], { regime: 'tt133' });
    const globalAiHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="USD">
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <InventoryHealthWorkbench
              slug="global-co"
              legalEntityId={ENTITY_ID}
              ready
              role="owner"
              orgLoaded
            />
          </IntlProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );
    expect(globalAiHtml).toContain('data-ai-mode="fallback"');
    expect(globalAiHtml).not.toMatch(/TK\s*15[2356]|TK\s*2294|TK\s*632|TK\s*1381|TT\s*48/);

    // Org-switch slug guard: stale cached Global org for another slug must NOT leak into a VN org
    // and CSV export stays disabled until org pack/currency resolves for the active slug
    const vnHtmlWithStaleGlobalCache = renderSsr({
      workbench: sampleWorkbench(),
      slug: 'vn-co',
      locale: 'vi',
      currency: 'VND',
      org: { slug: 'other-global-co', localizationPack: 'global', baseCurrency: 'USD', role: 'owner' },
    });
    expect(vnHtmlWithStaleGlobalCache).toContain('data-testid="inventory-health-legal-citation-btn"');
    expect(vnHtmlWithStaleGlobalCache).toContain('TT 48/2019/TT-BTC Điều 4');
    expect(vnHtmlWithStaleGlobalCache).toContain('TK 152-156');
    expect(vnHtmlWithStaleGlobalCache).not.toContain('data-testid="inventory-health-intl-nrv-badge"');
    const staleExportBtn =
      /<button[^>]*data-testid="inventory-health-export-csv"[^>]*>/.exec(
        vnHtmlWithStaleGlobalCache,
      )?.[0] ?? '';
    expect(staleExportBtn).toMatch(/\sdisabled(?:=""|(?=[\s>]))/);

    // CSV export button is disabled gracefully when slowDeadSkus is empty
    const noSlowDeadHtml = renderSsr({
      workbench: sampleWorkbench({ slowDeadSkus: [] }),
      slug: 'global-co',
      locale: 'en',
      currency: 'USD',
      isGlobalPack: true,
    });
    const exportBtn =
      /<button[^>]*data-testid="inventory-health-export-csv"[^>]*>/.exec(noSlowDeadHtml)?.[0] ?? '';
    expect(exportBtn).not.toBe('');
    expect(exportBtn).toContain('min-h-11');
    expect(exportBtn).toMatch(/\sdisabled(?:=""|(?=[\s>]))/);
  });

  it('gates GL tie-out, DIO, COGS health, and 632/2294 provision drafting on international COA (US GAAP / IFRS SME) while keeping sub-ledger aging & CSV export active', () => {
    const usGaapWb = sampleWorkbench({
      gl: {
        gl152: '0',
        gl153: '0',
        gl155: '0',
        gl156: '0',
        glInventoryGross: '0',
        existingProvision2294: '0',
        negative2294Anomaly: false,
        glInventoryNet: '0',
        waitingShortage1381: '0',
        subledger156Value: '0',
        subledgerTotalValue: '3000.00',
        reconciliationGap156: '0',
        glSubledgerMismatch: false,
        periodCogs: '0',
        periodDays: 30,
        dioDays: null,
      },
      slowDeadSkus: [
        {
          ...sampleWorkbench().slowDeadSkus[0]!,
          stockAccount: '1200',
        },
      ],
      negativeStockSkus: [
        {
          itemId: '0195b000-0000-7000-8000-000000000103',
          code: 'SP-NEG-US',
          name: 'Oversold US SKU',
          unit: 'pcs',
          stockAccount: '1200',
          closingQuantity: '-3',
          shortfallQuantity: '3',
          estimatedUnitCost: '10.00',
          estimatedUnderstatedCogsVnd: '30.00',
          blocksStockClose: true,
        },
      ],
      unpricedSkus: [
        {
          itemId: '0195b000-0000-7000-8000-000000000104',
          code: 'SP-UNP-US',
          name: 'Unpriced US SKU',
          unit: 'pcs',
          stockAccount: '1200',
          outQuantity: '5',
          closingQuantity: '0',
          blocksStockClose: true,
        },
      ],
      cogsHealth: {
        ...sampleWorkbench().cogsHealth,
        status: 'critical',
        negativeStockCount: 1,
        negativeStockReturnedCount: 1,
        totalEstimatedUnderstatedCogsVnd: '30.00',
        unpricedCount: 1,
        unpricedReturnedCount: 1,
      },
    });

    const usGaapHtml = renderSsr({
      workbench: usGaapWb,
      slug: 'us-co',
      locale: 'en',
      currency: 'USD',
      org: { slug: 'us-co', localizationPack: 'global', baseCurrency: 'USD', role: 'owner' },
      booksRegime: { regime: 'us_gaap' },
    });

    // Shows real accounting standard badge from booksRegime.effective
    expect(usGaapHtml).toContain('data-testid="inventory-health-regime-badge"');
    expect(usGaapHtml).toContain('US GAAP');
    // Shows accurate sub-ledger capital ($3,000.00) and keeps 1200 aging table + CSV export active
    expect(usGaapHtml).toContain('$3,000.00');
    expect(usGaapHtml).toContain('1200');
    expect(usGaapHtml).toContain('data-testid="inventory-health-export-csv"');
    // Keeps stock-move negative-stock and unpriced-move alerts visible on international charts
    expect(usGaapHtml).toContain('data-testid="inventory-health-negative-stock-alert"');
    expect(usGaapHtml).toContain('SP-NEG-US');
    expect(usGaapHtml).toContain('data-testid="inventory-health-unpriced-alert"');
    expect(usGaapHtml).toContain('SP-UNP-US');
    // Explicitly gates misleading VN-GL tie-out, fake "COGS healthy", and broken 632/2294 provision sheet
    expect(usGaapHtml).toContain('data-testid="inventory-health-intl-gl-unsupported"');
    expect(usGaapHtml).toContain('data-testid="inventory-health-intl-provision-unsupported"');
    expect(usGaapHtml).not.toContain('data-testid="inventory-health-gl-reconciliation"');
    expect(usGaapHtml).not.toContain('data-testid="inventory-health-open-provision-btn"');
    expect(usGaapHtml).not.toContain('Sub-ledger tied out');
    expect(usGaapHtml).not.toContain('COGS healthy');
    expect(usGaapHtml).not.toMatch(/TK\s*15[2356]|TK\s*2294|TK\s*632|TT\s*48|TT133|TT99/);

    // Pending booksRegime.effective on Global org: holds GL/COGS/provision in skeleton (never false "Sub-ledger tied out" / "COGS healthy")
    const pendingRegimeHtml = renderSsr({
      workbench: usGaapWb,
      slug: 'us-co',
      locale: 'en',
      currency: 'USD',
      org: { slug: 'us-co', localizationPack: 'global', baseCurrency: 'USD', role: 'owner' },
      booksRegime: null,
    });
    expect(pendingRegimeHtml).toContain('data-testid="inventory-health-regime-loading"');
    expect(pendingRegimeHtml).toContain('data-testid="inventory-health-export-csv"');
    expect(pendingRegimeHtml).toContain('$3,000.00');
    expect(pendingRegimeHtml).not.toContain('Sub-ledger tied out');
    expect(pendingRegimeHtml).not.toContain('COGS healthy');
    expect(pendingRegimeHtml).not.toContain('data-testid="inventory-health-open-provision-btn"');
  });

  it('keeps 100% VI/EN i18n parity and zero forbidden terminology under stock.health', () => {
    expect(collectKeyPaths(viMessages.stock.health)).toEqual(collectKeyPaths(en.stock.health));
    expect(JSON.stringify(viMessages.stock.health)).not.toContain('—');
    expect(JSON.stringify(en.stock.health)).not.toContain('—');
  });
});

describe('InventoryHealthWorkbench CSV export & Global decimal provision DOM flows (#12204)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('exports filtered slow/dead CSV with truncation disclosure and submits Global USD decimal provision proposal', async () => {
    const wb = sampleWorkbench({
      itemsScanned: 2000,
      itemsTruncated: false,
      aging: {
        ...sampleWorkbench().aging,
        slowDeadTruncated: true,
        slowDeadReturnedCount: 2,
        slowDeadTotalCount: 15,
      },
    });
    state.workbench = wb;
    state.org = {
      slug: 'global-co',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    };

    const createdBlobs: Blob[] = [];
    const revokedUrls: string[] = [];
    const anchorClickSpy = vi.fn();
    const anchorRef: {
      current: (FakeDomNode & { download?: string; href?: string; click?: () => void }) | null;
    } = { current: null };
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi
      .spyOn(document, 'createElement')
      .mockImplementation(((tagName: string) => {
        const el = origCreateElement(tagName) as unknown as FakeDomNode & {
          download?: string;
          href?: string;
          click?: () => void;
        };
        if (tagName.toLowerCase() === 'a') {
          el.click = anchorClickSpy;
          anchorRef.current = el;
        }
        return el as unknown as HTMLElement;
      }) as typeof document.createElement);
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:dom-inventory-csv';
    };
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    vi.useFakeTimers();
    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <InventoryHealthWorkbench
                  slug="global-co"
                  legalEntityId={ENTITY_ID}
                  ready
                  role="owner"
                  orgLoaded
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Zero auto-posts on load
      expect(state.requests).toHaveLength(0);

      // 1. Filter to dead_180_plus and click Export CSV
      const deadBtn = container.querySelector('[data-testid="inventory-health-filter-dead_180_plus"]')!;
      await act(async () => {
        clickNode(deadBtn);
        await Promise.resolve();
      });
      const exportBtn = container.querySelector('[data-testid="inventory-health-export-csv"]')!;
      await act(async () => {
        clickNode(exportBtn);
        await Promise.resolve();
      });

      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(anchorRef.current?.download).toBe(
        'global-co-inventory-slow-dead-2026-11-2026-11-30-dead-180-plus.csv',
      );
      expect(createdBlobs).toHaveLength(1);
      const rawBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText.startsWith(INVENTORY_HEALTH_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('SP-DEAD-01');
      expect(csvText).not.toContain('SP-SLOW-02');
      expect(csvText).not.toContain(',156,');
      expect(csvText).toContain('USD');
      expect(csvText).toContain('Metadata: Partial slow/dead list (display limit)');
      expect(revokedUrls).toHaveLength(0);
      vi.advanceTimersByTime(1000);
      expect(revokedUrls).toEqual(['blob:dom-inventory-csv']);

      const statusText =
        container.querySelector('[data-testid="inventory-health-export-status"]')?.textContent ?? '';
      expect(statusText).toContain('1');

      // 2. Open Global USD provision sheet and enter decimal target 125.75 (delta 100.5)
      const openBtn = container.querySelector('[data-testid="inventory-health-open-provision-btn"]')!;
      await act(async () => {
        clickNode(openBtn);
        await Promise.resolve();
      });
      const targetInput = container.querySelector(
        '[data-testid="inventory-health-target-provision-input"]',
      )!;
      expect(targetInput.getAttribute('inputMode') ?? targetInput.getAttribute('inputmode')).toBe(
        'decimal',
      );

      await act(async () => {
        typeInput(targetInput, '125.75');
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="inventory-health-draft-direction-badge"]')?.textContent,
      ).toContain('Provision top-up');
      expect(
        container.querySelector('[data-testid="inventory-health-draft-description"]')?.textContent,
      ).not.toMatch(/Circular 48|TT 48|TK 2294/);

      const submitBtn = container.querySelector('[data-testid="inventory-health-submit-provision-btn"]')!;
      await act(async () => {
        clickNode(submitBtn);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(state.requests).toHaveLength(1);
      const submitted = state.requests[0] as {
        command: string;
        input: {
          lines: Array<{ account: string; debit: string; credit: string }>;
          description: string;
        };
      };
      expect(submitted.command).toBe(JOURNAL_VOUCHER_COMMAND);
      expect(submitted.input.lines[0]).toMatchObject({
        account: '632',
        debit: '100.5',
        credit: '0',
      });
      expect(submitted.input.lines[1]).toMatchObject({
        account: '2294',
        debit: '0',
        credit: '100.5',
      });
      expect(submitted.input.description).toContain('USD');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });

  it('shows LoadError retry and keeps aging + CSV active when booksRegime.effective fails on a Global org', async () => {
    state.workbench = sampleWorkbench();
    state.org = {
      slug: 'global-co',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    };
    state.booksRegimeError = new Error('REGIME_LOAD_FAILED');

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <InventoryHealthWorkbench
                slug="global-co"
                legalEntityId={ENTITY_ID}
                ready
                role="owner"
                orgLoaded
              />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="inventory-health-regime-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inventory-health-export-csv"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inventory-health-gl-reconciliation"]')).toBeNull();
    expect(container.querySelector('[data-testid="inventory-health-open-provision-btn"]')).toBeNull();
    expect(container.textContent).not.toContain('Sub-ledger tied out');
    expect(container.textContent).not.toContain('COGS healthy');
  });
});
