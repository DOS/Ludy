// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM regression tests for All Documents register direction/status filters,
// decimal.js summary strip, and formula-safe UTF-8 BOM CSV export (#12203).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  DOCUMENTS_CSV_UTF8_BOM,
  buildDocumentsCsv,
  deriveDocumentStatus,
  documentsCsvFilename,
  downloadDocumentsCsv,
  escapeDocumentCsvTextCell,
  filterDocuments,
  formatDocumentCsvDecimalCell,
  neutralizeDocumentCsvText,
  sanitizeDocumentsCsvFilename,
  summarizeDocumentDirections,
  summarizeDocuments,
  type DocumentsCsvLabels,
  type RegisterDocument,
} from '../src/lib/documents-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme',
  legalEntityId: 'entity-1' as string | undefined,
  search: {} as { q?: string },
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
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => testState.search,
    useRouter: () => ({ history: { push: vi.fn() } }),
  };
});

vi.mock('../src/lib/api.ts', () => ({
  client: new Proxy({}, { get: () => makeOrpcNode([]) }),
  orpc: makeOrpcNode([]),
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  fetchFile: vi.fn(),
  getCurrentOrg: () => testState.slug,
  isStepUpRequired: () => false,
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

const { DocumentsPage } = await import('../src/routes/documents.tsx');

function makeDoc(overrides: Partial<RegisterDocument> = {}): RegisterDocument {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    direction: 'purchase',
    partyId: '00000000-0000-4000-8000-000000000901',
    series: '1C26TAA',
    number: '000101',
    partyName: 'Cong ty Minh Anh',
    issueDate: '2026-11-20',
    dueDate: '2026-12-20',
    subtotal: '1000000',
    vatAmount: '100000',
    total: '1100000',
    sourceFileId: null,
    journalEntryId: null,
    voided: null,
    replacesDocumentId: null,
    foreign: null,
    corrects: null,
    correctedBy: [],
    ...overrides,
  };
}

const EN_LABELS: DocumentsCsvLabels = {
  headers: {
    issueDate: en.documents.csv.headers.issueDate,
    dueDate: en.documents.csv.headers.dueDate,
    number: en.documents.csv.headers.number,
    direction: en.documents.csv.headers.direction,
    party: en.documents.csv.headers.party,
    subtotal: en.documents.csv.headers.subtotal,
    vat: en.documents.csv.headers.vat,
    total: en.documents.csv.headers.total,
    currency: en.documents.csv.headers.currency,
    foreignTotal: en.documents.csv.headers.foreignTotal,
    foreignCurrency: en.documents.csv.headers.foreignCurrency,
    exchangeRate: en.documents.csv.headers.exchangeRate,
    status: en.documents.csv.headers.status,
    notes: en.documents.csv.headers.notes,
  },
  directions: {
    purchase: en.documents.direction.purchase,
    sale: en.documents.direction.sale,
  },
  statuses: {
    recorded: en.documents.status.recorded,
    voided: en.documents.status.voided,
    rerecorded: en.documents.status.rerecorded,
  },
  truncatedRowLabel: en.documents.csv.truncatedRowLabel,
  truncatedNotice:
    'Exported 2 filtered rows from the 5 newest loaded documents; load more before exporting for the full register.',
};

function renderScreen(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
          {node}
        </IntlProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

function findAllNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean, out: FakeDomNode[] = []): FakeDomNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes) {
    findAllNodes(child, predicate, out);
  }
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return findAllNodes(root, (n) => n.getAttribute('data-testid') === testId)[0] ?? null;
}

