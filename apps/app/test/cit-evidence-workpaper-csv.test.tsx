// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted tests for #12881: CIT evidence checklist search, sort, decimal.js filtered exposure, formula-safe
// auditor workpaper CSV, fail-closed org/slug gate, and the [slug, month, legalEntityId] scope reset.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CitEvidenceChecklistOut, CitEvidenceInvoiceRowContract } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildCitEvidenceCsv,
  citEvidenceCsvFilename,
  outstandingCitEvidenceItems,
  searchCitEvidenceInvoices,
  sortCitEvidenceInvoices,
  sumCitExposure,
  type CitEvidenceCsvLabels,
} from '../src/lib/cit-evidence-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  recorded: [] as Array<{ path: string; enabled: unknown }>,
  aiEnabled: [] as unknown[],
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: Parameters<typeof actual.useQuery>[0]) => {
      state.recorded.push({
        path: (options.queryKey as readonly unknown[]).slice(0, 2).join('.'),
        enabled: options.enabled,
      });
      return actual.useQuery(options);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({ queryKey: path, queryFn: () => new Promise(() => undefined), retryOnMount: false });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: state.qc, errorMessage: String, uploadFiles: vi.fn() };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: (_app: string, options: { enabled?: boolean }) => {
    state.aiEnabled.push(options.enabled);
    return { status: 'off', resetAt: null, percent: null };
  },
}));
vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
vi.mock('../src/components/document-request-drawer.tsx', () => ({ DocumentRequestDrawer: () => null }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <a className={className}>{children}</a>
  ),
}));

// react-dom picks its input-event support when it loads, so it must load while a document exists.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CitExpenseEvidencePanel } = await import('../src/components/finance/cit-expense-evidence-panel.tsx');

const ENTITY_A = '0190a000-0000-7000-8000-000000000001';
const ENTITY_B = '0190a000-0000-7000-8000-000000000002';
const DOC_A = '0190a000-0000-7000-8000-000000000101';
const DOC_B = '0190a000-0000-7000-8000-000000000102';
const DOC_C = '0190a000-0000-7000-8000-000000000103';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type Item = CitEvidenceInvoiceRowContract['items'][number];

function makeItem(kind: Item['kind'], state: Item['state']): Item {
  return {
    kind,
    requiredByCategories: ['services_consulting_marketing'],
    state,
    autoDetected: false,
    source: 'none',
    matchedFiles: [],
    legalRefId: 'vn/tt/96-2015-btc/art-4',
  };
}

function makeInvoice(
  overrides: Partial<CitEvidenceInvoiceRowContract> & Pick<CitEvidenceInvoiceRowContract, 'documentId'>,
): CitEvidenceInvoiceRowContract {
  const items = overrides.items ?? [makeItem('contract_or_po', 'missing')];
  const count = (s: Item['state']) => items.filter((item) => item.state === s).length;
  return {
    partyId: null,
    sellerName: 'Công ty TNHH Minh Anh',
    sellerTaxCode: '0101234567',
    invoiceSeries: '1C26TMA',
    invoiceNumber: '0000123',
    invoiceDate: '2026-08-15',
    entryDate: '2026-08-15',
    dueDate: null,
    currency: 'VND',
    subtotal: '10000000',
    vatAmount: '1000000',
    total: '11000000',
    citExposure: '2000000',
    categories: ['services_consulting_marketing'],
    legalRefIds: ['vn/tt/96-2015-btc/art-4'],
    sameDaySellerTotal: '11000000',
    sameDayAggregateTriggered: false,
    status: 'incomplete',
    requiredCount: items.length,
    uploadedCount: count('uploaded'),
    pendingReviewCount: count('received_pending_review'),
    waitingClientCount: count('waiting_client'),
    missingCount: count('missing'),
    bankLineId: null,
    bankLineMatchKind: 'none',
    documentRequest: null,
    ...overrides,
    items,
  };
}

