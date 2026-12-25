// SPDX-License-Identifier: AGPL-3.0-only
// Unit & mounted UI tests for Wave 23-4 (#12832): Financial Statement Line Drilldown Audit Workpaper CSV,
// voucher search (Vietnamese-diacritic-insensitive), source-kind filter, exact decimal.js exposure/date sort,
// filtered subtotal, scope reset, active org bookCurrency propagation, WCAG 2.5.3 Label in Name, and guardrails.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountingRegime,
  StatementLineDrilldown,
  StatementLineDrilldownVoucher,
  StatementsVariance,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  DRILLDOWN_SOURCE_KIND_FILTERS,
  DRILLDOWN_VOUCHER_SORT_OPTIONS,
  STATEMENT_DRILLDOWN_CSV_REVOKE_DELAY_MS,
  STATEMENT_DRILLDOWN_CSV_UTF8_BOM,
  buildStatementDrilldownWorkpaperCsv,
  countDrilldownVoucherSourceKinds,
  downloadStatementDrilldownCsv,
  drilldownMinorUnits,
  escapeDrilldownCsvCell,
  filterAndSortDrilldownVouchers,
  formatDrilldownCsvAmountCell,
  formatDrilldownCsvPercentCell,
  neutralizeDrilldownCsvFormula,
  normalizeDrilldownCurrency,
  normalizeDrilldownSearchText,
  sanitizeStatementDrilldownCsvFilename,
  sanitizeStatementDrilldownFilenameSegment,
  statementDrilldownCsvFilename,
  summarizeDrilldownVouchers,
  type StatementDrilldownCsvLabels,
} from '../src/lib/statement-drilldown-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';
const ENTRY_UUID_1 = '11111111-2222-4333-8444-555555555551';
const ENTRY_UUID_2 = '11111111-2222-4333-8444-555555555552';
const ENTRY_UUID_3 = '11111111-2222-4333-8444-555555555553';
const ENTRY_UUID_4 = '11111111-2222-4333-8444-555555555554';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  drilldownCalls: [] as Array<Record<string, unknown>>,
  drilldownHandler: null as null | ((input: Record<string, unknown>) => Promise<StatementLineDrilldown>),
  aiMeter: { aiOn: false, state: 'ok', resetAt: null as string | null },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    hash,
    ...rest
  }: {
    children?: ReactNode;
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    if (search && Object.keys(search).length > 0) {
      href = `${href}?${new URLSearchParams(search).toString()}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
  useSearch: () => ({}),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = [...path, opts?.input ?? null];
            const route = path.join('.');
            if (route === 'ai.meter') {
              return {
                queryKey: key,
                queryFn: async () => testState.aiMeter,
              };
            }
            if (route === 'ledger.statementLineDrilldown') {
              return {
                queryKey: key,
                queryFn: async () => {
                  const input = opts?.input ?? {};
                  testState.drilldownCalls.push(input);
                  if (testState.drilldownHandler) return testState.drilldownHandler(input);
                  return VN_DRILLDOWN;
                },
              };
            }
            return {
              queryKey: key,
              queryFn: async () => null,
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return () => ({ queryKey: path, queryFn: async () => null });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: async () => undefined, ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {},
    queryClient: testState.queryClient,
    apiFetch: () => Promise.reject(new Error('not called')),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => 'demo-org',
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      h('div', { 'data-mock-sheet': open ? 'open' : 'closed' }, open ? children : null),
    SheetContent: ({
      children,
      closeLabel: _closeLabel,
      finalFocus: _finalFocus,
      ...rest
    }: { children?: ReactNode; closeLabel?: string; finalFocus?: unknown } & Record<string, unknown>) =>
      h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-body' }, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-footer' }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
// Expose oninput/onchange before importing react-dom/client so React 19 registers native input/change events.
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { StatementDrilldownSheet, StatementVarianceCommentaryCard } = await import(
  '../src/components/finance/statement-drilldown-sheet.tsx'
);

const VN_VOUCHERS: StatementLineDrilldownVoucher[] = [
  {
    entryId: ENTRY_UUID_1,
    voucherLabel: 'HĐ 1C26TAA-0000123',
    entryDate: '2026-09-18',
    description: 'Bán hàng đường sắt tháng 9',
    sourceKind: 'invoice',
    accountCodes: ['131', '5111', '3331'],
    partyName: 'Công ty TNHH Minh Anh',
    amountVnd: '220000000',
    reversal: false,
  },
  {
    entryId: ENTRY_UUID_2,
    voucherLabel: 'PT-00088',
    entryDate: '2026-09-25',
    description: 'Thu tiền dịch vụ tư vấn',
    sourceKind: 'cash_bank',
    accountCodes: ['1121', '5113'],
    partyName: 'Công ty CP Hoàng Gia',
    amountVnd: '100000000',
    reversal: false,
  },
  {
    entryId: ENTRY_UUID_3,
    voucherLabel: 'BT-00012',
    entryDate: '2026-09-28',
    description: 'Điều chỉnh giảm doanh thu',
    sourceKind: 'manual',
    accountCodes: ['5111', '131'],
    partyName: 'Công ty TNHH Minh Anh',
    amountVnd: '-20000000',
    reversal: true,
  },
];

const VN_DRILLDOWN: StatementLineDrilldown = {
  legalEntityId: ENTITY_A,
  regime: 'tt133',
  statement: 'b02',
  lineCode: '01',
  lineLabel: 'Doanh thu bán hàng và cung cấp dịch vụ',
  fromDate: '2026-09-01',
  toDate: '2026-09-30',
  compareFromDate: '2025-09-01',
  compareToDate: '2025-09-30',
  lineTotal: {
    current: '300000000',
    prior: '200000000',
    deltaVnd: '100000000',
    deltaPct: '50.00',
    direction: 'up',
  },
  accounts: [
    {
      accountCode: '5111',
      accountName: 'Doanh thu bán hàng hóa',
      current: '200000000',
      prior: '150000000',
      deltaVnd: '50000000',
      deltaPct: '33.33',
      direction: 'up',
    },
    {
      accountCode: '5113',
      accountName: 'Doanh thu cung cấp dịch vụ',
      current: '100000000',
      prior: '50000000',
      deltaVnd: '50000000',
      deltaPct: '100.00',
      direction: 'up',
    },
  ],
  vouchers: VN_VOUCHERS,
  truncated: true,
};

function makeGlobalDrilldown(regime: AccountingRegime = 'us_gaap'): StatementLineDrilldown {
  return {
    legalEntityId: ENTITY_A,
    regime,
    statement: 'b02',
    lineCode: 'revenue',
    lineLabel: 'Operating Revenue',
    fromDate: '2026-07-01',
    toDate: '2026-09-30',
    compareFromDate: '2025-07-01',
    compareToDate: '2025-09-30',
    lineTotal: {
      current: '25000.30',
      prior: '10000.00',
      deltaVnd: '15000.30',
      deltaPct: '150.00',
      direction: 'up',
    },
    accounts: [
      {
        accountCode: '4000',
        accountName: 'Operating Revenue',
        current: '25000.30',
        prior: '10000.00',
        deltaVnd: '15000.30',
        deltaPct: '150.00',
        direction: 'up',
      },
    ],
    vouchers: [
      {
        entryId: ENTRY_UUID_1,
        voucherLabel: 'INV-2026-001',
        entryDate: '2026-07-10',
        description: '=SUM(A1:A2) Q3 SaaS "Enterprise" subscription',
        sourceKind: 'invoice',
        accountCodes: ['1100', '4000'],
        partyName: '\u200B+Acme Buyer, Corp',
        amountVnd: '15000.10',
        reversal: false,
      },
      {
        entryId: ENTRY_UUID_2,
        voucherLabel: 'BANK-2026-009',
        entryDate: '2026-08-15',
        description: 'Direct wire receipt',
        sourceKind: 'cash_bank',
        accountCodes: ['1010', '4000'],
        partyName: 'Northwind Holdings',
        amountVnd: '10000.20',
        reversal: false,
      },
    ],
    truncated: false,
  };
}

function makeEnCsvLabels(statementBadge = 'IS'): StatementDrilldownCsvLabels {
  return {
    headers: en.ledger.drilldown.csv.headers,
    sections: en.ledger.drilldown.csv.sections,
    statementBadge,
    sourceKinds: en.ledger.drilldown.sourceKinds,
    sortLabel: en.ledger.drilldown.sort.amount_desc,
    reversalTag: en.ledger.drilldown.csv.reversalTag,
    filterSummaryAll: en.ledger.drilldown.csv.filterSummaryAll,
    filterSummaryActive: 'Filtered (1/2) | Source: Invoice | Sort: Largest impact first',
    filterSummarySearch: 'Search: acme',
    subtotalNote: '2 of 2 loaded vouchers (0 reversals)',
    truncationNote: 'Only the top 3 highest-impact vouchers were loaded for this line.',
  };
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setControlValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function selectedOptionValue(selectNode: FakeDomNode | null): string | undefined {
  if (!selectNode) return undefined;
  const selected = selectNode.options.find((opt) => opt.selected);
  return selected?.value ?? selectNode.value;
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

function collectVisibleText(node: FakeDomNode): string {
  if (node.nodeType === 3) return node.nodeValue;
  return node.childNodes.map((child) => collectVisibleText(child)).join(' ');
}

function findButtons(node: FakeDomNode, out: FakeDomNode[] = []): FakeDomNode[] {
  if (node.nodeType === 1 && node.tagName.toLowerCase() === 'button') out.push(node);
  for (const child of node.childNodes) findButtons(child, out);
  return out;
}

function parseCsvRow(row: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (row[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

function collectNestedKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectNestedKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

describe('statement-drilldown-csv pure helpers (#12832)', () => {
  it('supports Vietnamese-diacritic-insensitive multi-token search across voucher code, party, description, and GL codes', () => {
    expect(normalizeDrilldownSearchText('  Đường   Sắt  Hóa Đơn  ')).toBe('duong sat hoa don');
    expect(DRILLDOWN_SOURCE_KIND_FILTERS).toContain('all');
    expect(DRILLDOWN_VOUCHER_SORT_OPTIONS).toEqual(['amount_desc', 'amount_asc', 'date_desc', 'date_asc']);

    // Party + GL code multi-token search
    expect(
      filterAndSortDrilldownVouchers(VN_VOUCHERS, { query: 'minh anh 3331' }).map((v) => v.voucherLabel),
    ).toEqual(['HĐ 1C26TAA-0000123']);

    // Diacritic-insensitive stroke-d ("duong sat") in description
    expect(
      filterAndSortDrilldownVouchers(VN_VOUCHERS, { query: 'duong sat' }).map((v) => v.voucherLabel),
    ).toEqual(['HĐ 1C26TAA-0000123']);

    // Voucher code search
    expect(
      filterAndSortDrilldownVouchers(VN_VOUCHERS, { query: 'pt-00088' }).map((v) => v.voucherLabel),
    ).toEqual(['PT-00088']);

    // Source-kind filter + counts
    const counts = countDrilldownVoucherSourceKinds(VN_VOUCHERS);
    expect(counts).toEqual({
      all: 3,
      invoice: 1,
      cash_bank: 1,
      payroll: 0,
      manual: 1,
      opening: 0,
      other: 0,
    });
    expect(
      filterAndSortDrilldownVouchers(VN_VOUCHERS, { sourceKind: 'manual' }).map((v) => v.voucherLabel),
    ).toEqual(['BT-00012']);
  });

  it('sorts deterministically using exact decimal.js beyond IEEE-754 MAX_SAFE_INTEGER and by signed exposure magnitude', () => {
    const bigVouchers: StatementLineDrilldownVoucher[] = [
      {
        entryId: ENTRY_UUID_1,
        voucherLabel: 'V-A',
        entryDate: '2026-09-10',
        description: 'Large positive',
        sourceKind: 'invoice',
        accountCodes: ['4000'],
        partyName: 'Alpha',
        amountVnd: '9007199254740992.25',
        reversal: false,
      },
      {
        entryId: ENTRY_UUID_2,
        voucherLabel: 'V-B',
        entryDate: '2026-09-20',
        description: 'Larger positive beyond MAX_SAFE_INTEGER',
        sourceKind: 'invoice',
        accountCodes: ['4000'],
        partyName: 'Beta',
        amountVnd: '9007199254740993.25',
        reversal: false,
      },
      {
        entryId: ENTRY_UUID_3,
        voucherLabel: 'V-C',
        entryDate: '2026-09-05',
        description: 'Largest negative exposure',
        sourceKind: 'manual',
        accountCodes: ['4000'],
        partyName: 'Gamma',
        amountVnd: '-9007199254740995.50',
        reversal: true,
      },
      {
        entryId: ENTRY_UUID_4,
        voucherLabel: 'V-D',
        entryDate: '2026-09-15',
        description: 'Small entry',
        sourceKind: 'cash_bank',
        accountCodes: ['4000'],
        partyName: 'Delta',
        amountVnd: '100.00',
        reversal: false,
      },
    ];
    const snapshotOrder = bigVouchers.map((v) => v.voucherLabel);

    expect(
      filterAndSortDrilldownVouchers(bigVouchers, { sort: 'amount_desc' }).map((v) => v.voucherLabel),
    ).toEqual(['V-C', 'V-B', 'V-A', 'V-D']);
    expect(
      filterAndSortDrilldownVouchers(bigVouchers, { sort: 'amount_asc' }).map((v) => v.voucherLabel),
    ).toEqual(['V-D', 'V-A', 'V-B', 'V-C']);
    expect(
      filterAndSortDrilldownVouchers(bigVouchers, { sort: 'date_desc' }).map((v) => v.voucherLabel),
    ).toEqual(['V-B', 'V-D', 'V-A', 'V-C']);
    expect(
      filterAndSortDrilldownVouchers(bigVouchers, { sort: 'date_asc' }).map((v) => v.voucherLabel),
    ).toEqual(['V-C', 'V-A', 'V-D', 'V-B']);

    // Must never mutate input array
    expect(bigVouchers.map((v) => v.voucherLabel)).toEqual(snapshotOrder);
  });

  it('computes exact decimal.js filtered voucher subtotals and respects CURRENCY_MINOR_UNITS', () => {
    const subtotal = summarizeDrilldownVouchers(VN_VOUCHERS, VN_VOUCHERS.length);
    expect(subtotal).toEqual({
      totalCount: 3,
      matchingCount: 3,
      reversalCount: 1,
      netAmount: '300000000',
      absoluteExposure: '340000000',
    });

    // Floating-point trap check: 0.1 + 0.2 === 0.3 exactly
    const decimalVouchers: StatementLineDrilldownVoucher[] = [
      { ...VN_VOUCHERS[0]!, amountVnd: '0.10', reversal: false },
      { ...VN_VOUCHERS[1]!, amountVnd: '0.20', reversal: false },
    ];
    expect(summarizeDrilldownVouchers(decimalVouchers, 2).netAmount).toBe('0.3');

    expect(drilldownMinorUnits('VND')).toBe(0);
    expect(drilldownMinorUnits('JPY')).toBe(0);
    expect(drilldownMinorUnits('USD')).toBe(2);
    expect(drilldownMinorUnits('GBP')).toBe(2);
    expect(drilldownMinorUnits('KWD')).toBe(3);
    expect(drilldownMinorUnits('CLF')).toBe(4);
    expect(drilldownMinorUnits('XXX')).toBe(2);

    expect(normalizeDrilldownCurrency(' usd ', 'VND')).toBe('USD');
    expect(normalizeDrilldownCurrency('', 'GBP')).toBe('GBP');
    expect(normalizeDrilldownCurrency('invalid', 'SGD')).toBe('SGD');
    expect(normalizeDrilldownCurrency('US1', 'SGD')).toBe('SGD');

    expect(formatDrilldownCsvAmountCell('25000.5', 'USD')).toBe('25000.50');
    expect(formatDrilldownCsvAmountCell('25000.1234', 'USD')).toBe('25000.1234');
    expect(formatDrilldownCsvAmountCell('300000000', 'VND')).toBe('300000000');
    expect(formatDrilldownCsvAmountCell('-0.00', 'USD')).toBe('0.00');
    expect(formatDrilldownCsvAmountCell('=1+1', 'USD')).toBe('"\'=1+1"');
    expect(formatDrilldownCsvPercentCell('60.00')).toBe('60.00');
    expect(formatDrilldownCsvPercentCell(null)).toBe('');
    expect(formatDrilldownCsvPercentCell('+CMD|calc')).toBe('"\'+CMD|calc"');
  });

  it('neutralizes formula injection payloads including leading whitespace and invisible Unicode controls', () => {
    const payloads = [
      '=SUM(A1:A10)',
      '+1+1',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("https://evil.example")',
      '\u200B=SUM(A1)',
      '\uFEFF+1',
      '\u2800@cmd',
      '\u3164-2',
      '\u0007=1',
      '\u{E0001}=1',
    ];
    for (const payload of payloads) {
      expect(neutralizeDrilldownCsvFormula(payload), payload).toBe(`'${payload}`);
      expect(escapeDrilldownCsvCell(payload).startsWith('"\''), payload).toBe(true);
    }
    expect(neutralizeDrilldownCsvFormula('Operating Revenue')).toBe('Operating Revenue');
    expect(escapeDrilldownCsvCell('Say "hi", now')).toBe('"Say ""hi"", now"');
  });

  it('builds a rectangular UTF-8 BOM RFC 4180 CRLF Audit Workpaper CSV with summary, GL accounts, vouchers, subtotal, truncation note, and ZERO raw UUIDs', () => {
    const globalData = makeGlobalDrilldown('us_gaap');
    const subtotal = summarizeDrilldownVouchers(globalData.vouchers, globalData.vouchers.length);
    const csv = buildStatementDrilldownWorkpaperCsv({
      data: { ...globalData, truncated: true },
      vouchers: globalData.vouchers,
      subtotal,
      currency: 'USD',
      regime: 'us_gaap',
      compareLabel: 'Prior year (2025-Q3)',
      filterState: { query: 'acme', sourceKind: 'invoice', sort: 'amount_desc' },
      labels: makeEnCsvLabels('IS'),
    });

    expect(csv.startsWith(STATEMENT_DRILLDOWN_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const body = csv.slice(1).trimEnd();
    const rawLines = body.split('\r\n');
    // 1 header + 1 line summary + 1 GL account + 2 vouchers + 1 subtotal + 1 truncation notice = 7 rows
    expect(rawLines).toHaveLength(7);

    const parsedRows = rawLines.map(parseCsvRow);
    const columnCount = parsedRows[0]!.length;
    expect(columnCount).toBe(15);
    for (const row of parsedRows) {
      expect(row).toHaveLength(columnCount);
    }

    // Line summary row
    expect(parsedRows[1]![0]).toBe('Line summary');
    expect(parsedRows[1]![1]).toBe('IS');
    expect(parsedRows[1]![2]).toBe('US GAAP');
    expect(parsedRows[1]![9]).toBe('25000.30');
    expect(parsedRows[1]![13]).toBe('USD');

    // GL account row
    expect(parsedRows[2]![0]).toBe('GL account');
    expect(parsedRows[2]![4]).toBe('4000');
    expect(parsedRows[2]![9]).toBe('25000.30');

    // Formula-neutralized voucher row
    expect(parsedRows[3]![0]).toBe('Voucher');
    expect(parsedRows[3]![4]).toBe('INV-2026-001');
    expect(parsedRows[3]![7]).toBe("'\u200B+Acme Buyer, Corp");
    expect(parsedRows[3]![9]).toBe('15000.10');
    expect(parsedRows[3]![14]).toBe('\'=SUM(A1:A2) Q3 SaaS "Enterprise" subscription');

    // Filtered subtotal row
    expect(parsedRows[5]![0]).toBe('Filtered subtotal');
    expect(parsedRows[5]![9]).toBe('25000.30');
    expect(parsedRows[5]![13]).toBe('USD');

    // Truncation notice row
    expect(parsedRows[6]![0]).toBe('Truncation notice');

    // Strictly ZERO raw Postgres UUIDs anywhere in the CSV
    expect(csv).not.toContain(ENTITY_A);
    expect(csv).not.toContain(ENTRY_UUID_1);
    expect(csv).not.toContain(ENTRY_UUID_2);
    expect(csv).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });

  it('sanitizes workpaper CSV filenames and triggers deferred object URL revocation on download', async () => {
    expect(sanitizeStatementDrilldownFilenameSegment('../../Đống Đa\u200B', 'fallback')).toBe('dong-da');
    expect(sanitizeStatementDrilldownCsvFilename('../con.csv')).not.toContain('..');
    expect(
      statementDrilldownCsvFilename({
        orgSlug: 'acme-us',
        statement: 'b02',
        regime: 'us_gaap',
        lineCode: 'revenue',
        toDate: '2026-09-30',
        currency: 'USD',
      }),
    ).toBe('acme-us-is-line-revenue-usd-2026-09-30-workpaper.csv');
    expect(
      statementDrilldownCsvFilename({
        orgSlug: 'vn-co',
        statement: 'b01',
        regime: 'tt133',
        lineCode: '110',
        toDate: '2026-09-30',
        currency: 'VND',
      }),
    ).toBe('vn-co-b01-line-110-vnd-2026-09-30-workpaper.csv');

    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const clickSpy = vi.fn();
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => clickSpy(node.download);
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:drilldown-csv');
    URL.revokeObjectURL = revokeSpy;
    try {
      const ok = downloadStatementDrilldownCsv(
        'workpaper.csv',
        `${STATEMENT_DRILLDOWN_CSV_UTF8_BOM}a,b\r\n1,2\r\n`,
      );
      expect(ok).toBe(true);
      expect(clickSpy).toHaveBeenCalledWith('workpaper.csv');
      expect(revokeSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(STATEMENT_DRILLDOWN_CSV_REVOKE_DELAY_MS);
      expect(revokeSpy).toHaveBeenCalledWith('blob:drilldown-csv');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      await dom.teardownScopedDom();
      vi.useRealTimers();
    }
  });
});

describe('StatementDrilldownSheet live search, filter, sort, subtotal, CSV export, and scope reset (#12832)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.drilldownCalls = [];
    testState.drilldownHandler = null;
    testState.aiMeter = { aiOn: false, state: 'ok', resetAt: null };
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('supports live voucher search, source-kind filter, decimal.js sort, filtered subtotal, empty-filter reset, and WCAG 2.5.3 in EN & VI', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const renderSheet = async (locale: 'vi' | 'en' = 'vi') => {
      setActiveLocale(locale);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <OrgCurrencyProvider currency="VND">
              <I18nProvider>
                <StatementDrilldownSheet
                  open
                  orgMatchesSlug
                  onClose={() => undefined}
                  slug="demo-org"
                  period="2026-09"
                  legalEntityId={ENTITY_A}
                  sheetId="sheet-vn-filter"
                  target={{
                    statement: 'b02',
                    lineCode: '01',
                    lineLabel: 'Doanh thu bán hàng và cung cấp dịch vụ',
                    fromDate: '2026-09-01',
                    toDate: '2026-09-30',
                    compareFromDate: '2025-09-01',
                    compareToDate: '2025-09-30',
                  }}
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };

    await renderSheet('vi');

    // Initial state: 3 vouchers sorted by amount_desc -> 220M, 100M, -20M; net subtotal = 300.000.000
    expect(container.querySelector('[data-testid="statement-drilldown-voucher-0"]')?.textContent).toContain(
      'HĐ 1C26TAA-0000123',
    );
    expect(container.querySelector('[data-testid="statement-drilldown-filtered-subtotal"]')?.textContent).toContain(
      '300.000.000',
    );

    // Search "minh anh" -> matches 220M invoice + -20M reversal = 200.000.000 net subtotal
    const searchInput = container.querySelector('[data-testid="statement-drilldown-voucher-search"]')!;
    expect(searchInput.getAttribute('class') ?? '').toContain('min-h-11');
    await act(async () => {
      setControlValue(searchInput, 'minh anh');
    });
    expect(container.querySelector('[data-testid="statement-drilldown-filtered-subtotal"]')?.textContent).toContain(
      '200.000.000',
    );
    expect(container.querySelector('[data-testid="statement-drilldown-vouchers-count"]')?.textContent).toContain('2');

    // Filter sourceKind to 'manual' -> only BT-00012 (-20.000.000)
    const sourceSelect = container.querySelector('[data-testid="statement-drilldown-voucher-source-filter"]')!;
    await act(async () => {
      setControlValue(sourceSelect, 'manual');
    });
    expect(container.querySelector('[data-testid="statement-drilldown-vouchers-count"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-testid="statement-drilldown-voucher-0"]')?.textContent).toContain('BT-00012');
    expect(container.querySelector('[data-testid="statement-drilldown-filtered-subtotal"]')?.textContent).toContain(
      '-20.000.000',
    );

    // WCAG 2.5.3 Label in Name check in VI (while reset button & export button are both mounted)
    for (const btn of findButtons(container).filter((b) => Boolean(b.getAttribute('aria-label')))) {
      const visible = collectVisibleText(btn).replace(/\s+/g, ' ').trim();
      const aria = (btn.getAttribute('aria-label') ?? '').trim();
      expect(aria.startsWith(visible), `[vi] "${aria}" must start with "${visible}"`).toBe(true);
      expect(btn.getAttribute('class') ?? '').toContain('min-h-11');
    }

    // Switch to EN and verify WCAG 2.5.3 Label in Name in EN as well
    await renderSheet('en');
    for (const btn of findButtons(container).filter((b) => Boolean(b.getAttribute('aria-label')))) {
      const visible = collectVisibleText(btn).replace(/\s+/g, ' ').trim();
      const aria = (btn.getAttribute('aria-label') ?? '').trim();
      expect(aria.startsWith(visible), `[en] "${aria}" must start with "${visible}"`).toBe(true);
      expect(btn.getAttribute('class') ?? '').toContain('min-h-11');
    }

    // Non-matching search -> shows empty-filter state and reset button restores all 3 vouchers
    const enSearch = container.querySelector('[data-testid="statement-drilldown-voucher-search"]')!;
    await act(async () => {
      setControlValue(enSearch, 'no-such-counterparty-xyz');
    });
    expect(container.querySelector('[data-testid="statement-drilldown-no-matches"]')).not.toBeNull();

    const resetBtn = container.querySelector('[data-testid="statement-drilldown-empty-reset"]')!;
    await act(async () => {
      clickNode(resetBtn);
    });
    expect(container.querySelector('[data-testid="statement-drilldown-vouchers-count"]')?.textContent).toContain('3');

    // Change sort to date_desc -> BT-00012 (2026-09-28) becomes first
    const sortSelect = container.querySelector('[data-testid="statement-drilldown-voucher-sort"]')!;
    await act(async () => {
      setControlValue(sortSelect, 'date_desc');
    });
    expect(container.querySelector('[data-testid="statement-drilldown-voucher-0"]')?.textContent).toContain('BT-00012');
  });

  it('reads live search synchronously at CSV click time, exports Global USD workpaper, and resets state across [slug, legalEntityId, statement, lineCode]', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadedFilenames: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => downloadedFilenames.push(node.download ?? '');
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:global-workpaper';
    });
    URL.revokeObjectURL = vi.fn();

    testState.drilldownHandler = async (input) => ({
      ...makeGlobalDrilldown('us_gaap'),
      legalEntityId: (input.legalEntityId as string | undefined) ?? ENTITY_A,
      statement: input.statement as 'b01' | 'b02',
      lineCode: String(input.lineCode),
    });

    const renderGlobal = async (props: {
      slug?: string;
      legalEntityId?: string;
      statement?: 'b01' | 'b02';
      lineCode?: string;
      orgMatchesSlug?: boolean;
    } = {}) => {
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <StatementDrilldownSheet
                  open
                  orgMatchesSlug={props.orgMatchesSlug ?? true}
                  onClose={() => undefined}
                  slug={props.slug ?? 'acme-us'}
                  period="2026-Q3"
                  legalEntityId={props.legalEntityId ?? ENTITY_A}
                  sheetId="sheet-us-csv"
                  target={{
                    statement: props.statement ?? 'b02',
                    lineCode: props.lineCode ?? 'revenue',
                    lineLabel: 'Operating Revenue',
                    fromDate: '2026-07-01',
                    toDate: '2026-09-30',
                    compareFromDate: '2025-07-01',
                    compareToDate: '2025-09-30',
                    regime: 'us_gaap',
                  }}
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };

    try {
      await renderGlobal();

      // Mutate input DOM value directly right before clicking Export CSV to prove synchronous DOM read
      const searchNode = container.querySelector('[data-testid="statement-drilldown-voucher-search"]')!;
      fakeValueSetter.call(searchNode, 'northwind');
      const exportBtn = container.querySelector('[data-testid="statement-drilldown-export-csv"]')!;
      await act(async () => {
        clickNode(exportBtn);
      });

      expect(downloadedFilenames).toEqual(['acme-us-is-line-revenue-usd-2026-09-30-workpaper.csv']);
      expect(createdBlobs).toHaveLength(1);
      const exportedBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(exportedBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const exportedText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(exportedBytes);
      expect(exportedText.startsWith(STATEMENT_DRILLDOWN_CSV_UTF8_BOM)).toBe(true);
      expect(exportedText).toContain('Northwind Holdings');
      expect(exportedText).not.toContain('Acme Buyer, Corp');
      expect(exportedText).toContain('"USD"');
      expect(exportedText).not.toContain('VND');
      expect(exportedText).not.toContain(ENTRY_UUID_2);
      expect(container.querySelector('[data-testid="statement-drilldown-csv-status"]')?.textContent).toContain('1');

      // Apply filter/sort state then verify scope resets across all 4 keys:
      await act(async () => {
        setControlValue(container.querySelector('[data-testid="statement-drilldown-voucher-search"]')!, 'acme');
        setControlValue(container.querySelector('[data-testid="statement-drilldown-voucher-source-filter"]')!, 'invoice');
        setControlValue(container.querySelector('[data-testid="statement-drilldown-voucher-sort"]')!, 'date_asc');
      });

      // 1. Change lineCode -> resets search, filter, sort, status
      await renderGlobal({ lineCode: 'cost_of_goods_sold' });
      expect(container.querySelector('[data-testid="statement-drilldown-voucher-search"]')?.value).toBe('');
      expect(selectedOptionValue(container.querySelector('[data-testid="statement-drilldown-voucher-source-filter"]'))).toBe('all');
      expect(selectedOptionValue(container.querySelector('[data-testid="statement-drilldown-voucher-sort"]'))).toBe('amount_desc');
      expect(container.querySelector('[data-testid="statement-drilldown-csv-status"]')).toBeNull();

      // 2. Change statement -> resets state
      await act(async () => {
        setControlValue(container.querySelector('[data-testid="statement-drilldown-voucher-search"]')!, 'acme');
      });
      await renderGlobal({ statement: 'b01', lineCode: 'cost_of_goods_sold' });
      expect(container.querySelector('[data-testid="statement-drilldown-voucher-search"]')?.value).toBe('');

      // 3. Change legalEntityId -> resets state
      await act(async () => {
        setControlValue(container.querySelector('[data-testid="statement-drilldown-voucher-source-filter"]')!, 'cash_bank');
      });
      await renderGlobal({ statement: 'b01', lineCode: 'cost_of_goods_sold', legalEntityId: ENTITY_B });
      expect(selectedOptionValue(container.querySelector('[data-testid="statement-drilldown-voucher-source-filter"]'))).toBe('all');

      // 4. Change slug -> refetches under org-scoped query key and resets sort state & order
      await act(async () => {
        setControlValue(container.querySelector('[data-testid="statement-drilldown-voucher-sort"]')!, 'amount_asc');
      });
      expect(container.querySelector('[data-testid="statement-drilldown-voucher-0"]')?.textContent).toContain('BANK-2026-009');
      await renderGlobal({ slug: 'acme-uk', statement: 'b01', lineCode: 'cost_of_goods_sold', legalEntityId: ENTITY_B });
      expect(selectedOptionValue(container.querySelector('[data-testid="statement-drilldown-voucher-sort"]'))).toBe('amount_desc');
      expect(container.querySelector('[data-testid="statement-drilldown-voucher-0"]')?.textContent).toContain('INV-2026-001');

      // 5. Fail-closed orgMatchesSlug=false -> sheet closes, zero new RPC calls
      const callsBeforeBlock = testState.drilldownCalls.length;
      await renderGlobal({ slug: 'other-org', orgMatchesSlug: false });
      expect(container.querySelector('[data-mock-sheet="closed"]')).not.toBeNull();
      expect(testState.drilldownCalls.length).toBe(callsBeforeBlock);
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('propagates active org bookCurrency into StatementVarianceCommentaryCard without VND fallback drift and works 100% with AI off', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const variance: StatementsVariance = {
      b01StartOfYear: null,
      b02LastYear: null,
      b02Previous: null,
      b03LastYear: null,
      topMovers: {
        b01: [],
        b02: [],
        b02Basis: 'lastYear',
        b03: [],
        combined: [
          {
            statement: 'b02',
            code: 'revenue',
            label: 'Operating Revenue',
            category: 'revenue',
            total: false,
            current: '25000.30',
            prior: '10000.00',
            deltaVnd: '15000.30',
            deltaPct: '150.00',
            direction: 'up',
            isNew: false,
          },
        ],
      },
    };

    setActiveLocale('en');
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <OrgCurrencyProvider currency="GBP">
            <I18nProvider>
              <StatementVarianceCommentaryCard
                period="2026-Q3"
                legalEntityId={ENTITY_A}
                regime="uk_gaap"
                b01Balanced
                compareB02Period="2025-Q3"
                compareB01AsOf="2025-12-31"
                variance={variance}
              />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    const text = collectVisibleText(container);
    expect(text).toContain('£15,000.30');
    expect(text).not.toContain('VND');
    expect(container.querySelector('[data-testid="statement-commentary-ai-trigger"]')).toBeNull();
  });
});