describe('All Documents filter and decimal.js summary helpers (#12203)', () => {
  it('derives document status, counts directions, and combines direction + status + text query cleanly', () => {
    const purchaseRecorded = makeDoc({
      id: '00000000-0000-4000-8000-000000000001',
      direction: 'purchase',
      number: '000001',
      partyName: 'Cong ty An Phat',
    });
    const saleRecorded = makeDoc({
      id: '00000000-0000-4000-8000-000000000002',
      direction: 'sale',
      number: '000002',
      partyName: 'Cong ty Binh Minh',
    });
    const purchaseVoided = makeDoc({
      id: '00000000-0000-4000-8000-000000000003',
      direction: 'purchase',
      number: '000003',
      partyName: 'Cong ty An Phat',
      voided: {
        reversalEntryId: '00000000-0000-4000-8000-000000000999',
        reason: 'Duplicate entry',
        voidedAt: '2026-11-21T00:00:00.000Z',
      },
    });
    const saleRerecorded = makeDoc({
      id: '00000000-0000-4000-8000-000000000004',
      direction: 'sale',
      number: '000004',
      partyName: 'Cong ty Hoa Sen',
      replacesDocumentId: '00000000-0000-4000-8000-000000000003',
    });
    const docs = [purchaseRecorded, saleRecorded, purchaseVoided, saleRerecorded];

    expect(deriveDocumentStatus(purchaseRecorded)).toBe('recorded');
    expect(deriveDocumentStatus(purchaseVoided)).toBe('voided');
    expect(deriveDocumentStatus(saleRerecorded)).toBe('rerecorded');
    expect(summarizeDocumentDirections(docs)).toEqual({ all: 4, purchase: 2, sale: 2 });

    expect(filterDocuments(docs, { direction: 'purchase', status: 'all', query: '' }).map((d) => d.id)).toEqual([
      purchaseRecorded.id,
      purchaseVoided.id,
    ]);
    expect(filterDocuments(docs, { direction: 'sale', status: 'rerecorded', query: '' }).map((d) => d.id)).toEqual([
      saleRerecorded.id,
    ]);
    expect(
      filterDocuments(docs, { direction: 'purchase', status: 'recorded', query: 'an phat' }).map((d) => d.id),
    ).toEqual([purchaseRecorded.id]);
    expect(filterDocuments(docs, { direction: 'all', status: 'voided', query: '000003' }).map((d) => d.id)).toEqual([
      purchaseVoided.id,
    ]);
  });

  it('computes exact decimal.js totals without IEEE-754 drift and excludes voided rows unless includeVoided is true', () => {
    const big1 = makeDoc({
      id: '00000000-0000-4000-8000-000000000011',
      subtotal: '9007199254740992.01',
      vatAmount: '0.10',
      total: '9007199254740992.11',
    });
    const big2 = makeDoc({
      id: '00000000-0000-4000-8000-000000000012',
      subtotal: '0.20',
      vatAmount: '0.20',
      total: '0.40',
    });
    const voidedDoc = makeDoc({
      id: '00000000-0000-4000-8000-000000000013',
      subtotal: '5000000',
      vatAmount: '500000',
      total: '5500000',
      voided: {
        reversalEntryId: '00000000-0000-4000-8000-000000000888',
        reason: 'Wrong period',
        voidedAt: '2026-11-22T00:00:00.000Z',
      },
    });

    const activeTotals = summarizeDocuments([big1, big2, voidedDoc]);
    expect(activeTotals).toEqual({
      count: 3,
      countedRows: 2,
      voidedExcludedCount: 1,
      subtotal: '9007199254740992.21',
      vatAmount: '0.3',
      total: '9007199254740992.51',
    });

    const voidedOnlyTotals = summarizeDocuments([voidedDoc], { includeVoided: true });
    expect(voidedOnlyTotals).toEqual({
      count: 1,
      countedRows: 1,
      voidedExcludedCount: 0,
      subtotal: '5000000',
      vatAmount: '500000',
      total: '5500000',
    });
  });
});

