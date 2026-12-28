// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Customers & Vendors AR/AP balance/hygiene filters, decimal.js loaded totals,
// formula-safe UTF-8 BOM RFC-4180 CRLF CSV export with hasNextPage disclosure, Global-neutral labels
// with org-switch slug guard, matched table skeletons, .accounting-table-region, and >= 44px mobile targets (#12205).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Customer, Party } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import {
  PARTIES_CSV_UTF8_BOM,
  buildCustomersCsv,
  buildVendorsCsv,
  customersCsvFilename,
  downloadPartiesCsv,
  escapePartiesCsvCell,
  filterCustomers,
  filterVendors,
  formatPartiesCsvDecimalCell,
  isCustomerOpenReceivable,
  isVendorMissingDefaultAccount,
  isVendorMissingTaxCode,
  neutralizePartiesCsvText,
  summarizeLoadedCustomers,
  summarizeLoadedVendors,
  vendorsCsvFilename,
} from '../src/lib/parties-csv.ts';

const queryState = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  errors: {} as Record<string, unknown>,
  pending: {} as Record<string, boolean>,
  hasNextPage: false,
  infiniteError: null as unknown,
  infinitePending: false,
}));

vi.mock('@ludy/ui/components/info-popover', () => ({
  InfoPopover: (p: { label: string; children: ReactNode }) => (
    <span data-slot="info-popover-trigger" aria-label={p.label}>
      {p.children}
    </span>
  ),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: '00000000-0000-4000-8000-0000000000e1', ready: true }),
}));

vi.mock('../src/components/supplier-payable-panel.tsx', () => ({
  SupplierPayablePanel: () => null,
}));