const INVOICE_A = makeInvoice({
  documentId: DOC_A,
  items: [
    makeItem('non_cash_payment', 'uploaded'),
    makeItem('contract_or_po', 'missing'),
    makeItem('acceptance_minutes', 'missing'),
  ],
});
const INVOICE_B = makeInvoice({
  documentId: DOC_B,
  sellerName: '=HYPERLINK("https://evil.example","Đông Dương")',
  sellerTaxCode: '0309876543',
  invoiceSeries: '1C26TDD',
  invoiceNumber: '0000456',
  invoiceDate: '2026-08-10',
  citExposure: '9007199254740993',
  items: [makeItem('lease_contract', 'waiting_client')],
  categories: ['office_rent_individual_landlord'],
  status: 'waiting_client',
});
const INVOICE_C = makeInvoice({
  documentId: DOC_C,
  sellerName: `party:${DOC_C}`,
  sellerTaxCode: null,
  invoiceSeries: '1C26TKT',
  invoiceNumber: '0000789',
  invoiceDate: '2026-08-20',
  citExposure: '0',
  items: [makeItem('customs_declaration', 'uploaded')],
  categories: ['import_goods'],
  legalRefIds: ['vn/tt/78-2014-btc/art-6'],
  status: 'complete',
});
const INVOICES = [INVOICE_A, INVOICE_B, INVOICE_C];

const m = viMessages.citEvidence;
const LABELS: CitEvidenceCsvLabels = {
  invoiceRef: (inv) => `${inv.invoiceSeries}-${inv.invoiceNumber}`,
  seller: (inv) => (inv.sellerName.startsWith('party:') ? m.sellerUnknown : inv.sellerName),
  itemLabel: (item) => m.itemKinds[item.kind],
  headers: m.csv.headers,
  category: (cat) => m.categories[cat],
  status: (status) => m.status[status],
  itemState: (itemState) => m.itemState[itemState],
  legalBasis: () => 'TT 96/2015/TT-BTC Điều 4',
  filteredTotal: 'Tổng cộng',
};

const ids = (rows: readonly CitEvidenceInvoiceRowContract[]) => rows.map((row) => row.documentId);

describe('cit-evidence-csv helpers (#12881)', () => {
  it('searches seller, MST, invoice number and outstanding items without diacritics', () => {
    const search = (q: string) => ids(searchCitEvidenceInvoices(INVOICES, q, LABELS));
    expect(search('')).toEqual([DOC_A, DOC_B, DOC_C]);
    expect(search('  MINH anh ')).toEqual([DOC_A]);
    expect(search('dong duong')).toEqual([DOC_B]);
    expect(search('0309876543')).toEqual([DOC_B]);
    expect(search('1C26TKT-0000789')).toEqual([DOC_C]);
    expect(search('nghiem thu')).toEqual([DOC_A]);
    // An item already on file is not a missing document, and an internal id is not searchable.
    expect(search('to khai hai quan')).toEqual([]);
    expect(search(DOC_C)).toEqual([]);
  });

  it('sorts by exposure, missing count and date without mutating the input', () => {
    expect(ids(sortCitEvidenceInvoices(INVOICES, 'highestCitExposure'))).toEqual([DOC_B, DOC_A, DOC_C]);
    expect(ids(sortCitEvidenceInvoices(INVOICES, 'mostMissing'))).toEqual([DOC_A, DOC_B, DOC_C]);
    expect(ids(sortCitEvidenceInvoices(INVOICES, 'invoiceDate'))).toEqual([DOC_C, DOC_A, DOC_B]);
    expect(ids(INVOICES)).toEqual([DOC_A, DOC_B, DOC_C]);
  });

  it('sums exposure exactly beyond the JS safe integer range', () => {
    expect(sumCitExposure(INVOICES)).toBe('9007199256740993');
    expect(sumCitExposure([])).toBe('0');
    expect(sumCitExposure([{ citExposure: '0.1' }, { citExposure: '0.2' }])).toBe('0.3');
  });

  it('builds a BOM, CRLF, formula-safe file with one total row and no raw UUID', () => {
    const csv = buildCitEvidenceCsv(INVOICES, LABELS);
    expect(csv.startsWith('\uFEFF"Ngày hóa đơn","Hóa đơn"')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines).toHaveLength(5);
    expect(lines[1]).toBe(
      `"2026-08-15","1C26TMA-0000123","Công ty TNHH Minh Anh","0101234567","${m.categories.services_consulting_marketing}","${m.status.incomplete}","${m.itemKinds.contract_or_po}; ${m.itemKinds.acceptance_minutes}",1,3,2000000,"TT 96/2015/TT-BTC Điều 4"`,
    );
    expect(lines[2]).toContain(`"'=HYPERLINK(""https://evil.example"",""Đông Dương"")"`);
    expect(lines[2]).toContain(`"${m.itemKinds.lease_contract} [${m.itemState.waiting_client}]"`);
    expect(lines[4]).toBe('"Tổng cộng",,,,,,,2,5,9007199256740993,');
    expect(csv).not.toMatch(UUID_RE);
    expect(outstandingCitEvidenceItems(INVOICE_C)).toEqual([]);
  });

  it('marks a truncated file as partial in its rows and its name', () => {
    const csv = buildCitEvidenceCsv([INVOICE_A], { ...LABELS, truncatedWarning: 'Tệp chưa đủ kỳ' });
    expect(csv.trimEnd().split('\r\n').at(-1)).toBe('"Tệp chưa đủ kỳ",,,,,,,,,,');
    expect(citEvidenceCsvFilename({ slug: 'demo', month: '2026-08', filtered: true, partial: true })).toBe(
      'demo-cit-evidence-workpaper-2026-08-filtered-partial.csv',
    );
    expect(citEvidenceCsvFilename({ slug: '../Đại Phát', month: '../x', filtered: false, partial: false })).toBe(
      'dai-phat-cit-evidence-workpaper.csv',
    );
  });

  it('starts the export button accessible name with its visible text in both languages', () => {
    for (const messages of [viMessages.citEvidence, en.citEvidence]) {
      expect(messages.csv.exportButtonAria.startsWith(messages.csv.exportButton)).toBe(true);
    }
  });
});

