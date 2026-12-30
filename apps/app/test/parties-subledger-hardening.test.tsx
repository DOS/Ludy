// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 23-3 (#12831):
// - Fail-closed orgMatchesSlug gating on role flags (canManage/canEdit/isOwner) and queries
//   (parties.customers, parties.vendors, parties.duplicateHints, accounts.list)
// - [slug, entity.legalEntityId] key/state/dialog reset on both CustomersPage and VendorsPage
// - legalEntityId-scoped accounts.list in VendorsPage for Global multi-entity COA parity
// - Regime-aware canonical AR/AP control accounts (VN 131/331 vs Global 1100/2000) and
//   isGlobalPack + legalEntityId wiring into PartyBalanceConfirmationDialog
// - Synchronous live-query CSV sync guard against useDeferredValue / keepPreviousData lag
// - Deterministic decimal.js sorting for Customers and hygiene/volume sorting for Vendors
// - Guardrails: WCAG 2.5.3 EN/VI, >=44px mobile targets, 1:1 en/vi parity, zero em dashes,
//   zero coworker chat controls (#1210), zero DOS/An Nhan branding, 100% VN zero-regression.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Customer, Party } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import type { ChartAccount } from '../src/lib/accounts.ts';
import {
  CUSTOMER_SORT_OPTIONS,
  PARTIES_CSV_UTF8_BOM,
  VENDOR_SORT_OPTIONS,
  buildCustomersCsv,
  buildVendorsCsv,
  canExportPartiesCsv,
  canonicalPartyControlAccount,
  isPartyQuerySyncPending,
  normalizePartySearchQuery,
  partiesCurrencyMinorUnits,
  sortCustomers,
  sortVendors,
  toBalanceConfirmationAccountDirection,
} from '../src/lib/parties-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'vn-co',
  legalEntityId: '0190a000-0000-7000-8000-0000000000e1' as string | undefined,
  entityReady: true,
  search: {} as { q?: string },
  org: {
    id: 'org-1',
    slug: 'vn-co',
    name: 'VN Demo',
    role: 'owner',
    localizationPack: 'vn',
    baseCurrency: 'VND',
  } as Record<string, unknown> | null,
  customers: [] as Customer[],
  vendors: [] as Party[],
  accounts: [] as ChartAccount[],
  customersHasMore: false,
  vendorsHasMore: false,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
  confirmDialogProps: [] as Array<Record<string, unknown>>,
  supplierPayableMounts: 0,
  supplierPaymentsMounts: 0,
}));

vi.mock('@tanstack/react-router', () => ({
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
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: testState.entityReady,
    legalEntityId: testState.legalEntityId,
    entities: [],
    chosen: null,
  }),
}));

vi.mock('../src/components/party-balance-confirmation-dialog.tsx', () => ({
  PartyBalanceConfirmationDialog: (props: Record<string, unknown>) => {
    testState.confirmDialogProps.push(props);
    return (
      <div
        data-testid="mock-balance-confirm-dialog"
        data-account={String(props.defaultAccountCode ?? '')}
        data-global={String(Boolean(props.isGlobalPack))}
        data-entity={String(props.legalEntityId ?? '')}
        data-party={String(props.partyId ?? '')}
      />
    );
  },
}));

vi.mock('../src/components/supplier-payable-panel.tsx', () => ({
  SupplierPayablePanel: () => {
    testState.supplierPayableMounts += 1;
    return <div data-testid="mock-supplier-payable" />;
  },
}));

vi.mock('../src/components/supplier-payments-panel.tsx', () => ({
  SupplierPaymentsPanel: () => {
    testState.supplierPaymentsMounts += 1;
    return <div data-testid="mock-supplier-payments" />;
  },
}));

