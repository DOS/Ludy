// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 29-1: TK 141 receipt upload, purchase-document linking,
// ExpenseClaimDetailSheet, formula-safe Claims CSV export, and VI/EN parity (#13186).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  EmployeeAdvanceView,
  ExpenseClaimDetailView,
  ExpenseClaimView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  ADVANCES_CSV_UTF8_BOM,
  buildExpenseClaimsCsv,
  claimsCsvFilename,
  evaluateDraftClaimLines,
  filterEligibleClaimPurchaseDocs,
  formatClaimAmountForInput,
  isAcceptedReceiptFile,
  safeReceiptFileHref,
  type ClaimPurchaseDocumentOption,
  type DraftExpenseClaimLine,
  type ExpenseClaimsCsvExportLabels,
} from '../src/lib/accounting-advances.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({
      children,
      className,
      to,
      ...rest
    }: {
      children?: ReactNode;
      className?: string;
      to?: string;
      [key: string]: unknown;
    }) => (
      <a
        href={typeof to === 'string' ? to : '#'}
        className={className}
        data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      >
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
  SheetContent: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
    <div data-testid={typeof props['data-testid'] === 'string' ? props['data-testid'] : undefined}>{children}</div>
  ),
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <h2 className={className}>{children}</h2>
  ),
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({
            mutationFn: () => Promise.reject(new Error('not mutated in SSR test')),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: qc,
    apiFetch: () => Promise.reject(new Error('not fetched in SSR test')),
    fetchFile: () => Promise.reject(new Error('not fetched in SSR test')),
    uploadFiles: () => Promise.reject(new Error('not uploaded in SSR test')),
    getCurrentOrg: () => 'demo-org',
    errorMessage: String,
  };
});

const { ExpenseClaimDetailSheet, NewExpenseClaimSheet } = await import(
  '../src/routes/accounting-advances.tsx'
);

const LE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADV_ID = '11111111-1111-4111-8111-111111111111';
const CLAIM_ID = '33333333-3333-4333-8333-333333333331';
const FILE_ID = '66666666-6666-4666-8666-666666666661';
const DOC_ID = '77777777-7777-4777-8777-777777777771';
const DOC_ID_2 = '77777777-7777-4777-8777-777777777772';
const PROPOSAL_ID = '44444444-4444-4444-8444-444444444441';
const JE_ID = '88888888-8888-4888-8888-888888888881';
const VOUCHER_ID = '99999999-9999-4999-8999-999999999991';

function makePurchaseDoc(overrides: Partial<ClaimPurchaseDocumentOption>): ClaimPurchaseDocumentOption {
  return {
    id: DOC_ID,
    direction: 'purchase',
    partyId: '22222222-2222-4222-8222-222222222222',
    partyName: 'Công ty TNHH Sao Mai',
    series: '1C26TAA',
    number: '0000123',
    issueDate: '2026-12-10',
    dueDate: '2027-01-10',
    subtotal: '5000000',
    vatAmount: '500000',
    total: '5500000',
    journalEntryId: JE_ID,
    sourceFileId: FILE_ID,
    voided: null,
    replacesDocumentId: null,
    foreign: null,
    corrects: null,
    correctedBy: [],
    ...overrides,
  };
}