const CHECKLIST: CitEvidenceChecklistOut = {
  month: '2026-08',
  legalEntityId: ENTITY_A,
  asOfDate: '2026-08-31',
  summary: {
    scannedDocumentCount: 9,
    flaggedInvoiceCount: 3,
    completeInvoiceCount: 1,
    pendingReviewInvoiceCount: 0,
    waitingClientInvoiceCount: 1,
    incompleteInvoiceCount: 1,
    totalRequiredItems: 5,
    uploadedItemCount: 2,
    receivedPendingReviewItemCount: 0,
    waitingClientItemCount: 1,
    missingItemCount: 2,
    byCategory: {
      non_cash_over_threshold: 0,
      fixed_asset_or_tool: 0,
      services_consulting_marketing: 1,
      office_rent_individual_landlord: 1,
      import_goods: 1,
      cross_period_accrual: 0,
    },
    totalCitExposureVnd: '9007199256740993',
    citRate: '0.2',
    sourceTruncated: false,
  },
  invoices: INVOICES,
  reminderDrafts: [],
  reminderDraftVi: null,
  sourceTruncated: false,
};

const setNodeValue = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
const harness = createScopedDomHarness();

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function requireByTestId(root: FakeDomNode, testId: string): FakeDomNode {
  const node = findByTestId(root, testId);
  if (!node) throw new Error(`missing ${testId}`);
  return node;
}

