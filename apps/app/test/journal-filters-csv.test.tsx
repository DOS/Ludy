// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 15-3 (#12383):
// - General Journal Vietnamese-diacritic-insensitive multi-token search (capped input length)
// - Source-type filter chips (all, invoices, vouchers, manual, opening, reversals) with live facet counts & 1-click reset
// - Exact decimal.js Debit/Credit/Balance KPI summary strip with partial-scope disclosure
// - Formula-safe raw UTF-8 BOM RFC 4180 CRLF CSV export, filename sanitization, deferred revoke with error fallback
// - WCAG 2.5.3 Label in Name (EN & VI, normal & partial), tenancy/entity switch reset & fail-closed guards.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegalEntity } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  JOURNAL_CASH_VOUCHER_SOURCE,
  JOURNAL_CSV_REVOKE_DELAY_MS,
  JOURNAL_CSV_UTF8_BOM,
  JOURNAL_PURCHASE_DOCUMENT_SOURCE,
  JOURNAL_REVERSAL_SOURCE,
  JOURNAL_SEARCH_MAX_LENGTH,
  buildJournalCsv,
  classifyJournalSource,
  countJournalSources,
  downloadJournalCsv,
  escapeJournalCsvCell,
  filterJournalEntries,
  formatJournalDecimalCell,
  journalCsvFilename,
  neutralizeJournalCsvFormula,
  normalizeJournalSearchText,
  parseJournalSearchTokens,
  sanitizeJournalCsvFilename,
  summarizeJournalEntries,
  type JournalCsvLabels,
  type JournalEntryRecord,
} from '../src/lib/journal-csv.ts';
import { JOURNAL_VOUCHER_SOURCE_TYPE } from '../src/lib/journal-voucher.ts';
import { OPENING_BALANCE_SOURCE } from '../src/lib/opening-balance.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co',
  legalEntityId: '0190b000-0000-7000-8000-000000000001',
  search: {} as { from?: string; to?: string },
  org: null as Record<string, unknown> | null,
  orgPending: false,
  entries: [] as JournalEntryRecord[],
  totalCount: null as { total: number } | null,
  entities: [] as LegalEntity[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => testState.search,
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
    entities: testState.entities,
  }),
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));

vi.mock('../src/components/misa-check-panel.tsx', () => ({
  MisaCheckPanel: () => <div data-testid="misa-check" />,
}));

vi.mock('../src/components/export-template-drawer.tsx', () => ({
  ExportTemplateDrawer: () => null,
}));

vi.mock('../src/components/invoice-corrections.tsx', () => ({
  InvoiceCorrections: () => null,
}));

vi.mock('../src/routes/journal-voucher.tsx', () => ({
  JournalVoucherFormPanel: () => null,
}));

