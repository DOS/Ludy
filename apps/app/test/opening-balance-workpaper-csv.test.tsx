// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 24-2 (#12877):
// - Global local calendar ISO date parity vs VN vietnamToday() and existing orgMatchesSlug + [slug, legalEntityId] resets
// - All / Errors / Valid status filter chips, Vietnamese-diacritic-insensitive live search, filtered count, 1-click Reset
// - Exact decimal.js (@ludy/l10n-vn) Total Debit, Total Credit, Out-of-Balance Difference across 0dp/2dp/3dp currencies
// - Formula-injection-safe UTF-8 BOM RFC 4180 CRLF pre-posting & errors-only CSV exports (131/331 vs 1100/2000, zero raw UUIDs, synchronous live search read)
// - Visual UX Gate: Desktop 1440px / Mobile 375px responsive classes, min-h-11 targets, tabular-nums, polite aria-live,
//   WCAG 2.5.3 Label-in-Name in EN & VI, 1:1 EN/VI parity, zero em dashes, zero coworker chat controls, zero DOS/An Nhan branding.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday, type OpeningBalancePreview, type OpeningRowError } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import { buildTemplate } from '../src/lib/opening-balance.ts';
import {
  buildOpeningBalanceCsv,
  countOpeningBalanceRows,
  dayAfterIso,
  downloadOpeningBalanceCsv,
  escapeOpeningBalanceCsvCell,
  filterOpeningBalanceRows,
  formatOpeningBalanceCsvDecimalCell,
  isNonZeroOpeningAmount,
  localCalendarTodayIso,
  neutralizeOpeningBalanceCsvText,
  normalizeOpeningBalanceSearchText,
  OPENING_BALANCE_CSV_UTF8_BOM,
  OPENING_BALANCE_ROW_FILTERS,
  openingBalanceCsvFilename,
  openingBalanceCurrencyMinorUnits,
  resolveOpeningBalanceAccountsDate,
  sanitizeOpeningBalanceCsvFilename,
  summarizeOpeningBalanceRows,
  type OpeningBalancePreviewRow,
} from '../src/lib/opening-balance-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co',
  legalEntityId: '0190a000-0000-7000-8000-0000000000e1' as string | undefined,
  entityReady: true,
  org: {
    id: '0190a000-0000-7000-8000-0000000000a1',
    slug: 'global-co',
    name: 'Global Co',
    role: 'owner',
    localizationPack: 'global',
    baseCurrency: 'USD',
  } as Record<string, unknown> | null,
  booksRegime: { regime: 'ifrs_sme' } as { regime: string },
  accounts: [
    { code: '1010', name: 'Cash', active: true },
    { code: '1100', name: 'Accounts Receivable', active: true },
    { code: '2000', name: 'Accounts Payable', active: true },
  ] as Array<{ code: string; name: string; active: boolean }>,
  preview: null as OpeningBalancePreview | null,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: testState.slug }),
  Link: ({
    children,
    to,
    className,
  }: {
    children?: ReactNode;
    to?: string;
    className?: string;
  }) => (
    <a href={typeof to === 'string' ? to : '#'} className={className}>
      {children}
    </a>
  ),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: testState.entityReady,
    legalEntityId: testState.legalEntityId,
    entities: [],
    chosen: null,
  }),
}));

vi.mock('../src/components/opening-invoice-carryover-banner.tsx', () => ({
  OpeningInvoiceCarryOverBanner: () => null,
}));

