// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM regression tests for Sales Invoices quick filters (needs attention,
// corrections), multi-currency decimal.js summary strip, and formula-safe UTF-8 BOM CSV export (#12297).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isEInvoiceEodOverdue, vietnamToday, type EInvoiceDraftSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  SALES_INVOICES_CSV_UTF8_BOM,
  buildSalesInvoicesCsv,
  countSalesInvoiceQuickFilters,
  downloadSalesInvoicesCsv,
  escapeSalesInvoiceCsvTextCell,
  filterSalesInvoices,
  formatSalesInvoiceCsvDecimalCell,
  isSalesInvoiceCorrection,
  isSalesInvoiceNeedsAttention,
  neutralizeSalesInvoiceCsvText,
  resolveSalesInvoiceCurrency,
  salesInvoicesCsvFilename,
  sanitizeSalesInvoicesCsvFilename,
  summarizeSalesInvoices,
  type SalesInvoicesCsvLabels,
} from '../src/lib/sales-invoices-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme',
  legalEntityId: 'entity-1' as string | undefined,
}));

function makeOrpcNode(path: string[]): unknown {
  return new Proxy(() => undefined, {
    get(_target, prop) {
      if (prop === 'key') return () => path;
      if (prop === 'queryOptions') {
        return (opts?: { input?: unknown }) => ({
          queryKey: opts?.input === undefined ? path : [...path, opts.input],
          queryFn: () => Promise.reject(new Error(`unseeded:${path.join('.')}`)),
        });
      }
      if (prop === 'infiniteOptions') {
        return (opts?: {
          input?: (pageParam: unknown) => unknown;
          initialPageParam?: unknown;
          getNextPageParam?: (lastPage: unknown) => unknown;
        }) => {
          const initialInput = opts?.input ? opts.input(opts.initialPageParam) : undefined;
          return {
            queryKey: initialInput === undefined ? path : [...path, initialInput],
            initialPageParam: opts?.initialPageParam,
            getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
            queryFn: () => Promise.reject(new Error(`unseeded:${path.join('.')}`)),
          };
        };
      }
      if (typeof prop === 'string') return makeOrpcNode([...path, prop]);
      return undefined;
    },
  });
}

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  const { createElement } = await import('react');
  return {
    ...actual,
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; [k: string]: unknown }) =>
      createElement('a', { href: to, ...rest }, children),
    useParams: () => ({ slug: testState.slug }),
  };
});

vi.mock('../src/lib/api.ts', () => ({
  client: new Proxy({}, { get: () => makeOrpcNode([]) }),
  orpc: makeOrpcNode([]),
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  getCurrentOrg: () => testState.slug,
  isStepUpRequired: () => false,
  uploadAgreement: vi.fn(),
  ClientError: Error,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['finance'],
  useModulesVersion: () => 1,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: testState.legalEntityId, ready: true }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SalesInvoicesPage } = await import('../src/routes/sales-invoices.tsx');

function makeDraft(overrides: Partial<EInvoiceDraftSummary> = {}): EInvoiceDraftSummary {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    state: 'draft',
    date: '2026-11-22',
    buyerName: 'Cong ty Minh Anh',
    buyerIdentity: null,
    total: '1100000',
    currency: 'VND',
    issueCount: 0,
    issuedNumber: null,
    issuedAt: null,
    eodTransmissionState: 'not_applicable',
    eodTransmittedAt: null,
    errorCode: null,
    evidenceStored: false,
    updatedAt: '2026-11-22T00:00:00.000Z',
    buyerKind: 'business',
    buyerHasTaxCode: true,
    seriesSymbol: '1C26TAA',
    seriesKind: 'standard_coded',
    correction: null,
    correctedBy: null,
    replaced: false,
    ...overrides,
  };
}

