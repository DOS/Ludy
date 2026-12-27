// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 5C-B2 Standalone TK 141 Advances & Expense Claims workspace,
// Inbox R3 approval cards, deterministic Ly flags, and Audit R8 mobile/a11y guardrails (#10103; Refs #10099).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  MODULE_SCREENS,
  type EmployeeAdvanceView,
  type ExpenseClaimLineView,
  type ExpenseClaimView,
  type InboxAdvanceRequestPreview,
  type InboxExpenseClaimPreview,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  collectWorkspaceLyFlags,
  computeAdvancesKpis,
  computeClaimDeltaPreview,
  evaluateDraftClaimLines,
  previewAdvanceJournalLines,
  type DraftExpenseClaimLine,
} from '../src/lib/accounting-advances.ts';
import { TAB_GROUPS } from '../src/lib/apps.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({ children, className, to }: { children?: React.ReactNode; className?: string; to?: string }) => (
      <a href={typeof to === 'string' ? to : '#'} className={className}>
        {children}
      </a>
    ),
    useParams: () => ({ slug: 'demo-org' }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.current = new QC({ defaultOptions: { queries: { retry: false } } });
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
    queryClient: apiState.current,
    apiFetch: () => undefined,
    fetchFile: () => Promise.reject(new Error('not fetched in SSR test')),
    uploadFiles: () => Promise.reject(new Error('not uploaded in SSR test')),
    getCurrentOrg: () => null,
    errorMessage: String,
  };
});

const { AdvancesLyFlagsPanel } = await import('../src/routes/accounting-advances.tsx');
const { AdvanceRequestProposalCard, ExpenseClaimProposalCard } = await import(
  '../src/components/employee-advance-proposal-cards.tsx'
);