vi.mock('../src/components/opening-invoice-draft-panel.tsx', () => ({
  OpeningInvoiceDraftPanel: () => <div data-testid="mock-opening-invoice-draft-panel" />,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => {
                testState.queryCalls.push({ path: joined, input: opts?.input });
                if (joined === 'org.get') return testState.org;
                if (joined === 'booksRegime.effective') return testState.booksRegime;
                if (joined === 'accounts.list') return testState.accounts;
                if (joined === 'openingBalance.preview') return testState.preview;
                return null;
              },
            };
          };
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
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => testState.slug,
    isStepUpRequired: () => false,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { OpeningBalancePage } = await import('../src/routes/opening-balance.tsx');

function makeRow(overrides: Partial<OpeningBalancePreviewRow>): OpeningBalancePreviewRow {
  return {
    rowNo: 2,
    accountCode: '111',
    accountName: 'Tiền mặt',
    debit: '1000000',
    credit: '0',
    partyTaxCode: null,
    partyName: null,
    invoiceNumber: null,
    issueDate: null,
    dueDate: null,
    skipped: false,
    errors: [],
    ...overrides,
  };
}

function makePreview(overrides: Partial<OpeningBalancePreview> = {}): OpeningBalancePreview {
  return {
    asOf: '2025-12-31',
    rows: [
      makeRow({
        rowNo: 2,
        accountCode: '1100',
        accountName: 'Accounts Receivable',
        debit: '1250.50',
        credit: '0',
        partyTaxCode: 'US-99-1234',
        partyName: 'Acme Trading LLC',
        invoiceNumber: 'INV-2025-01',
        issueDate: '2025-11-15',
        dueDate: '2025-12-15',
        errors: [],
      }),
      makeRow({
        rowNo: 3,
        accountCode: '2000',
        accountName: 'Accounts Payable',
        debit: '0',
        credit: '1000.00',
        partyTaxCode: 'GB-88-4421',
        partyName: '=SUM(1,2) Beta Supply',
        invoiceNumber: 'BILL-77',
        issueDate: '2025-12-01',
        dueDate: '2025-12-31',
        errors: ['INVOICE_WRONG_SIDE', 'AMOUNT_FRACTION'],
      }),
      makeRow({
        rowNo: 4,
        accountCode: '1010',
        accountName: 'Cash on hand',
        debit: '0',
        credit: '0',
        skipped: true,
        errors: [],
      }),
    ],
    totals: { debit: '1250.50', credit: '1000.00', difference: '250.50' },
    errors: ['UNBALANCED'],
    openingEntry: { id: '0190a000-0000-7000-8000-000000000099', entryDate: '2024-12-31' },
    firstEntryDate: null,
    lines: 2,
    invoices: 1,
    ok: false,
    ...overrides,
  };
}

async function flushDom(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setControlValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function pickWorkbookFile(node: FakeDomNode, accounts: Array<{ code: string; name: string }>, isGlobal: boolean, bookCurrency: string): void {
  const bytes = buildTemplate(accounts, { isGlobal, bookCurrency });
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const fileLike = {
    name: 'opening-balance.xlsx',
    size: bytes.byteLength,
    arrayBuffer: async () => buf,
  } as unknown as File;
  (node as unknown as { files: File[] }).files = [fileLike];
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

describe('opening-balance-csv pure date parity, search, filters, decimal totals, and CSV security (#12877)', () => {
  it('resolves local calendar ISO date for Global orgs, vietnamToday() for VN orgs, and dayAfterIso when asOf is set', () => {
    // Synthetic Date whose UTC instant is 2026-06-15T19:30:00Z (2026-06-16 in Asia/Ho_Chi_Minh UTC+7)
    // while local calendar getters report 2026-06-15, verifying timezone-independent Global vs VN parity.
    const baseMs = Date.parse('2026-06-15T19:30:00.000Z');
    const syntheticNow = new Date(baseMs);
    syntheticNow.getFullYear = () => 2026;
    syntheticNow.getMonth = () => 5; // June (0-indexed)
    syntheticNow.getDate = () => 15;

    expect(localCalendarTodayIso(syntheticNow)).toBe('2026-06-15');
    expect(vietnamToday(syntheticNow)).toBe('2026-06-16');

    expect(resolveOpeningBalanceAccountsDate('', true, syntheticNow)).toBe('2026-06-15');
    expect(resolveOpeningBalanceAccountsDate('', false, syntheticNow)).toBe('2026-06-16');
    expect(resolveOpeningBalanceAccountsDate('2025-12-31', true, syntheticNow)).toBe('2026-01-01');
    expect(resolveOpeningBalanceAccountsDate('2025-12-31', false, syntheticNow)).toBe('2026-01-01');
    expect(dayAfterIso('2024-02-28')).toBe('2024-02-29');
  });

  it('filters All / Errors / Valid rows and matches Vietnamese diacritic-insensitive multi-token search', () => {
    const rows: OpeningBalancePreviewRow[] = [
      makeRow({
        rowNo: 2,
        accountCode: '131',
        accountName: 'Phải thu của khách hàng',
        partyTaxCode: '0101234564',
        partyName: 'Công ty TNHH Đông Á',
        invoiceNumber: 'HD-001',
        errors: [],
      }),
      makeRow({
        rowNo: 3,
        accountCode: '331',
        accountName: 'Phải trả cho người bán',
        partyTaxCode: '0309876546',
        partyName: 'Nhà cung cấp Nguyễn Minh Đức',
        invoiceNumber: 'NCC-2025-09',
        errors: ['INVOICE_DUPLICATE'],
      }),
      makeRow({
        rowNo: 4,
        accountCode: '111',
        accountName: 'Tiền mặt',
        debit: '0',
        credit: '0',
        skipped: true,
        errors: [],
      }),
    ];

    expect(normalizeOpeningBalanceSearchText('  Đông   Á  Nguyễn  ')).toBe('dong a nguyen');
    expect(countOpeningBalanceRows(rows)).toEqual({ all: 2, errors: 1, valid: 1, skipped: 1 });

    expect(filterOpeningBalanceRows(rows, { status: 'all' }).map((r) => r.rowNo)).toEqual([2, 3]);
    expect(filterOpeningBalanceRows(rows, { status: 'errors' }).map((r) => r.rowNo)).toEqual([3]);
    expect(filterOpeningBalanceRows(rows, { status: 'valid' }).map((r) => r.rowNo)).toEqual([2]);

    // Diacritic-insensitive search across account code, account name, party MST, party name, and invoice number.
    expect(filterOpeningBalanceRows(rows, { query: 'dong a' }).map((r) => r.rowNo)).toEqual([2]);
    expect(filterOpeningBalanceRows(rows, { query: '331 nguyen duc' }).map((r) => r.rowNo)).toEqual([3]);
    expect(filterOpeningBalanceRows(rows, { query: '0101234564' }).map((r) => r.rowNo)).toEqual([2]);
    expect(filterOpeningBalanceRows(rows, { query: 'ncc-2025-09' }).map((r) => r.rowNo)).toEqual([3]);
    expect(filterOpeningBalanceRows(rows, { status: 'valid', query: 'nguyen duc' })).toEqual([]);

    // Realistic >120-char Vietnamese AR row must NOT truncate trailing partyName or invoiceNumber.
    const longRow = makeRow({
      rowNo: 5,
      accountCode: '131',
      accountName: 'Phải thu của khách hàng',
      partyTaxCode: '0101234564-001',
      partyName: 'Công ty TNHH Thương mại Dịch vụ Sản xuất Thiết bị Việt Nam Thịnh Vượng',
      invoiceNumber: 'HD-2025-0088',
      errors: [],
    });
    expect(filterOpeningBalanceRows([longRow], { query: 'HD-2025-0088' }).map((r) => r.rowNo)).toEqual([5]);
    expect(filterOpeningBalanceRows([longRow], { query: 'thinh vuong' }).map((r) => r.rowNo)).toEqual([5]);
    expect(filterOpeningBalanceRows([longRow], { query: '131 viet nam hd-2025-0088' }).map((r) => r.rowNo)).toEqual([5]);

    // Zero display helper treats '0', '0.00', '-0.000', null, and empty as zero.
    expect(isNonZeroOpeningAmount('0')).toBe(false);
    expect(isNonZeroOpeningAmount('0.00')).toBe(false);
    expect(isNonZeroOpeningAmount('-0.000')).toBe(false);
    expect(isNonZeroOpeningAmount(null)).toBe(false);
    expect(isNonZeroOpeningAmount('0.01')).toBe(true);
    expect(isNonZeroOpeningAmount('1250.50')).toBe(true);
  });

  it('computes exact decimal.js totals and out-of-balance across 0dp (VND/JPY), 2dp (USD), and 3dp (KWD) currencies', () => {
    expect(openingBalanceCurrencyMinorUnits('VND')).toBe(0);
    expect(openingBalanceCurrencyMinorUnits('JPY')).toBe(0);
    expect(openingBalanceCurrencyMinorUnits('USD')).toBe(2);
    expect(openingBalanceCurrencyMinorUnits('KWD')).toBe(3);

    // 0dp VND with values exceeding Number.MAX_SAFE_INTEGER
    const vndSummary = summarizeOpeningBalanceRows(
      [
        makeRow({ rowNo: 2, debit: '9007199254740993', credit: '0' }),
        makeRow({ rowNo: 3, debit: '0', credit: '9007199254740992' }),
        makeRow({ rowNo: 4, debit: '999999', credit: '0', skipped: true }),
      ],
      'VND',
    );
    expect(vndSummary).toMatchObject({
      currency: 'VND',
      minorUnits: 0,
      totalDebit: '9007199254740993',
      totalCredit: '9007199254740992',
      difference: '1',
      absDifference: '1',
      isBalanced: false,
      totalRows: 2,
      validRows: 2,
      errorRows: 0,
      skippedRows: 1,
    });

    // 2dp USD: exact 0.1 + 0.2 = 0.30 (zero JS binary float drift)
    const usdBalanced = summarizeOpeningBalanceRows(
      [
        makeRow({ rowNo: 2, debit: '0.1', credit: '0' }),
        makeRow({ rowNo: 3, debit: '0.2', credit: '0' }),
        makeRow({ rowNo: 4, debit: '0', credit: '0.30' }),
      ],
      'USD',
      { isGlobal: true },
    );
    expect(usdBalanced).toMatchObject({
      currency: 'USD',
      minorUnits: 2,
      totalDebit: '0.30',
      totalCredit: '0.30',
      difference: '0.00',
      absDifference: '0.00',
      isBalanced: true,
    });

    // 3dp KWD with negative difference (credit > debit) and null invalid debit cell
    const kwdUnbalanced = summarizeOpeningBalanceRows(
      [
        makeRow({ rowNo: 2, debit: '10.125', credit: '0' }),
        makeRow({ rowNo: 3, debit: null, credit: '15.500', errors: ['AMOUNT_INVALID'] }),
      ],
      'KWD',
      { isGlobal: true },
    );
    expect(kwdUnbalanced).toMatchObject({
      currency: 'KWD',
      minorUnits: 3,
      totalDebit: '10.125',
      totalCredit: '15.500',
      difference: '-5.375',
      absDifference: '5.375',
      isBalanced: false,
      validRows: 1,
      errorRows: 1,
    });
  });

  it('neutralizes all spreadsheet formula injection payloads, emits UTF-8 BOM RFC 4180 CRLF CSV with zero UUIDs, and sanitizes filenames', () => {
    for (const payload of [
      '=SUM(A1:A2)',
      '+CMD|\' /C calc\'!A0',
      '-1+1',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("http://evil")',
      '\u200B=1+1',
      '\uFEFF+1+1',
    ]) {
      expect(neutralizeOpeningBalanceCsvText(payload).startsWith("'")).toBe(true);
      expect(escapeOpeningBalanceCsvCell(payload)).toMatch(/^"'.*"$/s);
    }

    expect(formatOpeningBalanceCsvDecimalCell('=1+1', 2)).toBe('"\'=1+1"');
    expect(formatOpeningBalanceCsvDecimalCell('+100', 2)).toBe('"\'+100"');
    expect(formatOpeningBalanceCsvDecimalCell('\u200B=1+1', 2)).toBe('"\'\u200B=1+1"');
    expect(formatOpeningBalanceCsvDecimalCell('1250.5', 2)).toBe('1250.50');
    expect(formatOpeningBalanceCsvDecimalCell('-10.25', 2)).toBe('-10.25');

    const preview = makePreview();
    const csv = buildOpeningBalanceCsv({
      rows: preview.rows,
      asOf: preview.asOf,
      currency: 'USD',
      isGlobal: true,
      entryErrors: preview.errors,
      labels: {
        headers: {
          rowNo: enMessages.openingBalance.csv.headers.rowNo,
          accountCode: enMessages.openingBalance.csv.headers.accountCode,
          accountName: enMessages.openingBalance.csv.headers.accountName,
          debit: enMessages.openingBalance.csv.headers.debit,
          credit: enMessages.openingBalance.csv.headers.credit,
          currency: enMessages.openingBalance.csv.headers.currency,
          partyTaxCode: enMessages.openingBalance.csv.headers.partyTaxId,
          partyName: enMessages.openingBalance.csv.headers.partyName,
          invoiceNumber: enMessages.openingBalance.csv.headers.invoiceNumber,
          issueDate: enMessages.openingBalance.csv.headers.issueDate,
          dueDate: enMessages.openingBalance.csv.headers.dueDate,
          status: enMessages.openingBalance.csv.headers.status,
          errors: enMessages.openingBalance.csv.headers.errors,
        },
        statusValid: enMessages.openingBalance.csv.statusValid,
        statusError: enMessages.openingBalance.csv.statusError,
        totalsRowLabel: enMessages.openingBalance.csv.totalsRowLabel,
        totalsAsOf: `As of ${preview.asOf}`,
        balancedLabel: enMessages.openingBalance.stats.balanced,
        outOfBalanceLabel: enMessages.openingBalance.stats.outOfBalance,
        formatRowError: (code: OpeningRowError) =>
          code === 'AMOUNT_FRACTION'
            ? enMessages.openingBalance.rowErrors.AMOUNT_FRACTION_GLOBAL.replace('{currency}', 'USD')
            : enMessages.openingBalance.rowErrors[code].replace('{ar}', '1100').replace('{ap}', '2000'),
        formatEntryError: (code) => enMessages.openingBalance.entryErrors[code],
      },
    });

    expect(csv.startsWith(OPENING_BALANCE_CSV_UTF8_BOM)).toBe(true);
    expect(csv).not.toMatch(UUID_RE);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    // Header + 2 non-skipped rows + 1 totals row = 4 lines
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('"Party tax ID"');
    expect(lines[1]).toContain('1250.50');
    expect(lines[2]).toContain('"\'=SUM(1,2) Beta Supply"');
    expect(lines[2]).toContain('Invoices on 1100 must be Debit only; on 2000, Credit only');
    expect(lines[2]).toContain('Too many decimal places for USD');
    expect(lines[3]).toContain('"TOTALS"');
    expect(lines[3]).toContain(',1250.50,1000.00,"USD"');
    expect(lines[3]).toContain('Out of balance: 250.50 USD');

    // Filename sanitization
    expect(
      openingBalanceCsvFilename({
        orgSlug: '../Công Ty\u200B/Global',
        asOf: '2025-12-31',
        scope: 'errors',
      }),
    ).toBe('cong-ty-global-opening-balance-errors-2025-12-31.csv');
    expect(sanitizeOpeningBalanceCsvFilename('..\\..\\evil\0name.csv')).toBe('evilname.csv');
  });
});

describe('OpeningBalancePage mounted DOM workflow, Global date parity, live-search CSV sync, and guardrails (#12877)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;
  let prevLocale: 'vi' | 'en';

  beforeEach(() => {
    prevLocale = activeLocale();
    domHarness = createScopedDomHarness();
    testState.qc.clear();
    testState.slug = 'global-co';
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e1';
    testState.entityReady = true;
    testState.org = {
      id: '0190a000-0000-7000-8000-0000000000a1',
      slug: 'global-co',
      name: 'Global Co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.booksRegime = { regime: 'ifrs_sme' };
    testState.accounts = [
      { code: '1010', name: 'Cash', active: true },
      { code: '1100', name: 'Accounts Receivable', active: true },
      { code: '2000', name: 'Accounts Payable', active: true },
    ];
    testState.preview = makePreview();
    testState.queryCalls = [];
  });

  afterEach(async () => {
    setActiveLocale(prevLocale);
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
  });

  function wrapPage(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): ReactNode {
    setActiveLocale(locale);
    return (
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>
    );
  }

  it('fails closed on org slug mismatch (blocks accounts.list, booksRegime.effective, and preview)', async () => {
    domHarness.installScopedDom();
    testState.slug = 'other-org';
    testState.org = {
      id: '0190a000-0000-7000-8000-0000000000a1',
      slug: 'global-co',
      name: 'Global Co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapPage(<OpeningBalancePage />, 'en', 'USD'));
      await flushDom();
    });

    const rootNode = container as unknown as FakeDomNode;
    expect(rootNode.querySelector('[data-testid="opening-balance-skeleton"]')).not.toBeNull();
    expect(testState.queryCalls.some((c) => c.path === 'accounts.list')).toBe(false);
    expect(testState.queryCalls.some((c) => c.path === 'booksRegime.effective')).toBe(false);
    expect(testState.queryCalls.some((c) => c.path === 'openingBalance.preview')).toBe(false);
  });

  it('renders StatStrip, All/Errors/Valid chips, live search, Reset, synchronous live-search CSV exports, and resets on [slug, legalEntityId]', async () => {
    domHarness.installScopedDom();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const exportedBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        click?: () => void;
        download?: string;
        rel?: string;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadedNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      exportedBlobs.push(blob as Blob);
      return 'blob:opening-balance-csv';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(wrapPage(<OpeningBalancePage />, 'en', 'USD'));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      // Global org initial accounts.list date uses localCalendarTodayIso().
      const initialAccountCall = testState.queryCalls.find((c) => c.path === 'accounts.list');
      expect(initialAccountCall?.input).toEqual({
        legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
        date: localCalendarTodayIso(),
      });

      // Enter asOf date (31/12/2025 -> 2025-12-31) and upload workbook to trigger preview.
      const dateInput = rootNode.querySelector('[data-testid="opening-balance-as-of-input"]')!;
      const fileInput = rootNode.querySelector('[data-testid="opening-balance-file-input"]')!;
      await act(async () => {
        setControlValue(dateInput, '31/12/2025');
        pickWorkbookFile(fileInput, testState.accounts, true, 'USD');
        await flushDom();
      });

      // StatStrip displays exact USD debit, credit, out-of-balance difference, and row health.
      expect(rootNode.querySelector('[data-testid="opening-balance-stat-strip"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="opening-balance-stat-debit"]')?.textContent).toContain('$1,250.50');
      expect(rootNode.querySelector('[data-testid="opening-balance-stat-credit"]')?.textContent).toContain('$1,000.00');
      expect(rootNode.querySelector('[data-testid="opening-balance-stat-difference"]')?.textContent).toContain('$250.50');
      expect(rootNode.querySelector('[data-testid="opening-balance-stat-difference"]')?.textContent).toContain('Out of balance');
      expect(rootNode.querySelector('[data-testid="opening-balance-stat-rows"]')?.textContent).toContain('1 / 2 valid');

      // Filter chip counts reflect 2 all, 1 error, 1 valid (excluding 1 skipped row).
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-count-all"]')?.textContent.trim()).toBe('2');
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-count-errors"]')?.textContent.trim()).toBe('1');
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-count-valid"]')?.textContent.trim()).toBe('1');

      // WCAG 2.5.3 Label-in-Name on rendered EN export buttons + min-h-11 touch targets.
      const workpaperBtn = rootNode.querySelector('[data-testid="opening-balance-export-workpaper-csv"]')!;
      const errorsBtn = rootNode.querySelector('[data-testid="opening-balance-export-errors-csv"]')!;
      expect(workpaperBtn.getAttribute('aria-label')?.startsWith(workpaperBtn.textContent.trim())).toBe(true);
      expect(errorsBtn.getAttribute('aria-label')?.startsWith(errorsBtn.textContent.trim())).toBe(true);
      expect(workpaperBtn.className).toContain('min-h-11');
      expect(errorsBtn.className).toContain('min-h-11');

      // Click Errors filter chip -> only Beta Supply row shown, Acme Trading hidden.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="opening-balance-filter-errors"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-errors"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-summary"]')?.textContent).toContain('Showing 1 of 2');
      expect(rootNode.textContent).toContain('Beta Supply');
      expect(rootNode.textContent).not.toContain('Acme Trading LLC');

      // 1-click Reset filters restores both rows.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="opening-balance-filter-reset"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.textContent).toContain('Acme Trading LLC');
      expect(rootNode.textContent).toContain('Beta Supply');

      // Export full pre-posting workpaper CSV.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="opening-balance-export-workpaper-csv"]')!);
        await flushDom();
      });
      expect(exportedBlobs).toHaveLength(1);
      expect(downloadedNames[0]).toBe('global-co-opening-balance-workpaper-2025-12-31.csv');
      const fullBytes = new Uint8Array(await exportedBlobs[0]!.arrayBuffer());
      expect(Array.from(fullBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const fullCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(fullBytes);
      expect(fullCsv).not.toMatch(UUID_RE);
      expect(fullCsv).toContain('Acme Trading LLC');
      expect(fullCsv).toContain('"\'=SUM(1,2) Beta Supply"');
      expect(rootNode.querySelector('[data-testid="opening-balance-csv-feedback"]')?.textContent).toContain('Exported 2 rows');

      // Export errors-only CSV -> contains only error row with Global 1100/2000 localized errors.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="opening-balance-export-errors-csv"]')!);
        await flushDom();
      });
      expect(exportedBlobs).toHaveLength(2);
      expect(downloadedNames[1]).toBe('global-co-opening-balance-errors-2025-12-31.csv');
      const errCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array(await exportedBlobs[1]!.arrayBuffer()));
      expect(errCsv).not.toContain('Acme Trading LLC');
      expect(errCsv).toContain('1100');
      expect(errCsv).toContain('2000');
      expect(errCsv).toContain('Too many decimal places for USD');
      expect(rootNode.querySelector('[data-testid="opening-balance-csv-feedback"]')?.textContent).toContain('Exported 1 error row');

      // Synchronous live search read at click time: mutate DOM search input value directly without React state flush,
      // then click Export CSV -> exports ONLY the matching row ("Acme Trading LLC") with filtered filename.
      const searchInput = rootNode.querySelector('[data-testid="opening-balance-search-input"]')!;
      fakeValueSetter.call(searchInput, 'INV-2025-01');
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="opening-balance-export-workpaper-csv"]')!);
        await flushDom();
      });
      expect(exportedBlobs).toHaveLength(3);
      expect(downloadedNames[2]).toBe('global-co-opening-balance-filtered-2025-12-31.csv');
      const syncFilteredCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array(await exportedBlobs[2]!.arrayBuffer()));
      expect(syncFilteredCsv).toContain('Acme Trading LLC');
      expect(syncFilteredCsv).not.toContain('Beta Supply');

      // Empty filter match renders Empty state with Reset button.
      await act(async () => {
        setControlValue(searchInput, 'non-existent-account-9999');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-empty"]')).not.toBeNull();
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="opening-balance-empty-reset"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="opening-balance-filter-empty"]')).toBeNull();

      // Switch to a VN org + different legalEntityId -> scope key resets form, VN uses vietnamToday(), and VI WCAG 2.5.3 holds.
      testState.slug = 'vn-co';
      testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e2';
      testState.org = {
        id: '0190a000-0000-7000-8000-0000000000a2',
        slug: 'vn-co',
        name: 'Công ty VN',
        role: 'owner',
        localizationPack: 'vn',
        baseCurrency: 'VND',
      };
      testState.booksRegime = { regime: 'tt133' };
      testState.accounts = [
        { code: '111', name: 'Tiền mặt', active: true },
        { code: '131', name: 'Phải thu khách hàng', active: true },
        { code: '331', name: 'Phải trả người bán', active: true },
      ];
      testState.preview = makePreview({
        rows: [
          makeRow({
            rowNo: 2,
            accountCode: '131',
            accountName: 'Phải thu khách hàng',
            debit: '5000000',
            credit: '0',
            partyTaxCode: '0101234564',
            partyName: 'Công ty Đông Á',
            errors: ['INVOICE_WRONG_SIDE'],
          }),
        ],
        totals: { debit: '5000000', credit: '0', difference: '5000000' },
      });
      testState.queryCalls = [];
      testState.qc.clear();

      await act(async () => {
        root.render(wrapPage(<OpeningBalancePage />, 'vi', 'VND'));
        await flushDom();
      });

      // Previous preview was wiped by key={`${slug}:${entity.legalEntityId ?? ''}`} reset.
      expect(rootNode.querySelector('[data-testid="opening-balance-stat-strip"]')).toBeNull();
      const vnAccountCall = testState.queryCalls.find((c) => c.path === 'accounts.list');
      expect(vnAccountCall?.input).toEqual({
        legalEntityId: '0190a000-0000-7000-8000-0000000000e2',
        date: vietnamToday(),
      });

      // Upload workbook on VN org in VI locale -> verify 131/331 error text and VI WCAG 2.5.3 prefixes.
      const vnDateInput = rootNode.querySelector('[data-testid="opening-balance-as-of-input"]')!;
      const vnFileInput = rootNode.querySelector('[data-testid="opening-balance-file-input"]')!;
      await act(async () => {
        setControlValue(vnDateInput, '31/12/2025');
        pickWorkbookFile(vnFileInput, testState.accounts, false, 'VND');
        await flushDom();
      });
      const viWorkpaperBtn = rootNode.querySelector('[data-testid="opening-balance-export-workpaper-csv"]')!;
      const viErrorsBtn = rootNode.querySelector('[data-testid="opening-balance-export-errors-csv"]')!;
      expect(viWorkpaperBtn.getAttribute('aria-label')?.startsWith(viWorkpaperBtn.textContent.trim())).toBe(true);
      expect(viErrorsBtn.getAttribute('aria-label')?.startsWith(viErrorsBtn.textContent.trim())).toBe(true);
      expect(rootNode.textContent).toContain('131');
      expect(rootNode.textContent).toContain('331');

      // Deferred URL.revokeObjectURL helper works cleanly.
      expect(downloadOpeningBalanceCsv('test-workpaper.csv', `${OPENING_BALANCE_CSV_UTF8_BOM}a,b\r\n`)).toBe(true);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('enforces EN/VI 1:1 parity, WCAG 2.5.3 prefixes, zero em dashes, zero coworker chat controls, and zero DOS/An Nhan branding', () => {
    expect(OPENING_BALANCE_ROW_FILTERS).toEqual(['all', 'errors', 'valid']);

    expect(Object.keys(viMessages.openingBalance.stats).sort()).toEqual(
      Object.keys(enMessages.openingBalance.stats).sort(),
    );
    expect(Object.keys(viMessages.openingBalance.filters).sort()).toEqual(
      Object.keys(enMessages.openingBalance.filters).sort(),
    );
    expect(Object.keys(viMessages.openingBalance.csv).sort()).toEqual(
      Object.keys(enMessages.openingBalance.csv).sort(),
    );
    expect(Object.keys(viMessages.openingBalance.csv.headers).sort()).toEqual(
      Object.keys(enMessages.openingBalance.csv.headers).sort(),
    );

    // WCAG 2.5.3 Label-in-Name verbatim visible-text prefix in EN & VI.
    expect(
      enMessages.openingBalance.csv.exportWorkpaperAria.startsWith(
        enMessages.openingBalance.csv.exportWorkpaper,
      ),
    ).toBe(true);
    expect(
      viMessages.openingBalance.csv.exportWorkpaperAria.startsWith(
        viMessages.openingBalance.csv.exportWorkpaper,
      ),
    ).toBe(true);
    expect(
      enMessages.openingBalance.csv.exportErrorsAria.startsWith(
        enMessages.openingBalance.csv.exportErrors,
      ),
    ).toBe(true);
    expect(
      viMessages.openingBalance.csv.exportErrorsAria.startsWith(
        viMessages.openingBalance.csv.exportErrors,
      ),
    ).toBe(true);

    // Global VI copy must not leak VN MST or 131/331.
    expect(viMessages.openingBalance.filters.searchLabelGlobal).not.toContain('MST');
    expect(viMessages.openingBalance.filters.searchPlaceholderGlobal).not.toContain('MST');
    expect(viMessages.openingBalance.csv.headers.partyTaxId).not.toContain('MST');

    const flattenStrings = (obj: Record<string, unknown>): string[] =>
      Object.values(obj).flatMap((v) =>
        typeof v === 'string' ? [v] : v && typeof v === 'object' ? flattenStrings(v as Record<string, unknown>) : [],
      );

    for (const bucket of [
      enMessages.openingBalance.stats,
      viMessages.openingBalance.stats,
      enMessages.openingBalance.filters,
      viMessages.openingBalance.filters,
      enMessages.openingBalance.csv,
      viMessages.openingBalance.csv,
    ]) {
      for (const value of flattenStrings(bucket)) {
        expect(value).not.toContain('\u2014');
        expect(value).not.toMatch(/An\s*Nhân|\bDOS\b/i);
        expect(value).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i);
      }
    }

    const rootDir = resolve(import.meta.dirname, '..', 'src');
    for (const rel of ['routes/opening-balance.tsx', 'lib/opening-balance-csv.ts']) {
      const src = readFileSync(resolve(rootDir, rel), 'utf8');
      expect(src, `${rel} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${rel} must not add coworker chat controls`).not.toMatch(
        /Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i,
      );
      expect(src, `${rel} must not mention DOS or An Nhan`).not.toMatch(/An\s*Nhân|\bDOS\b/);
    }
  });
});