function makeCsvLabels(isGlobal = false): SalesInvoicesCsvLabels {
  return {
    headers: {
      date: en.salesInvoices.csv.headers.date,
      buyer: isGlobal ? en.salesInvoices.csv.headers.customer : en.salesInvoices.csv.headers.buyer,
      buyerKind: isGlobal ? en.salesInvoices.csv.headers.customerKind : en.salesInvoices.csv.headers.buyerKind,
      series: en.salesInvoices.csv.headers.series,
      seriesKind: en.salesInvoices.csv.headers.seriesKind,
      invoiceNumber: en.salesInvoices.csv.headers.invoiceNumber,
      total: en.salesInvoices.csv.headers.total,
      currency: en.salesInvoices.csv.headers.currency,
      status: en.salesInvoices.csv.headers.status,
      eodTransmission: en.salesInvoices.csv.headers.eodTransmission,
      issueCount: en.salesInvoices.csv.headers.issueCount,
      correction: en.salesInvoices.csv.headers.correction,
      notes: en.salesInvoices.csv.headers.notes,
    },
    consumerName: en.salesInvoices.consumerName,
    buyerKinds: {
      business: en.salesInvoices.kinds.business,
      individual: en.salesInvoices.kinds.individual,
      consumer: en.salesInvoices.kinds.consumer,
    },
    resolveStateLabel: (state) => {
      if (isGlobal && state === 'pending') return en.salesInvoices.intl.states.pending;
      return en.salesInvoices.states[state as keyof typeof en.salesInvoices.states] ?? state;
    },
    resolveSeriesKindLabel: (kind) => (kind ? en.einvoiceSeries.kinds[kind] : ''),
    resolveEodLabel: (row) => {
      if (row.state !== 'issued' || row.seriesKind !== 'cash_register' || row.eodTransmissionState === 'not_applicable') {
        return '';
      }
      if (row.eodTransmissionState === 'transmitted') return en.salesInvoices.eod.transmitted;
      if (row.eodTransmissionState === 'failed') return en.salesInvoices.eod.failed;
      if (isEInvoiceEodOverdue(row)) return en.salesInvoices.csv.eodOverdue;
      return en.salesInvoices.eod.pending;
    },
    resolveErrorLabel: (code) =>
      en.salesInvoices.draftErrors[code as keyof typeof en.salesInvoices.draftErrors] ??
      en.salesInvoices.draftErrors.UNKNOWN,
    corrections: {
      adjustment: en.salesInvoices.correction.badgeAdjustment,
      replacement: en.salesInvoices.correction.badgeReplacement,
    },
    replacedNote: en.salesInvoices.csv.notesReplaced,
    truncatedRowLabel: en.salesInvoices.csv.truncatedRowLabel,
    truncatedNotice: 'Exported 2 filtered rows from the 5 newest loaded invoices. Load more before exporting the full list.',
  };
}

function seedShellQueries(options: { global?: boolean; baseCurrency?: string } = {}) {
  const isGlobal = options.global === true;
  testState.qc.setQueryData(['org', 'get'], {
    slug: testState.slug,
    role: 'owner',
    ...(isGlobal ? { localizationPack: 'global', baseCurrency: options.baseCurrency ?? 'USD' } : { baseCurrency: 'VND' }),
  });
  if (isGlobal) {
    testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: testState.legalEntityId }], {
      regime: 'ifrs',
    });
  } else {
    testState.qc.setQueryData(['einvoice', 'status'], { sandbox: false });
    testState.qc.setQueryData(['einvoice', 'series', 'list'], [
      {
        id: 'series-1',
        legalEntityId: 'entity-1',
        provider: 'sandbox',
        templateNo: '1',
        symbol: '1C26TAA',
        description: 'Main',
        isDefault: true,
      },
    ]);
    testState.qc.setQueryData(['einvoice', 'providers'], []);
  }
}