vi.mock('../src/components/supplier-bank-panel.tsx', () => ({
  SupplierBankPanel: () => <div data-testid="mock-supplier-bank" />,
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));

vi.mock('../src/components/finance/virtual-account-panel.tsx', () => ({
  PartnerVirtualAccountCard: () => null,
  isPaymentCollectionConfigured: () => false,
}));

vi.mock('../src/components/party-edit.tsx', () => ({
  DuplicateHints: () => null,
  EditParty: () => <div data-testid="mock-edit-party" />,
  MergeParty: () => <div data-testid="mock-merge-party" />,
  PartyDuplicates: () => null,
  refreshParties: () => Promise.resolve(),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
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
                if (joined === 'accounts.list') return testState.accounts;
                if (joined === 'parties.duplicateHints') return [];
                return null;
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (after: unknown) => unknown;
            initialPageParam: unknown;
            getNextPageParam: (last: unknown) => unknown;
            placeholderData?: unknown;
          }) => {
            const joined = path.join('.');
            const firstInput = opts.input(opts.initialPageParam);
            return {
              queryKey: [...path, firstInput],
              initialPageParam: opts.initialPageParam,
              getNextPageParam: opts.getNextPageParam,
              placeholderData: opts.placeholderData,
              queryFn: async ({ pageParam }: { pageParam: unknown }) => {
                const reqInput = opts.input(pageParam);
                testState.queryCalls.push({ path: joined, input: reqInput });
                if (joined === 'parties.customers') {
                  return { items: testState.customers, more: testState.customersHasMore };
                }
                if (joined === 'parties.vendors') {
                  return { items: testState.vendors, more: testState.vendorsHasMore };
                }
                return { items: [], more: false };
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

const { CustomersPage } = await import('../src/routes/customers.tsx');
const { VendorsPage } = await import('../src/routes/vendors.tsx');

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

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 15));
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

function queryAll(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (node: FakeDomNode) => {
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(root);
  return out;
}

describe('parties-csv pure sorting, canonical accounts, minor units, and live-query CSV sync (#12831)', () => {
  it('resolves canonical AR/AP control accounts (VN 131/331 vs Global 1100/2000) and confirmation directions', () => {
    expect(canonicalPartyControlAccount('customer', false)).toBe('131');
    expect(canonicalPartyControlAccount('vendor', false)).toBe('331');
    expect(canonicalPartyControlAccount('customer', true)).toBe('1100');
    expect(canonicalPartyControlAccount('vendor', true)).toBe('2000');

    expect(toBalanceConfirmationAccountDirection('131')).toBe('131');
    expect(toBalanceConfirmationAccountDirection('1100')).toBe('131');
    expect(toBalanceConfirmationAccountDirection('331')).toBe('331');
    expect(toBalanceConfirmationAccountDirection('2000')).toBe('331');

    expect(partiesCurrencyMinorUnits('VND')).toBe(0);
    expect(partiesCurrencyMinorUnits('JPY')).toBe(0);
    expect(partiesCurrencyMinorUnits('USD')).toBe(2);
    expect(partiesCurrencyMinorUnits('EUR')).toBe(2);
    expect(partiesCurrencyMinorUnits('GBP')).toBe(2);
    expect(partiesCurrencyMinorUnits('KWD')).toBe(3);
  });

  it('sorts Customers deterministically via exact decimal.js (beyond MAX_SAFE_INTEGER), latest invoice, and Name A-Z', () => {
    const big1 = makeCustomer({
      id: 'c-1',
      name: 'Delta Corp',
      receivable: '9007199254740993.01',
      lastInvoiceDate: '2026-12-10',
    });
    const big2 = makeCustomer({
      id: 'c-2',
      name: 'Alpha Corp',
      receivable: '9007199254740993.02',
      lastInvoiceDate: '2026-11-05',
    });
    const mid = makeCustomer({
      id: 'c-3',
      name: 'Đông Á Trading',
      receivable: '2500.50',
      lastInvoiceDate: '2026-12-24',
    });
    const advance = makeCustomer({
      id: 'c-4',
      name: 'Ánh Dương LLC',
      receivable: '-120.25',
      lastInvoiceDate: null,
    });
    const malformed = makeCustomer({
      id: 'c-5',
      name: 'Beta Co',
      receivable: '=1+1',
      lastInvoiceDate: '2026-12-01',
    });

    const input = [big1, advance, malformed, mid, big2];
    const snapshot = input.map((c) => c.id);

    expect(sortCustomers(input, 'receivable_desc').map((c) => c.id)).toEqual([
      'c-2',
      'c-1',
      'c-3',
      'c-4',
      'c-5',
    ]);
    expect(sortCustomers(input, 'last_invoice_desc').map((c) => c.id)).toEqual([
      'c-3',
      'c-1',
      'c-5',
      'c-2',
      'c-4',
    ]);
    expect(sortCustomers(input, 'name_asc').map((c) => c.id)).toEqual([
      'c-2',
      'c-4',
      'c-5',
      'c-1',
      'c-3',
    ]);
    // Pure: never mutates caller array.
    expect(input.map((c) => c.id)).toEqual(snapshot);
  });

  it('sorts Vendors deterministically by Most Documents, Missing Tax ID first, and Name A-Z', () => {
    const v1 = makeVendor({ id: 'v-1', name: 'Zeta Supply', taxCode: 'US-100', documentCount: 12 });
    const v2 = makeVendor({ id: 'v-2', name: 'Đức Phát Co', taxCode: null, documentCount: 3 });
    const v3 = makeVendor({ id: 'v-3', name: 'An Bình Co', taxCode: '   ', documentCount: 9 });
    const v4 = makeVendor({ id: 'v-4', name: 'Alpha Parts', taxCode: 'US-200', documentCount: 12 });

    const input = [v1, v2, v3, v4];
    expect(sortVendors(input, 'documents_desc').map((v) => v.id)).toEqual(['v-4', 'v-1', 'v-3', 'v-2']);
    expect(sortVendors(input, 'missing_tax_code_first').map((v) => v.id)).toEqual(['v-3', 'v-2', 'v-4', 'v-1']);
    expect(sortVendors(input, 'name_asc').map((v) => v.id)).toEqual(['v-4', 'v-3', 'v-2', 'v-1']);
  });

  it('blocks CSV export on org slug mismatch, pending state, placeholder rows, or useDeferredValue query lag', () => {
    expect(normalizePartySearchQuery('  Acme  ')).toBe('Acme');
    expect(normalizePartySearchQuery('a'.repeat(150)).length).toBe(100);

    expect(isPartyQuerySyncPending('Acme', 'Acme', false)).toBe(false);
    expect(isPartyQuerySyncPending('  Acme  ', 'Acme', false)).toBe(false);
    expect(isPartyQuerySyncPending('Acme Corp', 'Acme', false)).toBe(true);
    expect(isPartyQuerySyncPending('Acme', 'Acme', true)).toBe(true);

    expect(
      canExportPartiesCsv({
        orgMatchesSlug: true,
        isPending: false,
        isPlaceholderData: false,
        liveQuery: 'Acme',
        deferredQuery: 'Acme',
        rowCount: 2,
      }),
    ).toBe(true);
    expect(
      canExportPartiesCsv({
        orgMatchesSlug: false,
        isPending: false,
        isPlaceholderData: false,
        liveQuery: 'Acme',
        deferredQuery: 'Acme',
        rowCount: 2,
      }),
    ).toBe(false);
    expect(
      canExportPartiesCsv({
        orgMatchesSlug: true,
        isPending: false,
        isPlaceholderData: false,
        liveQuery: 'Beta',
        deferredQuery: 'Acme',
        rowCount: 2,
      }),
    ).toBe(false);
    expect(
      canExportPartiesCsv({
        orgMatchesSlug: true,
        isPending: false,
        isPlaceholderData: true,
        liveQuery: 'Beta',
        deferredQuery: 'Beta',
        rowCount: 2,
      }),
    ).toBe(false);
    expect(
      canExportPartiesCsv({
        orgMatchesSlug: true,
        isPending: false,
        isPlaceholderData: false,
        liveQuery: '',
        deferredQuery: '',
        rowCount: 0,
      }),
    ).toBe(false);
  });

  it('preserves sorted order and formula neutralization in RFC-4180 CRLF UTF-8 BOM CSV output', () => {
    const sorted = sortCustomers(
      [
        makeCustomer({ id: 'c-low', name: 'Small Client', receivable: '10.00' }),
        makeCustomer({ id: 'c-hi', name: '=SUM(1,2) Big Client', receivable: '9999.99' }),
      ],
      'receivable_desc',
    );
    const csv = buildCustomersCsv({
      rows: sorted,
      currency: 'USD',
      hasNextPage: false,
      labels: {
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
      },
    });
    expect(csv.startsWith(PARTIES_CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines[1]).toContain('"\'=SUM(1,2) Big Client"');
    expect(lines[1]).toContain(',9999.99,USD,');
    expect(lines[2]).toContain('Small Client');

    const sortedVendors = sortVendors(
      [
        makeVendor({ id: 'v-with', name: 'Complete Vendor', taxCode: 'US-11', documentCount: 1 }),
        makeVendor({ id: 'v-miss', name: '+Missing Tax Vendor', taxCode: null, documentCount: 5 }),
      ],
      'missing_tax_code_first',
    );
    const vCsv = buildVendorsCsv({
      rows: sortedVendors,
      hasNextPage: false,
      labels: {
        headers: {
          name: enMessages.vendors.csv.headers.name,
          taxCode: enMessages.vendors.csv.headers.taxId,
          address: enMessages.vendors.csv.headers.address,
          phone: enMessages.vendors.csv.headers.phone,
          email: enMessages.vendors.csv.headers.email,
          documents: enMessages.vendors.csv.headers.documents,
          defaultAccount: enMessages.vendors.csv.headers.defaultAccountGlobal,
          notes: enMessages.vendors.csv.headers.notes,
        },
        truncatedRowLabel: enMessages.vendors.csv.truncatedRowLabel,
        truncatedNotice: enMessages.vendors.csv.truncatedNotice,
      },
    });
    const vLines = vCsv.slice(1).split('\r\n').filter(Boolean);
    expect(vLines[1]).toContain("'+Missing Tax Vendor");
    expect(vLines[2]).toContain('Complete Vendor');
  });
});

describe('CustomersPage & VendorsPage mounted DOM hardening (#12831)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;
  let prevLocale: 'vi' | 'en';

  beforeEach(() => {
    prevLocale = activeLocale();
    domHarness = createScopedDomHarness();
    testState.qc.clear();
    testState.slug = 'vn-co';
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e1';
    testState.entityReady = true;
    testState.search = {};
    testState.org = {
      id: 'org-vn',
      slug: 'vn-co',
      name: 'VN Demo',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    };
    testState.customers = [
      makeCustomer({ id: 'c-a', name: 'Alpha Co', receivable: '500000', lastInvoiceDate: '2026-11-10' }),
      makeCustomer({ id: 'c-b', name: 'Beta Co', receivable: '3200000', lastInvoiceDate: '2026-12-20' }),
      makeCustomer({ id: 'c-c', name: 'Gamma Co', receivable: '0', lastInvoiceDate: '2026-12-25' }),
    ];
    testState.vendors = [
      makeVendor({ id: 'v-a', name: 'Alpha Supply', taxCode: '0301111111', documentCount: 2, defaultAccount: '6421' }),
      makeVendor({ id: 'v-b', name: 'Beta Supply', taxCode: null, documentCount: 15, defaultAccount: null }),
    ];
    testState.accounts = [
      { code: '6421', name: 'Chi phí quản lý', parentCode: '642', rootCode: '642', active: true, custom: false },
    ];
    testState.customersHasMore = false;
    testState.vendorsHasMore = false;
    testState.queryCalls = [];
    testState.confirmDialogProps = [];
    testState.supplierPayableMounts = 0;
    testState.supplierPaymentsMounts = 0;
  });

  afterEach(async () => {
    setActiveLocale(prevLocale);
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
  });

  function wrapPage(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'VND'): ReactNode {
    setActiveLocale(locale);
    return (
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>
    );
  }

  it('fails closed on org slug mismatch across CustomersPage and VendorsPage (blocks queries, roles, panels, and CSV export)', async () => {
    domHarness.installScopedDom();
    testState.slug = 'org-b';
    testState.org = {
      id: 'org-a',
      slug: 'org-a',
      name: 'Org A Global',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapPage(<CustomersPage />, 'en', 'VND'));
      await flushDom();
    });

    const rootNode = container as unknown as FakeDomNode;
    expect(testState.queryCalls.some((c) => c.path === 'parties.customers')).toBe(false);
    expect(rootNode.querySelector('[data-testid="customers-skeleton"]')).not.toBeNull();
    expect(rootNode.textContent).not.toContain('Alpha Co');
    expect(rootNode.querySelector('[data-testid="customers-export-csv"]')?.getAttribute('disabled')).not.toBeNull();

    testState.queryCalls = [];
    await act(async () => {
      root.render(wrapPage(<VendorsPage />, 'en', 'VND'));
      await flushDom();
    });

    expect(testState.queryCalls.some((c) => c.path === 'parties.vendors')).toBe(false);
    expect(testState.queryCalls.some((c) => c.path === 'accounts.list')).toBe(false);
    expect(testState.queryCalls.some((c) => c.path === 'parties.duplicateHints')).toBe(false);
    expect(testState.supplierPayableMounts).toBe(0);
    expect(testState.supplierPaymentsMounts).toBe(0);
    expect(rootNode.querySelector('[data-testid="vendors-skeleton"]')).not.toBeNull();
    expect(rootNode.textContent).not.toContain('Alpha Supply');
    expect(rootNode.querySelector('[data-testid="vendors-export-csv"]')?.getAttribute('disabled')).not.toBeNull();
  });

  it('CustomersPage: sorts by exposure, exports sorted CSV, blocks live-query lag, wires Global isGlobalPack, and resets on [slug, legalEntityId]', async () => {
    domHarness.installScopedDom();
    testState.slug = 'acme-global';
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000g1';
    testState.org = {
      id: 'org-g',
      slug: 'acme-global',
      name: 'Acme Global',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.customers = [
      makeCustomer({ id: 'c-1', name: 'Alpha Inc', receivable: '125.50', lastInvoiceDate: '2026-11-01' }),
      makeCustomer({ id: 'c-2', name: 'Zephyr LLC', receivable: '9800.75', lastInvoiceDate: '2026-12-10' }),
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const exportedBlobs: Blob[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { click?: () => void };
      if (tag.toLowerCase() === 'a') node.click = () => undefined;
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      exportedBlobs.push(blob as Blob);
      return 'blob:customers-csv';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(wrapPage(<CustomersPage />, 'en', 'USD'));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      const sortSelect = rootNode.querySelector('[data-testid="customers-sort-select"]')!;
      expect(sortSelect).not.toBeNull();
      expect(sortSelect.value).toBe('name_asc');

      // Switch sort to Highest receivable exposure -> Zephyr LLC (9800.75) moves ahead of Alpha Inc (125.50).
      await act(async () => {
        setControlValue(sortSelect, 'receivable_desc');
        await flushDom();
      });
      expect(rootNode.textContent.indexOf('Zephyr LLC')).toBeLessThan(rootNode.textContent.indexOf('Alpha Inc'));

      // Export CSV emits rows in exact sorted order with USD currency and Global Tax ID header.
      const exportBtn = rootNode.querySelector('[data-testid="customers-export-csv"]')!;
      expect(exportBtn.getAttribute('aria-label')?.startsWith(exportBtn.textContent.trim())).toBe(true);
      await act(async () => {
        clickNode(exportBtn);
        await flushDom();
      });
      expect(exportedBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await exportedBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(PARTIES_CSV_UTF8_BOM)).toBe(true);
      const lines = csvText.slice(1).split('\r\n').filter(Boolean);
      expect(lines[0]).toContain('Tax ID');
      expect(lines[1]).toContain('Zephyr LLC');
      expect(lines[1]).toContain(',9800.75,USD,');
      expect(lines[2]).toContain('Alpha Inc');

      // Synchronous live-query CSV guard: mutating the DOM input value ahead of deferred sync blocks export.
      const searchInput = queryAll(rootNode, (n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'search')[0]!;
      fakeValueSetter.call(searchInput, 'Unsynced Query');
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="customers-export-csv"]')!);
        await flushDom();
      });
      expect(exportedBlobs).toHaveLength(1);
      fakeValueSetter.call(searchInput, '');

      // Open balance confirmation dialog on Global org -> receives isGlobalPack=true, legalEntityId, and AR direction '131'.
      const confirmBtn = queryAll(
        rootNode,
        (n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') ?? '').includes('Zephyr LLC') && n.textContent.includes(enMessages.balanceConfirmation.action),
      )[0]!;
      await act(async () => {
        clickNode(confirmBtn);
        await flushDom();
      });
      const dialogStub = rootNode.querySelector('[data-testid="mock-balance-confirm-dialog"]');
      expect(dialogStub).not.toBeNull();
      expect(dialogStub?.getAttribute('data-global')).toBe('true');
      expect(dialogStub?.getAttribute('data-account')).toBe('131');
      expect(dialogStub?.getAttribute('data-entity')).toBe('0190a000-0000-7000-8000-0000000000g1');

      // Apply open receivable filter, then switch legalEntityId -> filter, sort, and dialog all reset cleanly.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="customers-filter-open_receivable"]')!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="customers-filter-open_receivable"]')?.getAttribute('aria-pressed')).toBe('true');

      testState.legalEntityId = '0190a000-0000-7000-8000-0000000000g2';
      await act(async () => {
        root.render(wrapPage(<CustomersPage />, 'en', 'USD'));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="mock-balance-confirm-dialog"]')).toBeNull();
      expect(rootNode.querySelector('[data-testid="customers-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelector('[data-testid="customers-sort-select"]')?.value).toBe('name_asc');
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('VendorsPage: scopes accounts.list by legalEntityId, passes isGlobalPack + legalEntityId to Balance Confirmation, sorts, and resets on [slug, legalEntityId]', async () => {
    domHarness.installScopedDom();
    testState.slug = 'global-ap';
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000g9';
    testState.org = {
      id: 'org-gap',
      slug: 'global-ap',
      name: 'Global AP Co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.accounts = [
      { code: '5100', name: 'Operating Expense', parentCode: '5000', rootCode: '5000', active: true, custom: false },
    ];
    testState.vendors = [
      makeVendor({ id: 'v-1', name: 'Alpha Vendor', taxCode: 'US-11-2222', documentCount: 2, defaultAccount: '5100' }),
      makeVendor({ id: 'v-2', name: 'Zeta Vendor', taxCode: null, documentCount: 19, defaultAccount: null }),
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapPage(<VendorsPage />, 'en', 'USD'));
      await flushDom();
    });

    const rootNode = container as unknown as FakeDomNode;
    // accounts.list received legalEntityId for Global multi-entity COA parity.
    const accountCalls = testState.queryCalls.filter((c) => c.path === 'accounts.list');
    expect(accountCalls.length).toBeGreaterThanOrEqual(1);
    expect(accountCalls[0]?.input).toEqual({ legalEntityId: '0190a000-0000-7000-8000-0000000000g9' });

    // Global sort option uses Tax ID wording (no VN MST/331).
    const sortSelect = rootNode.querySelector('[data-testid="vendors-sort-select"]')!;
    expect(sortSelect.textContent).toContain('Missing Tax ID first');

    await act(async () => {
      setControlValue(sortSelect, 'documents_desc');
      await flushDom();
    });
    expect(rootNode.textContent.indexOf('Zeta Vendor')).toBeLessThan(rootNode.textContent.indexOf('Alpha Vendor'));

    // Open balance confirmation dialog -> receives isGlobalPack=true, legalEntityId, and AP direction '331'.
    const confirmBtn = queryAll(
      rootNode,
      (n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') ?? '').includes('Zeta Vendor') && n.textContent.includes(enMessages.balanceConfirmation.action),
    )[0]!;
    await act(async () => {
      clickNode(confirmBtn);
      await flushDom();
    });
    const dialogStub = rootNode.querySelector('[data-testid="mock-balance-confirm-dialog"]');
    expect(dialogStub).not.toBeNull();
    expect(dialogStub?.getAttribute('data-global')).toBe('true');
    expect(dialogStub?.getAttribute('data-account')).toBe('331');
    expect(dialogStub?.getAttribute('data-entity')).toBe('0190a000-0000-7000-8000-0000000000g9');

    // Switch org slug to VN org -> filter, sort, and dialog reset cleanly, and VN confirmation passes isGlobalPack=false.
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="vendors-filter-missing_tax_code"]')!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="vendors-filter-missing_tax_code"]')?.getAttribute('aria-pressed')).toBe('true');

    testState.slug = 'vn-ap';
    testState.org = {
      id: 'org-vn-ap',
      slug: 'vn-ap',
      name: 'VN AP Co',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    };
    testState.qc.clear();
    await act(async () => {
      root.render(wrapPage(<VendorsPage />, 'vi', 'VND'));
      await flushDom();
    });

    expect(rootNode.querySelector('[data-testid="mock-balance-confirm-dialog"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="vendors-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(rootNode.querySelector('[data-testid="vendors-sort-select"]')?.value).toBe('name_asc');
    expect(rootNode.querySelector('[data-testid="vendors-sort-select"]')?.textContent).toContain('Thiếu MST trước');

    // Opening balance confirmation on the VN org passes isGlobalPack=false and AP direction '331'.
    const vnConfirmBtn = queryAll(
      rootNode,
      (n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') ?? '').includes('Alpha Vendor') && n.textContent.includes(viMessages.balanceConfirmation.action),
    )[0]!;
    await act(async () => {
      clickNode(vnConfirmBtn);
      await flushDom();
    });
    const vnDialogStub = rootNode.querySelector('[data-testid="mock-balance-confirm-dialog"]');
    expect(vnDialogStub).not.toBeNull();
    expect(vnDialogStub?.getAttribute('data-global')).toBe('false');
    expect(vnDialogStub?.getAttribute('data-account')).toBe('331');
  });

  it('enforces EN/VI sort parity, WCAG 2.5.3 verbatim prefixes, zero em dashes, zero coworker chat controls, and zero DOS/An Nhan branding', () => {
    expect(CUSTOMER_SORT_OPTIONS).toEqual(['name_asc', 'receivable_desc', 'last_invoice_desc']);
    expect(VENDOR_SORT_OPTIONS).toEqual(['name_asc', 'documents_desc', 'missing_tax_code_first']);

    expect(Object.keys(viMessages.customers.sort).sort()).toEqual(Object.keys(enMessages.customers.sort).sort());
    expect(Object.keys(viMessages.vendors.sort).sort()).toEqual(Object.keys(enMessages.vendors.sort).sort());

    // WCAG 2.5.3 verbatim visible-text prefix in EN & VI.
    expect(enMessages.customers.csv.exportAria.startsWith(enMessages.customers.csv.exportButton)).toBe(true);
    expect(viMessages.customers.csv.exportAria.startsWith(viMessages.customers.csv.exportButton)).toBe(true);
    expect(enMessages.vendors.csv.exportAria.startsWith(enMessages.vendors.csv.exportButton)).toBe(true);
    expect(viMessages.vendors.csv.exportAria.startsWith(viMessages.vendors.csv.exportButton)).toBe(true);

    for (const bucket of [
      enMessages.customers.sort,
      viMessages.customers.sort,
      enMessages.vendors.sort,
      viMessages.vendors.sort,
    ]) {
      for (const value of Object.values(bucket)) {
        expect(value).not.toContain('\u2014');
        expect(value).not.toMatch(/An\s*Nhân|DOS\b/i);
      }
    }

    // Global VI sort option must not mention VN MST.
    expect(viMessages.vendors.sort.missingTaxIdFirst).not.toContain('MST');

    const rootDir = resolve(import.meta.dirname, '..', 'src');
    for (const rel of ['routes/customers.tsx', 'routes/vendors.tsx', 'lib/parties-csv.ts']) {
      const src = readFileSync(resolve(rootDir, rel), 'utf8');
      expect(src, `${rel} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${rel} must not add coworker chat controls`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src, `${rel} must not mention DOS or An Nhan`).not.toMatch(/An\s*Nhân|\bDOS\b/);
    }
  });
});
