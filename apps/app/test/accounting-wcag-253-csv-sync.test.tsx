// SPDX-License-Identifier: AGPL-3.0-only
// Accounting regressions of #12573:
// - Export CSV follows the live search query, never the rows of a deferred one that still lags (the #12463 pattern).
// - WCAG 2.5.3 Label in Name: an action's accessible name starts with its visible text, in EN and VI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY = '0190a000-0000-7000-8000-0000000000e1';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  // While true, useDeferredValue keeps the first value it saw: the moment between a keystroke and the deferred render.
  deferredLags: true,
  search: {} as Record<string, string>,
  data: {} as Record<string, unknown>,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useDeferredValue: <T,>(value: T): T => {
      const [first] = actual.useState(() => value);
      return testState.deferredLags ? first : value;
    },
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'vn-demo' }),
    useSearch: () => testState.search,
    useLocation: () => ({ pathname: '/vn-demo', hash: '', searchStr: '' }),
    useRouter: () => ({ history: { push: vi.fn() } }),
    Link: ({ children }: { children?: ReactNode }) => <a href="#">{children}</a>,
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: ENTITY, entities: [] }),
}));
vi.mock('../src/components/notes-panel.tsx', () => ({ RecordNotesPanel: () => null, notesInstalled: () => false }));
vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
vi.mock('../src/lib/ai-availability.ts', () => ({ useAiAvailability: () => ({ status: 'off' }) }));
vi.mock('../src/lib/media.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/media.ts')>()),
  useMediaQuery: () => false,
}));

// Journal children.
vi.mock('../src/components/misa-check-panel.tsx', () => ({ MisaCheckPanel: () => null }));
vi.mock('../src/components/export-template-drawer.tsx', () => ({ ExportTemplateDrawer: () => null }));
vi.mock('../src/components/invoice-corrections.tsx', () => ({ InvoiceCorrections: () => null }));
vi.mock('../src/routes/journal-voucher.tsx', () => ({ JournalVoucherFormPanel: () => null }));
vi.mock('../src/routes/year-closing.tsx', () => ({ YearClosingFormCard: () => null }));

// Bank children.
vi.mock('../src/components/bank-match-groups.tsx', () => ({ BankMatchGroups: () => null }));
vi.mock('../src/components/document-request-drawer.tsx', () => ({ DocumentRequestDrawer: () => null }));
vi.mock('../src/components/document-request-list-panel.tsx', () => ({ DocumentRequestListPanel: () => null }));
vi.mock('../src/components/bank-fee-settlement-dialog.tsx', () => ({
  BankFeeSettlementBanner: () => null,
  BankFeeSettlementDialog: () => null,
  formatInvoiceRef: () => '',
}));
vi.mock('../src/components/bank-internal-transfer-line.tsx', () => ({ BankInternalTransferLine: () => null }));
vi.mock('../src/components/bank-multi-match-panel.tsx', () => ({ BankMultiMatchPanel: () => null }));
vi.mock('../src/components/bank-payroll-line.tsx', () => ({ BankPayrollLine: () => null }));
vi.mock('../src/components/bank-sign-deposit-line.tsx', () => ({ BankSignDepositLine: () => null }));
vi.mock('../src/components/bank-supplier-line.tsx', () => ({ BankSupplierLine: () => null }));
vi.mock('../src/components/confirm-dialog.tsx', () => ({ ConfirmDialog: () => null }));
vi.mock('../src/components/finance/spot-check-dialog.tsx', () => ({
  BANK_SHORTCUT_ENTRIES: [],
  ShortcutLegendDialog: () => null,
}));