describe('Wave 23-4 guardrails: i18n parity, SPDX, zero em dashes, zero VND drift, zero coworker chat (#12832)', () => {
  it('maintains 1:1 en/vi parity across ledger.drilldown.{search,filter,sort,subtotal,csv} and clean source guardrails', () => {
    const subsections = ['search', 'filter', 'sort', 'subtotal', 'csv'] as const;
    for (const sub of subsections) {
      const enKeys = collectNestedKeys(en.ledger.drilldown[sub] as unknown as Record<string, unknown>);
      const viKeys = collectNestedKeys(viMessages.ledger.drilldown[sub] as unknown as Record<string, unknown>);
      expect(viKeys, `ledger.drilldown.${sub}`).toEqual(enKeys);
    }

    const prodFiles = [
      join(import.meta.dirname, '..', 'src', 'lib', 'statement-drilldown-csv.ts'),
      join(import.meta.dirname, '..', 'src', 'components', 'finance', 'statement-drilldown-sheet.tsx'),
    ];
    const allFiles = [
      ...prodFiles,
      join(import.meta.dirname, '..', 'test', 'statement-drilldown-csv-filter.test.tsx'),
    ];
    for (const file of allFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(src, file).not.toContain('\u2014');
    }
    for (const file of prodFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/An Nhan|An Nhân|DOS Cloud/i);
    }

    const sheetSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'finance', 'statement-drilldown-sheet.tsx'),
      'utf8',
    );
    expect(sheetSrc).not.toMatch(/currency:\s*string\s*=\s*['"]VND['"]/);
    expect(sheetSrc).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly|trợ lý|assistant/i);
  });
});