vi.mock('../src/routes/year-closing.tsx', () => ({
  YearClosingFormCard: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  const resolveData = (key: string): unknown => {
    switch (key) {
      case 'org.get':
        return testState.orgPending ? new Promise(() => undefined) : testState.org;
      case 'journal.list':
        return testState.entries;
      case 'journal.count':
        return testState.totalCount ?? { total: testState.entries.length };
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
            input: (pageParam: unknown) => unknown;
            initialPageParam: unknown;
            getNextPageParam: (lastPage: JournalEntryRecord[]) => unknown;
          }) => {
            const joined = path.join('.');
            return {
              queryKey: [...path, opts.input(opts.initialPageParam)],
              queryFn: async () => resolveData(joined),
              initialPageParam: opts.initialPageParam,
              getNextPageParam: opts.getNextPageParam,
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
    apiFetch: vi.fn(),
    getCurrentOrg: () => testState.slug,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { JournalPage } = await import('../src/routes/journal.tsx');

const ENTITY_1: LegalEntity = {
  id: '0190b000-0000-7000-8000-000000000001',
  name: 'Global Operations LLC',
  kind: 'company',
  taxCode: 'US-99-1234567',
  parentId: null,
  isDefault: true,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

const ENTITY_2: LegalEntity = {
  id: '0190b000-0000-7000-8000-000000000002',
  name: 'VN Subsidiary Co Ltd',
  kind: 'company',
  taxCode: '0312345678',
  parentId: null,
  isDefault: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

const SAMPLE_ENTRIES: JournalEntryRecord[] = [
  {
    id: 'je-invoice-1',
    entryDate: '2026-12-01',
    description: 'Hóa đơn mua dịch vụ điện văn phòng',
    sourceType: JOURNAL_PURCHASE_DOCUMENT_SOURCE,
    sourceId: 'doc-1',
    lines: [
      { lineNo: 1, accountCode: '6422', accountName: 'Chi phí quản lý doanh nghiệp', debit: '100.10', credit: '0' },
      { lineNo: 2, accountCode: '331', accountName: 'Phải trả cho người bán', debit: '0', credit: '100.10' },
    ],
    reverses: null,
    reversedBy: null,
    pendingReversalId: null,
    document: {
      id: 'doc-1',
      direction: 'purchase',
      series: '1C26TAA',
      number: '0000123',
      issueDate: '2026-12-01',
      partyName: 'Điện lực TP.HCM',
      voided: false,
    },
  },
  {
    id: 'je-voucher-2',
    entryDate: '2026-12-03',
    description: 'Thu tiền khách hàng chuyển khoản đợt 2',
    sourceType: JOURNAL_CASH_VOUCHER_SOURCE,
    sourceId: 'vc-2',
    lines: [
      { lineNo: 1, accountCode: '1121', accountName: 'Tiền gửi ngân hàng VND', debit: '200.20', credit: '0' },
      { lineNo: 2, accountCode: '131', accountName: 'Phải thu của khách hàng', debit: '0', credit: '200.20' },
    ],
    reverses: null,
    reversedBy: null,
    pendingReversalId: null,
    voucher: {
      id: 'vc-2',
      type: 'bank_credit',
      code: 'BC00042',
      partyName: 'Công ty TNHH Đoàn Kết',
    },
  },
  {
    id: 'je-manual-3',
    entryDate: '2026-12-05',
    description: 'NVK00003 Accrued audit fee adjustment',
    sourceType: JOURNAL_VOUCHER_SOURCE_TYPE,
    sourceId: 'nv-3',
    lines: [
      { lineNo: 2, accountCode: '2100', accountName: 'Accrued Liabilities', debit: '0', credit: '50.00' },
      { lineNo: 1, accountCode: '6200', accountName: 'Professional Fees', debit: '50.00', credit: '0' },
    ],
    reverses: null,
    reversedBy: { id: 'je-rev-5', entryDate: '2026-12-06' },
    pendingReversalId: null,
  },
  {
    id: 'je-opening-4',
    entryDate: '2026-01-01',
    description: 'Opening balance FY2026',
    sourceType: OPENING_BALANCE_SOURCE,
    sourceId: 'ob-4',
    lines: [
      { lineNo: 1, accountCode: '1010', accountName: 'Cash in Bank', debit: '1000.00', credit: '0' },
      { lineNo: 2, accountCode: '3000', accountName: 'Owner Equity', debit: '0', credit: '1000.00' },
    ],
    reverses: null,
    reversedBy: null,
    pendingReversalId: null,
  },
  {
    id: 'je-rev-5',
    entryDate: '2026-12-06',
    description: 'Reversal of accrued audit fee adjustment',
    sourceType: JOURNAL_REVERSAL_SOURCE,
    sourceId: 'je-manual-3',
    lines: [
      { lineNo: 1, accountCode: '2100', accountName: 'Accrued Liabilities', debit: '50.00', credit: '0' },
      { lineNo: 2, accountCode: '6200', accountName: 'Professional Fees', debit: '0', credit: '50.00' },
    ],
    reverses: { id: 'je-manual-3', entryDate: '2026-12-05' },
    reversedBy: null,
    pendingReversalId: null,
  },
];

const EN_CSV_LABELS: JournalCsvLabels = {
  headers: en.journal.csv.headers,
  sourceTypes: en.journal.csv.sourceTypes,
  status: en.journal.csv.status,
  partialRowLabel: en.journal.csv.partialRowLabel,
  partialNotice: 'Includes 5 filtered entries (10 lines) from the first 5 loaded entries only.',
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency={currency}>
          <I18nProvider>{node}</I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 15));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

describe('journal-csv pure helpers (#12383)', () => {
  it('normalizes Vietnamese diacritics, đ/Đ, whitespace, and caps search input length', () => {
    expect(normalizeJournalSearchText('  Điện   lực   Đoàn Kết  ')).toBe('dien luc doan ket');
    const longInput = `${'a'.repeat(JOURNAL_SEARCH_MAX_LENGTH)} hidden-tail`;
    const tokens = parseJournalSearchTokens(longInput);
    expect(tokens).toEqual(['a'.repeat(JOURNAL_SEARCH_MAX_LENGTH)]);
  });

  it('classifies all source types and computes live facet counts with search composition', () => {
    expect(classifyJournalSource(SAMPLE_ENTRIES[0]!)).toBe('invoices');
    expect(classifyJournalSource(SAMPLE_ENTRIES[1]!)).toBe('vouchers');
    expect(classifyJournalSource(SAMPLE_ENTRIES[2]!)).toBe('manual');
    expect(classifyJournalSource(SAMPLE_ENTRIES[3]!)).toBe('opening');
    expect(classifyJournalSource(SAMPLE_ENTRIES[4]!)).toBe('reversals');
    expect(
      classifyJournalSource({ sourceType: 'hr.payroll.run', reverses: null, document: null, voucher: null }),
    ).toBe('other');

    expect(countJournalSources(SAMPLE_ENTRIES)).toEqual({
      all: 5,
      invoices: 1,
      vouchers: 1,
      manual: 1,
      opening: 1,
      reversals: 1,
      other: 0,
    });

    // Live facet counts narrowed by search query ("audit" matches manual + reversal).
    expect(countJournalSources(SAMPLE_ENTRIES, { query: 'audit' })).toEqual({
      all: 2,
      invoices: 0,
      vouchers: 0,
      manual: 1,
      opening: 0,
      reversals: 1,
      other: 0,
    });

    // Non-standard source types (e.g., finance.expense_claim) are counted under 'other' so chip sums match 'all'.
    const withExpenseClaim: JournalEntryRecord[] = [
      ...SAMPLE_ENTRIES,
      {
        id: 'je-claim-6',
        entryDate: '2026-12-07',
        description: 'Employee travel expense claim',
        sourceType: 'finance.expense_claim',
        lines: [
          { lineNo: 1, accountCode: '6422', accountName: 'Admin', debit: '25', credit: '0' },
          { lineNo: 2, accountCode: '141', accountName: 'Advances', debit: '0', credit: '25' },
        ],
      },
    ];
    expect(countJournalSources(withExpenseClaim).other).toBe(1);
    expect(filterJournalEntries(withExpenseClaim, { source: 'other' }).map((e) => e.id)).toEqual(['je-claim-6']);
  });

  it('filters journal entries by diacritic-insensitive multi-token search and source-type filter', () => {
    // Invoice series-number + party name without diacritics
    expect(
      filterJournalEntries(SAMPLE_ENTRIES, { query: '1c26taa-0000123 dien luc' }).map((e) => e.id),
    ).toEqual(['je-invoice-1']);
    // Voucher code + party đ -> d + account code
    expect(
      filterJournalEntries(SAMPLE_ENTRIES, { query: 'bc00042 doan ket 1121' }).map((e) => e.id),
    ).toEqual(['je-voucher-2']);
    // Manual journal voucher code + account name search
    expect(
      filterJournalEntries(SAMPLE_ENTRIES, { query: 'nvk00003 accrued liabilities' }).map((e) => e.id),
    ).toEqual(['je-manual-3']);
    // Source filter + search composition
    expect(
      filterJournalEntries(SAMPLE_ENTRIES, { query: 'audit', source: 'reversals' }).map((e) => e.id),
    ).toEqual(['je-rev-5']);
  });

  it('computes exact decimal.js Debit/Credit/Balance KPI totals with zero JS float drift', () => {
    // 100.10 + 200.20 + 50.00 + 1000.00 + 50.00 = 1400.30 (exact via decimal.js, never 1400.3000000000002)
    const balanced = summarizeJournalEntries(SAMPLE_ENTRIES);
    expect(balanced).toEqual({
      entryCount: 5,
      lineCount: 10,
      totalDebit: '1400.3',
      totalCredit: '1400.3',
      difference: '0',
      isBalanced: true,
    });

    const unbalanced = summarizeJournalEntries([
      {
        lines: [
          { lineNo: 1, accountCode: '1111', accountName: 'Cash', debit: '0.1', credit: '0' },
          { lineNo: 2, accountCode: '131', accountName: 'AR', debit: '0.2', credit: '0' },
          { lineNo: 3, accountCode: '511', accountName: 'Revenue', debit: '0', credit: '0.25' },
        ],
      },
    ]);
    expect(unbalanced).toEqual({
      entryCount: 1,
      lineCount: 3,
      totalDebit: '0.3',
      totalCredit: '0.25',
      difference: '0.05',
      isBalanced: false,
    });
  });

  it('neutralizes raw and masked spreadsheet formula injection triggers and formats canonical decimals', () => {
    const payloads = [
      '=SUM(A1:A2)',
      '+1+1',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '   =CMD|"/c calc"!A0',
      '\u200B=HYPERLINK("https://evil.example")',
      '\uFEFF+1+1',
      '\u0000@SUM(A1)',
      '\u0085-2+3',
      '\u3164=1+1',
      '\u2800+2',
    ];
    for (const payload of payloads) {
      expect(neutralizeJournalCsvFormula(payload).startsWith("'"), payload).toBe(true);
      expect(escapeJournalCsvCell(payload).startsWith(`"'`), payload).toBe(true);
    }

    expect(neutralizeJournalCsvFormula('Office rent')).toBe('Office rent');
    expect(escapeJournalCsvCell('Say "hi", line1\nline2')).toBe('"Say ""hi"", line1\nline2"');

    // Canonical decimal formatting + hostile payload fallback
    expect(formatJournalDecimalCell('1200.50')).toBe('1200.5');
    expect(formatJournalDecimalCell('1200.00')).toBe('1200');
    expect(formatJournalDecimalCell('-0.00')).toBe('0');
    expect(formatJournalDecimalCell('')).toBe('');
    expect(formatJournalDecimalCell('+100')).toBe(`"'+100"`);
    expect(formatJournalDecimalCell('=1+1')).toBe(`"'=1+1"`);
    expect(formatJournalDecimalCell('\u200B-100')).toBe(`"'\u200B-100"`);
    expect(formatJournalDecimalCell('1e5')).toBe('"1e5"');
  });

  it('builds raw UTF-8 BOM RFC 4180 CRLF CSV with sorted lines, NVK ref extraction, formula safety, and optional partial disclosure row', () => {
    const hostileEntry: JournalEntryRecord = {
      id: 'je-hostile',
      entryDate: '2026-12-10',
      description: '\u200B=CMD|"calc"!A0',
      sourceType: JOURNAL_VOUCHER_SOURCE_TYPE,
      lines: [
        { lineNo: 2, accountCode: '2100', accountName: 'AP, "Main"', debit: '0.00', credit: '10.50' },
        { lineNo: 1, accountCode: '6200', accountName: 'Ops', debit: '10.50', credit: '0.00' },
      ],
      reverses: null,
      reversedBy: null,
      pendingReversalId: null,
    };

    const fullCsv = buildJournalCsv({
      entries: [hostileEntry, SAMPLE_ENTRIES[2]!],
      currency: 'usd',
      isPartial: false,
      labels: EN_CSV_LABELS,
    });
    expect(fullCsv.startsWith(JOURNAL_CSV_UTF8_BOM)).toBe(true);
    expect(fullCsv.endsWith('\r\n')).toBe(true);
    const rows = fullCsv.slice(1).trimEnd().split('\r\n');
    expect(rows).toHaveLength(5); // header + 2 lines + 2 lines
    // Line 1 comes before Line 2 even though input was unsorted
    expect(rows[1]).toContain('"6200"');
    expect(rows[1]).toContain(',10.5,0');
    expect(rows[1]).toContain(`"'\u200B=CMD|""calc""!A0"`);
    expect(rows[2]).toContain('"2100","AP, ""Main"""');
    expect(rows[2]).toContain(',0,10.5');
    // Manual journal voucher extracts NVK code as Entry / voucher ref instead of raw UUID
    expect(rows[3]).toContain('"NVK00003"');
    expect(fullCsv).not.toContain(EN_CSV_LABELS.partialRowLabel);

    const partialCsv = buildJournalCsv({
      entries: [hostileEntry],
      currency: 'VND',
      isPartial: true,
      labels: EN_CSV_LABELS,
    });
    const partialRows = partialCsv.slice(1).trimEnd().split('\r\n');
    expect(partialRows).toHaveLength(4);
    expect(partialRows[3]?.startsWith(`"${EN_CSV_LABELS.partialRowLabel}"`)).toBe(true);
    expect(partialRows[3]).toContain(EN_CSV_LABELS.partialNotice);
    // Partial disclosure row leaves Debit & Credit columns blank so SUM() is unaffected
    expect(partialRows[3]?.endsWith(',,')).toBe(true);
  });

  it('sanitizes filenames and appends -partial.csv when paginated', () => {
    expect(sanitizeJournalCsvFilename('../evil/\u200BĐoàn Kết!!.csv')).toBe('evil-doan-ket.csv');
    expect(
      journalCsvFilename({
        orgSlug: 'global-co',
        source: 'reversals',
        from: '2026-12-01',
        to: '2026-12-31',
        partial: true,
      }),
    ).toBe('global-co-journal-reversals-2026-12-01-2026-12-31-partial.csv');
    expect(journalCsvFilename({ orgSlug: 'acme', source: 'all' })).toBe('acme-journal.csv');
  });

  it('defers URL.revokeObjectURL on download success and revokes immediately on click error fallback', () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:journal-unit');
    URL.revokeObjectURL = revokeSpy;

    try {
      vi.useFakeTimers();
      const origCreateElement = document.createElement.bind(document);
      let shouldThrow = false;
      vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        const node = origCreateElement(tag) as unknown as FakeDomNode & { click?: () => void };
        if (tag.toLowerCase() === 'a') {
          node.click = () => {
            if (shouldThrow) throw new Error('blocked download');
          };
        }
        return node as unknown as HTMLElement;
      }) as typeof document.createElement);

      expect(downloadJournalCsv('acme-journal.csv', `${JOURNAL_CSV_UTF8_BOM}a\r\n`)).toBe(true);
      expect(revokeSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(JOURNAL_CSV_REVOKE_DELAY_MS);
      expect(revokeSpy).toHaveBeenCalledWith('blob:journal-unit');

      // Error fallback: returns false and revokes immediately without leaking the object URL.
      revokeSpy.mockClear();
      shouldThrow = true;
      expect(downloadJournalCsv('acme-journal.csv', `${JOURNAL_CSV_UTF8_BOM}a\r\n`)).toBe(false);
      expect(revokeSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:journal-unit');
    } finally {
      vi.useRealTimers();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      vi.restoreAllMocks();
      void harness.teardownScopedDom();
    }
  });
});

describe('JournalPage SSR & mounted DOM workflows (#12383)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.slug = 'global-co';
    testState.legalEntityId = ENTITY_1.id;
    testState.search = {};
    testState.orgPending = false;
    testState.entities = [ENTITY_1, ENTITY_2];
    testState.org = {
      slug: 'global-co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.entries = SAMPLE_ENTRIES;
    testState.totalCount = { total: SAMPLE_ENTRIES.length };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  it.each(['en', 'vi'] as const)(
    'SSR renders search, 6 source chips, decimal.js summary strip, and WCAG 2.5.3 Export CSV button (%s)',
    (locale) => {
      testState.qc.setQueryData(['org', 'get'], testState.org);
      testState.qc.setQueryData(
        ['journal', 'list', { legalEntityId: ENTITY_1.id, limit: 100 }],
        { pages: [SAMPLE_ENTRIES], pageParams: [undefined] },
      );
      testState.qc.setQueryData(
        ['journal', 'count', { legalEntityId: ENTITY_1.id }],
        { total: SAMPLE_ENTRIES.length },
      );

      const html = renderStatic(<JournalPage />, locale, 'USD');
      const msgs = (locale === 'en' ? en : viMessages).journal;
      expect(html).toContain('data-testid="journal-search-input"');
      expect(html).toMatch(new RegExp(`maxlength="${JOURNAL_SEARCH_MAX_LENGTH}"`, 'i'));
      expect(html).toContain('data-testid="journal-source-chips"');
      expect(html).toContain('data-testid="journal-source-chip-all"');
      expect(html).toContain('data-testid="journal-source-chip-invoices"');
      expect(html).toContain('data-testid="journal-source-chip-vouchers"');
      expect(html).toContain('data-testid="journal-source-chip-manual"');
      expect(html).toContain('data-testid="journal-source-chip-opening"');
      expect(html).toContain('data-testid="journal-source-chip-reversals"');
      expect(html).toContain('data-testid="journal-summary-strip"');
      expect(html).toContain(msgs.summary.balanced);
      expect(html).toContain(`>${msgs.csv.export}</button>`);
      expect(html).toContain(`aria-label="${msgs.csv.export} (`);
      expect(html).not.toMatch(/\bMISA\b|Circular 133|TT133/);
    },
  );

  it('mounted DOM: filters by source chips & diacritic-free multi-token search, resets cleanly, and downloads raw UTF-8 BOM CSV', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadAnchors: Array<FakeDomNode & { download?: string }> = [];
    const clickSpy = vi.fn();
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          clickSpy();
          downloadAnchors.push(node);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:journal-export';
    });
    URL.revokeObjectURL = vi.fn();

    const renderPage = (locale: 'en' | 'vi' = 'en', currency = 'USD') => {
      setActiveLocale(locale);
      return (
        <QueryClientProvider client={testState.qc}>
          <OrgCurrencyProvider currency={currency}>
            <I18nProvider>
              <JournalPage />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>
      );
    };

    try {
      await act(async () => {
        root.render(renderPage('en', 'USD'));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelector('[data-testid="journal-summary-entries"]')?.textContent).toBe('5');
      expect(rootNode.querySelector('[data-testid="journal-summary-lines"]')?.textContent).toBe('10');
      expect(rootNode.querySelector('[data-testid="journal-summary-debit"]')?.textContent).toContain('1,400.30');
      expect(rootNode.querySelector('[data-testid="journal-summary-credit"]')?.textContent).toContain('1,400.30');
      expect(rootNode.querySelector('[data-testid="journal-summary-balance"]')?.textContent).toContain(en.journal.summary.balanced);

      const liveRegion = rootNode.querySelector('[data-testid="journal-live-status"]');
      expect(liveRegion?.getAttribute('role')).toBe('status');
      expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
      expect(liveRegion?.textContent).toContain('5 of 5');

      const chipGroup = rootNode.querySelector('[data-testid="journal-source-chips"]');
      expect(chipGroup?.getAttribute('role')).toBe('group');
      const allChip = rootNode.querySelector('[data-testid="journal-source-chip-all"]');
      const reversalsChip = rootNode.querySelector('[data-testid="journal-source-chip-reversals"]');
      expect(allChip?.getAttribute('aria-pressed')).toBe('true');
      expect(reversalsChip?.getAttribute('aria-pressed')).toBe('false');

      // Click Reversals chip -> narrows to 1 entry, 2 lines, $50.00 Debit/Credit
      await act(async () => {
        clickNode(reversalsChip!);
        await flushDom();
      });
      expect(reversalsChip?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelector('[data-testid="journal-summary-entries"]')?.textContent).toBe('1');
      expect(rootNode.querySelector('[data-testid="journal-summary-debit"]')?.textContent).toContain('50.00');

      // Search inside Reversals for nonexistent token -> filtered empty + Export CSV disabled
      const searchInput = rootNode.querySelector('[data-testid="journal-search-input"]');
      await act(async () => {
        setInputValue(searchInput!, 'dien luc');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="journal-filtered-empty"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="journal-export-csv"]')?.disabled).toBe(true);

      // 1-click Reset restores all 5 entries
      const resetBtn = rootNode.querySelector('[data-testid="journal-reset-filters"]');
      expect(resetBtn).not.toBeNull();
      await act(async () => {
        clickNode(resetBtn!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="journal-summary-entries"]')?.textContent).toBe('5');

      // Diacritic-insensitive multi-token search ("doan ket bc00042") -> 1 voucher entry
      await act(async () => {
        setInputValue(searchInput!, 'doan ket bc00042');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="journal-summary-entries"]')?.textContent).toBe('1');
      expect(rootNode.textContent).toContain('BC00042');
      expect(rootNode.textContent).not.toContain('Opening balance FY2026');

      // WCAG 2.5.3 Label in Name (EN) + raw UTF-8 BOM Blob download
      const exportBtn = rootNode.querySelector('[data-testid="journal-export-csv"]');
      expect(exportBtn).not.toBeNull();
      expect(exportBtn!.disabled).toBe(false);
      expect(exportBtn!.textContent).toBe(en.journal.csv.export);
      expect(exportBtn!.getAttribute('aria-label')?.startsWith(exportBtn!.textContent)).toBe(true);

      await act(async () => {
        clickNode(exportBtn!);
        await flushDom();
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(downloadAnchors.at(-1)?.download).toBe('global-co-journal.csv');
      expect(createdBlobs).toHaveLength(1);
      const bytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      expect(csvText.startsWith(JOURNAL_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('BC00042');
      expect(csvText).toContain('200.2');
      expect(rootNode.querySelector('[data-testid="journal-live-status"]')?.textContent).toContain('Exported 1');

      // Switch to VI and verify WCAG 2.5.3 Label in Name
      await act(async () => {
        root.render(renderPage('vi', 'VND'));
        await flushDom();
      });
      const viExportBtn = rootNode.querySelector('[data-testid="journal-export-csv"]');
      expect(viExportBtn!.textContent).toBe(viMessages.journal.csv.export);
      expect(viExportBtn!.getAttribute('aria-label')?.startsWith(viExportBtn!.textContent)).toBe(true);

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('mounted DOM: discloses partial pagination, enforces WCAG 2.5.3 on EN/VI partial export, and writes -partial.csv + disclosure row', async () => {
    testState.totalCount = { total: 250 };
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadAnchors: Array<FakeDomNode & { download?: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadAnchors.push(node);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:journal-partial';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <JournalPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelector('[data-testid="journal-summary-partial-disclosure"]')?.textContent).toContain('250');
      const enPartialBtn = rootNode.querySelector('[data-testid="journal-export-csv"]');
      expect(enPartialBtn!.textContent).toBe(en.journal.csv.exportPartial);
      expect(enPartialBtn!.getAttribute('aria-label')?.startsWith(en.journal.csv.exportPartial)).toBe(true);

      await act(async () => {
        clickNode(enPartialBtn!);
        await flushDom();
      });
      expect(downloadAnchors.at(-1)?.download?.endsWith('-partial.csv')).toBe(true);
      const csvText = await createdBlobs[0]!.text();
      expect(csvText).toContain(en.journal.csv.partialRowLabel);

      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="VND">
              <I18nProvider>
                <JournalPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });
      const viPartialBtn = rootNode.querySelector('[data-testid="journal-export-csv"]');
      expect(viPartialBtn!.textContent).toBe(viMessages.journal.csv.exportPartial);
      expect(viPartialBtn!.getAttribute('aria-label')?.startsWith(viMessages.journal.csv.exportPartial)).toBe(true);

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('mounted DOM: resets local filter state on [slug, entity.legalEntityId] switch and guards Export CSV fail-closed on pending/mismatched org', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const renderPage = () => {
      setActiveLocale('en');
      return (
        <QueryClientProvider client={testState.qc}>
          <OrgCurrencyProvider currency="USD">
            <I18nProvider>
              <JournalPage />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>
      );
    };

    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });

    const rootNode = container as unknown as FakeDomNode;
    await act(async () => {
      setInputValue(rootNode.querySelector('[data-testid="journal-search-input"]')!, 'audit');
      clickNode(rootNode.querySelector('[data-testid="journal-source-chip-manual"]')!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="journal-summary-entries"]')?.textContent).toBe('1');

    // Switch legal entity -> local search & source filter reset cleanly.
    testState.legalEntityId = ENTITY_2.id;
    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="journal-search-input"]')?.value).toBe('');
    expect(rootNode.querySelector('[data-testid="journal-source-chip-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(rootNode.querySelector('[data-testid="journal-summary-entries"]')?.textContent).toBe('5');

    // Apply search, then switch org slug while org.data still holds stale 'global-co'.
    await act(async () => {
      setInputValue(rootNode.querySelector('[data-testid="journal-search-input"]')!, 'opening');
      await flushDom();
    });
    testState.slug = 'other-org';
    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="journal-search-input"]')?.value).toBe('');
    expect(rootNode.querySelector('[data-testid="journal-export-csv"]')?.disabled).toBe(true);
    expect(rootNode.textContent).not.toContain('Opening balance FY2026');

    // Pending org query also disables Export CSV fail-closed.
    testState.qc.clear();
    testState.slug = 'pending-org';
    testState.orgPending = true;
    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="journal-export-csv"]')?.disabled).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});

describe('Bilingual parity and guardrails (#12383)', () => {
  function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
    const out: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out.push(...leafKeys(v as Record<string, unknown>, next));
      } else {
        out.push(next);
      }
    }
    return out.sort();
  }

  it('maintains 100% 1:1 en/vi key parity across journal and enforces WCAG 2.5.3 Label in Name', () => {
    expect(leafKeys(en.journal as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.journal as unknown as Record<string, unknown>),
    );

    expect(en.journal.csv.exportAria.startsWith(en.journal.csv.export)).toBe(true);
    expect(en.journal.csv.exportPartialAria.startsWith(en.journal.csv.exportPartial)).toBe(true);
    expect(viMessages.journal.csv.exportAria.startsWith(viMessages.journal.csv.export)).toBe(true);
    expect(viMessages.journal.csv.exportPartialAria.startsWith(viMessages.journal.csv.exportPartial)).toBe(true);

    const addedCopy = JSON.stringify([
      en.journal.filters,
      en.journal.summary,
      en.journal.csv,
      viMessages.journal.filters,
      viMessages.journal.summary,
      viMessages.journal.csv,
    ]);
    expect(addedCopy).not.toMatch(/[\u2013\u2014]/);
    expect(addedCopy).not.toMatch(/\bMISA\b|Circular 133|TT133/i);
    expect(addedCopy).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i);
  });

  it('enforces SPDX line 1 on new files, containment, 44px mobile targets, and zero em dashes or coworker chat UI', () => {
    const newFiles = [
      resolve(import.meta.dirname, '../src/lib/journal-csv.ts'),
      resolve(import.meta.dirname, './journal-filters-csv.test.tsx'),
    ];
    for (const file of newFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
    }

    const touchedFiles = [
      resolve(import.meta.dirname, '../src/lib/journal-csv.ts'),
      resolve(import.meta.dirname, '../src/routes/journal.tsx'),
      resolve(import.meta.dirname, './journal-filters-csv.test.tsx'),
    ];
    for (const file of touchedFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)|\u2014/i);
    }

    const journalSrc = readFileSync(resolve(import.meta.dirname, '../src/routes/journal.tsx'), 'utf8');
    expect(journalSrc).toContain('useDeferredValue');
    expect(journalSrc).toContain('accounting-table-region accounting-entry-reveal');
    expect(journalSrc).toContain('role="group"');
    expect(journalSrc).toContain('aria-pressed=');
    expect(journalSrc).toContain('role="status" aria-live="polite"');
    expect(journalSrc).toContain('max-md:min-h-11');
    expect(journalSrc).toContain('pointer-coarse:min-h-11');
  });
});