// Fixed assets children.
vi.mock('../src/components/finance/capitalization-guard-panel.tsx', () => ({
  CAPITALIZATION_GUARD_ANCHOR_ID: 'capitalization-guard',
  CapitalizationGuardPanel: () => null,
  isAuthorizedForReclassification: () => true,
}));
vi.mock('@ludy/ui/components/tabs', () => ({
  Tabs: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsTrigger: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  // A read the test does not seed stays pending, as on a slow network.
  const read = (key: string) => (key in testState.data ? Promise.resolve(testState.data[key]) : new Promise(() => undefined));
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const key = path.join('.');
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({ queryKey: [...path, opts?.input ?? null], queryFn: () => read(key) });
        }
        if (prop === 'infiniteOptions') {
          return (opts: { input: (page: unknown) => unknown; initialPageParam: unknown; getNextPageParam: (last: never) => unknown }) => ({
            queryKey: [...path, opts.input(opts.initialPageParam)],
            queryFn: () => read(key),
            initialPageParam: opts.initialPageParam,
            getNextPageParam: opts.getNextPageParam,
          });
        }
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: async () => ({}), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
    getCurrentOrg: () => 'vn-demo',
    isStepUpRequired: () => false,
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
const { DocumentsPage } = await import('../src/routes/documents.tsx');
const { BankPage } = await import('../src/routes/bank.tsx');
const { FixedAssetsPage } = await import('../src/routes/fixed-assets.tsx');

const ORG = { id: 'org-vn', slug: 'vn-demo', name: 'VN Demo', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND', permissions: [] };

const journalEntry = (id: string, description: string) => ({
  id,
  entryDate: '2026-12-01',
  description,
  sourceType: 'opening_balance',
  sourceId: id,
  lines: [
    { lineNo: 1, accountCode: '1121', accountName: 'Bank', debit: '100', credit: '0' },
    { lineNo: 2, accountCode: '411', accountName: 'Equity', debit: '0', credit: '100' },
  ],
  reverses: null,
  reversedBy: null,
  pendingReversalId: null,
});

const registerDocument = (id: string, partyName: string) => ({
  id,
  direction: 'purchase',
  partyId: '00000000-0000-4000-8000-000000000901',
  series: '1C26TAA',
  number: id.slice(-6),
  partyName,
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
});

const bankLine = (id: string, description: string) => ({
  id,
  date: '2026-12-05',
  description,
  amount: '1500000',
  balance: '11500000',
  reference: null,
  ambiguous: false,
  importId: '0190a000-0000-7000-8000-000000000099',
  state: { status: 'open' },
});

const fixedAsset = (id: string, name: string) => ({
  id,
  kind: 'fixed_asset',
  name,
  cost: '36000000',
  assetAccount: '2111',
  accumulatedAccount: '2141',
  expenseAccount: '6422',
  startMonth: '2026-01',
  months: 36,
  broughtForward: null,
  lastMonth: '2028-12',
  ended: null,
  source: null,
  posted: '6000000',
  postedMonths: 6,
  remaining: '30000000',
  lastPostedMonth: '2026-06',
  disposal: 'none',
});

const ID_A = '0190a000-0000-7000-8000-000000000101';
const ID_B = '0190a000-0000-7000-8000-000000000102';

const SCREENS: Array<{
  name: string;
  Page: () => ReactNode;
  searchId: string;
  exportId: string;
  // The live region that must keep the export's announcement once the deferred query catches up.
  statusId?: string;
  search?: Record<string, string>;
  data: Record<string, unknown>;
}> = [
  {
    name: 'General Journal',
    Page: JournalPage,
    searchId: 'journal-search-input',
    exportId: 'journal-export-csv',
    statusId: 'journal-live-status',
    data: {
      'journal.list': [journalEntry('je-1', 'Alpha row'), journalEntry('je-2', 'Bravo row')],
      'journal.count': { total: 2 },
    },
  },
  {
    name: 'Documents',
    Page: DocumentsPage,
    searchId: 'documents-search-input',
    exportId: 'documents-export-csv-btn',
    statusId: 'documents-live-status',
    data: {
      'documents.listPage': {
        items: [registerDocument(ID_A, 'Alpha row'), registerDocument(ID_B, 'Bravo row')],
        truncated: false,
        nextCursor: null,
      },
    },
  },
  {
    name: 'Bank',
    Page: BankPage,
    searchId: 'bank-statement-search-input',
    exportId: 'bank-statement-export-csv',
    statusId: 'bank-statement-live-status',
    search: { account: '1121', month: '2026-12' },
    data: {
      'accounts.list': [
        { code: '112', name: 'Bank', rootCode: '112', active: true },
        { code: '1121', name: 'Bank VND', rootCode: '112', parentCode: '112', active: true },
      ],
      'bank.lines': {
        bankAccount: '1121',
        from: '2026-12-01',
        to: '2026-12-31',
        lines: [bankLine(ID_A, 'Alpha row'), bankLine(ID_B, 'Bravo row')],
        moneyIn: '3000000',
        moneyOut: '0',
      },
      'bank.matchGroups': { clean: [], look: [], more: false },
      'bank.balanceCheck': { accounts: [] },
      'bank.payrollMatches': { matches: [] },
      'bank.supplierMatches': { matches: [] },
      'bank.signDepositMatches': { matches: [] },
      'bank.internalTransferMatches': { matches: [] },
      'bank.feeSettlementCandidates': { candidates: [] },
      'financeDocumentRequests.byBankLines': [],
      'financeBooksHealth.summary': { receivedPendingReview: 0, overdueCount: 0 },
    },
  },
  {
    name: 'Fixed Assets',
    Page: FixedAssetsPage,
    searchId: 'fixed-assets-search',
    exportId: 'fixed-assets-export-csv',
    data: {
      'fixedAssets.list': [fixedAsset(ID_A, 'Alpha row'), fixedAsset(ID_B, 'Bravo row')],
      'fixedAssets.unregistered': { lines: [], total: 0, covered: 0 },
      'fixedAssets.openingCheck': null,
    },
  },
];

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 15));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('Export CSV follows the live search query (#12573)', () => {
  const domHarness = createScopedDomHarness();
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    testState.qc.clear();
    testState.deferredLags = true;
  });

  afterEach(async () => {
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it.each(SCREENS)('$name: a click before the deferred render exports the rows of the typed query', async (screen) => {
    testState.search = screen.search ?? {};
    testState.data = { 'org.get': ORG, 'booksRegime.effective': null, ...screen.data };
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return 'blob:accounting-export';
    });
    URL.revokeObjectURL = vi.fn();
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { click?: () => void };
      if (tag.toLowerCase() === 'a') node.click = () => undefined;
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    const { Page } = screen;
    const render = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <OrgCurrencyProvider currency="VND">
                <Page />
              </OrgCurrencyProvider>
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });
    };
    await render();

    const rootNode = container as unknown as FakeDomNode;
    const byId = (id: string) => rootNode.querySelector(`[data-testid="${id}"]`);
    const type = async (value: string) => {
      await act(async () => {
        setInputValue(byId(screen.searchId)!, value);
        await flushDom();
      });
    };
    const clickExport = async () => {
      await act(async () => {
        byId(screen.exportId)!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await flushDom();
      });
    };

    await type('bravo');
    // The table still shows the rows of the old query: this is the lag the export must not follow.
    expect(rootNode.textContent).toContain('Alpha row');
    await clickExport();
    expect(blobs).toHaveLength(1);
    const csv = await blobs[0]!.text();
    expect(csv).toContain('Bravo row');
    expect(csv).not.toContain('Alpha row');

    if (screen.statusId) {
      const status = () => byId(screen.statusId!)?.textContent ?? '';
      expect(status()).toContain('Exported 1');
      // The deferred query catching up is not a new filter: the announcement stays.
      testState.deferredLags = false;
      await render();
      expect(rootNode.textContent).not.toContain('Alpha row');
      expect(status()).toContain('Exported 1');
      testState.deferredLags = true;
    }

    // A live query with no match writes no file, even while the old rows are still on screen.
    await type('no such row');
    await clickExport();
    expect(blobs).toHaveLength(1);
  });
});