async function click(node: FakeDomNode): Promise<void> {
  await act(async () => {
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

async function typeSearch(node: FakeDomNode, value: string): Promise<void> {
  if (node.type === '') node.type = 'search';
  await act(async () => {
    setNodeValue.call(node, value);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

interface PanelScope {
  readonly slug?: string | undefined;
  readonly month?: string | undefined;
  readonly legalEntityId?: string | undefined;
}

const SCOPE_SWITCHES: ReadonlyArray<readonly [string, PanelScope]> = [
  ['month', { month: '2026-09' }],
  ['legal entity', { legalEntityId: ENTITY_B }],
  ['org', { slug: 'demo-2' }],
];

function mountPanel() {
  const body = harness.installScopedDom();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  harness.setMountedRoot(root);
  const render = async (scope: PanelScope = {}) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CitExpenseEvidencePanel
              slug={scope.slug ?? 'demo'}
              month={scope.month ?? '2026-08'}
              legalEntityId={scope.legalEntityId ?? ENTITY_A}
              ready
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  };
  return { body, render };
}

beforeEach(() => {
  state.qc.clear();
  state.recorded.length = 0;
  state.aiEnabled.length = 0;
  state.qc.setQueryData(['org', 'get'], { slug: 'demo', role: 'member' });
  state.qc.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], CHECKLIST);
});

afterEach(async () => {
  await harness.teardownScopedDom();
  vi.unstubAllGlobals();
});

describe('CitExpenseEvidencePanel workpaper toolbar (#12881)', () => {
  it('shows nothing and asks for nothing while the session org is not the org in the URL', async () => {
    state.qc.setQueryData(['org', 'get'], { slug: 'other-org', role: 'owner' });
    const { body, render } = mountPanel();
    await render();
    expect(findByTestId(body, 'cit-evidence-loading')).not.toBeNull();
    expect(findByTestId(body, 'cit-evidence-invoice-list')).toBeNull();
    expect(findByTestId(body, 'cit-evidence-export-csv')).toBeNull();
    expect(body.textContent).not.toContain('Minh Anh');
    const finance = state.recorded.filter((q) => q.path.startsWith('financeMonthEnd.'));
    expect(finance.length).toBeGreaterThan(0);
    expect(finance.every((q) => q.enabled === false)).toBe(true);
    expect(state.aiEnabled.every((enabled) => enabled === false)).toBe(true);
  });

  it('filters the list and the subtotal, then resets with one click', async () => {
    const { body, render } = mountPanel();
    await render();
    expect(findByTestId(body, 'cit-evidence-toolbar-reset')).toBeNull();
    expect(requireByTestId(body, 'cit-evidence-showing-count').textContent).toBe('Đang xem 3/3 hóa đơn');

    await typeSearch(requireByTestId(body, 'cit-evidence-search-input'), 'minh anh');
    expect(findByTestId(body, `cit-evidence-invoice-${DOC_A}`)).not.toBeNull();
    expect(findByTestId(body, `cit-evidence-invoice-${DOC_B}`)).toBeNull();
    expect(requireByTestId(body, 'cit-evidence-showing-count').textContent).toBe('Đang xem 1/3 hóa đơn');
    expect(requireByTestId(body, 'cit-evidence-filtered-exposure').textContent).toContain('2.000.000');

    await click(requireByTestId(body, 'cit-evidence-toolbar-reset'));
    expect(requireByTestId(body, 'cit-evidence-showing-count').textContent).toBe('Đang xem 3/3 hóa đơn');
    expect(requireByTestId(body, 'cit-evidence-search-input').value).toBe('');
  });

  it('exports the text in the box at click time and announces the result', async () => {
    const blobs: Blob[] = [];
    vi.stubGlobal('URL', {
      createObjectURL: (blob: Blob) => {
        blobs.push(blob);
        return 'blob:cit';
      },
      revokeObjectURL: vi.fn(),
    });
    const { body, render } = mountPanel();
    await render();
    // The fake DOM's nodes cannot be clicked from script, which the download does on its link.
    const doc = document as unknown as { createElement: (tag: string) => FakeDomNode };
    const createElement = doc.createElement;
    const anchorClick = vi.fn();
    doc.createElement = (tag) =>
      tag === 'a' ? Object.assign(createElement(tag), { click: anchorClick }) : createElement(tag);
    // The box changes but React has not been told yet.
    setNodeValue.call(requireByTestId(body, 'cit-evidence-search-input'), 'minh anh');
    await click(requireByTestId(body, 'cit-evidence-export-csv'));

    expect(blobs).toHaveLength(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
    const csv = await blobs[0]!.text();
    expect(csv).toContain('1C26TMA-0000123');
    expect(csv).toContain('TT 96/2015/TT-BTC Điều 4');
    expect(csv).not.toContain('1C26TDD-0000456');
    expect(csv).toContain('Tổng cộng 1/3 hóa đơn (đã lọc)');
    expect(csv).not.toMatch(UUID_RE);
    const status = requireByTestId(body, 'cit-evidence-csv-status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toBe('Đã xuất 1 hóa đơn ra bảng kiểm tra CSV.');
  });

  it('names the amending rule next to an amended legal basis', async () => {
    const blobs: Blob[] = [];
    vi.stubGlobal('URL', {
      createObjectURL: (blob: Blob) => {
        blobs.push(blob);
        return 'blob:cit';
      },
      revokeObjectURL: vi.fn(),
    });
    const { body, render } = mountPanel();
    await render();
    await click(requireByTestId(body, 'cit-evidence-export-csv'));
    expect(await blobs[0]!.text()).toContain(
      '"TT 78/2014/TT-BTC Điều 6 (quy định đang áp dụng: TT 96/2015/TT-BTC Điều 4)"',
    );
  });

  it('offers a retry of the org read, not of the checklist, when the org read fails', async () => {
    state.qc.removeQueries({ queryKey: ['org', 'get'] });
    const orgRead = state.qc.getQueryCache().build(state.qc, {
      queryKey: ['org', 'get'],
      queryFn: () => new Promise(() => undefined),
    });
    orgRead.setState({ ...orgRead.state, status: 'error', fetchStatus: 'idle', error: new Error('org down') });
    const { body, render } = mountPanel();
    await render();
    expect(findByTestId(body, 'cit-evidence-invoice-list')).toBeNull();
    await click(requireByTestId(body, 'load-error-retry'));
    expect(state.qc.getQueryState(['org', 'get'])?.fetchStatus).toBe('fetching');
    expect(state.qc.getQueryState(['financeMonthEnd', 'citEvidenceChecklist'])?.fetchStatus).toBe('idle');
  });

  it('drops the copy confirmation when the org changed before the clipboard answered', async () => {
    let finishCopy = (): void => undefined;
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: () =>
          new Promise<void>((resolve) => {
            finishCopy = resolve;
          }),
      },
    });
    state.qc.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], {
      ...CHECKLIST,
      reminderDraftVi: 'Kính gửi Quý đối tác',
    });
    const { body, render } = mountPanel();
    await render();
    await click(requireByTestId(body, 'cit-evidence-copy-all-reminders'));
    state.qc.setQueryData(['org', 'get'], { slug: 'demo-2', role: 'member' });
    await render({ slug: 'demo-2' });
    await act(async () => {
      finishCopy();
    });
    expect(requireByTestId(body, 'cit-evidence-copy-feedback').textContent).toBe('');
  });

  it('says so when the browser refuses the download', async () => {
    vi.stubGlobal('URL', {
      createObjectURL: () => {
        throw new Error('blocked');
      },
      revokeObjectURL: vi.fn(),
    });
    const { body, render } = mountPanel();
    await render();
    await click(requireByTestId(body, 'cit-evidence-export-csv'));
    expect(requireByTestId(body, 'cit-evidence-csv-status').textContent).toContain('Không thể xuất');
  });

  it.each(SCOPE_SWITCHES)('clears search, pills and open rows when the %s changes', async (_name, next) => {
    const { body, render } = mountPanel();
    await render();
    await click(requireByTestId(body, 'cit-evidence-filter-status-incomplete'));
    await typeSearch(requireByTestId(body, 'cit-evidence-search-input'), 'minh anh');
    await click(requireByTestId(body, `cit-evidence-toggle-${DOC_A}`));
    expect(findByTestId(body, `cit-evidence-details-${DOC_A}`)).not.toBeNull();

    if (next.slug !== undefined) state.qc.setQueryData(['org', 'get'], { slug: next.slug, role: 'member' });
    await render(next);
    expect(requireByTestId(body, 'cit-evidence-search-input').value).toBe('');
    expect(requireByTestId(body, 'cit-evidence-filter-status-all').getAttribute('aria-pressed')).toBe('true');
    expect(requireByTestId(body, 'cit-evidence-showing-count').textContent).toBe('Đang xem 3/3 hóa đơn');
    expect(findByTestId(body, `cit-evidence-details-${DOC_A}`)).toBeNull();
  });
});
