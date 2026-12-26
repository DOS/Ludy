// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 14-5 (#12346):
// - Trial Balance search (Vietnamese-diacritic-insensitive), account-class filter (VN + Global),
//   hide-zero-balance toggle (decimal.js), 1-click reset, and formula-safe CSV export
// - Account Ledger CSV export (full and partial pagination states)
// - Parties (AR/AP) search (name & tax code), Global 1100/2000 parity, and formula-safe CSV export
// - WCAG 2.5.3 Label in Name across all 3 Export CSV buttons in BOTH EN and VI (unit + rendered DOM)
// - Tenancy switch isolation ([slug, entity.legalEntityId] filter reset + orgMatchesSlug / org.isPending guard)
// - Guardrails: 1:1 en/vi parity, zero em dashes, zero coworker chat controls, containment outside scroll containers.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  LEDGER_CSV_REVOKE_DELAY_MS,
  LEDGER_CSV_UTF8_BOM,
  accountLedgerCsvFilename,
  buildAccountLedgerCsv,
  buildPartiesCsv,
  buildTrialBalanceCsv,
  classifyTrialBalanceAccountClass,
  countTrialBalanceByClass,
  detectLedgerChartStyle,
  downloadLedgerCsv,
  escapeLedgerCsvCell,
  filterPartyRows,
  filterTrialBalanceRows,
  formatLedgerCsvDecimalCell,
  isTrialBalanceRowZeroClosing,
  isZeroDecimal,
  neutralizeLedgerCsvFormula,
  normalizeLedgerSearchText,
  partiesCsvFilename,
  sanitizeLedgerCsvFilename,
  summarizePartyTotals,
  summarizeTrialBalanceTotals,
  trialBalanceCsvFilename,
  type LedgerAccountExportData,
  type LedgerPartyRow,
  type LedgerTrialBalanceRow,
} from '../src/lib/ledger-csv.ts';
import type { LedgerSearch } from '../src/lib/ledger.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'vn-co',
  legalEntityId: '0190a000-0000-7000-8000-000000000001' as string | undefined,
  search: {} as LedgerSearch,
  org: { slug: 'vn-co', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' } as Record<string, unknown> | null,
  orgPending: false,
  report: null as Record<string, unknown> | null,
  accountPage: null as unknown,
  confirmDialogProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => testState.search,
    useNavigate: () => (opts: { search?: LedgerSearch }) => {
      if (opts?.search) testState.search = opts.search;
    },
    Link: ({
      children,
      to,
      className,
      'aria-label': ariaLabel,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      className?: string;
      'aria-label'?: string;
      'data-testid'?: string;
    }) => (
      <a href={typeof to === 'string' ? to : '#'} className={className} aria-label={ariaLabel} data-testid={testId}>
        {children}
      </a>
    ),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: [
      {
        id: testState.legalEntityId ?? '0190a000-0000-7000-8000-000000000001',
        name: 'Primary Entity',
        kind: 'company',
        isDefault: true,
      },
    ],
  }),
}));