describe('Accounting actions satisfy WCAG 2.5.3 Label in Name in EN and VI (#12573)', () => {
  // [visible text, accessible name] of every action of the sweep, as the screens pair them.
  const ACTIONS: ReadonlyArray<readonly [string, string]> = [
    ['bank.feeSettlement.action', 'bank.feeSettlement.actionFor'],
    ['accountingPartnerInbox.uploadFulfill', 'accountingPartnerInbox.uploadForRequest'],
    ['accountingPartnerInbox.uploadFile', 'accountingPartnerInbox.uploadForLine'],
    ['tingeeCollection.invoice.triggerLabel', 'tingeeCollection.invoice.triggerAria'],
    ['stock.nameForget', 'stock.nameForgetLabel'],
    ['bank.makeVoucher', 'bank.makeVoucherFor'],
    ['bank.linkVoucher', 'bank.linkVoucherFor'],
    ['bank.unlinkVoucher', 'bank.unlinkVoucherFor'],
    ['financeIntake.shortcuts.buttonLabel', 'financeIntake.shortcuts.buttonAria'],
    ['paymentReminders.approveShort', 'paymentReminders.approve'],
    ['fixedAssets.scheduleAdvisor.exportWorkpaper', 'fixedAssets.scheduleAdvisor.exportWorkpaperAria'],
    ['paymentReminders.compose', 'paymentReminders.composeFor'],
    ['paymentReminders.customTerms.edit', 'paymentReminders.customTerms.editOf'],
    ['paymentReminders.customTerms.clear', 'paymentReminders.customTerms.clearOf'],
    ['paymentReminders.paused.resume', 'paymentReminders.paused.resumeOf'],
    ['paymentReminders.cadence.prepareButton', 'paymentReminders.cadence.prepareAria'],
  ];
  const message = (messages: unknown, path: string): string => {
    const found = path.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], messages);
    if (typeof found !== 'string') throw new Error(`No message at ${path}`);
    return found;
  };
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort();

  it.each(ACTIONS)('%s starts the name in %s', (visible, name) => {
    for (const messages of [en, viMessages]) {
      expect(message(messages, name).startsWith(message(messages, visible))).toBe(true);
    }
  });

  it.each(ACTIONS.filter(([, name]) => name !== 'paymentReminders.cadence.prepareAria'))(
    '%s, %s: the name keeps the same placeholders in both languages',
    (_visible, name) => {
      expect(placeholders(message(viMessages, name))).toEqual(placeholders(message(en, name)));
    },
  );
});