function renderWithProviders(locale: 'vi' | 'en', node: React.ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToString(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_ADVANCES: EmployeeAdvanceView[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    partyId: '22222222-2222-4222-8222-222222222222',
    partyName: 'Nguyễn Minh An',
    advanceDate: '2026-10-01',
    dueDate: '2026-10-15',
    amount: '10000000',
    settledAmount: '2500000',
    remainingAmount: '7500000',
    currency: 'VND',
    payoutAccount: '1111',
    purpose: 'Tạm ứng công tác Đà Nẵng',
    status: 'partially_settled',
    proposalId: null,
    payoutVoucherId: null,
    payoutJournalEntryId: null,
    isOverdue: true,
    lyFlags: [{ code: 'overdue_advance_141', severity: 'warning', daysOverdue: 45 }],
    createdBy: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  },
  {
    id: '11111111-1111-4111-8111-111111111112',
    legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    partyId: '22222222-2222-4222-8222-222222222223',
    partyName: 'Trần Thu Hà',
    advanceDate: '2026-12-10',
    dueDate: '2026-12-25',
    amount: '4000000',
    settledAmount: '0',
    remainingAmount: '4000000',
    currency: 'VND',
    payoutAccount: '1121',
    purpose: 'Mua vật tư sự kiện',
    status: 'disbursed',
    proposalId: null,
    payoutVoucherId: null,
    payoutJournalEntryId: null,
    isOverdue: false,
    lyFlags: [],
    createdBy: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  },
];

const SAMPLE_CLAIMS: ExpenseClaimView[] = [
  {
    id: '33333333-3333-4333-8333-333333333331',
    legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    partyId: '22222222-2222-4222-8222-222222222222',
    partyName: 'Nguyễn Minh An',
    kind: 'advance_settlement',
    advanceId: SAMPLE_ADVANCES[0]!.id,
    claimDate: '2026-12-15',
    title: 'Quyết toán công tác Đà Nẵng',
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
    status: 'pending_approval',
    proposalId: '44444444-4444-4444-8444-444444444441',
    settlementJournalEntryId: null,
    deltaVoucherId: null,
    createdBy: null,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  },
];

describe('accounting-advances pure domain helpers (#10103)', () => {
  it('flags single-line cash >= 5M VND VAT risk and missing VAT invoice', () => {
    const lines: DraftExpenseClaimLine[] = [
      {
        localId: 'l1',
        expenseDate: '2026-12-15',
        description: 'Khách sạn công tác',
        expenseAccount: '6422',
        amountNet: '5000000',
        vatAmount: '500000',
        vatDeductible: true,
        paymentMethod: 'cash',
        vendorName: 'Khách sạn ABC',
        vendorTaxCode: '0101234567',
        invoiceSeries: '',
        invoiceNumber: '',
        invoiceDate: '',
      },
    ];
    const res = evaluateDraftClaimLines(lines);
    expect(res.totalNet).toBe('5000000');
    expect(res.totalVat).toBe('500000');
    expect(res.totalAmount).toBe('5500000');
    expect(res.hasVatNonCashRisk).toBe(true);
    expect(res.nonCashVatRiskLineNos).toEqual([1]);
    expect(res.hasMissingInvoice).toBe(true);
    expect(res.missingVatInvoiceLineNos).toEqual([1]);
  });

  it('flags same-day same-vendor cumulative cash >= 5M VND under Decree 181/2025/ND-CP', () => {
    const lines: DraftExpenseClaimLine[] = [
      {
        localId: 'l1',
        expenseDate: '2026-12-15',
        description: 'Vật tư đợt 1',
        expenseAccount: '6422',
        amountNet: '2500000',
        vatAmount: '250000',
        vatDeductible: true,
        paymentMethod: 'cash',
        vendorName: 'Công ty X',
        vendorTaxCode: '0311112222',
        invoiceSeries: '1C26T',
        invoiceNumber: '0000101',
        invoiceDate: '2026-12-15',
      },
      {
        localId: 'l2',
        expenseDate: '2026-12-15',
        description: 'Vật tư đợt 2',
        expenseAccount: '6422',
        amountNet: '2500000',
        vatAmount: '250000',
        vatDeductible: true,
        paymentMethod: 'cash',
        vendorName: 'Công ty X',
        vendorTaxCode: '0311112222',
        invoiceSeries: '1C26T',
        invoiceNumber: '0000102',
        invoiceDate: '2026-12-15',
      },
    ];
    const res = evaluateDraftClaimLines(lines);
    expect(res.totalAmount).toBe('5500000');
    expect(res.hasVatNonCashRisk).toBe(true);
    expect(res.nonCashVatRiskLineNos).toEqual([1, 2]);
    expect(res.hasMissingInvoice).toBe(false);
  });

  it('does not flag bank transfers >= 5M VND for non-cash VAT risk', () => {
    const lines: DraftExpenseClaimLine[] = [
      {
        localId: 'l1',
        expenseDate: '2026-12-15',
        description: 'Vé máy bay',
        expenseAccount: '6422',
        amountNet: '6000000',
        vatAmount: '600000',
        vatDeductible: true,
        paymentMethod: 'bank',
        vendorName: 'Hãng hàng không mẫu',
        vendorTaxCode: '0100000000',
        invoiceSeries: '1C26T',
        invoiceNumber: '0009999',
        invoiceDate: '2026-12-15',
      },
    ];
    const res = evaluateDraftClaimLines(lines);
    expect(res.hasVatNonCashRisk).toBe(false);
    expect(res.hasMissingInvoice).toBe(false);
  });

  it('includes bank lines in same-day same-vendor 5M sum while only flagging non-bank lines, folds VN diacritics, and aligns missingVatInvoice (Audit R9-2, #10239)', () => {
    const lines: DraftExpenseClaimLine[] = [
      {
        localId: 'l1',
        expenseDate: '2026-12-15',
        description: 'Chuyển khoản đợt 1',
        expenseAccount: '6422',
        amountNet: '3000000',
        vatAmount: '300000',
        vatDeductible: true,
        paymentMethod: 'bank',
        vendorName: 'Công ty Điện Lực Hà Nội',
        vendorTaxCode: '',
        invoiceSeries: '1C26T',
        invoiceNumber: '0000201',
        invoiceDate: '2026-12-15',
      },
      {
        localId: 'l2',
        expenseDate: '2026-12-15',
        description: 'Tiền mặt đợt 2',
        expenseAccount: '6422',
        amountNet: '2000000',
        vatAmount: '200000',
        vatDeductible: false,
        paymentMethod: 'cash',
        vendorName: 'cong ty dien luc ha noi',
        vendorTaxCode: '',
        invoiceSeries: '',
        invoiceNumber: '',
        invoiceDate: '2026-12-15',
      },
    ];
    const res = evaluateDraftClaimLines(lines);
    // Cumulative same-day same-vendor total = 3.3M (bank) + 2.2M (cash) = 5.5M >= 5M.
    // Only the cash line (line 2) is flagged; bank line (line 1) is NOT flagged.
    expect(res.totalAmount).toBe('5500000');
    expect(res.hasVatNonCashRisk).toBe(true);
    expect(res.nonCashVatRiskLineNos).toEqual([2]);
    // Backend missingVatInvoice flags VAT > 0 without invoiceNumber even when vatDeductible is false.
    expect(res.hasMissingInvoice).toBe(true);
    expect(res.missingVatInvoiceLineNos).toEqual([2]);
  });

  it('computes decimal-safe claim delta previews and KPIs', () => {
    expect(computeClaimDeltaPreview('advance_settlement', '5500000', '7500000')).toEqual({
      deltaAmount: '-2000000',
      absDeltaAmount: '2000000',
      suggestedDeltaMode: 'keep_open',
      direction: 'refund',
    });
    expect(computeClaimDeltaPreview('advance_settlement', '9000000', '7500000')).toEqual({
      deltaAmount: '1500000',
      absDeltaAmount: '1500000',
      suggestedDeltaMode: 'payout_now',
      direction: 'payout',
    });
    expect(computeClaimDeltaPreview('advance_settlement', '7500000', '7500000')).toEqual({
      deltaAmount: '0',
      absDeltaAmount: '0',
      suggestedDeltaMode: 'none',
      direction: 'exact',
    });
    expect(computeClaimDeltaPreview('direct_reimbursement', '3200000', null)).toEqual({
      deltaAmount: '3200000',
      absDeltaAmount: '3200000',
      suggestedDeltaMode: 'payout_now',
      direction: 'direct',
    });

    const kpis = computeAdvancesKpis(SAMPLE_ADVANCES, SAMPLE_CLAIMS);
    expect(kpis).toEqual({
      openAdvanceTotal: '11500000',
      openAdvanceCount: 2,
      overdueCount: 1,
      pendingClaimsCount: 1,
      vatRiskCount: 1,
    });

    const ly = collectWorkspaceLyFlags(SAMPLE_ADVANCES, SAMPLE_CLAIMS);
    expect(ly).toEqual({
      overdueAdvancesCount: 1,
      maxDaysOverdue: 45,
      nonCashVatRiskClaimsCount: 1,
      missingInvoiceClaimsCount: 1,
      totalFlaggedCount: 3,
    });
  });

  it('builds balanced Nợ 141 / Có payoutAccount preview lines for advance requests', () => {
    expect(previewAdvanceJournalLines({ amount: '5000000', payoutAccount: '1121' })).toEqual([
      { account: '141', debit: '5000000', credit: '0' },
      { account: '1121', debit: '0', credit: '5000000' },
    ]);
  });
});

describe('SSR rendering for Ly flags panel and Inbox R3 proposal cards (#10103)', () => {
  it('renders AdvancesLyFlagsPanel with CoworkerAttribution and hides when no flags', () => {
    const htmlVi = renderWithProviders('vi', <AdvancesLyFlagsPanel advances={SAMPLE_ADVANCES} claims={SAMPLE_CLAIMS} />);
    expect(htmlVi).toContain('data-testid="advances-ly-flags-panel"');
    expect(htmlVi).toContain('data-testid="ly-flag-overdue-141"');
    expect(htmlVi).toContain('data-testid="ly-flag-non-cash-5m"');
    expect(htmlVi).toContain('data-testid="ly-flag-missing-invoice"');
    expect(htmlVi).not.toContain('Hỏi Ly');
    expect(htmlVi).not.toContain('Ask Ly');

    const emptyHtml = renderWithProviders('en', <AdvancesLyFlagsPanel advances={[]} claims={[]} />);
    expect(emptyHtml).toBe('');
  });

  it('renders AdvanceRequestProposalCard in Vietnamese and English', () => {
    const preview: InboxAdvanceRequestPreview = {
      advanceId: SAMPLE_ADVANCES[0]!.id,
      legalEntityId: SAMPLE_ADVANCES[0]!.legalEntityId,
      partyId: SAMPLE_ADVANCES[0]!.partyId,
      partyName: 'Nguyễn Minh An',
      date: '2026-12-15',
      dueDate: '2026-12-30',
      amount: '5000000',
      total: '5000000',
      currency: 'VND',
      payoutAccount: '1111',
      purpose: 'Công tác Đà Nẵng',
    };
    const htmlVi = renderWithProviders(
      'vi',
      <AdvanceRequestProposalCard
        advance={preview}
        slug="demo-org"
        accountName={(code) => (code === '141' ? 'Tạm ứng' : 'Tiền mặt')}
      />,
    );
    expect(htmlVi).toContain('data-testid="advance-request-proposal-card"');
    expect(htmlVi).toContain('Nguyễn Minh An');
    expect(htmlVi).toContain('141');
    expect(htmlVi).toContain('1111');

    const htmlEn = renderWithProviders(
      'en',
      <AdvanceRequestProposalCard
        advance={preview}
        slug="demo-org"
        accountName={(code) => (code === '141' ? 'Advances' : 'Cash')}
      />,
    );
    expect(htmlEn).toContain('Accounting entry on approval');
  });

  it('renders ExpenseClaimProposalCard with 5M VAT risk alert and line items', () => {
    const preview: InboxExpenseClaimPreview = {
      claimId: SAMPLE_CLAIMS[0]!.id,
      legalEntityId: SAMPLE_CLAIMS[0]!.legalEntityId,
      partyId: SAMPLE_CLAIMS[0]!.partyId,
      partyName: 'Nguyễn Minh An',
      kind: 'advance_settlement',
      advanceId: SAMPLE_ADVANCES[0]!.id,
      date: '2026-12-15',
      title: 'Quyết toán công tác Đà Nẵng',
      totalNet: '5000000',
      totalVat: '500000',
      totalAmount: '5500000',
      total: '5500000',
      deltaAmount: '-2000000',
      deltaMode: 'refund_now',
      payoutAccount: '1111',
      hasVatNonCashRisk: true,
      hasMissingInvoice: true,
      acknowledgeNonCashVatRisk: true,
      lyFlags: SAMPLE_CLAIMS[0]!.lyFlags,
      lineCount: 1,
    };
    const lines: ExpenseClaimLineView[] = [
      {
        id: '55555555-5555-4555-8555-555555555551',
        claimId: preview.claimId,
        lineNo: 1,
        expenseDate: '2026-12-15',
        description: 'Khách sạn công tác',
        expenseAccount: '6422',
        amountNet: '5000000',
        vatAmount: '500000',
        vatDeductible: true,
        total: '5500000',
        paymentMethod: 'cash',
        vendorName: 'Khách sạn ABC',
        vendorTaxCode: '0101234567',
        invoiceSeries: null,
        invoiceNumber: null,
        invoiceDate: null,
        purchaseDocumentId: null,
        receiptFileId: null,
        vatNonCashRisk: true,
        missingVatInvoice: true,
      },
    ];
    const htmlVi = renderWithProviders(
      'vi',
      <ExpenseClaimProposalCard
        claim={preview}
        slug="demo-org"
        accountName={(code) => (code === '6422' ? 'Chi phí quản lý' : code)}
        linesOverride={lines}
      />,
    );
    expect(htmlVi).toContain('data-testid="expense-claim-proposal-card"');
    expect(htmlVi).toContain('data-testid="expense-claim-proposal-ly-flags"');
    expect(htmlVi).toContain('role="alert"');
    expect(htmlVi).toContain('Khách sạn công tác');
    expect(htmlVi).toContain('6422');
    expect(htmlVi).not.toContain('Hỏi Ly');
    expect(htmlVi).not.toContain('Ask Ly');
  });
});

describe('navigation, i18n, and Audit R8 / #1210 guardrails (#10103)', () => {
  it('registers accounting/advances in FINANCE_SCREENS.routes (not nav) and as 4th tab of inbox', () => {
    expect(MODULE_SCREENS.finance.routes).toContainEqual({
      path: 'accounting/advances',
      app: 'finance',
      find: 'staffAdvances',
    });
    expect(MODULE_SCREENS.finance.nav.some((item) => (item.path as string) === 'accounting/advances')).toBe(false);
    const inboxGroup = TAB_GROUPS.find((g) => g.menu === 'inbox');
    expect(inboxGroup?.tabs).toContainEqual({ path: 'accounting/advances', label: 'staffAdvances' });
    expect(viMessages.nav.staffAdvances).toBeTruthy();
    expect(en.nav.staffAdvances).toBeTruthy();
  });

  it('enforces zero Ask Ly / Hỏi Ly chat UI and bakes in Audit R8 mobile/a11y standards', () => {
    const workspaceSource = readFileSync(
      resolve(import.meta.dirname, '../src/routes/accounting-advances.tsx'),
      'utf8',
    );
    const cardsSource = readFileSync(
      resolve(import.meta.dirname, '../src/components/employee-advance-proposal-cards.tsx'),
      'utf8',
    );

    for (const src of [workspaceSource, cardsSource]) {
      expect(src).not.toMatch(/Hỏi Ly|Ask Ly|CoworkerChatDrawer|openCoworkerChat/i);
    }

    expect(workspaceSource).toContain('useChosenEntity');
    expect(workspaceSource).toContain('staleTime: 60_000');
    expect(workspaceSource).toContain('text-base sm:text-xl lg:text-2xl');
    expect(workspaceSource).toContain('min-h-11');
    expect(workspaceSource).toContain('<SheetBody');
    expect(workspaceSource).toContain('<SheetFooter>');
    expect(workspaceSource).toContain('ConfirmDialog');
    expect(workspaceSource).toContain('finalFocus');
    expect(workspaceSource).toContain('role="alert"');
    // Audit R9-2: line account error, checkbox aria-invalid, sheet-gated pick/accounts, finalFocus ref, focusFirstInvalid, LoadError
    expect(workspaceSource).toContain('aria-invalid={Boolean(fieldErrors.acknowledge)}');
    expect(workspaceSource).toContain('fieldErrors[`line-${idx}-account`]');
    expect(workspaceSource).toContain('enabled: entity.ready && canEdit && anySheetOpen');
    expect(workspaceSource).toContain('lastCancelKindRef.current');
    expect(workspaceSource).toContain('focusFirstInvalid(');
    expect(cardsSource).toContain('detailQuery.isError');
    expect(cardsSource).toContain('<LoadError');

    // Audit R9-2: no internal "R3" jargon in user-facing accountingAdvances copy
    const collect = (obj: Record<string, unknown>): string[] =>
      Object.values(obj).flatMap((v) =>
        typeof v === 'string' ? [v] : v && typeof v === 'object' ? collect(v as Record<string, unknown>) : [],
      );
    for (const msg of [
      ...collect(viMessages.accountingAdvances as Record<string, unknown>),
      ...collect(en.accountingAdvances as Record<string, unknown>),
    ]) {
      expect(msg).not.toMatch(/\bR3\b/);
    }
  });
});