function renderScreen(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

function findNode(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode | null {
  if (predicate(root)) return root;
  for (const child of root.childNodes) {
    if (child instanceof FakeDomNode) {
      const hit = findNode(child, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

function findAllNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes) {
    if (child instanceof FakeDomNode) {
      out.push(...findAllNodes(child, predicate));
    }
  }
  return out;
}

const findByTestId = (root: FakeDomNode, testId: string) =>
  findNode(root, (node) => node.getAttribute('data-testid') === testId);

let harness: ReturnType<typeof createScopedDomHarness> | null = null;

beforeEach(() => {
  testState.qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testState.slug = 'acme';
  testState.legalEntityId = 'entity-1';
  seedShellQueries();
});

afterEach(async () => {
  if (harness) {
    await harness.teardownScopedDom();
    harness = null;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('sales-invoices-csv pure filters, multi-currency decimal.js summary, and formula-safe CSV', () => {
  it('detects needs-attention (validation issues, rejected/failed, held submissions, overdue/failed EOD) and corrections', () => {
    // Fixed reference instant: 2026-11-23 10:00 +07:00 (VN day 2026-11-23)
    const now = new Date('2026-11-23T03:00:00.000Z');
    const cleanDraft = makeDraft({
      id: '00000000-0000-4000-8000-000000000001',
      buyerName: 'Cong ty Minh Anh',
      issueCount: 0,
      correction: null,
    });
    const issueDraft = makeDraft({
      id: '00000000-0000-4000-8000-000000000002',
      buyerName: 'VNPT Telecom',
      issueCount: 2,
      correction: null,
    });
    const rejectedDraft = makeDraft({
      id: '00000000-0000-4000-8000-000000000003',
      state: 'draft',
      issueCount: 0,
      errorCode: 'REJECTED_BY_TAX_AUTHORITY',
    });
    const heldSubmitting = makeDraft({
      id: '00000000-0000-4000-8000-000000000004',
      state: 'submitting',
      issueCount: 0,
      errorCode: 'CREDENTIALS',
    });
    const heldPending = makeDraft({
      id: '00000000-0000-4000-8000-000000000005',
      state: 'pending',
      issueCount: 0,
      errorCode: 'PROVIDER_NOT_READY',
    });
    const failedInvoice = makeDraft({
      id: '00000000-0000-4000-8000-000000000006',
      state: 'failed',
      issueCount: 0,
      errorCode: 'PROVIDER_UNAVAILABLE',
    });
    const eodFailedInvoice = makeDraft({
      id: '00000000-0000-4000-8000-000000000007',
      state: 'issued',
      issueCount: 0,
      seriesSymbol: '1C26MAA',
      seriesKind: 'cash_register',
      eodTransmissionState: 'failed',
    });
    const eodOverdueInvoice = makeDraft({
      id: '00000000-0000-4000-8000-000000000008',
      state: 'issued',
      date: '2026-11-22',
      issuedAt: '2026-11-22T08:00:00.000Z',
      issueCount: 0,
      seriesSymbol: '1C26MAA',
      seriesKind: 'cash_register',
      eodTransmissionState: 'pending_eod',
    });
    const eodSameDayPending = makeDraft({
      id: '00000000-0000-4000-8000-000000000009',
      state: 'issued',
      date: '2026-11-23',
      issuedAt: '2026-11-23T01:00:00.000Z',
      issueCount: 0,
      seriesSymbol: '1C26MAA',
      seriesKind: 'cash_register',
      eodTransmissionState: 'pending_eod',
    });
    const issuedFilesRetrying = makeDraft({
      id: '00000000-0000-4000-8000-000000000010',
      state: 'issued',
      issueCount: 0,
      errorCode: 'FILES_UNAVAILABLE',
    });
    const issuedBrokenConnection = makeDraft({
      id: '00000000-0000-4000-8000-000000000013',
      state: 'issued',
      issueCount: 0,
      errorCode: 'PROVIDER_NOT_READY',
    });
    const adjustmentDraft = makeDraft({
      id: '00000000-0000-4000-8000-000000000011',
      issueCount: 1,
      correction: { kind: 'adjustment', originalDraftId: '00000000-0000-4000-8000-000000000099' },
    });
    const replacementIssued = makeDraft({
      id: '00000000-0000-4000-8000-000000000012',
      state: 'issued',
      issueCount: 0,
      currency: 'USD',
      correction: { kind: 'replacement', originalDraftId: '00000000-0000-4000-8000-000000000098' },
    });

    expect(isSalesInvoiceNeedsAttention(cleanDraft, now)).toBe(false);
    expect(isSalesInvoiceNeedsAttention(issueDraft, now)).toBe(true);
    expect(isSalesInvoiceNeedsAttention(rejectedDraft, now)).toBe(true);
    expect(isSalesInvoiceNeedsAttention(heldSubmitting, now)).toBe(true);
    expect(isSalesInvoiceNeedsAttention(heldPending, now)).toBe(true);
    expect(isSalesInvoiceNeedsAttention(failedInvoice, now)).toBe(true);
    expect(isSalesInvoiceNeedsAttention(eodFailedInvoice, now)).toBe(true);
    expect(isSalesInvoiceNeedsAttention(eodOverdueInvoice, now)).toBe(true);
    expect(isSalesInvoiceNeedsAttention(eodSameDayPending, now)).toBe(false);
    expect(isSalesInvoiceNeedsAttention(issuedFilesRetrying, now)).toBe(false);
    expect(isSalesInvoiceNeedsAttention(issuedBrokenConnection, now)).toBe(true);
    expect(isSalesInvoiceCorrection(cleanDraft)).toBe(false);
    expect(isSalesInvoiceCorrection(adjustmentDraft)).toBe(true);
    expect(isSalesInvoiceCorrection(replacementIssued)).toBe(true);

    const rows = [
      cleanDraft,
      issueDraft,
      rejectedDraft,
      heldSubmitting,
      heldPending,
      failedInvoice,
      eodFailedInvoice,
      eodOverdueInvoice,
      eodSameDayPending,
      issuedFilesRetrying,
      issuedBrokenConnection,
      adjustmentDraft,
      replacementIssued,
    ];
    expect(countSalesInvoiceQuickFilters(rows, now)).toEqual({
      all: 13,
      needs_attention: 9,
      corrections: 2,
    });

    // Composes quickFilter + state + query
    expect(
      filterSalesInvoices(rows, { quickFilter: 'needs_attention', state: 'draft', query: '', now }).map((r) => r.id),
    ).toEqual([issueDraft.id, rejectedDraft.id, adjustmentDraft.id]);
    expect(
      filterSalesInvoices(rows, { quickFilter: 'needs_attention', state: 'pending', query: '', now }).map((r) => r.id),
    ).toEqual([heldPending.id]);
    expect(
      filterSalesInvoices(rows, { quickFilter: 'corrections', state: 'issued', query: '', now }).map((r) => r.id),
    ).toEqual([replacementIssued.id]);
    // Substring "vn" must NOT match every VND row; only exact 3-letter currency code matches currency
    expect(
      filterSalesInvoices(rows, { quickFilter: 'all', state: 'all', query: 'vn', now }).map((r) => r.id),
    ).toEqual([issueDraft.id]);
    expect(
      filterSalesInvoices(rows, { quickFilter: 'all', state: 'all', query: 'usd', now }).map((r) => r.id),
    ).toEqual([replacementIssued.id]);
    expect(
      filterSalesInvoices(rows, { quickFilter: 'all', state: 'all', query: '1c26taa', isGlobal: true, now }),
    ).toHaveLength(0);
  });

  it('computes multi-currency decimal.js totals without float drift and avoids double-counting replaced or pending replacements', () => {
    const rows: EInvoiceDraftSummary[] = [
      makeDraft({
        id: '00000000-0000-4000-8000-000000000011',
        state: 'issued',
        currency: 'USD',
        total: '0.1',
      }),
      makeDraft({
        id: '00000000-0000-4000-8000-000000000012',
        state: 'draft',
        currency: 'USD',
        issueCount: 1,
        total: '0.2',
      }),
      makeDraft({
        id: '00000000-0000-4000-8000-000000000013',
        state: 'issued',
        currency: 'EUR',
        total: '1250.50',
      }),
      makeDraft({
        id: '00000000-0000-4000-8000-000000000014',
        state: 'draft',
        currency: 'EUR',
        total: '-250.25',
        correction: { kind: 'adjustment', originalDraftId: '00000000-0000-4000-8000-000000000013' },
      }),
      makeDraft({
        id: '00000000-0000-4000-8000-000000000015',
        state: 'issued',
        currency: 'VND',
        total: '999999999999999.25',
      }),
      makeDraft({
        id: '00000000-0000-4000-8000-000000000016',
        state: 'issued',
        currency: 'VND',
        total: '5000000',
        replaced: true,
      }),
      // Unissued replacement draft whose original (0015) is still active in the same filtered list -> not double-counted
      makeDraft({
        id: '00000000-0000-4000-8000-000000000017',
        state: 'draft',
        currency: 'VND',
        total: '888888',
        correction: { kind: 'replacement', originalDraftId: '00000000-0000-4000-8000-000000000015' },
      }),
    ];

    const summary = summarizeSalesInvoices(rows, { defaultCurrency: 'VND' });
    expect(summary.count).toBe(7);
    expect(summary.countedRows).toBe(5);
    expect(summary.replacedExcludedCount).toBe(1);
    expect(summary.pendingReplacementExcludedCount).toBe(1);
    expect(summary.draftCount).toBe(3);
    expect(summary.issuedCount).toBe(4);
    expect(summary.needsAttentionCount).toBe(1);
    expect(summary.correctionCount).toBe(2);

    // Default currency (VND) sorted first, then EUR, USD in ASCII order
    expect(summary.byCurrency.map((g) => g.currency)).toEqual(['VND', 'EUR', 'USD']);
    expect(summary.byCurrency[0]).toMatchObject({
      currency: 'VND',
      total: '999999999999999.25',
      replacedExcludedCount: 1,
      pendingReplacementExcludedCount: 1,
    });
    expect(summary.byCurrency[1]).toMatchObject({
      currency: 'EUR',
      total: '1000.25',
    });
    // Exact decimal.js: 0.1 + 0.2 === 0.3 (never 0.30000000000000004)
    expect(summary.byCurrency[2]).toMatchObject({
      currency: 'USD',
      total: '0.3',
    });
    expect(resolveSalesInvoiceCurrency(' usd ', 'VND')).toBe('USD');
    expect(resolveSalesInvoiceCurrency(undefined, 'EUR')).toBe('EUR');
    expect(resolveSalesInvoiceCurrency(undefined, 'invalid')).toBe('VND');
  });

  it('neutralizes raw and whitespace/invisible-masked formula triggers and formats canonical decimals', () => {
    expect(neutralizeSalesInvoiceCsvText('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(neutralizeSalesInvoiceCsvText('+1+1')).toBe("'+1+1");
    expect(neutralizeSalesInvoiceCsvText('-2+3')).toBe("'-2+3");
    expect(neutralizeSalesInvoiceCsvText('@cmd')).toBe("'@cmd");
    expect(neutralizeSalesInvoiceCsvText('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeSalesInvoiceCsvText('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeSalesInvoiceCsvText('   =1+1')).toBe("'   =1+1");
    expect(neutralizeSalesInvoiceCsvText('\u200B\uFEFF=HYPERLINK("https://evil.test")')).toBe(
      '\'\u200B\uFEFF=HYPERLINK("https://evil.test")',
    );
    expect(neutralizeSalesInvoiceCsvText('\u0000+cmd')).toBe("'\u0000+cmd");
    expect(neutralizeSalesInvoiceCsvText('Normal Buyer')).toBe('Normal Buyer');

    expect(escapeSalesInvoiceCsvTextCell('Acme, "Co"\nLine 2')).toBe('"Acme, ""Co""\nLine 2"');
    expect(escapeSalesInvoiceCsvTextCell('\t=1+1')).toBe('"\'\t=1+1"');

    expect(formatSalesInvoiceCsvDecimalCell('1100000.00')).toBe('1100000');
    expect(formatSalesInvoiceCsvDecimalCell('-500000.50')).toBe('-500000.5');
    expect(formatSalesInvoiceCsvDecimalCell('-0.00')).toBe('0');
    expect(formatSalesInvoiceCsvDecimalCell('=1+1')).toBe("'=1+1");
    expect(formatSalesInvoiceCsvDecimalCell('+100')).toBe("'+100");
    expect(formatSalesInvoiceCsvDecimalCell('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(formatSalesInvoiceCsvDecimalCell('1e5')).toBe('1e5');
  });

  it('builds UTF-8 BOM RFC-4180 CRLF CSV with VN/Global column parity and explicit truncation disclosure row', () => {
    const row = makeDraft({
      buyerName: '=IMPORTXML("https://evil.test")',
      state: 'pending',
      issuedNumber: '0000123',
      total: '2200000.00',
      currency: 'VND',
      issueCount: 1,
      seriesSymbol: '1C26TAA',
      seriesKind: 'standard_coded',
      correction: { kind: 'adjustment', originalDraftId: '00000000-0000-4000-8000-000000000009' },
      replaced: true,
      errorCode: 'PROVIDER_UNAVAILABLE',
    });

    const overdueCashRow = makeDraft({
      id: '00000000-0000-4000-8000-000000000051',
      buyerName: 'Cash Register Customer',
      state: 'issued',
      date: '2025-01-10',
      issuedAt: '2025-01-10T04:00:00.000Z',
      issuedNumber: '0000124',
      total: '550000',
      currency: 'VND',
      seriesSymbol: '1C25MAA',
      seriesKind: 'cash_register',
      eodTransmissionState: 'pending_eod',
    });

    // VN CSV: 13 columns including series, seriesKind, eodTransmission, and VN tax-authority pending wording
    const vnCsv = buildSalesInvoicesCsv({
      rows: [row, overdueCashRow],
      defaultCurrency: 'VND',
      isGlobal: false,
      isTruncated: true,
      labels: makeCsvLabels(false),
    });
    expect(vnCsv.startsWith(SALES_INVOICES_CSV_UTF8_BOM)).toBe(true);
    const vnLines = vnCsv.slice(1).split('\r\n').filter((l) => l.length > 0);
    expect(vnLines).toHaveLength(4);
    expect(vnLines[0]).toContain('Invoice series');
    expect(vnLines[0]).toContain('Series type');
    expect(vnLines[0]).toContain('Tax-authority EOD transmission');
    expect(vnLines[1]).toContain('"\'=IMPORTXML(""https://evil.test"")"');
    expect(vnLines[1]).toContain(',1C26TAA,');
    expect(vnLines[1]).toContain(',2200000,VND,Waiting for the tax authority,');
    expect(vnLines[2]).toContain(',Overdue EOD tax transmission,');
    expect(vnLines[3]).toContain('Notice: partial data');
    expect(vnLines[3]).toContain('Exported 2 filtered rows from the 5 newest loaded invoices.');
    // Truncation row column count matches header column count (13 columns => 12 commas outside quotes)
    expect(vnLines[0]!.split(',').length).toBe(13);
    expect(vnLines[3]!.split(',').length).toBe(13);

    // Global CSV: 10 columns, omits VN-only e-invoice series & tax-authority wording
    const globalRow = makeDraft({
      buyerName: 'Acme Corp',
      state: 'pending',
      issuedNumber: 'INV-2026-001',
      total: '1500.50',
      currency: 'USD',
      seriesSymbol: null,
      seriesKind: null,
    });
    const globalCsv = buildSalesInvoicesCsv({
      rows: [globalRow],
      defaultCurrency: 'USD',
      isGlobal: true,
      isTruncated: true,
      labels: makeCsvLabels(true),
    });
    expect(globalCsv.startsWith(SALES_INVOICES_CSV_UTF8_BOM)).toBe(true);
    const globalLines = globalCsv.slice(1).split('\r\n').filter((l) => l.length > 0);
    expect(globalLines).toHaveLength(3);
    expect(globalLines[0]).toContain('Customer');
    expect(globalLines[0]).not.toMatch(/series|tax-authority|EOD|CQT/i);
    expect(globalLines[1]).toContain(',1500.5,USD,Pending,');
    expect(globalLines[1]).not.toMatch(/tax authority/i);
    expect(globalLines[0]!.split(',').length).toBe(10);
    expect(globalLines[2]!.split(',').length).toBe(10);
  });

  it('sanitizes CSV filenames and defers URL.revokeObjectURL cleanup', () => {
    expect(
      salesInvoicesCsvFilename({
        todayIso: '2026-12-23',
        quickFilter: 'needs_attention',
        state: 'draft',
        orgSlug: '../Công Ty Đẹp/../../',
      }),
    ).toBe('cong-ty-dep-sales-invoices-needs-attention-draft-2026-12-23.csv');
    expect(sanitizeSalesInvoicesCsvFilename('../../../CON.csv\u202E')).toBe('_con.csv');

    // SSR safe when document is absent
    expect(downloadSalesInvoicesCsv('test.csv', '\uFEFFa,b\r\n')).toBe(false);

    harness = createScopedDomHarness();
    harness.installScopedDom();
    const pendingTimers: Array<() => void> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      pendingTimers.push(fn);
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:sales-invoices-test');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clickSpy = vi.fn();
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreate(tag) as unknown as FakeDomNode & { click?: () => void };
      if (tag.toLowerCase() === 'a') node.click = clickSpy;
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    const ok = downloadSalesInvoicesCsv('acme-sales.csv', `${SALES_INVOICES_CSV_UTF8_BOM}a,b\r\n`);
    expect(ok).toBe(true);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(pendingTimers).toHaveLength(1);
    pendingTimers[0]!();
    expect(revokeSpy).toHaveBeenCalledWith('blob:sales-invoices-test');
  });
});

describe('SalesInvoicesPage quick filters, multi-currency summary strip, and CSV export UI (#12297)', () => {
  it('filters by needs attention and corrections, updates multi-currency summary, resets, and exports BOM CSV', async () => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const draftWithIssue = makeDraft({
      id: '00000000-0000-4000-8000-000000000301',
      state: 'draft',
      buyerName: 'Cong ty Can Sua',
      total: '1100000',
      currency: 'VND',
      issueCount: 2,
    });
    const issuedAdjustment = makeDraft({
      id: '00000000-0000-4000-8000-000000000302',
      state: 'issued',
      buyerName: 'Global Client Ltd',
      issuedNumber: '0000055',
      total: '500.25',
      currency: 'USD',
      issueCount: 0,
      evidenceStored: true,
      correction: { kind: 'adjustment', originalDraftId: '00000000-0000-4000-8000-000000000300' },
    });
    const replacedOriginal = makeDraft({
      id: '00000000-0000-4000-8000-000000000303',
      state: 'issued',
      buyerName: 'Cong ty Thay The',
      issuedNumber: '0000010',
      total: '9000000',
      currency: 'VND',
      issueCount: 0,
      evidenceStored: true,
      replaced: true,
    });

    testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [
        {
          items: [draftWithIssue, issuedAdjustment, replacedOriginal],
          truncated: true,
          nextCursor: { invoiceDate: replacedOriginal.date, id: replacedOriginal.id },
        },
      ],
      pageParams: [undefined],
    });

    const pendingTimers: ReturnType<typeof setTimeout>[] = [];
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = origSetTimeout(fn, ms, ...args);
      pendingTimers.push(id);
      return id;
    }) as typeof setTimeout);

    const capturedBlobs: Blob[] = [];
    const createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return 'blob:sales-invoices-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const anchorClickSpy = vi.fn();
    let lastAnchor: (FakeDomNode & { download?: string; click?: () => void }) | null = null;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = anchorClickSpy;
        lastAnchor = node;
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const prevLocale = activeLocale();
    setActiveLocale('en');
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <SalesInvoicesPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const pillAll = findByTestId(rootNode, 'sales-invoices-quick-filter-all')!;
      const pillAttention = findByTestId(rootNode, 'sales-invoices-quick-filter-needs_attention')!;
      const pillCorrections = findByTestId(rootNode, 'sales-invoices-quick-filter-corrections')!;
      const exportBtn = findByTestId(rootNode, 'sales-invoices-export-csv-btn')!;

      expect(pillAll.getAttribute('aria-pressed')).toBe('true');
      expect(pillAll.textContent).toContain('(3)');
      expect(pillAttention.textContent).toContain('(1)');
      expect(pillCorrections.textContent).toContain('(1)');
      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'invoice-draft')).toHaveLength(3);

      // Multi-currency summary strip groups VND and USD separately and excludes replaced VND row (9,000,000)
      expect(findByTestId(rootNode, 'sales-invoices-summary-currency-VND')).not.toBeNull();
      expect(findByTestId(rootNode, 'sales-invoices-summary-currency-USD')).not.toBeNull();
      expect(findByTestId(rootNode, 'sales-invoices-summary-total-VND')!.textContent).toMatch(/1[.,]100[.,]000/);
      expect(findByTestId(rootNode, 'sales-invoices-summary-total-USD')!.textContent).toMatch(/500[.,]25/);
      expect(findByTestId(rootNode, 'sales-invoices-summary-replaced-note')!.textContent).toContain('1');

      // Click "Needs attention" pill
      await act(async () => {
        pillAttention.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(pillAttention.getAttribute('aria-pressed')).toBe('true');
      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'invoice-draft')).toHaveLength(1);
      expect(findByTestId(rootNode, 'sales-invoices-summary-currency-USD')).toBeNull();

      // Click "Corrections" pill and export CSV
      await act(async () => {
        pillCorrections.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(pillCorrections.getAttribute('aria-pressed')).toBe('true');
      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'invoice-draft')).toHaveLength(1);

      await act(async () => {
        exportBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect((lastAnchor as { download?: string } | null)?.download).toBe(
        `acme-sales-invoices-corrections-${vietnamToday()}.csv`,
      );
      const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText.startsWith(SALES_INVOICES_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('Global Client Ltd');
      expect(csvText).not.toContain('Cong ty Can Sua');
      expect(csvText).toContain('Notice: partial data');
      expect(findByTestId(rootNode, 'sales-invoices-live-status')!.textContent).toContain('Exported 1');

      // Reset all filters via Clear filters button and verify rows restore and export announcement clears
      const clearBtn = findNode(rootNode, (n) => n.getAttribute('data-slot') === 'filter-bar-clear')!;
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        clearBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(pillAll.getAttribute('aria-pressed')).toBe('true');
      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'invoice-draft')).toHaveLength(3);
      expect(findByTestId(rootNode, 'sales-invoices-live-status')!.textContent).not.toContain('Exported 1');

      // Re-apply a filter and verify switching legalEntityId resets filters cleanly
      await act(async () => {
        pillAttention.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(pillAttention.getAttribute('aria-pressed')).toBe('true');

      testState.legalEntityId = 'entity-2';
      testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-2' }], {
        pages: [{ items: [draftWithIssue, issuedAdjustment], truncated: false, nextCursor: null }],
        pageParams: [undefined],
      });
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <SalesInvoicesPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      expect(findByTestId(rootNode, 'sales-invoices-quick-filter-all')!.getAttribute('aria-pressed')).toBe('true');
      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'invoice-draft')).toHaveLength(2);

      // Fail-closed tenancy guard: mismatched org slug disables CSV export and blocks clicks
      testState.slug = 'other-org';
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <SalesInvoicesPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      const guardedExportBtn = findByTestId(rootNode, 'sales-invoices-export-csv-btn')!;
      expect(guardedExportBtn.getAttribute('disabled')).not.toBeNull();
      const prevCalls = createObjectURLSpy.mock.calls.length;
      await act(async () => {
        guardedExportBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(createObjectURLSpy).toHaveBeenCalledTimes(prevCalls);

      await act(async () => {
        root.unmount();
      });
      harness.setMountedRoot(null);
    } finally {
      setActiveLocale(prevLocale);
      for (const id of pendingTimers) clearTimeout(id);
    }
  });

  it('renders vi/en bilingual parity, Global mode without VN e-invoice wording, aria-live, >= 44px targets, and zero coworker chat controls', () => {
    const draft = makeDraft({
      id: '00000000-0000-4000-8000-000000000401',
      buyerName: 'Cong ty Hoa Binh',
      total: '2200000',
      currency: 'VND',
      issueCount: 1,
    });
    testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [{ items: [draft], truncated: false, nextCursor: null }],
      pageParams: [undefined],
    });

    const viHtml = renderScreen(<SalesInvoicesPage />, 'vi');
    expect(viHtml).toContain('data-testid="sales-invoices-quick-filters"');
    expect(viHtml).toContain('data-testid="sales-invoices-summary-strip"');
    expect(viHtml).toContain('data-testid="sales-invoices-live-status"');
    expect(viHtml).toContain('role="status"');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('data-testid="sales-invoices-export-csv-btn"');
    expect(viHtml).toContain('Xuất CSV');
    expect(viHtml).toContain('aria-label="Xuất CSV (1 hóa đơn đang lọc)"');
    expect(viHtml).toContain('accounting-table-region');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|\bDOS\b/i);

    const enHtml = renderScreen(<SalesInvoicesPage />, 'en');
    expect(enHtml).toContain('Export CSV');
    expect(enHtml).toContain('aria-label="Export CSV (1 filtered sales invoices)"');
    expect(enHtml).toContain('Needs attention (1)');
    expect(enHtml).toContain('Corrections (0)');

    // WCAG 2.5.3 Label in Name: exportAria must include the exact visible button label verbatim
    expect(en.salesInvoices.csv.exportAria).toContain(en.salesInvoices.csv.export);
    expect(viMessages.salesInvoices.csv.exportAria).toContain(viMessages.salesInvoices.csv.export);

    // Global org parity check
    seedShellQueries({ global: true, baseCurrency: 'USD' });
    const globalDraft = makeDraft({
      id: '00000000-0000-4000-8000-000000000402',
      state: 'pending',
      buyerName: 'Acme Corp',
      total: '750.00',
      currency: undefined,
      seriesSymbol: null,
      seriesKind: null,
    });
    testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [{ items: [globalDraft], truncated: false, nextCursor: null }],
      pageParams: [undefined],
    });
    const globalEnHtml = renderScreen(<SalesInvoicesPage />, 'en');
    expect(globalEnHtml).toContain('data-testid="sales-invoices-summary-total-USD"');
    expect(globalEnHtml).toContain('Pending');
    expect(globalEnHtml).not.toContain('Waiting for the tax authority');

    // Bilingual i18n key parity checks
    expect(Object.keys(viMessages.salesInvoices.filters).sort()).toEqual(
      Object.keys(en.salesInvoices.filters).sort(),
    );
    expect(Object.keys(viMessages.salesInvoices.summary).sort()).toEqual(
      Object.keys(en.salesInvoices.summary).sort(),
    );
    expect(Object.keys(viMessages.salesInvoices.csv).sort()).toEqual(
      Object.keys(en.salesInvoices.csv).sort(),
    );
    expect(Object.keys(viMessages.salesInvoices.csv.headers).sort()).toEqual(
      Object.keys(en.salesInvoices.csv.headers).sort(),
    );

    // Source structure guard: .accounting-table-region wraps <DataTable> outside its scroll container
    const routeSource = readFileSync(resolve(import.meta.dirname, '../src/routes/sales-invoices.tsx'), 'utf8');
    expect(routeSource).toMatch(/className="accounting-table-region[^"]*"\s*>\s*<DataTable\b/);
    expect(routeSource).not.toContain('transition-all');
    expect(routeSource).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    expect(routeSource).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
  });
});
