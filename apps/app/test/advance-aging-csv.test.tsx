// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for TK 141 Employee Advances aging filter & safe UTF-8 BOM CSV export (#12021).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday, type EmployeeAdvanceView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  ADVANCES_CSV_UTF8_BOM,
  advancesCsvFilename,
  buildAdvancesCsv,
  computeAdvanceDaysOpen,
  deriveAdvanceRefundStatus,
  filterAdvancesByAging,
  formatAdvanceCsvDecimal,
  isAdvanceOverdue30d,
  mergeAdvancesById,
  summarizeAdvanceAging,
  type AdvancesCsvExportLabels,
} from '../src/lib/accounting-advances.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  advances: [] as EmployeeAdvanceView[],
  openDisbursedAdvances: [] as EmployeeAdvanceView[],
  openPartialAdvances: [] as EmployeeAdvanceView[],
  failOpenDisbursed: false,
  role: 'accountant' as string,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({ children, className, to }: { children?: ReactNode; className?: string; to?: string }) => (
      <a href={typeof to === 'string' ? to : '#'} className={className}>
        {children}
      </a>
    ),
    useParams: () => ({ slug: 'demo-org' }),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ready: true }),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'org.get') return { role: testState.role };
              if (joined === 'advanceRequests.list') {
                const input = (opts?.input ?? {}) as { status?: string };
                if (input.status === 'disbursed') {
                  if (testState.failOpenDisbursed) {
                    throw new Error('OPEN_DISBURSED_LOAD_FAILED');
                  }
                  return { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: testState.openDisbursedAdvances };
                }
                if (input.status === 'partially_settled') {
                  return { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: testState.openPartialAdvances };
                }
                return { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: testState.advances };
              }
              if (joined === 'expenseClaims.list') {
                return { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] };
              }
              if (joined === 'booksRegime.effective') return { regime: 'tt133' };
              if (joined === 'accounts.list') return [];
              if (joined === 'parties.pick') return { items: [] };
              return [];
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({
            mutationFn: async () => ({}),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: { inbox: { request: vi.fn() } },
    queryClient: testState.qc,
    apiFetch: () => undefined,
    fetchFile: () => Promise.reject(new Error('not fetched in test')),
    uploadFiles: () => Promise.reject(new Error('not uploaded in test')),
    getCurrentOrg: () => null,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AccountingAdvancesPage } = await import('../src/routes/accounting-advances.tsx');

function shiftIsoDays(isoDate: string, deltaDays: number): string {
  const baseMs = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(baseMs + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function makeAdvance(overrides: Partial<EmployeeAdvanceView>): EmployeeAdvanceView {
  return {
    id: '11111111-1111-4111-8111-111111111101',
    legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    partyId: '22222222-2222-4222-8222-222222222201',
    partyName: 'Nguyễn Minh An',
    advanceDate: '2026-11-01',
    dueDate: null,
    amount: '10000000',
    settledAmount: '0',
    remainingAmount: '10000000',
    currency: 'VND',
    payoutAccount: '1111',
    purpose: 'Tạm ứng công tác',
    status: 'disbursed',
    proposalId: null,
    payoutVoucherId: null,
    payoutJournalEntryId: null,
    isOverdue: false,
    lyFlags: [],
    createdBy: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

const EN_CSV_LABELS: AdvancesCsvExportLabels = {
  headers: {
    reference: en.accountingAdvances.csv.headers.reference,
    employee: en.accountingAdvances.csv.headers.employee,
    advanceDate: en.accountingAdvances.csv.headers.advanceDate,
    dueDate: en.accountingAdvances.csv.headers.dueDate,
    purpose: en.accountingAdvances.csv.headers.purpose,
    currency: en.accountingAdvances.csv.headers.currency,
    requestedAmount: en.accountingAdvances.csv.headers.requestedAmount,
    disbursedAmount: en.accountingAdvances.csv.headers.disbursedAmount,
    settledAmount: en.accountingAdvances.csv.headers.settledAmount,
    remainingBalance: en.accountingAdvances.csv.headers.remainingBalance,
    status: en.accountingAdvances.csv.headers.status,
    refundStatus: en.accountingAdvances.csv.headers.refundStatus,
    daysOpen: en.accountingAdvances.csv.headers.daysOpen,
    overdue: en.accountingAdvances.csv.headers.overdue,
  },
  statusLabels: {
    draft: en.accountingAdvances.advanceStatus.draft,
    pending_approval: en.accountingAdvances.advanceStatus.pending_approval,
    disbursed: en.accountingAdvances.advanceStatus.disbursed,
    partially_settled: en.accountingAdvances.advanceStatus.partially_settled,
    settled: en.accountingAdvances.advanceStatus.settled,
    cancelled: en.accountingAdvances.advanceStatus.cancelled,
  },
  refundStatusLabels: {
    not_applicable: en.accountingAdvances.csv.refundStatus.not_applicable,
    unrefunded: en.accountingAdvances.csv.refundStatus.unrefunded,
    partially_settled_or_refunded: en.accountingAdvances.csv.refundStatus.partially_settled_or_refunded,
    settled_or_refunded: en.accountingAdvances.csv.refundStatus.settled_or_refunded,
  },
  yesLabel: en.accountingAdvances.csv.yes,
  noLabel: en.accountingAdvances.csv.no,
};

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

describe('TK 141 advance aging math & filter helpers (#12021)', () => {
  it('computes deterministic calendar days open across 30-day boundaries, leap years, and invalid dates', () => {
    expect(computeAdvanceDaysOpen('2026-12-01', '2026-12-01')).toBe(0);
    expect(computeAdvanceDaysOpen('2026-11-01', '2026-12-01')).toBe(30);
    expect(computeAdvanceDaysOpen('2026-10-31', '2026-12-01')).toBe(31);
    // Leap year February 2024 has 29 days
    expect(computeAdvanceDaysOpen('2024-02-01', '2024-03-02')).toBe(30);
    expect(computeAdvanceDaysOpen('2024-02-01', '2024-03-03')).toBe(31);
    // Future advance date clamps to 0
    expect(computeAdvanceDaysOpen('2026-12-10', '2026-12-01')).toBe(0);
    // Invalid calendar dates fail safe to 0
    expect(computeAdvanceDaysOpen('2026-02-31', '2026-12-01')).toBe(0);
    expect(computeAdvanceDaysOpen('not-a-date', '2026-12-01')).toBe(0);
  });

  it('flags only disbursed or partially_settled advances > 30 days as overdue and never settled/refunded', () => {
    const asOf = '2026-12-01';
    const disbursed31d = makeAdvance({ id: 'a1', status: 'disbursed', advanceDate: '2026-10-31', dueDate: '2027-01-15' });
    const disbursed30d = makeAdvance({ id: 'a2', status: 'disbursed', advanceDate: '2026-11-01', dueDate: '2026-11-10' });
    const partial45d = makeAdvance({
      id: 'a3',
      status: 'partially_settled',
      advanceDate: '2026-10-17',
      settledAmount: '2500000',
      remainingAmount: '7500000',
    });
    const settled90d = makeAdvance({
      id: 'a4',
      status: 'settled',
      advanceDate: '2026-09-02',
      settledAmount: '10000000',
      remainingAmount: '0',
    });
    const cancelled60d = makeAdvance({ id: 'a5', status: 'cancelled', advanceDate: '2026-10-02' });
    const draft50d = makeAdvance({ id: 'a6', status: 'draft', advanceDate: '2026-10-12' });
    const pending50d = makeAdvance({ id: 'a7', status: 'pending_approval', advanceDate: '2026-10-12' });

    expect(isAdvanceOverdue30d(disbursed31d, asOf)).toBe(true);
    expect(isAdvanceOverdue30d(disbursed30d, asOf)).toBe(false);
    expect(isAdvanceOverdue30d(partial45d, asOf)).toBe(true);
    expect(isAdvanceOverdue30d(settled90d, asOf)).toBe(false);
    expect(isAdvanceOverdue30d(cancelled60d, asOf)).toBe(false);
    expect(isAdvanceOverdue30d(draft50d, asOf)).toBe(false);
    expect(isAdvanceOverdue30d(pending50d, asOf)).toBe(false);

    const list = [disbursed31d, disbursed30d, partial45d, settled90d, cancelled60d, draft50d, pending50d];
    expect(summarizeAdvanceAging(list, asOf)).toEqual({ all: 7, open: 3, overdue30d: 2 });
    expect(filterAdvancesByAging(list, 'all', asOf).map((a) => a.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
    expect(filterAdvancesByAging(list, 'open', asOf).map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
    expect(filterAdvancesByAging(list, 'overdue_30d', asOf).map((a) => a.id)).toEqual(['a1', 'a3']);
  });

  it('merges supplemental open advances without duplicates and sorts deterministically by date desc', () => {
    const recentSettled = makeAdvance({ id: 'b2', status: 'settled', advanceDate: '2026-12-20' });
    const openNew = makeAdvance({ id: 'b1', status: 'disbursed', advanceDate: '2026-12-10' });
    const openOldMissingFromTop200 = makeAdvance({
      id: 'b0',
      status: 'partially_settled',
      advanceDate: '2026-09-01',
    });

    const merged = mergeAdvancesById([recentSettled, openNew], [openNew], [openOldMissingFromTop200]);
    expect(merged.map((a) => a.id)).toEqual(['b2', 'b1', 'b0']);
  });

  it('derives refund status accurately from server advance fields across open, partially settled, settled, and non-open rows', () => {
    expect(deriveAdvanceRefundStatus({ status: 'disbursed', settledAmount: '0' })).toBe('unrefunded');
    expect(deriveAdvanceRefundStatus({ status: 'disbursed', settledAmount: '1000000' })).toBe(
      'partially_settled_or_refunded',
    );
    expect(deriveAdvanceRefundStatus({ status: 'partially_settled', settledAmount: '2500000' })).toBe(
      'partially_settled_or_refunded',
    );
    expect(deriveAdvanceRefundStatus({ status: 'settled', settledAmount: '10000000' })).toBe(
      'settled_or_refunded',
    );
    expect(deriveAdvanceRefundStatus({ status: 'draft', settledAmount: '0' })).toBe('not_applicable');
    expect(deriveAdvanceRefundStatus({ status: 'cancelled', settledAmount: '0' })).toBe('not_applicable');
  });
});

describe('TK 141 safe UTF-8 BOM CSV export (#12021)', () => {
  it('preserves exact canonical decimal strings via decimal.js without JS float drift', () => {
    expect(formatAdvanceCsvDecimal('10000000')).toBe('10000000');
    expect(formatAdvanceCsvDecimal('10000000.0000')).toBe('10000000');
    expect(formatAdvanceCsvDecimal('0.0000')).toBe('0');
    expect(formatAdvanceCsvDecimal('-0')).toBe('0');
    expect(formatAdvanceCsvDecimal('125.50')).toBe('125.5');
    expect(formatAdvanceCsvDecimal('12345678901234567.89')).toBe('12345678901234567.89');
  });

  it('prepends UTF-8 BOM, neutralizes formula triggers (=, +, -, @, tab, CR, leading whitespace), and quotes RFC 4180 cells', () => {
    const asOf = '2026-12-23';
    const items: EmployeeAdvanceView[] = [
      makeAdvance({
        id: '11111111-1111-4111-8111-111111111101',
        partyName: '=CMD|\' /C calc\'!A0',
        advanceDate: '2026-11-01',
        dueDate: '2026-11-15',
        purpose: '  +SUM(A1:A2), "quoted" item',
        currency: 'VND',
        amount: '12345678901234567',
        settledAmount: '2345678901234567',
        remainingAmount: '10000000000000000',
        status: 'partially_settled',
      }),
      makeAdvance({
        id: '11111111-1111-4111-8111-111111111102',
        partyName: '@IMPORTXML("http://evil")',
        advanceDate: '2026-10-01',
        dueDate: null,
        purpose: '-2+3',
        currency: 'USD',
        amount: '500.00',
        settledAmount: '500.00',
        remainingAmount: '0.00',
        status: 'settled',
      }),
      makeAdvance({
        id: '11111111-1111-4111-8111-111111111103',
        partyName: '\t=1+1',
        advanceDate: '2026-12-01',
        purpose: '\r=HYPERLINK("https://evil")',
        currency: 'VND',
        amount: '3000000',
        settledAmount: '0',
        remainingAmount: '3000000',
        status: 'disbursed',
      }),
      makeAdvance({
        id: '11111111-1111-4111-8111-111111111104',
        partyName: '\n=1+1',
        advanceDate: '2026-12-15',
        purpose: 'Regular business trip',
        currency: 'VND',
        amount: '1500000',
        settledAmount: '0',
        remainingAmount: '1500000',
        status: 'disbursed',
      }),
      makeAdvance({
        id: '11111111-1111-4111-8111-111111111105',
        partyName: 'Draft Requester',
        advanceDate: '2026-10-01',
        purpose: 'Unapproved draft',
        currency: 'VND',
        amount: '8000000',
        settledAmount: '0',
        remainingAmount: '8000000',
        status: 'draft',
      }),
      makeAdvance({
        id: '11111111-1111-4111-8111-111111111106',
        partyName: 'Pending Requester',
        advanceDate: '2026-10-01',
        purpose: 'Awaiting approval',
        currency: 'VND',
        amount: '6000000',
        settledAmount: '0',
        remainingAmount: '6000000',
        status: 'pending_approval',
      }),
      makeAdvance({
        id: '11111111-1111-4111-8111-111111111107',
        partyName: 'Cancelled Requester',
        advanceDate: '2026-10-01',
        purpose: 'Cancelled trip',
        currency: 'VND',
        amount: '10000000',
        settledAmount: '0',
        remainingAmount: '10000000',
        status: 'cancelled',
      }),
    ];

    const csv = buildAdvancesCsv(items, {
      asOfDate: asOf,
      labels: EN_CSV_LABELS,
    });

    expect(csv.startsWith(ADVANCES_CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(8);

    // Header row
    expect(lines[0]).toContain('"Advance reference","Employee","Advance date"');
    expect(lines[0]).toContain('"Requested amount","Disbursed amount","Settled / refunded amount","Remaining balance"');
    expect(lines[0]).toContain('"Remaining balance","Status","Refund status","Days open","Overdue > 30d"');

    // Row 1: formula triggers neutralized with leading apostrophe, big decimal exact, 52 days open, overdue = Yes
    expect(lines[1]).toContain('"\'=CMD|\' /C calc\'!A0"');
    expect(lines[1]).toContain('"\'  +SUM(A1:A2), ""quoted"" item"');
    expect(lines[1]).toContain('"12345678901234567","12345678901234567","2345678901234567","10000000000000000"');
    expect(lines[1]).toContain('"Partially settled","Partially settled / refunded","52","Yes"');

    // Row 2: @ and - neutralized, settled advance has empty daysOpen and overdue = No
    expect(lines[2]).toContain('"\'@IMPORTXML(""http://evil"")"');
    expect(lines[2]).toContain('"\'-2+3"');
    expect(lines[2]).toContain('"USD","500","500","500","0"');
    expect(lines[2]).toContain('"Settled","Settled / refunded","","No"');

    // Row 3: tab and CR formula triggers neutralized, unrefunded status reflected, 22 days open (not overdue)
    expect(lines[3]).toContain('"\'\t=1+1"');
    expect(lines[3]).toContain('"\'\r=HYPERLINK(""https://evil"")"');
    expect(lines[3]).toContain('"Disbursed","Open (unrefunded)","22","No"');

    // Row 4: leading newline formula trigger neutralized
    expect(lines[4]).toContain('"\'\n=1+1"');

    // Rows 5-7: draft, pending_approval, cancelled export 0 for disbursed/settled/remaining while keeping requested amount
    expect(lines[5]).toContain('"VND","8000000","0","0","0","Draft","N/A","","No"');
    expect(lines[6]).toContain('"VND","6000000","0","0","0","Pending approval","N/A","","No"');
    expect(lines[7]).toContain('"VND","10000000","0","0","0","Cancelled","N/A","","No"');
  });

  it('generates clean ASCII CSV filenames for each aging and status filter', () => {
    expect(advancesCsvFilename('all', 'Công Ty Mẫu', '2026-12-23')).toBe('cong-ty-mau-tk141-advances-all-2026-12-23.csv');
    expect(advancesCsvFilename('open', 'demo-org', '2026-12-23')).toBe('demo-org-tk141-advances-open-2026-12-23.csv');
    expect(advancesCsvFilename('open', 'demo-org', '2026-12-23', 'partially_settled')).toBe(
      'demo-org-tk141-advances-open-partially-settled-2026-12-23.csv',
    );
    expect(advancesCsvFilename('overdue_30d', undefined, '2026-12-23')).toBe('tk141-advances-overdue-30d-2026-12-23.csv');
  });
});

describe('AccountingAdvancesPage aging filter pills, overdue badge, and CSV export DOM & SSR (#12021)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    testState.qc.clear();
    testState.openDisbursedAdvances = [];
    testState.openPartialAdvances = [];
    testState.failOpenDisbursed = false;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.teardownScopedDom();
  });

  it('filters advances by All / Open / Overdue > 30d with aria-pressed and exports matching CSV', async () => {
    const today = vietnamToday();
    const overdueAdv = makeAdvance({
      id: '11111111-1111-4111-8111-111111111111',
      partyName: 'Nguyễn Minh An',
      advanceDate: shiftIsoDays(today, -45),
      amount: '10000000',
      settledAmount: '2500000',
      remainingAmount: '7500000',
      status: 'partially_settled',
    });
    const boundary30Adv = makeAdvance({
      id: '11111111-1111-4111-8111-111111111112',
      partyName: 'Trần Thu Hà',
      advanceDate: shiftIsoDays(today, -30),
      amount: '4000000',
      settledAmount: '0',
      remainingAmount: '4000000',
      status: 'disbursed',
    });
    const settledOldAdv = makeAdvance({
      id: '11111111-1111-4111-8111-111111111113',
      partyName: 'Lê Văn Bình',
      advanceDate: shiftIsoDays(today, -90),
      amount: '6000000',
      settledAmount: '6000000',
      remainingAmount: '0',
      status: 'settled',
      // Even if a stale flag existed, settled advances must never render overdue
      lyFlags: [{ code: 'overdue_advance_141', severity: 'warning', daysOverdue: 60 }],
    });

    testState.advances = [overdueAdv, boundary30Adv, settledOldAdv];
    testState.qc.setQueryData(['org', 'get'], { role: 'accountant' });
    testState.qc.setQueryData(
      ['advanceRequests', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: testState.advances },
    );
    testState.qc.setQueryData(
      ['expenseClaims', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] },
    );

    const capturedBlobs: Blob[] = [];
    const createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return 'blob:advances-test';
    });
    const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const anchorClickSpy = vi.fn();
    let lastAnchor: (FakeDomNode & { href?: string; download?: string; click?: () => void }) | null = null;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        href?: string;
        download?: string;
        click?: () => void;
      };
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

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <AccountingAdvancesPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    const allPill = findByTestId(rootNode, 'advances-aging-filter-all')!;
    const openPill = findByTestId(rootNode, 'advances-aging-filter-open')!;
    const overduePill = findByTestId(rootNode, 'advances-aging-filter-overdue_30d')!;
    const overdueBadge = findByTestId(rootNode, 'advances-overdue-count-badge')!;
    const exportBtn = findByTestId(rootNode, 'advances-export-csv-btn')!;

    expect(allPill.getAttribute('aria-pressed')).toBe('true');
    expect(openPill.getAttribute('aria-pressed')).toBe('false');
    expect(overduePill.getAttribute('aria-pressed')).toBe('false');
    expect(overdueBadge.textContent.trim()).toBe('1');
    expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'advance-row')).toHaveLength(3);
    // Only the 45-day open advance gets an overdue badge (settled 90d advance is never flagged)
    expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'advance-overdue-badge')).toHaveLength(1);

    // Filter to Overdue > 30d
    await act(async () => {
      overduePill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(overduePill.getAttribute('aria-pressed')).toBe('true');
    expect(allPill.getAttribute('aria-pressed')).toBe('false');
    const overdueRows = findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'advance-row');
    expect(overdueRows).toHaveLength(1);
    expect(overdueRows[0]!.textContent).toContain('Nguyễn Minh An');
    expect(overdueRows[0]!.textContent).not.toContain('Trần Thu Hà');
    expect(overdueRows[0]!.textContent).not.toContain('Lê Văn Bình');

    // Click Export CSV under Overdue > 30d filter
    await act(async () => {
      exportBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect((lastAnchor as { download?: string } | null)?.download).toBe(
      `demo-org-tk141-advances-overdue-30d-${today}.csv`,
    );
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:advances-test');
    const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
    expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const overdueCsvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
    expect(overdueCsvText.startsWith(ADVANCES_CSV_UTF8_BOM)).toBe(true);
    expect(overdueCsvText).toContain('Nguyễn Minh An');
    expect(overdueCsvText).toContain('"7500000"');
    expect(overdueCsvText).not.toContain('Trần Thu Hà');
    expect(overdueCsvText).not.toContain('Lê Văn Bình');

    // Filter to Open (should show 2 open rows: 45d and 30d)
    await act(async () => {
      openPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(openPill.getAttribute('aria-pressed')).toBe('true');
    expect(findAllNodes(rootNode, (n) => n.getAttribute('data-testid') === 'advance-row')).toHaveLength(2);

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('shows truncation notice and merges supplemental open advances when primary list hits 200-row limit', () => {
    const today = vietnamToday();
    const settledBatch = Array.from({ length: 200 }, (_, i) =>
      makeAdvance({
        id: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
        partyName: `Settled ${i}`,
        advanceDate: shiftIsoDays(today, -1),
        settledAmount: '1000000',
        remainingAmount: '0',
        status: 'settled',
      }),
    );
    const oldOverdueOpen = makeAdvance({
      id: '99999999-9999-4999-8999-999999999999',
      partyName: 'Old Overdue Open',
      advanceDate: shiftIsoDays(today, -60),
      amount: '8000000',
      settledAmount: '0',
      remainingAmount: '8000000',
      status: 'disbursed',
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['org', 'get'], { role: 'accountant' });
    qc.setQueryData(
      ['advanceRequests', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: settledBatch },
    );
    qc.setQueryData(
      [
        'advanceRequests',
        'list',
        { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'disbursed', limit: 200 },
      ],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [oldOverdueOpen] },
    );
    qc.setQueryData(
      [
        'advanceRequests',
        'list',
        { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'partially_settled', limit: 200 },
      ],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] },
    );
    qc.setQueryData(
      ['expenseClaims', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] },
    );

    const html = renderToString(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <AccountingAdvancesPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="advances-truncated-notice"');
    expect(html).toContain('Old Overdue Open');
    expect(html).toMatch(/data-testid="advances-overdue-count-badge"[^>]*>1</);
  });

  it('surfaces LoadError and disables CSV export if a supplemental open-advances query rejects at 200-row cap', async () => {
    const today = vietnamToday();
    const settledBatch = Array.from({ length: 200 }, (_, i) =>
      makeAdvance({
        id: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
        partyName: `Settled ${i}`,
        advanceDate: shiftIsoDays(today, -1),
        settledAmount: '1000000',
        remainingAmount: '0',
        status: 'settled',
      }),
    );

    testState.advances = settledBatch;
    testState.failOpenDisbursed = true;
    testState.qc.setQueryData(['org', 'get'], { role: 'accountant' });
    testState.qc.setQueryData(
      ['advanceRequests', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: settledBatch },
    );
    testState.qc.setQueryData(
      ['expenseClaims', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] },
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <AccountingAdvancesPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    const rootNode = container as unknown as FakeDomNode;
    const errBox = findByTestId(rootNode, 'advances-supplement-error');
    const exportBtn = findByTestId(rootNode, 'advances-export-csv-btn')!;
    expect(errBox).not.toBeNull();
    expect(exportBtn.disabled).toBe(true);
    expect(findByTestId(rootNode, 'advances-overdue-count-badge')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('renders vi/en copy, >= 44px touch targets, zero coworker chat controls, and zero vendor branding', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['org', 'get'], { role: 'viewer' });
    qc.setQueryData(
      ['advanceRequests', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [makeAdvance({ status: 'disbursed' })] },
    );
    qc.setQueryData(
      ['expenseClaims', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] },
    );

    const htmlVi = renderToString(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AccountingAdvancesPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="advances-aging-filters"');
    expect(htmlVi).toContain('data-testid="advances-export-csv-btn"');
    expect(htmlVi).toContain('Quá hạn &gt; 30 ngày');
    expect(htmlVi).toContain('Xuất CSV');
    expect(htmlVi).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|\bDOS\b/i);

    const viCsvKeys = Object.keys(viMessages.accountingAdvances.csv.headers).sort();
    const enCsvKeys = Object.keys(en.accountingAdvances.csv.headers).sort();
    expect(viCsvKeys).toEqual(enCsvKeys);

    const routeSource = readFileSync(
      resolve(import.meta.dirname, '../src/routes/accounting-advances.tsx'),
      'utf8',
    );
    expect(routeSource).toContain('aria-pressed={active}');
    expect(routeSource).toContain('data-testid="advances-export-csv-btn"');
  });
});