describe('All Documents formula-safe UTF-8 BOM CSV export (#12203)', () => {
  it('neutralizes formula triggers raw and after leading whitespace or invisible Unicode chars', () => {
    expect(neutralizeDocumentCsvText('=CMD|\' /C calc\'!A0')).toBe('\'=CMD|\' /C calc\'!A0');
    expect(neutralizeDocumentCsvText('+SUM(A1:A2)')).toBe('\'+SUM(A1:A2)');
    expect(neutralizeDocumentCsvText('-2+3')).toBe('\'-2+3');
    expect(neutralizeDocumentCsvText('@IMPORTXML("https://evil.test")')).toBe('\'@IMPORTXML("https://evil.test")');
    expect(neutralizeDocumentCsvText('\t=1+1')).toBe('\'\t=1+1');
    expect(neutralizeDocumentCsvText('\r=1+1')).toBe('\'\r=1+1');
    expect(neutralizeDocumentCsvText('   +1+1')).toBe('\'   +1+1');
    expect(neutralizeDocumentCsvText('\n=1+1')).toBe('\'\n=1+1');
    expect(neutralizeDocumentCsvText('\u200B=1+1')).toBe('\'\u200B=1+1');
    expect(neutralizeDocumentCsvText('\uFEFF+SUM(A1)')).toBe('\'\uFEFF+SUM(A1)');
    expect(neutralizeDocumentCsvText('\u2800-2+3')).toBe('\'\u2800-2+3');
    expect(neutralizeDocumentCsvText('\u0000@HYPERLINK("https://evil.test")')).toBe(
      '\'\u0000@HYPERLINK("https://evil.test")',
    );
    expect(neutralizeDocumentCsvText('Cong ty Minh Anh')).toBe('Cong ty Minh Anh');

    expect(escapeDocumentCsvTextCell('  +SUM(A1:A2), "quoted"')).toBe('"\'  +SUM(A1:A2), ""quoted"""');
  });

  it('preserves canonical decimal strings and neutralizes formula-like malformed decimals', () => {
    expect(formatDocumentCsvDecimalCell('1000000.0000')).toBe('1000000');
    expect(formatDocumentCsvDecimalCell('12345678901234567.89')).toBe('12345678901234567.89');
    expect(formatDocumentCsvDecimalCell('-0.00')).toBe('0');
    expect(formatDocumentCsvDecimalCell('-500.50')).toBe('-500.5');
    expect(formatDocumentCsvDecimalCell('=1+1')).toBe('\'=1+1');
    expect(formatDocumentCsvDecimalCell('\u200B=1+1')).toBe('\'\u200B=1+1');
    expect(formatDocumentCsvDecimalCell('+100')).toBe('\'+100');
    expect(formatDocumentCsvDecimalCell('0x10')).toBe('0x10');
  });

  it('builds UTF-8 BOM RFC-4180 CRLF CSV with foreign currency fields and explicit truncation disclosure row', () => {
    const doc1 = makeDoc({
      id: '00000000-0000-4000-8000-000000000021',
      direction: 'purchase',
      series: '1C26TAA',
      number: '000021',
      partyName: '=CMD|\' /C calc\'!A0, "Supplier"',
      issueDate: '2026-11-20',
      dueDate: '2026-12-20',
      subtotal: '12345678901234567.00',
      vatAmount: '1234567890123456.70',
      total: '13580246791358023.70',
      foreign: { currency: 'USD', rate: '25450.50', source: 'invoice', total: '500.00' },
    });
    const doc2 = makeDoc({
      id: '00000000-0000-4000-8000-000000000022',
      direction: 'sale',
      series: '2C26TBB',
      number: '000022',
      partyName: '\u200B+HYPERLINK("https://evil.test")',
      issueDate: '2026-11-22',
      dueDate: null,
      subtotal: '2000000',
      vatAmount: '200000',
      total: '2200000',
      voided: {
        reversalEntryId: '00000000-0000-4000-8000-000000000777',
        reason: '\t=SUM(A1:A2)',
        voidedAt: '2026-11-23T00:00:00.000Z',
      },
    });

    const csvTruncated = buildDocumentsCsv({
      docs: [doc1, doc2],
      currency: 'VND',
      isTruncated: true,
      labels: EN_LABELS,
    });
    expect(csvTruncated.startsWith(DOCUMENTS_CSV_UTF8_BOM)).toBe(true);
    const lines = csvTruncated.slice(1).split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      'Invoice date,Due date,Invoice no.,Type,Party,Before tax,VAT,Total,Currency,Foreign amount,Foreign currency,Exchange rate,Status,Notes',
    );
    expect(lines[1]).toContain('"\'=CMD|\' /C calc\'!A0, ""Supplier"""');
    expect(lines[1]).toContain(',12345678901234567,1234567890123456.7,13580246791358023.7,VND,500,USD,25450.5,Posted,');
    expect(lines[2]).toContain('\'\u200B+HYPERLINK(""https://evil.test"")');
    expect(lines[2]).toContain('"\'\t=SUM(A1:A2)"');
    expect(lines[3]).toBe(
      'Notice: partial data,,,,,,,,VND,,,,,"Exported 2 filtered rows from the 5 newest loaded documents; load more before exporting for the full register."',
    );

    const csvComplete = buildDocumentsCsv({
      docs: [doc1],
      currency: 'VND',
      isTruncated: false,
      labels: EN_LABELS,
    });
    expect(csvComplete.slice(1).split('\r\n')).toHaveLength(2);
  });

  it('sanitizes filenames safely across Vietnamese diacritics, traversal paths, and Windows reserved names', () => {
    expect(
      documentsCsvFilename({
        todayIso: '2026-12-23',
        direction: 'purchase',
        status: 'recorded',
        orgSlug: 'Công Ty Đẹp',
      }),
    ).toBe('cong-ty-dep-documents-purchase-recorded-2026-12-23.csv');
    expect(
      documentsCsvFilename({
        todayIso: '2026-12-23',
        direction: 'all',
        status: 'all',
        orgSlug: '../con',
      }),
    ).toBe('con-documents-2026-12-23.csv');
    expect(sanitizeDocumentsCsvFilename('../../../con.csv')).toBe('_con.csv');
    expect(sanitizeDocumentsCsvFilename('   ')).toBe('documents-export.csv');
    expect(sanitizeDocumentsCsvFilename('.csv')).toBe('documents-export.csv');
  });

  it('defers URL.revokeObjectURL cleanup after click and revokes immediately if click throws', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    vi.useFakeTimers();
    try {
      const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:docs-deferred');
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      const clickSpy = vi.fn();
      const origCreate = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        const node = origCreate(tag) as unknown as FakeDomNode & { click?: () => void };
        if (tag.toLowerCase() === 'a') node.click = clickSpy;
        return node as unknown as HTMLElement;
      }) as typeof document.createElement);

      expect(downloadDocumentsCsv('acme-documents-2026-12-23.csv', `${DOCUMENTS_CSV_UTF8_BOM}a,b`)).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(10_000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:docs-deferred');

      // When click throws, URL is revoked immediately without leaking.
      revokeSpy.mockClear();
      clickSpy.mockImplementationOnce(() => {
        throw new Error('click blocked');
      });
      expect(() => downloadDocumentsCsv('fail.csv', `${DOCUMENTS_CSV_UTF8_BOM}a,b`)).toThrow('click blocked');
      expect(revokeSpy).toHaveBeenCalledWith('blob:docs-deferred');
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await harness.teardownScopedDom();
    }
  });
});