vi.mock('../src/components/party-balance-confirmation-dialog.tsx', () => ({
  PartyBalanceConfirmationDialog: (props: Record<string, unknown>) => {
    testState.confirmDialogProps.push(props);
    return null;
  },
}));
vi.mock('../src/components/period-lock.tsx', () => ({ PeriodLockPanel: () => null }));
vi.mock('../src/components/year-archive.tsx', () => ({ YearArchivePanel: () => null }));
vi.mock('../src/components/tt58-books-panel.tsx', () => ({ Tt58BooksPanel: () => null }));
vi.mock('../src/components/tt58-statements-panel.tsx', () => ({ Tt58StatementsPanel: () => null }));
vi.mock('../src/components/finance/international-statements-panel.tsx', () => ({
  InternationalStatementsPanel: () => null,
}));
vi.mock('../src/components/finance/statement-drilldown-sheet.tsx', () => ({
  StatementDrilldownSheet: () => null,
  StatementVarianceCommentaryCard: () => null,
  VariancePctBadge: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const resolveData = (key: string): unknown => {
    switch (key) {
      case 'org.get':
        return testState.orgPending ? new Promise(() => undefined) : testState.org;
      case 'org.taxProfile':
        return { fiscalYearEndMonth: 12 };
      case 'ledger.period':
        return testState.report;
      default:
        return null;
    }
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => resolveData(joined),
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (offset: number) => unknown;
            initialPageParam: number;
            getNextPageParam: (last: unknown) => unknown;
          }) => ({
            queryKey: [...path, opts.input(opts.initialPageParam)],
            initialPageParam: opts.initialPageParam,
            getNextPageParam: opts.getNextPageParam,
            queryFn: async () => testState.accountPage,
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
    apiFetch: vi.fn(),
    getCurrentOrg: () => testState.slug,
    takeOrgLeftNotice: () => null,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { LedgerPage } = await import('../src/routes/ledger.tsx');

const VN_TB_ROWS: LedgerTrialBalanceRow[] = [
  {
    accountCode: '111',
    accountName: 'Tiền mặt',
    parentCode: null,
    level: 0,
    openingDebit: '5000000',
    openingCredit: '0',
    debit: '1000000',
    credit: '500000',
    closingDebit: '5500000',
    closingCredit: '0',
  },
  {
    accountCode: '133',
    accountName: 'Thuế GTGT được khấu trừ',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '0',
    debit: '200000',
    credit: '200000',
    closingDebit: '0',
    closingCredit: '0',
  },
  {
    accountCode: '1331',
    accountName: 'Thuế GTGT được khấu trừ của hàng hóa',
    parentCode: '133',
    level: 1,
    openingDebit: '0',
    openingCredit: '0',
    debit: '200000',
    credit: '200000',
    closingDebit: '0',
    closingCredit: '0',
  },
  {
    accountCode: '331',
    accountName: 'Phải trả cho người bán',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '2000000',
    debit: '500000',
    credit: '1000000',
    closingDebit: '0',
    closingCredit: '2500000',
  },
  {
    accountCode: '411',
    accountName: 'Vốn đầu tư của chủ sở hữu',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '3000000',
    debit: '0',
    credit: '0',
    closingDebit: '0',
    closingCredit: '3000000',
  },
  {
    accountCode: '511',
    accountName: 'Doanh thu bán hàng',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '0',
    debit: '1000000',
    credit: '1000000',
    closingDebit: '0',
    closingCredit: '0',
  },
  {
    accountCode: '642',
    accountName: 'Chi phí quản lý kinh doanh',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '0',
    debit: '1000000',
    credit: '1000000',
    closingDebit: '0.00',
    closingCredit: '-0.00',
  },
];

const GLOBAL_TB_ROWS: LedgerTrialBalanceRow[] = [
  {
    accountCode: '1010',
    accountName: 'Cash in Bank',
    parentCode: null,
    level: 0,
    openingDebit: '10000.00',
    openingCredit: '0',
    debit: '2500.50',
    credit: '1000.25',
    closingDebit: '11500.25',
    closingCredit: '0',
  },
  {
    accountCode: '2000',
    accountName: 'Accounts Payable',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '4000.00',
    debit: '0',
    credit: '500.00',
    closingDebit: '0',
    closingCredit: '4500.00',
  },
  {
    accountCode: '3000',
    accountName: 'Owner Equity',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '6000.00',
    debit: '0',
    credit: '0',
    closingDebit: '0',
    closingCredit: '6000.00',
  },
  {
    accountCode: '4000',
    accountName: 'Operating Revenue',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '0',
    debit: '0',
    credit: '2500.50',
    closingDebit: '0',
    closingCredit: '2500.50',
  },
  {
    accountCode: '6100',
    accountName: 'Operating Expenses',
    parentCode: null,
    level: 0,
    openingDebit: '0',
    openingCredit: '0',
    debit: '1500.25',
    credit: '0',
    closingDebit: '1500.25',
    closingCredit: '0',
  },
];

const SAMPLE_RECEIVABLES: LedgerPartyRow[] = [
  {
    partyId: 'p-1',
    partyName: 'Công ty TNHH Ánh Dương',
    partyTaxCode: '0101234567',
    opening: '1000000',
    increase: '500000',
    decrease: '200000',
    closing: '1300000',
  },
  {
    partyId: 'p-2',
    partyName: '=HYPERLINK("https://evil.example","Click")',
    partyTaxCode: '0309999999',
    opening: '0',
    increase: '250000.50',
    decrease: '0',
    closing: '250000.50',
  },
];

const SAMPLE_PAYABLES: LedgerPartyRow[] = [
  {
    partyId: 'p-3',
    partyName: 'Đoàn Minh Tuấn Logistics',
    partyTaxCode: '0208887776',
    opening: '500000',
    increase: '100000',
    decrease: '600000',
    closing: '0',
  },
];

const SAMPLE_ACCOUNT_LEDGER: LedgerAccountExportData & { total: number; offset: number; period: { period: string; kind: 'month'; from: string; to: string } } = {
  period: { period: '2026-09', kind: 'month', from: '2026-09-01', to: '2026-09-30' },
  account: { code: '111', name: 'Tiền mặt' },
  opening: '5000000',
  debit: '1000000',
  credit: '500000',
  closing: '5500000',
  total: 2,
  offset: 0,
  lines: [
    {
      entryId: 'e1',
      entryDate: '2026-09-05',
      reference: 'PT-001',
      description: 'Thu tiền bán hàng',
      reversal: false,
      accountCode: '111',
      counterAccounts: ['131'],
      partyName: 'Công ty TNHH Ánh Dương',
      debit: '1000000',
      credit: '0',
      balance: '6000000',
    },
    {
      entryId: 'e2',
      entryDate: '2026-09-12',
      reference: 'PC-002',
      description: '+cmd|" /C calc"!A0',
      reversal: true,
      accountCode: '111',
      counterAccounts: ['331'],
      partyName: 'Đoàn Minh Tuấn Logistics',
      debit: '0',
      credit: '500000',
      balance: '5500000',
    },
  ],
};

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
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

describe('ledger-csv pure filters, decimal.js math, and CSV hygiene (#12346)', () => {
  it('supports Vietnamese-diacritic-insensitive multi-token search across accounts and parties', () => {
    expect(normalizeLedgerSearchText('  Tiền   gửi Ngân hàng Đống Đa ')).toBe('tien gui ngan hang dong da');
    expect(filterTrialBalanceRows(VN_TB_ROWS, { query: 'tien mat' }).map((r) => r.accountCode)).toEqual(['111']);
    expect(filterTrialBalanceRows(VN_TB_ROWS, { query: 'thue hang hoa' }).map((r) => r.accountCode)).toEqual(['1331']);
    expect(filterPartyRows(SAMPLE_RECEIVABLES, 'anh duong').map((r) => r.partyId)).toEqual(['p-1']);
    expect(filterPartyRows(SAMPLE_RECEIVABLES, '0309999999').map((r) => r.partyId)).toEqual(['p-2']);
    expect(filterPartyRows(SAMPLE_PAYABLES, 'doan minh tuan').map((r) => r.partyId)).toEqual(['p-3']);
  });

  it('classifies account classes accurately for both Vietnam 3-digit COA and Global 4-digit COA', () => {
    expect(detectLedgerChartStyle(VN_TB_ROWS)).toBe('vn');
    expect(detectLedgerChartStyle(GLOBAL_TB_ROWS)).toBe('global');

    expect(classifyTrialBalanceAccountClass(VN_TB_ROWS[0]!, 'vn')).toBe('asset');
    expect(classifyTrialBalanceAccountClass(VN_TB_ROWS[3]!, 'vn')).toBe('liability');
    expect(classifyTrialBalanceAccountClass(VN_TB_ROWS[4]!, 'vn')).toBe('equity');
    expect(classifyTrialBalanceAccountClass(VN_TB_ROWS[5]!, 'vn')).toBe('revenue');
    expect(classifyTrialBalanceAccountClass(VN_TB_ROWS[6]!, 'vn')).toBe('expense');

    expect(classifyTrialBalanceAccountClass(GLOBAL_TB_ROWS[0]!, 'global')).toBe('asset');
    expect(classifyTrialBalanceAccountClass(GLOBAL_TB_ROWS[1]!, 'global')).toBe('liability');
    expect(classifyTrialBalanceAccountClass(GLOBAL_TB_ROWS[2]!, 'global')).toBe('equity');
    expect(classifyTrialBalanceAccountClass(GLOBAL_TB_ROWS[3]!, 'global')).toBe('revenue');
    expect(classifyTrialBalanceAccountClass(GLOBAL_TB_ROWS[4]!, 'global')).toBe('expense');

    expect(countTrialBalanceByClass(VN_TB_ROWS, { style: 'vn' })).toEqual({
      all: 7,
      asset: 3,
      liability: 1,
      equity: 1,
      revenue: 1,
      expense: 1,
    });
    expect(countTrialBalanceByClass(GLOBAL_TB_ROWS, { style: 'global' })).toEqual({
      all: 5,
      asset: 1,
      liability: 1,
      equity: 1,
      revenue: 1,
      expense: 1,
    });
  });

  it('hides zero-closing-balance rows via decimal.js and computes non-double-counted exact subtotals', () => {
    expect(isZeroDecimal('0')).toBe(true);
    expect(isZeroDecimal('-0.00')).toBe(true);
    expect(isZeroDecimal('0.0001')).toBe(false);
    expect(isTrialBalanceRowZeroClosing(VN_TB_ROWS[1]!)).toBe(true);
    expect(isTrialBalanceRowZeroClosing(VN_TB_ROWS[6]!)).toBe(true);
    expect(isTrialBalanceRowZeroClosing(VN_TB_ROWS[0]!)).toBe(false);

    const nonZero = filterTrialBalanceRows(VN_TB_ROWS, { hideZero: true, style: 'vn' });
    expect(nonZero.map((r) => r.accountCode)).toEqual(['111', '331', '411']);

    // When both parent 133 and child 1331 are visible, 1331 is not double-counted.
    const assetRows = filterTrialBalanceRows(VN_TB_ROWS, { accountClass: 'asset', style: 'vn' });
    expect(summarizeTrialBalanceTotals(assetRows, VN_TB_ROWS)).toEqual({
      openingDebit: '5000000',
      openingCredit: '0',
      debit: '1200000',
      credit: '700000',
      closingDebit: '5500000',
      closingCredit: '0',
    });

    // When only child 1331 is visible (parent 133 excluded by search), 1331 IS counted.
    const onlyChild = filterTrialBalanceRows(VN_TB_ROWS, { query: '1331', style: 'vn' });
    expect(summarizeTrialBalanceTotals(onlyChild, VN_TB_ROWS)).toEqual({
      openingDebit: '0',
      openingCredit: '0',
      debit: '200000',
      credit: '200000',
      closingDebit: '0',
      closingCredit: '0',
    });

    // Exact decimal.js precision beyond IEEE-754 MAX_SAFE_INTEGER.
    const bigTotals = summarizePartyTotals([
      {
        partyId: 'b1',
        partyName: 'Big 1',
        partyTaxCode: null,
        opening: '9007199254740993.10',
        increase: '0.20',
        decrease: '0',
        closing: '9007199254740993.30',
      },
    ]);
    expect(bigTotals.closing).toBe('9007199254740993.3');

    // Offsetting sub-accounts (1331 Dr 100, 1332 Cr 100 -> parent 133 nets to 0):
    // hideZero keeps parent 133 visible so parent-netted closing totals remain 0/0 instead of inflating to 100/100.
    const offsettingRows: LedgerTrialBalanceRow[] = [
      {
        accountCode: '133',
        accountName: 'Thuế GTGT được khấu trừ',
        parentCode: null,
        level: 0,
        openingDebit: '0',
        openingCredit: '0',
        debit: '100',
        credit: '100',
        closingDebit: '0',
        closingCredit: '0',
      },
      {
        accountCode: '1331',
        accountName: 'Thuế GTGT hàng hóa',
        parentCode: '133',
        level: 1,
        openingDebit: '0',
        openingCredit: '0',
        debit: '100',
        credit: '0',
        closingDebit: '100',
        closingCredit: '0',
      },
      {
        accountCode: '1332',
        accountName: 'Thuế GTGT TSCĐ',
        parentCode: '133',
        level: 1,
        openingDebit: '0',
        openingCredit: '0',
        debit: '0',
        credit: '100',
        closingDebit: '0',
        closingCredit: '100',
      },
    ];
    const filteredOffset = filterTrialBalanceRows(offsettingRows, { hideZero: true, style: 'vn' });
    expect(filteredOffset.map((r) => r.accountCode)).toEqual(['133', '1331', '1332']);
    expect(summarizeTrialBalanceTotals(filteredOffset, offsettingRows)).toEqual({
      openingDebit: '0',
      openingCredit: '0',
      debit: '100',
      credit: '100',
      closingDebit: '0',
      closingCredit: '0',
    });
  });

  it('neutralizes raw and masked formula triggers (=, +, -, @, \\t, \\r), emits raw UTF-8 BOM + CRLF, and sanitizes filenames', () => {
    const triggers = [
      '=SUM(A1:A2)',
      '+1+1',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '   =HYPERLINK("http://x")',
      '\u200B=1+1',
      '\uFEFF+cmd|calc',
      '\u00A0\u3164@IMPORTXML()',
    ];
    for (const payload of triggers) {
      expect(neutralizeLedgerCsvFormula(payload).startsWith("'"), payload).toBe(true);
    }
    expect(escapeLedgerCsvCell('Acme, "Inc"')).toBe('"Acme, ""Inc"""');
    expect(formatLedgerCsvDecimalCell('-0.00')).toBe('0');
    expect(formatLedgerCsvDecimalCell('1500000.50')).toBe('1500000.5');
    expect(formatLedgerCsvDecimalCell('=1+1')).toBe("'=1+1");

    const tbCsv = buildTrialBalanceCsv(
      VN_TB_ROWS.slice(0, 1),
      summarizeTrialBalanceTotals(VN_TB_ROWS.slice(0, 1), VN_TB_ROWS),
      'VND',
      {
        headers: {
          code: en.ledger.columns.code,
          name: en.ledger.columns.name,
          level: en.ledger.columns.level,
          openingDebit: en.ledger.columns.openingDebit,
          openingCredit: en.ledger.columns.openingCredit,
          debit: en.ledger.columns.debit,
          credit: en.ledger.columns.credit,
          closingDebit: en.ledger.columns.closingDebit,
          closingCredit: en.ledger.columns.closingCredit,
          currency: en.ledger.columns.currency,
        },
        total: en.ledger.total,
      },
    );
    expect(tbCsv.startsWith(LEDGER_CSV_UTF8_BOM)).toBe(true);
    expect(tbCsv.endsWith('\r\n')).toBe(true);
    expect(tbCsv.replaceAll('\r\n', '')).not.toContain('\n');

    const glCsv = buildAccountLedgerCsv(SAMPLE_ACCOUNT_LEDGER, 'VND', {
      headers: {
        date: en.ledger.columns.date,
        reference: en.ledger.columns.reference,
        description: en.ledger.columns.description,
        account: en.ledger.columns.lineAccount,
        counter: en.ledger.columns.counter,
        party: en.ledger.columns.party,
        debit: en.ledger.columns.debit,
        credit: en.ledger.columns.credit,
        balance: en.ledger.columns.balance,
        reversal: en.ledger.columns.reversal,
        currency: en.ledger.columns.currency,
      },
      openingRow: en.ledger.openingRow,
      turnoverRow: en.ledger.turnoverRow,
      closingRow: en.ledger.closingRow,
      reversalYes: en.ledger.csv.reversalYes,
      partialNotice: 'Showing 2 of 5 lines',
    });
    expect(glCsv.startsWith(LEDGER_CSV_UTF8_BOM)).toBe(true);
    expect(glCsv).toContain('"\'+cmd|"" /C calc""!A0"');
    expect(glCsv).toContain('Opening balance');
    expect(glCsv).toContain('Showing 2 of 5 lines');
    expect(glCsv).toContain('Closing balance');

    const partiesCsv = buildPartiesCsv(
      [
        { side: 'receivable', accountCode: '1100', rows: SAMPLE_RECEIVABLES },
        { side: 'payable', accountCode: '2000', rows: SAMPLE_PAYABLES },
      ],
      'USD',
      {
        headers: {
          type: en.ledger.columns.type,
          account: en.ledger.columns.lineAccount,
          taxCode: en.ledger.columns.taxId,
          party: en.ledger.columns.party,
          opening: en.ledger.columns.opening,
          increase: en.ledger.columns.increase,
          decrease: en.ledger.columns.decrease,
          closing: en.ledger.columns.closing,
          currency: en.ledger.columns.currency,
        },
        receivableType: en.ledger.csv.receivableType,
        payableType: en.ledger.csv.payableType,
        noParty: en.ledger.noParty,
      },
    );
    expect(partiesCsv.startsWith(LEDGER_CSV_UTF8_BOM)).toBe(true);
    expect(partiesCsv).toContain('Tax ID');
    expect(partiesCsv).toContain(',1100,');
    expect(partiesCsv).toContain(',2000,');
    expect(partiesCsv).toContain('"\'=HYPERLINK(""https://evil.example"",""Click"")"');

    expect(sanitizeLedgerCsvFilename('../../../etc/passwd\u200B.csv')).toBe('etc-passwd.csv');
    expect(trialBalanceCsvFilename({ orgSlug: 'Acme/VN', period: '2026-09', accountClass: 'asset', hideZero: true })).toBe(
      'acme-vn-trial-balance-2026-09-asset-non-zero.csv',
    );
    expect(accountLedgerCsvFilename({ orgSlug: 'global-co', period: '2026-09', accountCode: '1010.USD', partial: true })).toBe(
      'global-co-general-ledger-1010-usd-2026-09-partial.csv',
    );
    expect(partiesCsvFilename({ orgSlug: 'global-co', period: '2026-Q3' })).toBe('global-co-parties-ledger-2026-q3.csv');
  });

  it('defers URL.revokeObjectURL via setTimeout when downloading CSV', async () => {
    vi.useFakeTimers();
    const domHarness = createScopedDomHarness();
    domHarness.installScopedDom();
    const clickSpy = vi.fn();
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          clickSpy(node.download);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:ledger-csv');
    URL.revokeObjectURL = revokeSpy;
    try {
      const ok = downloadLedgerCsv('test.csv', `${LEDGER_CSV_UTF8_BOM}a,b\r\n1,2\r\n`);
      expect(ok).toBe(true);
      expect(clickSpy).toHaveBeenCalledWith('test.csv');
      expect(revokeSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(LEDGER_CSV_REVOKE_DELAY_MS);
      expect(revokeSpy).toHaveBeenCalledWith('blob:ledger-csv');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      await domHarness.teardownScopedDom();
      vi.useRealTimers();
    }
  });
});

describe('WCAG 2.5.3 Label in Name, i18n parity, and guardrails (#12346)', () => {
  it('ensures every Export CSV aria-label starts verbatim with visible button text in both EN and VI', () => {
    const enLabel = en.ledger.csv.exportButton;
    expect(enLabel).toBe('Export CSV');
    for (const key of [
      'exportTrialBalanceAria',
      'exportAccountLedgerAria',
      'exportAccountLedgerPartialAria',
      'exportPartiesAria',
    ] as const) {
      expect(en.ledger.csv[key].startsWith(enLabel), `en.ledger.csv.${key}`).toBe(true);
    }

    const viLabel = viMessages.ledger.csv.exportButton;
    expect(viLabel).toBe('Xuất CSV');
    for (const key of [
      'exportTrialBalanceAria',
      'exportAccountLedgerAria',
      'exportAccountLedgerPartialAria',
      'exportPartiesAria',
    ] as const) {
      expect(viMessages.ledger.csv[key].startsWith(viLabel), `vi.ledger.csv.${key}`).toBe(true);
    }
  });

  it('maintains 1:1 en/vi key parity, zero em dashes, zero coworker chat controls, and valid containment', () => {
    expect(Object.keys(en.ledger.filters).sort()).toEqual(Object.keys(viMessages.ledger.filters).sort());
    expect(Object.keys(en.ledger.filters.classes).sort()).toEqual(Object.keys(viMessages.ledger.filters.classes).sort());
    expect(Object.keys(en.ledger.csv).sort()).toEqual(Object.keys(viMessages.ledger.csv).sort());

    const checkNoEmDash = (obj: Record<string, unknown>, prefix: string) => {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') {
          expect(v, `${prefix}.${k} must not contain em dash`).not.toContain('\u2014');
        } else if (v && typeof v === 'object') {
          checkNoEmDash(v as Record<string, unknown>, `${prefix}.${k}`);
        }
      }
    };
    checkNoEmDash(en.ledger.filters as unknown as Record<string, unknown>, 'en.ledger.filters');
    checkNoEmDash(en.ledger.csv as unknown as Record<string, unknown>, 'en.ledger.csv');
    checkNoEmDash(viMessages.ledger.filters as unknown as Record<string, unknown>, 'vi.ledger.filters');
    checkNoEmDash(viMessages.ledger.csv as unknown as Record<string, unknown>, 'vi.ledger.csv');

    const ledgerSrc = readFileSync(resolve(import.meta.dirname, '..', 'src', 'routes', 'ledger.tsx'), 'utf8');
    expect(ledgerSrc).toContain('accounting-table-region');
    expect(ledgerSrc).toContain('accounting-stacked-cv');
    expect(ledgerSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    expect(ledgerSrc).not.toContain('\u2014');

    const csvSrc = readFileSync(resolve(import.meta.dirname, '..', 'src', 'lib', 'ledger-csv.ts'), 'utf8');
    expect(csvSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(csvSrc).not.toContain('\u2014');
  });
});

describe('LedgerPage mounted DOM: filters, WCAG 2.5.3 Label in Name, CSV exports, and tenancy isolation (#12346)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    domHarness = createScopedDomHarness();
    testState.qc.clear();
    testState.slug = 'vn-co';
    testState.legalEntityId = '0190a000-0000-7000-8000-000000000001';
    testState.search = { report: 'trialBalance', period: '2026-09' };
    testState.orgPending = false;
    testState.confirmDialogProps = [];
    testState.org = { slug: 'vn-co', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    testState.report = {
      period: { period: '2026-09', kind: 'month', from: '2026-09-01', to: '2026-09-30' },
      trialBalance: {
        rows: VN_TB_ROWS,
        totals: summarizeTrialBalanceTotals(VN_TB_ROWS, VN_TB_ROWS),
        balanced: true,
      },
      receivables: {
        accountCode: '131',
        rows: SAMPLE_RECEIVABLES,
        totals: summarizePartyTotals(SAMPLE_RECEIVABLES),
      },
      payables: {
        accountCode: '331',
        rows: SAMPLE_PAYABLES,
        totals: summarizePartyTotals(SAMPLE_PAYABLES),
      },
    };
    testState.accountPage = SAMPLE_ACCOUNT_LEDGER;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
  });

  function renderPage(locale: 'en' | 'vi' = 'en', currency = 'VND'): ReactNode {
    return (
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency={currency}>
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
              <LedgerPage />
            </IntlProvider>
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>
    );
  }

  it('Trial Balance: filters by search, class, hide-zero, resets, verifies WCAG 2.5.3 in EN & VI, and exports CSV', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadNames: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:tb-csv';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(renderPage('en'));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      const exportBtn = rootNode.querySelector('[data-testid="tb-export-csv"]')!;
      expect(exportBtn).not.toBeNull();
      expect(exportBtn.textContent.trim()).toBe('Export CSV');
      expect(exportBtn.getAttribute('aria-label')?.startsWith(exportBtn.textContent.trim())).toBe(true);

      const classGroup = rootNode.querySelector('[data-testid="tb-class-filters"]');
      expect(classGroup?.getAttribute('role')).toBe('group');
      expect(rootNode.querySelector('[data-testid="tb-class-all"]')?.getAttribute('aria-pressed')).toBe('true');

      const status = rootNode.querySelector('[data-testid="tb-filter-status"]');
      expect(status?.getAttribute('role')).toBe('status');
      expect(status?.getAttribute('aria-live')).toBe('polite');
      expect(status?.textContent).toContain('7 of 7');

      // Toggle Hide zero-balance rows -> keeps 3 accounts (111, 331, 411).
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="tb-hide-zero-toggle"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="tb-hide-zero-toggle"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelector('[data-testid="tb-filter-status"]')?.textContent).toContain('3 of 7');

      // Filter by Assets class -> keeps 1 account (111).
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="tb-class-asset"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="tb-class-asset"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelector('[data-testid="tb-filter-status"]')?.textContent).toContain('1 of 7');

      // Export CSV of filtered rows.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="tb-export-csv"]')!);
        await flushDom();
      });
      expect(downloadNames).toEqual(['vn-co-trial-balance-2026-09-asset-non-zero.csv']);
      expect(createdBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(LEDGER_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('111');
      expect(csvText).not.toContain('331');

      // Reset restores all 7 accounts.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="tb-reset-filters"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="tb-filter-status"]')?.textContent).toContain('7 of 7');

      // Re-render in Vietnamese and verify WCAG 2.5.3 Label in Name.
      await act(async () => {
        root.render(renderPage('vi'));
        await flushDom();
      });
      const viExportBtn = rootNode.querySelector('[data-testid="tb-export-csv"]')!;
      expect(viExportBtn.textContent.trim()).toBe('Xuất CSV');
      expect(viExportBtn.getAttribute('aria-label')?.startsWith(viExportBtn.textContent.trim())).toBe(true);

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('Account Ledger & Parties tabs: verifies WCAG 2.5.3 Label in Name in EN & VI, Parties search, Global 1100/2000 CSV, and partial GL aria-label', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => undefined;
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:gl-parties-csv';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      // Account Ledger tab (partial loaded: 2 of 5 lines).
      testState.search = { report: 'generalLedger', period: '2026-09', account: '111' };
      testState.accountPage = { ...SAMPLE_ACCOUNT_LEDGER, total: 5 };
      await act(async () => {
        root.render(renderPage('en'));
        await flushDom();
      });
      const rootNode = container as unknown as FakeDomNode;
      const glBtnEn = rootNode.querySelector('[data-testid="gl-export-csv"]')!;
      expect(glBtnEn.textContent.trim()).toBe('Export CSV');
      expect(glBtnEn.getAttribute('aria-label')?.startsWith('Export CSV')).toBe(true);
      expect(glBtnEn.getAttribute('aria-label')).toContain('2 of 5');

      // Export partial account ledger CSV and verify explicit partial notice row inside the CSV.
      await act(async () => {
        clickNode(glBtnEn);
        await flushDom();
      });
      expect(createdBlobs).toHaveLength(1);
      const glPartialCsv = await createdBlobs[0]!.text();
      expect(glPartialCsv).toContain('Showing 2 of 5 lines');

      await act(async () => {
        root.render(renderPage('vi'));
        await flushDom();
      });
      const glBtnVi = rootNode.querySelector('[data-testid="gl-export-csv"]')!;
      expect(glBtnVi.textContent.trim()).toBe('Xuất CSV');
      expect(glBtnVi.getAttribute('aria-label')?.startsWith('Xuất CSV')).toBe(true);

      // VN Parties tab shows balance confirmation buttons passing '131' / '331'.
      testState.search = { report: 'parties', period: '2026-09' };
      await act(async () => {
        root.render(renderPage('en', 'VND'));
        await flushDom();
      });
      const vnConfirmBtn = rootNode.querySelectorAll('button').find((btn) =>
        (btn.getAttribute('aria-label') ?? '').includes('Công ty TNHH Ánh Dương'),
      );
      expect(vnConfirmBtn).toBeDefined();
      await act(async () => {
        clickNode(vnConfirmBtn!);
        await flushDom();
      });
      expect(testState.confirmDialogProps.at(-1)?.defaultAccountCode).toBe('131');

      // Parties tab on Global org (1100 / 2000 + Tax ID): balance confirmation unlocks and maps 1100 -> '131' and 2000 -> '331' (#12568).
      testState.slug = 'global-co';
      testState.org = { slug: 'global-co', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
      testState.report = {
        ...testState.report,
        receivables: {
          accountCode: '1100',
          rows: SAMPLE_RECEIVABLES,
          totals: summarizePartyTotals(SAMPLE_RECEIVABLES),
        },
        payables: {
          accountCode: '2000',
          rows: SAMPLE_PAYABLES,
          totals: summarizePartyTotals(SAMPLE_PAYABLES),
        },
      };
      testState.search = { report: 'parties', period: '2026-09' };
      testState.qc.clear();

      await act(async () => {
        root.render(renderPage('en', 'USD'));
        await flushDom();
      });
      expect(rootNode.textContent).toContain('Accounts receivable (1100)');
      expect(rootNode.textContent).toContain('Accounts payable (2000)');
      const globalArConfirmBtn = rootNode.querySelectorAll('button').find((btn) =>
        (btn.getAttribute('aria-label') ?? '').includes('Công ty TNHH Ánh Dương'),
      );
      expect(globalArConfirmBtn).toBeDefined();
      await act(async () => {
        clickNode(globalArConfirmBtn!);
        await flushDom();
      });
      expect(testState.confirmDialogProps.at(-1)?.defaultAccountCode).toBe('131');

      const globalApConfirmBtn = rootNode.querySelectorAll('button').find((btn) =>
        (btn.getAttribute('aria-label') ?? '').includes('Đoàn Minh Tuấn Logistics'),
      );
      expect(globalApConfirmBtn).toBeDefined();
      await act(async () => {
        clickNode(globalApConfirmBtn!);
        await flushDom();
      });
      expect(testState.confirmDialogProps.at(-1)?.defaultAccountCode).toBe('331');

      const partiesBtnEn = rootNode.querySelector('[data-testid="parties-export-csv"]')!;
      expect(partiesBtnEn.textContent.trim()).toBe('Export CSV');
      expect(partiesBtnEn.getAttribute('aria-label')?.startsWith('Export CSV')).toBe(true);

      // Diacritic-insensitive search matches only 1 party ("doan minh").
      await act(async () => {
        setInputValue(rootNode.querySelector('[data-testid="parties-search-input"]')!, 'doan minh');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="parties-filter-status"]')?.textContent).toContain('1 of 3');

      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="parties-export-csv"]')!);
        await flushDom();
      });
      expect(createdBlobs).toHaveLength(2);
      const csvText = await createdBlobs[1]!.text();
      expect(csvText).toContain('Tax ID');
      expect(csvText).toContain(',2000,');
      expect(csvText).toContain('Đoàn Minh Tuấn Logistics');

      // Verify VI WCAG 2.5.3 on Parties button.
      await act(async () => {
        root.render(renderPage('vi', 'USD'));
        await flushDom();
      });
      const partiesBtnVi = rootNode.querySelector('[data-testid="parties-export-csv"]')!;
      expect(partiesBtnVi.textContent.trim()).toBe('Xuất CSV');
      expect(partiesBtnVi.getAttribute('aria-label')?.startsWith('Xuất CSV')).toBe(true);

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('Tenancy isolation: resets filters on [slug, legalEntityId] switch and guards Export CSV + isGlobalOrg on orgMatchesSlug / org.isPending', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createObjectUrlSpy = vi.fn(() => 'blob:should-not-run');
    const origCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = createObjectUrlSpy;

    try {
      await act(async () => {
        root.render(renderPage('en'));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      await act(async () => {
        setInputValue(rootNode.querySelector('[data-testid="tb-search-input"]')!, 'tien mat');
        clickNode(rootNode.querySelector('[data-testid="tb-hide-zero-toggle"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="tb-filter-status"]')?.textContent).toContain('1 of 7');

      // Switch legalEntityId -> resets local filter state.
      testState.legalEntityId = '0190a000-0000-7000-8000-000000000099';
      await act(async () => {
        root.render(renderPage('en'));
        await flushDom();
      });
      expect((rootNode.querySelector('[data-testid="tb-search-input"]') as FakeDomNode & { value: string }).value).toBe('');
      expect(rootNode.querySelector('[data-testid="tb-hide-zero-toggle"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(rootNode.querySelector('[data-testid="tb-filter-status"]')?.textContent).toContain('7 of 7');

      // Re-apply search, then switch slug to a new org while org.data still holds stale global slug!
      await act(async () => {
        setInputValue(rootNode.querySelector('[data-testid="tb-search-input"]')!, '331');
        await flushDom();
      });
      testState.slug = 'other-org';
      testState.org = { slug: 'stale-global-org', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
      testState.qc.setQueryData(['org', 'get'], testState.org);

      await act(async () => {
        root.render(renderPage('en'));
        await flushDom();
      });

      // Filters reset on slug switch and isGlobalOrg falls back to false when !orgMatchesSlug.
      const tbSearchAfterSwitch = rootNode.querySelector('[data-testid="tb-search-input"]') as FakeDomNode & { value: string };
      expect(tbSearchAfterSwitch.value).toBe('');
      expect(tbSearchAfterSwitch.getAttribute('placeholder')).toContain('131');
      expect(tbSearchAfterSwitch.getAttribute('placeholder')).not.toContain('1100');
      // Export CSV button is disabled and click does NOT trigger download when !orgMatchesSlug.
      const tbExport = rootNode.querySelector('[data-testid="tb-export-csv"]')!;
      expect(tbExport.disabled).toBe(true);
      await act(async () => {
        clickNode(tbExport);
        await flushDom();
      });
      expect(createObjectUrlSpy).not.toHaveBeenCalled();

      // Also verify disabled when org.isPending === true.
      testState.orgPending = true;
      testState.qc.removeQueries({ queryKey: ['org', 'get'] });
      await act(async () => {
        root.render(renderPage('en'));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="tb-export-csv"]')?.disabled).toBe(true);

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
    }
  });
});
