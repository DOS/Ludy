// SPDX-License-Identifier: AGPL-3.0-only
// Party balance confirmation statement: reconciliation summary, formula-safe CSV, and the dialog's reset and
// fail-closed behavior when the org, entity or party changes (#12789).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PartyBalanceConfirmation } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  buildPartyStatementCsv,
  escapeStatementCsvText,
  formatStatementCsvAmount,
  partyStatementCsvFilename,
  statementAccountCode,
  statementDaysOverdue,
  summarizePartyStatement,
  type PartyStatementCsvLabels,
} from '../src/lib/party-balance-confirmation-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  slug: 'acme',
  org: null as Record<string, unknown> | null,
  statementCalls: [] as Array<Record<string, unknown>>,
  statement: null as unknown,
  createLink: null as ((value: unknown) => void) | null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: testState.slug }),
  Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '00000000-0000-4000-8000-0000000000e1', entities: [] }),
}));

vi.mock('../src/components/date-input.tsx', () => ({
  DateInput: ({ id, value }: { id?: string; value: string }) => <input id={id} value={value} readOnly />,
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({ ConfirmDialog: () => null }));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return {
    orpc: {
      org: { get: { queryOptions: () => ({ queryKey: ['org.get'], queryFn: async () => testState.org }) } },
      parties: {
        balanceConfirmation: {
          mutationOptions: () => ({
            mutationFn: async (input: Record<string, unknown>) => {
              testState.statementCalls.push(input);
              return testState.statement;
            },
          }),
        },
      },
      financeBalanceConfirmations: {
        list: {
          key: () => ['history'],
          queryOptions: ({ input }: { input: unknown }) => ({ queryKey: ['history', input], queryFn: async () => [] }),
        },
      },
    },
    client: {
      financeBalanceConfirmations: {
        create: () =>
          new Promise((resolve) => {
            testState.createLink = resolve;
          }),
      },
    },
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => String(e),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { PartyBalanceConfirmationDialog } = await import('../src/components/party-balance-confirmation-dialog.tsx');

const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000e2';
const PARTY_A = '00000000-0000-4000-8000-0000000000a1';
const PARTY_B = '00000000-0000-4000-8000-0000000000b1';

const invoice = (over: Partial<PartyBalanceConfirmation['openInvoices'][number]> = {}) => ({
  id: '00000000-0000-4000-8000-0000000000f1',
  series: 'INV',
  number: '0042',
  date: '2026-11-01',
  dueDate: '2026-12-01',
  dueDateEstimated: false,
  currency: 'USD',
  total: '1000.5',
  settled: '0',
  remaining: '1000.5',
  ...over,
});

const statement = (over: Partial<PartyBalanceConfirmation> = {}): PartyBalanceConfirmation => ({
  legalEntityId: ENTITY_ID,
  accountCode: '131',
  fromDate: '2026-01-01',
  asOfDate: '2026-12-31',
  currency: 'USD',
  entity: { id: ENTITY_ID, name: 'Acme Global LLC', taxCode: 'US-99', address: null },
  party: { id: PARTY_A, name: 'Northwind, Inc', taxCode: null, address: null, role: 'customer' },
  summary: {
    openingBalance: '0.1',
    periodDebit: '1250.6',
    periodCredit: '0.2',
    closingBalance: '1250.5',
    unlinkedBalance: '50',
  },
  openInvoices: [invoice(), invoice({ number: '0043', dueDate: '2027-01-15', remaining: '200', total: '300', settled: '100' })],
  signatures: {
    entitySide: { title: 'A', partyName: 'A', roleLabel: 'A' },
    counterpartySide: { title: 'B', partyName: 'B', roleLabel: 'B' },
  },
  wording: {
    title: 'ACCOUNTS RECEIVABLE BALANCE CONFIRMATION',
    subtitle: 'Confirmation period: 2026-01-01 to 2026-12-31 (Account 1100)',
    confirmationStatement: 'Statement',
    practiceNote: 'Note',
  },
  ...over,
});

const labels: PartyStatementCsvLabels = {
  title: 'Title',
  entity: 'Entity',
  counterparty: 'Counterparty',
  taxCode: 'Tax ID',
  address: 'Address',
  account: 'Account',
  fromDate: 'From',
  asOfDate: 'As of',
  currency: 'Currency',
  item: 'Item',
  amount: 'Amount',
  side: 'Side',
  debit: 'Debit',
  credit: 'Credit',
  openingBalance: 'Opening',
  periodDebit: 'Period debit',
  periodCredit: 'Period credit',
  netMovement: 'Net',
  closingBalance: 'Closing',
  openInvoices: 'Open',
  overdue: 'Overdue',
  unlinked: 'Unlinked',
  aging: 'Aging',
  invoiceCount: 'Count',
  invoice: 'Invoice',
  invoiceDate: 'Date',
  dueDate: 'Due',
  dueDateEstimated: 'Estimated',
  total: 'Total',
  settled: 'Settled',
  remaining: 'Remaining',
  daysOverdue: 'Days overdue',
  yes: 'Yes',
  no: 'No',
  noOpenInvoices: 'None',
  buckets: { not_due: 'Not due', d1_30: '1-30', d31_60: '31-60', d61_90: '61-90', d90_plus: '90+' },
};

describe('party statement summary and CSV (#12789)', () => {
  it('sums exactly and ages open invoices as of the statement date', () => {
    const summary = summarizePartyStatement(statement())!;
    expect(summary).toMatchObject({
      netMovement: '1250.4',
      closingBalance: '1250.5',
      openInvoiceCount: 2,
      openInvoiceRemaining: '1200.5',
      overdueCount: 1,
      overdueRemaining: '1000.5',
      unlinkedBalance: '50',
    });
    expect(summary.aging).toEqual([
      { bucket: 'not_due', count: 1, remaining: '200' },
      { bucket: 'd1_30', count: 1, remaining: '1000.5' },
      { bucket: 'd31_60', count: 0, remaining: '0' },
      { bucket: 'd61_90', count: 0, remaining: '0' },
      { bucket: 'd90_plus', count: 0, remaining: '0' },
    ]);
  });

  it('counts overdue days across a leap day and never below zero', () => {
    expect(statementDaysOverdue('2028-02-28', '2028-03-01')).toBe(2);
    expect(statementDaysOverdue('2026-12-31', '2026-12-31')).toBe(0);
    expect(statementDaysOverdue('2027-01-01', '2026-12-31')).toBe(0);
    expect(statementDaysOverdue('2026-02-30', '2026-12-31')).toBeNull();
  });

  it('offers no summary and no file when an amount cannot be read', () => {
    const broken = statement({ openInvoices: [invoice({ remaining: '1e5' })] });
    expect(summarizePartyStatement(broken)).toBeNull();
    expect(buildPartyStatementCsv({ data: broken, accountCode: '1100', labels })).toBeNull();
  });

  it('writes a BOM, CRLF records of equal width, balances with a side, and itemized invoices', () => {
    const csv = buildPartyStatementCsv({ data: statement(), accountCode: '1100', labels })!;
    expect(csv.slice(1).startsWith('Title,')).toBe(true);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines).toContain('Counterparty,"Northwind, Inc",,,,,,,');
    expect(lines).toContain('Account,1100,,,,,,,');
    expect(lines).toContain('Opening,0.10,Debit,,,,,,');
    expect(lines).toContain('Net,1250.40,Debit,,,,,,');
    expect(lines).toContain('Closing,1250.50,Debit,,,,,,');
    expect(lines).toContain('Unlinked,50.00,,,,,,,');
    expect(lines).toContain('INV / 0042,2026-11-01,2026-12-01,No,1000.50,0.00,1000.50,30,USD');
    expect(lines).toContain('INV / 0043,2026-11-01,2027-01-15,No,300.00,100.00,200.00,0,USD');
    for (const line of lines) {
      expect(line.replace(/"[^"]*"/g, '').split(',')).toHaveLength(9);
    }
  });

  it('writes a payable as a credit balance in whole VND', () => {
    const csv = buildPartyStatementCsv({
      data: statement({
        accountCode: '331',
        currency: 'VND',
        openInvoices: [],
        summary: { openingBalance: '0', periodDebit: '0', periodCredit: '5000000', closingBalance: '-5000000', unlinkedBalance: '5000000' },
      }),
      accountCode: '331',
      labels,
    })!;
    expect(csv).toContain('\r\nOpening,0,,');
    expect(csv).toContain('\r\nClosing,5000000,Credit,');
    expect(csv).toContain('\r\nNone,');
  });

  it('states no unlinked figure for an advance, which the server does not match to invoices', () => {
    const summary = { openingBalance: '0', periodDebit: '0', periodCredit: '50', closingBalance: '-50', unlinkedBalance: '0' };
    const csv = buildPartyStatementCsv({ data: statement({ openInvoices: [], summary }), accountCode: '1100', labels })!;
    expect(csv).toContain('\r\nClosing,50.00,Credit,');
    expect(csv).not.toContain('Unlinked');
  });

  it('neutralizes formulas, also behind control, whitespace and invisible characters', () => {
    for (const raw of ['=1+1', '+1', '-1', '@x', '\tx', '\rx', '\nx', '  =1', '\u200B=1', '\u00A0@x']) {
      expect(escapeStatementCsvText(raw).replace(/^"/, '').startsWith("'"), JSON.stringify(raw)).toBe(true);
    }
    expect(escapeStatementCsvText('Công ty An Phát')).toBe('Công ty An Phát');
    expect(escapeStatementCsvText('a"b')).toBe('"a""b"');
  });

  it('pads to the currency minor units without rounding a booked digit away', () => {
    expect(formatStatementCsvAmount('10', 'USD')).toBe('10.00');
    expect(formatStatementCsvAmount('10.1234', 'USD')).toBe('10.1234');
    expect(formatStatementCsvAmount('10', 'VND')).toBe('10');
    expect(formatStatementCsvAmount('10', 'KWD')).toBe('10.000');
    expect(formatStatementCsvAmount('-0', 'VND')).toBe('0');
    expect(formatStatementCsvAmount('=1+1', 'USD')).toBe("'=1+1");
  });

  it('names the account the server computed on, and the pack default only without one', () => {
    const wording = { ...statement().wording, subtitle: 'Kỳ đối chiếu (Tài khoản 331)' };
    expect(statementAccountCode({ accountCode: '331', wording }, true)).toBe('331');
    const silent = { ...wording, subtitle: '' };
    expect(statementAccountCode({ accountCode: '331', wording: silent }, true)).toBe('2000');
    expect(statementAccountCode({ accountCode: '331', wording: silent }, false)).toBe('331');
  });

  it('builds a safe file name', () => {
    expect(
      partyStatementCsvFilename({ orgSlug: 'acme', partyName: 'Đại Phát / ../x', accountCode: '131', asOfDate: '2026-12-31' }),
    ).toBe('acme-balance-confirmation-dai-phat-x-131-2026-12-31.csv');
  });

  it('starts the accessible name of the export button with its visible text in both languages', () => {
    for (const messages of [en.balanceConfirmation, viMessages.balanceConfirmation]) {
      expect(messages.csvExportAria.startsWith(messages.csvExport)).toBe(true);
    }
  });
});

describe('PartyBalanceConfirmationDialog scope handling (#12789)', () => {
  const harness = createScopedDomHarness();
  let rerender: (partyId: string, entityId?: string) => Promise<void>;

  beforeEach(() => {
    testState.queryClient.clear();
    testState.slug = 'acme';
    testState.org = { slug: 'acme', localizationPack: 'global', baseCurrency: 'USD' };
    testState.statementCalls = [];
    testState.statement = statement();
    testState.createLink = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setActiveLocale('vi');
    await harness.teardownScopedDom();
  });

  async function settle(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }

  async function mount(): Promise<FakeDomNode> {
    const body = harness.installScopedDom();
    setActiveLocale('en');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    rerender = async (partyId, entityId = ENTITY_ID) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <PartyBalanceConfirmationDialog
                open
                onOpenChange={() => {}}
                partyId={partyId}
                partyName="Northwind, Inc"
                legalEntityId={entityId}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await settle();
    };
    await rerender(PARTY_A);
    return container;
  }

  const byTestId = (root: FakeDomNode, id: string) => root.querySelector(`[data-testid="${id}"]`);

  async function click(node: FakeDomNode): Promise<void> {
    await act(async () => {
      node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await settle();
  }

  it('shows the four tiles and reports an export that could not be saved', async () => {
    const container = await mount();
    const panel = byTestId(container, 'balance-confirmation-statement')!;
    expect(panel.querySelectorAll('[data-slot="stat-card"]')).toHaveLength(4);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('blocked');
    });
    await click(byTestId(container, 'balance-confirmation-export-csv')!);
    expect(byTestId(container, 'balance-confirmation-csv-status')!.textContent).toBe(en.balanceConfirmation.csvExportFailed);
  });

  it('makes no call while org.get still answers for another org', async () => {
    testState.org = { slug: 'other', localizationPack: 'global', baseCurrency: 'USD' };
    const container = await mount();
    expect(testState.statementCalls).toEqual([]);
    expect(byTestId(container, 'balance-confirmation-statement')).toBeNull();
    expect(byTestId(container, 'balance-confirmation-create-link')!.disabled).toBe(true);
  });

  it('drops the loaded letter when the org slug changes before org.get catches up', async () => {
    const container = await mount();
    expect(byTestId(container, 'balance-confirmation-statement')).not.toBeNull();
    testState.slug = 'second-org';
    await rerender(PARTY_A);
    expect(byTestId(container, 'balance-confirmation-statement')).toBeNull();
    expect(testState.statementCalls).toHaveLength(1);
  });

  it('reloads for a new legal entity and drops the export status of the earlier one', async () => {
    const container = await mount();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('blocked');
    });
    await click(byTestId(container, 'balance-confirmation-export-csv')!);
    expect(byTestId(container, 'balance-confirmation-csv-status')!.textContent).not.toBe('');
    await rerender(PARTY_A, ENTITY_B);
    expect(testState.statementCalls.map((call) => call.legalEntityId)).toEqual([ENTITY_ID, ENTITY_B]);
    expect(byTestId(container, 'balance-confirmation-csv-status')!.textContent).toBe('');
  });

  it('never shows a link created for the previous party', async () => {
    const container = await mount();
    await click(byTestId(container, 'balance-confirmation-create-link')!);
    expect(testState.createLink).not.toBeNull();
    await rerender(PARTY_B);
    await act(async () => {
      testState.createLink!({ id: 'r1', confirmToken: 't'.repeat(43), linkExpiresAt: null });
    });
    await settle();
    expect(testState.statementCalls.map((call) => call.partyId)).toEqual([PARTY_A, PARTY_B]);
    expect(byTestId(container, 'balance-confirmation-link-banner')).toBeNull();
  });
});