vi.mock('../src/components/supplier-payments-panel.tsx', () => ({
  SupplierPaymentsPanel: () => null,
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));

vi.mock('../src/components/finance/virtual-account-panel.tsx', () => ({
  PartnerVirtualAccountCard: () => null,
  isPaymentCollectionConfigured: () => false,
}));

vi.mock('../src/components/party-balance-confirmation-dialog.tsx', () => ({
  PartyBalanceConfirmationDialog: () => null,
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy((..._args: unknown[]) => Promise.resolve({}), {
      get: (_t, prop: string) => {
        const here = [...path, prop];
        if (prop === 'queryOptions' || prop === 'mutationOptions' || prop === 'infiniteOptions') {
          return (options: object = {}) => ({ ...options, __path: path.join('.'), queryKey: [path.join('.')] });
        }
        if (prop === 'key') return () => path;
        return node(here);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: { invalidateQueries: () => Promise.resolve(), resetQueries: () => Promise.resolve() },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => 'demo',
    isStepUpRequired: () => false,
  };
});

vi.mock('@tanstack/react-query', () => ({
  keepPreviousData: undefined,
  useQuery: (options: { __path?: string }) => {
    const key = options.__path ?? '';
    return {
      data: queryState.data[key],
      error: queryState.errors[key] ?? null,
      isPending: Boolean(queryState.pending[key]),
      isLoading: Boolean(queryState.pending[key]),
      isFetching: false,
      refetch: () => Promise.resolve(),
    };
  },
  useInfiniteQuery: (options: { __path?: string }) => {
    const key = options.__path ?? '';
    const items = (queryState.data[key] as unknown[] | undefined) ?? [];
    return {
      data: queryState.infinitePending ? undefined : { pages: [{ items, more: queryState.hasNextPage }] },
      error: queryState.infiniteError,
      isPending: queryState.infinitePending,
      isLoading: queryState.infinitePending,
      isFetching: false,
      hasNextPage: queryState.hasNextPage,
      isFetchingNextPage: false,
      fetchNextPage: () => Promise.resolve(),
      refetch: () => Promise.resolve(),
    };
  },
  useMutation: () => ({
    mutate: () => undefined,
    reset: () => undefined,
    isPending: false,
    error: null,
    data: undefined,
    variables: undefined,
  }),
}));

const { CustomersPage } = await import('../src/routes/customers.tsx');
const { VendorsPage } = await import('../src/routes/vendors.tsx');

const SRC = join(import.meta.dirname, '..', 'src');

function makeCustomer(overrides: Partial<Customer>): Customer {
  return {
    id: '00000000-0000-4000-8000-0000000000c1',
    name: 'Acme Trading Co.',
    taxCode: '0101234564',
    address: '123 Le Loi',
    email: 'ar@acme.example',
    phone: '0901234567',
    version: 1,
    invoiceCount: 3,
    lastInvoiceDate: '2026-12-15',
    receivable: '1500000',
    duplicates: [],
    ...overrides,
  };
}

function makeVendor(overrides: Partial<Party>): Party {
  return {
    id: '00000000-0000-4000-8000-0000000000v1',
    name: 'Pacific Supply Co.',
    taxCode: '0309876543',
    address: '45 Nguyen Hue',
    email: 'ap@pacific.example',
    phone: '0281234567',
    version: 1,
    documentCount: 4,
    defaultAccount: '6421',
    duplicates: [],
    ...overrides,
  };
}

async function renderInOrg(
  element: ReactNode,
  path: string,
  locale: 'vi' | 'en' = 'vi',
  currency = 'VND',
) {
  const rootRoute = createRootRoute();
  const orgRoute = createRoute({ getParentRoute: () => rootRoute, path: '/$slug' });
  const leafRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: path.replace(/^\/[^/]+/, '') || '/',
    component: () => element,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([orgRoute.addChildren([leafRoute])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToString(
      <I18nProvider>
        <OrgCurrencyProvider currency={currency}>
          <RouterProvider router={router} />
        </OrgCurrencyProvider>
      </I18nProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

describe('Customers & Vendors filters and decimal.js summaries (#12205)', () => {
  it('classifies open receivables strictly > 0 and sums loaded totals via decimal.js without float drift', () => {
    const c1 = makeCustomer({ id: 'c1', name: 'A', receivable: '0.1' });
    const c2 = makeCustomer({ id: 'c2', name: 'B', receivable: '0.2' });
    const c3 = makeCustomer({ id: 'c3', name: 'Zero', receivable: '0.00' });
    const c4 = makeCustomer({ id: 'c4', name: 'Advance', receivable: '-0.05' });
    const c5 = makeCustomer({ id: 'c5', name: 'Large', receivable: '9007199254740993.10' });

    expect(isCustomerOpenReceivable(c1)).toBe(true);
    expect(isCustomerOpenReceivable(c3)).toBe(false);
    expect(isCustomerOpenReceivable(c4)).toBe(false);
    expect(isCustomerOpenReceivable(c5)).toBe(true);

    expect(filterCustomers([c1, c2, c3, c4], 'all')).toHaveLength(4);
    expect(filterCustomers([c1, c2, c3, c4], 'open_receivable').map((c) => c.id)).toEqual(['c1', 'c2']);

    const allSummary = summarizeLoadedCustomers([c1, c2, c3, c4], 'all');
    expect(allSummary).toEqual({
      totalCount: 4,
      openReceivableCount: 2,
      filteredCount: 4,
      loadedReceivableTotal: '0.25',
      openReceivableTotal: '0.3',
      filteredReceivableTotal: '0.25',
    });

    const openSummary = summarizeLoadedCustomers([c1, c2, c3, c4], 'open_receivable');
    expect(openSummary.filteredCount).toBe(2);
    expect(openSummary.filteredReceivableTotal).toBe('0.3');

    const bigSummary = summarizeLoadedCustomers([c5, c1], 'open_receivable');
    expect(bigSummary.filteredReceivableTotal).toBe('9007199254740993.2');
  });

  it('filters and counts vendors missing Tax ID or default account', () => {
    const ok = makeVendor({ id: 'v1', taxCode: '0301111111', defaultAccount: '6421' });
    const noTax = makeVendor({ id: 'v2', taxCode: null, defaultAccount: '6422' });
    const blankTax = makeVendor({ id: 'v3', taxCode: '   ', defaultAccount: null });
    const noAcc = makeVendor({ id: 'v4', taxCode: '0302222222', defaultAccount: '' });

    expect(isVendorMissingTaxCode(ok)).toBe(false);
    expect(isVendorMissingTaxCode(noTax)).toBe(true);
    expect(isVendorMissingTaxCode(blankTax)).toBe(true);
    expect(isVendorMissingDefaultAccount(ok)).toBe(false);
    expect(isVendorMissingDefaultAccount(blankTax)).toBe(true);
    expect(isVendorMissingDefaultAccount(noAcc)).toBe(true);

    const rows = [ok, noTax, blankTax, noAcc];
    expect(filterVendors(rows, 'all')).toHaveLength(4);
    expect(filterVendors(rows, 'missing_tax_code').map((v) => v.id)).toEqual(['v2', 'v3']);
    expect(filterVendors(rows, 'missing_default_account').map((v) => v.id)).toEqual(['v3', 'v4']);

    expect(summarizeLoadedVendors(rows, 'missing_tax_code')).toEqual({
      totalCount: 4,
      missingTaxCodeCount: 2,
      missingDefaultAccountCount: 2,
      filteredCount: 2,
    });
  });
});

describe('Formula-safe UTF-8 BOM RFC-4180 CRLF CSV export (#12205)', () => {
  it('neutralizes formula prefixes both raw and after leading whitespace or invisible Unicode chars', () => {
    expect(neutralizePartiesCsvText('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizePartiesCsvText('+1+1')).toBe("'+1+1");
    expect(neutralizePartiesCsvText('-2+3')).toBe("'-2+3");
    expect(neutralizePartiesCsvText('@HYPERLINK("x")')).toBe('\'@HYPERLINK("x")');
    expect(neutralizePartiesCsvText('\t=cmd')).toBe("'\t=cmd");
    expect(neutralizePartiesCsvText('\r=cmd')).toBe("'\r=cmd");
    expect(neutralizePartiesCsvText('   =1+1')).toBe("'   =1+1");
    expect(neutralizePartiesCsvText('\n+cmd|calc')).toBe("'\n+cmd|calc");
    expect(neutralizePartiesCsvText('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(neutralizePartiesCsvText('\uFEFF@SUM(1,2)')).toBe("'\uFEFF@SUM(1,2)");
    expect(neutralizePartiesCsvText('\u202E-2+3')).toBe("'\u202E-2+3");
    expect(neutralizePartiesCsvText('\u00AD+10')).toBe("'\u00AD+10");
    expect(neutralizePartiesCsvText('Normal Company')).toBe('Normal Company');

    expect(escapePartiesCsvCell('ACME, "Ltd"')).toBe('"ACME, ""Ltd"""');
    expect(escapePartiesCsvCell('=1,2')).toBe('"\'=1,2"');
  });

  it('preserves canonical signed decimal strings and neutralizes formula payloads in decimal cells', () => {
    expect(formatPartiesCsvDecimalCell('1250000.50')).toBe('1250000.50');
    expect(formatPartiesCsvDecimalCell('-500000')).toBe('-500000');
    expect(formatPartiesCsvDecimalCell('-0.00')).toBe('0.00');
    expect(formatPartiesCsvDecimalCell('+100')).toBe("'+100");
    expect(formatPartiesCsvDecimalCell('=1+1')).toBe("'=1+1");
    expect(formatPartiesCsvDecimalCell('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(formatPartiesCsvDecimalCell('-1+cmd')).toBe("'-1+cmd");
    expect(formatPartiesCsvDecimalCell('1e+100000000')).toBe('1e+100000000');
    expect(formatPartiesCsvDecimalCell(null)).toBe('');
  });

  it('builds RFC-4180 CRLF UTF-8 BOM CSV for Customers with explicit truncation row only when hasNextPage is true', () => {
    const labels = {
      headers: {
        name: enMessages.customers.csv.headers.name,
        taxCode: enMessages.customers.csv.headers.taxId,
        address: enMessages.customers.csv.headers.address,
        phone: enMessages.customers.csv.headers.phone,
        email: enMessages.customers.csv.headers.email,
        invoices: enMessages.customers.csv.headers.invoices,
        lastInvoice: enMessages.customers.csv.headers.lastInvoice,
        receivable: enMessages.customers.csv.headers.receivable,
        currency: enMessages.customers.csv.headers.currency,
        notes: enMessages.customers.csv.headers.notes,
      },
      truncatedRowLabel: enMessages.customers.csv.truncatedRowLabel,
      truncatedNotice: enMessages.customers.csv.truncatedNotice,
    };

    const rows = [
      makeCustomer({
        name: '=HYPERLINK("https://evil.example")',
        taxCode: '\u200B+0101234564',
        address: 'District 1, HCMC',
        receivable: '2500000.50',
      }),
    ];

    const fullCsv = buildCustomersCsv({ rows, currency: 'USD', hasNextPage: false, labels });
    expect(fullCsv.startsWith(PARTIES_CSV_UTF8_BOM)).toBe(true);
    expect(fullCsv.endsWith('\r\n')).toBe(true);
    const fullLines = fullCsv.slice(1).split('\r\n').filter(Boolean);
    expect(fullLines).toHaveLength(2);
    expect(fullLines[0]).toContain('Tax ID');
    expect(fullLines[1]).toContain('"\'=HYPERLINK(""https://evil.example"")"');
    expect(fullLines[1]).toContain("'\u200B+0101234564");
    expect(fullLines[1]).toContain('"District 1, HCMC"');
    expect(fullLines[1]).toContain(',2500000.50,USD,');
    expect(fullCsv).not.toContain(labels.truncatedRowLabel);

    const partialCsv = buildCustomersCsv({ rows, currency: 'USD', hasNextPage: true, labels });
    const partialLines = partialCsv.slice(1).split('\r\n').filter(Boolean);
    expect(partialLines).toHaveLength(3);
    expect(partialLines[2]).toContain(labels.truncatedRowLabel);
    expect(partialLines[2]).toContain(labels.truncatedNotice);
  });

  it('builds RFC-4180 CRLF UTF-8 BOM CSV for Vendors with resolved account labels and truncation disclosure', () => {
    const labels = {
      headers: {
        name: enMessages.vendors.csv.headers.name,
        taxCode: enMessages.vendors.csv.headers.taxCode,
        address: enMessages.vendors.csv.headers.address,
        phone: enMessages.vendors.csv.headers.phone,
        email: enMessages.vendors.csv.headers.email,
        documents: enMessages.vendors.csv.headers.documents,
        defaultAccount: enMessages.vendors.csv.headers.defaultAccount,
        notes: enMessages.vendors.csv.headers.notes,
      },
      truncatedRowLabel: enMessages.vendors.csv.truncatedRowLabel,
      truncatedNotice: enMessages.vendors.csv.truncatedNotice,
    };

    const rows = [
      makeVendor({ name: ' +Vendor A', taxCode: null, defaultAccount: '6421' }),
    ];

    const csv = buildVendorsCsv({
      rows,
      hasNextPage: true,
      labels,
      resolveDefaultAccount: (code) => (code === '6421' ? '6421 - Operating expense' : ''),
    });
    expect(csv.startsWith(PARTIES_CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("' +Vendor A");
    expect(lines[1]).toContain('6421 - Operating expense');
    expect(lines[2]).toContain(labels.truncatedRowLabel);
    expect(lines[2]).toContain(labels.truncatedNotice);
  });

  it('sanitizes download filenames and defers URL.revokeObjectURL cleanup', () => {
    expect(customersCsvFilename('open_receivable', '2026-12-23', '../Đông Á/Org?')).toBe(
      'dong-a-org-customers-open-receivable-2026-12-23.csv',
    );
    expect(vendorsCsvFilename('missing_tax_code', '2026-12-23', 'CON')).toBe(
      'con-vendors-missing-tax-code-2026-12-23.csv',
    );
    expect(customersCsvFilename('all', 'bad-date')).toBe('customers-export.csv');

    vi.useFakeTimers();
    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    try {
      const clicked = vi.fn();
      const removed = vi.fn();
      const appended = vi.fn();
      const fakeAnchor = {
        href: '',
        download: '',
        rel: '',
        style: { display: '' },
        click: clicked,
        remove: removed,
      };
      const createObjectURL = vi.fn(() => 'blob:ludy-test-csv');
      const revokeObjectURL = vi.fn();

      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: vi.fn(() => fakeAnchor),
          body: { appendChild: appended },
        },
      });
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;

      const ok = downloadPartiesCsv('../evil\u202E/report.csv', `${PARTIES_CSV_UTF8_BOM}a,b\r\n`);
      expect(ok).toBe(true);
      expect(fakeAnchor.download).toBe('evilreport.csv');
      expect(fakeAnchor.rel).toBe('noopener noreferrer');
      expect(appended).toHaveBeenCalledTimes(1);
      expect(clicked).toHaveBeenCalledTimes(1);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).not.toHaveBeenCalled();

      // Reserved Windows device filenames stay neutralized even after segment cleanup.
      expect(downloadPartiesCsv('CON.csv', `${PARTIES_CSV_UTF8_BOM}a,b\r\n`)).toBe(true);
      expect(fakeAnchor.download).toBe('_con.csv');

      vi.advanceTimersByTime(10_000);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:ludy-test-csv');
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });
});

describe('CustomersPage & VendorsPage SSR: filters, Global parity, skeletons, table region, and mobile targets (#12205)', () => {
  beforeEach(() => {
    for (const k of Object.keys(queryState.data)) delete queryState.data[k];
    for (const k of Object.keys(queryState.errors)) delete queryState.errors[k];
    for (const k of Object.keys(queryState.pending)) delete queryState.pending[k];
    queryState.hasNextPage = false;
    queryState.infiniteError = null;
    queryState.infinitePending = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders CustomersPage with filter pills, polite summary, decimal.js loaded total, CSV export, .accounting-table-region, and >= 44px Load more on VN orgs', async () => {
    queryState.data['org.get'] = { id: 'org-1', slug: 'vn-demo', name: 'VN Demo', role: 'owner', localizationPack: 'vn' };
    queryState.data['parties.customers'] = [
      makeCustomer({ id: 'c1', name: 'Khách A', receivable: '1250000' }),
      makeCustomer({ id: 'c2', name: 'Khách B', receivable: '0' }),
    ];
    queryState.hasNextPage = true;

    const html = await renderInOrg(<CustomersPage />, '/vn-demo/customers', 'vi', 'VND');
    expect(html).toContain('TK 131');
    expect(html).toContain('Tìm theo tên hoặc MST');
    expect(html).toContain('data-testid="customers-filter-pills"');
    expect(html).toContain('data-testid="customers-filter-all"');
    expect(html).toContain('data-testid="customers-filter-open_receivable"');
    expect(html).toContain('data-testid="customers-export-csv"');
    expect(html).toMatch(/<p[^>]*role="status"[^>]*aria-live="polite"[^>]*data-testid="customers-filter-summary"/);
    expect(html).toContain('data-testid="customers-loaded-total"');
    expect(html).toContain(formatMoney('1250000', 'vi', 'VND'));
    expect(html).toContain('accounting-table-region accounting-stacked-cv');
    expect(html).toContain('data-testid="customers-load-more"');
    expect(html).toMatch(/class="[^"]*\bmin-h-11\b[^"]*"[^>]*data-testid="customers-load-more"|data-testid="customers-load-more"[^>]*class="[^"]*\bmin-h-11\b/);
    expect(html).toContain('max-md:min-h-11');
  });

  it('hides VN 131/MST copy on Global Customers orgs and guards against stale org.data slug mismatch', async () => {
    queryState.data['org.get'] = { id: 'org-g', slug: 'global-demo', name: 'Global Demo', role: 'owner', localizationPack: 'global' };
    queryState.data['parties.customers'] = [makeCustomer({ id: 'c1', name: 'Global Client', receivable: '500.25' })];

    const globalEn = await renderInOrg(<CustomersPage />, '/global-demo/customers', 'en', 'USD');
    expect(globalEn).toContain('Accounts Receivable');
    expect(globalEn).toContain('Tax ID');
    expect(globalEn).not.toContain('account 131');
    expect(globalEn).not.toContain('TK 131');

    const globalVi = await renderInOrg(<CustomersPage />, '/global-demo/customers', 'vi', 'USD');
    expect(globalVi).not.toContain('TK 131');
    expect(globalVi).not.toContain('MST');

    // Stale org.data from global-demo while navigated to vn-demo must stay VN (org-switch slug guard).
    const switchedToVn = await renderInOrg(<CustomersPage />, '/vn-demo/customers', 'vi', 'VND');
    expect(switchedToVn).toContain('TK 131');
    expect(switchedToVn).toContain('MST');
  });

  it('renders VendorsPage with hygiene filters, polite summary, CSV export, .accounting-table-region, Global-neutral labels, and org-switch slug guard', async () => {
    queryState.data['org.get'] = { id: 'org-g', slug: 'global-ap', name: 'Global AP', role: 'owner', localizationPack: 'global' };
    queryState.data['accounts.list'] = [{ code: '5100', name: 'Operating Expense', kind: 'expense', active: true }];
    queryState.data['parties.duplicateHints'] = [];
    queryState.data['parties.vendors'] = [
      makeVendor({ id: 'v1', name: 'Vendor One', taxCode: null, defaultAccount: null }),
      makeVendor({ id: 'v2', name: 'Vendor Two', taxCode: 'US-99-1234', defaultAccount: '5100' }),
    ];

    const globalEn = await renderInOrg(<VendorsPage />, '/global-ap/vendors', 'en', 'USD');
    expect(globalEn).toContain('Accounts Payable');
    expect(globalEn).toContain('Tax ID');
    expect(globalEn).toContain('Missing Tax ID');
    expect(globalEn).toContain('data-testid="vendors-filter-pills"');
    expect(globalEn).toContain('data-testid="vendors-filter-missing_tax_code"');
    expect(globalEn).toContain('data-testid="vendors-filter-missing_default_account"');
    expect(globalEn).toContain('data-testid="vendors-export-csv"');
    expect(globalEn).toMatch(/<p[^>]*role="status"[^>]*aria-live="polite"[^>]*data-testid="vendors-filter-summary"/);
    expect(globalEn).toContain('accounting-table-region accounting-stacked-cv');

    const globalVi = await renderInOrg(<VendorsPage />, '/global-ap/vendors', 'vi', 'USD');
    expect(globalVi).not.toContain('MST');
    expect(globalVi).not.toContain('331');

    // Org-switch slug guard: stale global org.data must not apply when slug is a VN org.
    const switchedToVn = await renderInOrg(<VendorsPage />, '/vn-ap/vendors', 'vi', 'VND');
    expect(switchedToVn).toContain('Tìm theo tên hoặc MST');
    expect(switchedToVn).toContain('Thiếu MST');
  });

  it('matches TableSkeleton columns to rendered 6-column tables and maintains bilingual key parity with zero coworker chat controls', async () => {
    queryState.data['org.get'] = { id: 'org-1', slug: 'vn-demo', name: 'VN Demo', role: 'owner', localizationPack: 'vn' };
    queryState.infinitePending = true;

    const customersPendingHtml = await renderInOrg(<CustomersPage />, '/vn-demo/customers', 'en', 'VND');
    const vendorsPendingHtml = await renderInOrg(<VendorsPage />, '/vn-demo/vendors', 'en', 'VND');
    expect(customersPendingHtml).toContain('aria-busy="true"');
    expect(vendorsPendingHtml).toContain('aria-busy="true"');

    const customersSrc = readFileSync(join(SRC, 'routes/customers.tsx'), 'utf8');
    const vendorsSrc = readFileSync(join(SRC, 'routes/vendors.tsx'), 'utf8');
    expect(customersSrc).toContain('<TableSkeleton columns={head.length} />');
    expect(vendorsSrc).toContain('<TableSkeleton columns={head.length} />');
    expect(customersSrc).not.toContain('<TableSkeleton columns={4}');
    expect(vendorsSrc).not.toContain('<TableSkeleton columns={4}');
    expect(customersSrc).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
    expect(vendorsSrc).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    const flattenKeys = (obj: object, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        typeof v === 'object' && v !== null ? flattenKeys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
      );
    expect(flattenKeys(viMessages.customers).sort()).toEqual(flattenKeys(enMessages.customers).sort());
    expect(flattenKeys(viMessages.vendors).sort()).toEqual(flattenKeys(enMessages.vendors).sort());

    // WCAG 2.5.3 label-content-name-mismatch: accessible name must include visible button text.
    expect(viMessages.customers.csv.exportAria).toContain(viMessages.customers.csv.exportButton);
    expect(enMessages.customers.csv.exportAria).toContain(enMessages.customers.csv.exportButton);
    expect(viMessages.vendors.csv.exportAria).toContain(viMessages.vendors.csv.exportButton);
    expect(enMessages.vendors.csv.exportAria).toContain(enMessages.vendors.csv.exportButton);
  });
});