describe('DocumentsPage direction/status filters, summary strip, CSV export, and a11y (#12203)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    testState.qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    testState.slug = 'acme';
    testState.legalEntityId = 'entity-1';
    testState.search = {};
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.teardownScopedDom();
  });

  it('filters by direction and status pills with aria-pressed, updates decimal.js totals, and exports filtered CSV with BOM and truncation row', async () => {
    const purchaseDoc = makeDoc({
      id: '00000000-0000-4000-8000-000000000301',
      direction: 'purchase',
      number: '000301',
      partyName: 'Cong ty Mua Hang',
      subtotal: '1000000',
      vatAmount: '100000',
      total: '1100000',
    });
    const saleDoc = makeDoc({
      id: '00000000-0000-4000-8000-000000000302',
      direction: 'sale',
      number: '000302',
      partyName: 'Cong ty Ban Hang',
      subtotal: '3000000',
      vatAmount: '300000',
      total: '3300000',
      replacesDocumentId: '00000000-0000-4000-8000-000000000300',
    });
    const voidedPurchaseDoc = makeDoc({
      id: '00000000-0000-4000-8000-000000000303',
      direction: 'purchase',
      number: '000303',
      partyName: 'Cong ty Da Huy',
      subtotal: '5000000',
      vatAmount: '500000',
      total: '5500000',
      voided: {
        reversalEntryId: '00000000-0000-4000-8000-000000000998',
        reason: 'Entered twice',
        voidedAt: '2026-11-25T00:00:00.000Z',
      },
    });

    testState.qc.setQueryData(['documents', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [
        {
          items: [purchaseDoc, saleDoc, voidedPurchaseDoc],
          truncated: true,
          nextCursor: voidedPurchaseDoc.id,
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
      return 'blob:documents-export';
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

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en') as never} timeZone="Asia/Ho_Chi_Minh">
              <DocumentsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const dirAll = findByTestId(rootNode, 'documents-direction-filter-all')!;
      const dirPurchase = findByTestId(rootNode, 'documents-direction-filter-purchase')!;
      const dirSale = findByTestId(rootNode, 'documents-direction-filter-sale')!;
      const statusAll = findByTestId(rootNode, 'documents-status-filter-all')!;
      const statusVoided = findByTestId(rootNode, 'documents-status-filter-voided')!;
      const statusRerecorded = findByTestId(rootNode, 'documents-status-filter-rerecorded')!;
      const exportBtn = findByTestId(rootNode, 'documents-export-csv-btn')!;

      expect(dirAll.getAttribute('aria-pressed')).toBe('true');
      expect(dirAll.textContent).toContain('(3)');
      expect(dirPurchase.textContent).toContain('(2)');
      expect(dirSale.textContent).toContain('(1)');
      expect(statusAll.getAttribute('aria-pressed')).toBe('true');
      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'document-row')).toHaveLength(3);
      // Active total excludes voided (1,100,000 + 3,300,000 = 4,400,000) and discloses voided exclusion
      expect(findByTestId(rootNode, 'documents-summary-total')!.textContent).toMatch(/4[.,]400[.,]000/);
      expect(findByTestId(rootNode, 'documents-summary-voided-note')!.textContent).toContain('1');

      // Filter to Sale + Posted again
      await act(async () => {
        dirSale.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        statusRerecorded.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(dirSale.getAttribute('aria-pressed')).toBe('true');
      expect(statusRerecorded.getAttribute('aria-pressed')).toBe('true');
      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'document-row')).toHaveLength(1);
      expect(findByTestId(rootNode, 'documents-summary-total')!.textContent).toMatch(/3[.,]300[.,]000/);

      // Export filtered CSV
      await act(async () => {
        exportBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect((lastAnchor as { download?: string } | null)?.download).toBe(
        `acme-documents-sale-rerecorded-${vietnamToday()}.csv`,
      );
      const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText.startsWith(DOCUMENTS_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('Cong ty Ban Hang');
      expect(csvText).not.toContain('Cong ty Mua Hang');
      expect(csvText).toContain('Notice: partial data');
      expect(csvText).toContain('Exported 1 filtered row from the 3 newest loaded documents');

      // Filter to Purchase + Voided -> shows voided total 5,500,000
      await act(async () => {
        dirPurchase.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        statusVoided.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'document-row')).toHaveLength(1);
      expect(findByTestId(rootNode, 'documents-summary-total')!.textContent).toMatch(/5[.,]500[.,]000/);

      await act(async () => {
        root.unmount();
      });
      harness.setMountedRoot(null);
    } finally {
      for (const id of pendingTimers) clearTimeout(id);
    }
  });

  it('renders vi/en bilingual parity, .accounting-table-region outside scroll container, aria-live, >= 44px targets, and zero coworker chat controls', () => {
    const doc = makeDoc({ id: '00000000-0000-4000-8000-000000000401', number: '000401', partyName: 'Cong ty Hoa Binh' });
    testState.qc.setQueryData(['documents', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [{ items: [doc], truncated: false, nextCursor: null }],
      pageParams: [undefined],
    });

    const viHtml = renderScreen(<DocumentsPage />, 'vi');
    expect(viHtml).toContain('data-testid="documents-direction-filters"');
    expect(viHtml).toContain('data-testid="documents-status-filters"');
    expect(viHtml).toContain('data-testid="documents-summary-strip"');
    expect(viHtml).toContain('data-testid="documents-live-status"');
    expect(viHtml).toContain('role="status"');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('data-testid="documents-export-csv-btn"');
    expect(viHtml).toContain('Xuất CSV');
    expect(viHtml).toContain('accounting-table-region');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|\bDOS\b/i);

    const enHtml = renderScreen(<DocumentsPage />, 'en');
    expect(enHtml).toContain('Export CSV');
    expect(enHtml).toContain('All statuses');

    // Bilingual i18n key parity checks
    expect(Object.keys(viMessages.documents.filters).sort()).toEqual(Object.keys(en.documents.filters).sort());
    expect(Object.keys(viMessages.documents.summary).sort()).toEqual(Object.keys(en.documents.summary).sort());
    expect(Object.keys(viMessages.documents.csv).sort()).toEqual(Object.keys(en.documents.csv).sort());
    expect(Object.keys(viMessages.documents.csv.headers).sort()).toEqual(Object.keys(en.documents.csv.headers).sort());

    // Source structure guard: .accounting-table-region wraps <DataTable> outside its scroll container
    const routeSource = readFileSync(resolve(import.meta.dirname, '../src/routes/documents.tsx'), 'utf8');
    expect(routeSource).toMatch(/className="accounting-table-region[^"]*"\s*>\s*<DataTable\b/);
    expect(routeSource).not.toContain('transition-all');
    expect(routeSource).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    expect(routeSource).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
  });
});