const SAMPLE_ADVANCE: EmployeeAdvanceView = {
  id: ADV_ID,
  legalEntityId: LE_ID,
  partyId: '22222222-2222-4222-8222-222222222222',
  partyName: 'Nguyễn Minh An',
  advanceDate: '2026-12-01',
  dueDate: '2026-12-20',
  amount: '10000000',
  settledAmount: '2500000',
  remainingAmount: '7500000',
  currency: 'VND',
  payoutAccount: '1111',
  purpose: 'Tạm ứng công tác Hà Nội',
  status: 'partially_settled',
  proposalId: null,
  payoutVoucherId: null,
  payoutJournalEntryId: null,
  isOverdue: false,
  lyFlags: [],
  createdBy: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const SAMPLE_CLAIM_DETAIL: ExpenseClaimDetailView = {
  id: CLAIM_ID,
  legalEntityId: LE_ID,
  partyId: '22222222-2222-4222-8222-222222222222',
  partyName: 'Nguyễn Minh An',
  kind: 'advance_settlement',
  advanceId: ADV_ID,
  claimDate: '2026-12-15',
  title: 'Quyết toán công tác Hà Nội',
  totalNet: '5000000',
  totalVat: '500000',
  totalAmount: '5500000',
  deltaAmount: '-2000000',
  deltaMode: 'refund_now',
  payoutAccount: '1111',
  hasVatNonCashRisk: true,
  hasMissingInvoice: true,
  lyFlags: [
    { code: 'non_cash_vat_risk_5m', severity: 'warning', lineNos: [1], threshold: '5000000' },
    { code: 'missing_vat_invoice', severity: 'warning', lineNos: [1] },
  ],
  status: 'approved',
  proposalId: PROPOSAL_ID,
  settlementJournalEntryId: JE_ID,
  deltaVoucherId: VOUCHER_ID,
  createdBy: null,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z',
  lines: [
    {
      id: '55555555-5555-4555-8555-555555555551',
      claimId: CLAIM_ID,
      lineNo: 1,
      expenseDate: '2026-12-14',
      description: 'Khách sạn công tác Hà Nội',
      expenseAccount: '6422',
      amountNet: '5000000',
      vatAmount: '500000',
      vatDeductible: true,
      total: '5500000',
      paymentMethod: 'cash',
      vendorName: 'Khách sạn Hoàn Kiếm',
      vendorTaxCode: '0109998888',
      invoiceSeries: '1C26TAA',
      invoiceNumber: null,
      invoiceDate: '2026-12-14',
      purchaseDocumentId: DOC_ID,
      receiptFileId: FILE_ID,
      vatNonCashRisk: true,
      missingVatInvoice: true,
    },
  ],
};

const CSV_LABELS: ExpenseClaimsCsvExportLabels = {
  headers: {
    reference: 'Reference',
    title: 'Title',
    employee: 'Employee',
    kind: 'Kind',
    claimDate: 'Date',
    linkedAdvance: 'Advance',
    currency: 'Currency',
    totalNet: 'Net',
    totalVat: 'VAT',
    totalAmount: 'Total',
    deltaAmount: 'Delta',
    deltaMode: 'Delta mode',
    payoutAccount: 'Payout account',
    vatNonCashRisk: 'VAT risk',
    missingInvoice: 'Missing invoice',
    status: 'Status',
  },
  kindLabels: {
    advance_settlement: 'Advance settlement',
    direct_reimbursement: 'Direct reimbursement',
  },
  deltaModeLabels: {
    none: 'Exact',
    keep_open: 'Keep open',
    refund_now: 'Refund now',
    payout_now: 'Payout now',
  },
  statusLabels: {
    draft: 'Draft',
    pending_approval: 'Pending',
    approved: 'Approved',
    rejected: 'Rejected',
    cancelled: 'Cancelled',
  },
  yesLabel: 'Yes',
  noLabel: 'No',
};

describe('Wave 29-1 receipt, bill-linking, and formula-safe Claims CSV helpers (#13186)', () => {
  it('validates receipt UUID hrefs strictly and rejects XSS or traversal payloads', () => {
    expect(safeReceiptFileHref(FILE_ID.toUpperCase())).toBe(`/api/files/${FILE_ID}`);
    expect(safeReceiptFileHref('javascript:alert(1)')).toBeNull();
    expect(safeReceiptFileHref('../secret')).toBeNull();
    expect(safeReceiptFileHref(`${FILE_ID}?extra=1`)).toBeNull();
    expect(safeReceiptFileHref('')).toBeNull();
    expect(safeReceiptFileHref(null)).toBeNull();
  });

  it('checks receipt file types and 25 MB size bound', () => {
    expect(isAcceptedReceiptFile({ name: 'bill.pdf', type: 'application/pdf', size: 1024 })).toBe('ok');
    expect(isAcceptedReceiptFile({ name: 'photo.jpg', type: 'image/jpeg', size: 2048 })).toBe('ok');
    expect(isAcceptedReceiptFile({ name: 'scan.webp', type: '', size: 512 })).toBe('ok');
    expect(isAcceptedReceiptFile({ name: 'script.svg', type: 'image/svg+xml', size: 128 })).toBe('type');
    expect(isAcceptedReceiptFile({ name: 'empty.pdf', type: 'application/pdf', size: 0 })).toBe('type');
    expect(isAcceptedReceiptFile({ name: 'huge.pdf', type: 'application/pdf', size: 26 * 1024 * 1024 })).toBe('size');
  });

  it('filters eligible posted book-currency purchase docs and avoids cross-line duplicates', () => {
    const docs = [
      makePurchaseDoc({ id: DOC_ID }),
      makePurchaseDoc({ id: DOC_ID_2 }),
      makePurchaseDoc({ id: '77777777-7777-4777-8777-777777777773', direction: 'sale' }),
      makePurchaseDoc({ id: '77777777-7777-4777-8777-777777777774', journalEntryId: null }),
      makePurchaseDoc({
        id: '77777777-7777-4777-8777-777777777775',
        voided: { reversalEntryId: JE_ID, reason: 'dup', voidedAt: '2026-12-11T00:00:00Z' },
      }),
      makePurchaseDoc({
        id: '77777777-7777-4777-8777-777777777776',
        foreign: { currency: 'USD', rate: '25000', source: 'invoice', total: '220' },
      }),
    ];

    const filtered = filterEligibleClaimPurchaseDocs(docs, DOC_ID, new Set([DOC_ID_2.toLowerCase()]));
    expect(filtered.map((d) => d.id)).toEqual([DOC_ID]);
  });

  it('skips duplicate VAT non-cash and missing-invoice warnings on lines linked to purchaseDocumentId', () => {
    const lines: DraftExpenseClaimLine[] = [
      {
        localId: 'l1',
        expenseDate: '2026-12-15',
        description: 'Already posted supplier invoice',
        expenseAccount: '6422',
        amountNet: '5000000',
        vatAmount: '500000',
        vatDeductible: true,
        paymentMethod: 'cash',
        vendorName: 'Công ty TNHH Sao Mai',
        vendorTaxCode: '0109998888',
        invoiceSeries: '1C26TAA',
        invoiceNumber: '',
        invoiceDate: '2026-12-15',
        purchaseDocumentId: DOC_ID,
      },
    ];
    const res = evaluateDraftClaimLines(lines);
    expect(res.totalAmount).toBe('5500000');
    expect(res.hasVatNonCashRisk).toBe(false);
    expect(res.hasMissingInvoice).toBe(false);
  });

  it('formats canonical decimal amounts cleanly for claim form inputs', () => {
    expect(formatClaimAmountForInput('5000000.00', 'VND', 'vi')).toBe('5000000');
    expect(formatClaimAmountForInput('125.50', 'USD', 'en')).toBe('125.5');
    expect(formatClaimAmountForInput('125.50', 'USD', 'vi')).toBe('125,5');
    expect(formatClaimAmountForInput('0', 'VND', 'vi')).toBe('0');
  });

  it('exports UTF-8 BOM Claims CSV with formula injection neutralized (=, +, -, @, tab, CR)', () => {
    const trickyClaims: ExpenseClaimView[] = [
      {
        ...SAMPLE_CLAIM_DETAIL,
        title: '=HYPERLINK("https://evil.example")',
        partyName: '+CMD|" /C calc"!A0',
        deltaAmount: '-2000000',
      },
      {
        ...SAMPLE_CLAIM_DETAIL,
        id: '33333333-3333-4333-8333-333333333332',
        title: '@SUM(1+1)',
        partyName: '\t=1+1',
        deltaAmount: '0',
        hasVatNonCashRisk: false,
      },
      {
        ...SAMPLE_CLAIM_DETAIL,
        id: '33333333-3333-4333-8333-333333333333',
        title: '\r=2+2',
        partyName: '  -100',
        deltaAmount: '100',
        hasVatNonCashRisk: false,
      },
    ];

    const csv = buildExpenseClaimsCsv(trickyClaims, {
      currency: 'VND',
      labels: CSV_LABELS,
    });
    expect(csv.startsWith(ADVANCES_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"")"`);
    expect(csv).toContain(`"'+CMD|"" /C calc""!A0"`);
    expect(csv).toContain(`"'-2000000"`);
    expect(csv).toContain(`"'@SUM(1+1)"`);
    expect(csv).toContain(`"'\t=1+1"`);
    expect(csv).toContain(`"'\r=2+2"`);
    expect(csv).toContain(`"'  -100"`);

    expect(claimsCsvFilename('pending_approval', 'Công Ty Demo', '2026-12-26', false)).toBe(
      'cong-ty-demo-tk141-expense-claims-pending-approval-2026-12-26.csv',
    );
    expect(claimsCsvFilename('all', 'Acme', '2026-12-26', true)).toBe(
      'acme-expense-claims-2026-12-26.csv',
    );

    const globalCsv = buildExpenseClaimsCsv(trickyClaims.slice(0, 1), {
      currency: 'USD',
      isGlobalPack: true,
      labels: CSV_LABELS,
    });
    expect(globalCsv).not.toContain('"VAT risk"');
    expect(globalCsv).toContain('"Missing invoice"');
  });
});

describe('Wave 29-1 SSR rendering for Claim Detail Sheet and New Claim Sheet (#13186)', () => {
  it('renders ExpenseClaimDetailSheet with receipts, risk flags, advance and voucher links, and zero coworker chat UI', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['expenseClaims', 'get', { claimId: CLAIM_ID }], SAMPLE_CLAIM_DETAIL);

    const htmlVi = renderToString(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <ExpenseClaimDetailSheet
            open
            onOpenChange={() => undefined}
            claimId={CLAIM_ID}
            slug="demo-org"
            advances={[SAMPLE_ADVANCE]}
            bookCurrency="VND"
            canEdit
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(htmlVi).toContain('data-testid="claim-detail-sheet"');
    expect(htmlVi).toContain('data-testid="claim-detail-risk-flags"');
    expect(htmlVi).toContain('data-testid="claim-detail-flag-non-cash"');
    expect(htmlVi).toContain('data-testid="claim-detail-flag-missing-invoice"');
    expect(htmlVi).toContain('data-testid="claim-detail-linked-advance"');
    expect(htmlVi).toContain('data-testid="claim-detail-posting-links"');
    expect(htmlVi).toContain('data-testid="claim-detail-proposal-link"');
    expect(htmlVi).toContain('data-testid="claim-detail-ledger-link"');
    expect(htmlVi).toContain('data-testid="claim-detail-voucher-link"');
    expect(htmlVi).toContain(`/api/files/${FILE_ID}`);
    expect(htmlVi).toContain('0109998888');
    expect(htmlVi).toContain('1C26TAA');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const htmlGlobal = renderToString(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
          <ExpenseClaimDetailSheet
            open
            onOpenChange={() => undefined}
            claimId={CLAIM_ID}
            slug="demo-org"
            advances={[SAMPLE_ADVANCE]}
            bookCurrency="USD"
            isGlobalOrg
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(htmlGlobal).not.toContain('data-testid="claim-detail-flag-non-cash"');
    expect(htmlGlobal).toContain('data-testid="claim-detail-flag-missing-invoice"');
  });

  it('renders NewExpenseClaimSheet with purchase doc picker, vendor tax, invoice series/date, and receipt upload controls', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(
      [
        ['documents', 'listPage'],
        { type: 'query', input: { picker: 'claim', legalEntityId: LE_ID } },
      ],
      { items: [makePurchaseDoc({})], truncated: false },
    );

    const html = renderToString(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <NewExpenseClaimSheet
            open
            onOpenChange={() => undefined}
            slug="demo-org"
            initialKind="direct_reimbursement"
            initialAdvance={null}
            openAdvances={[SAMPLE_ADVANCE]}
            parties={[{ id: SAMPLE_ADVANCE.partyId, name: SAMPLE_ADVANCE.partyName }]}
            cashBankAccounts={[{ code: '1111', name: 'Tiền Việt Nam' }]}
            expenseAccounts={[{ code: '6422', name: 'Chi phí quản lý' }]}
            legalEntityId={LE_ID}
            defaultDate="2026-12-26"
            onCompleted={() => undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="claim-line-1-purchase-doc"');
    expect(html).toContain('data-testid="claim-line-1-vendor-tax"');
    expect(html).toContain('data-testid="claim-line-1-invoice-series"');
    expect(html).toContain('data-testid="claim-line-1-invoice-date"');
    expect(html).toContain('data-testid="claim-line-1-receipt-input"');
    expect(html).toContain('data-testid="claim-line-1-upload-receipt-btn"');
    expect(html).toContain('0000123');
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('keeps strict VI/EN key parity for all new claims detail and CSV keys', () => {
    expect(Object.keys(viMessages.accountingAdvances.claims).sort()).toEqual(
      Object.keys(en.accountingAdvances.claims).sort(),
    );
    expect(Object.keys(viMessages.accountingAdvances.csv.claimsHeaders).sort()).toEqual(
      Object.keys(en.accountingAdvances.csv.claimsHeaders).sort(),
    );
    expect(Object.keys(viMessages.accountingAdvances.actions).sort()).toEqual(
      Object.keys(en.accountingAdvances.actions).sort(),
    );
    expect(Object.keys(viMessages.accountingAdvances.validation).sort()).toEqual(
      Object.keys(en.accountingAdvances.validation).sort(),
    );
    expect(Object.keys(viMessages.accountingAdvances.intl.claims).sort()).toEqual(
      Object.keys(en.accountingAdvances.intl.claims).sort(),
    );
  });
});
