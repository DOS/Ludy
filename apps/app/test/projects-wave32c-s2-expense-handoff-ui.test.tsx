// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 2 (#10298): Unit & SSR UI tests for:
//   - ProjectExpenseVoucherDialog & ProjectExpensePassthroughDialog strict lazy-mount & Finance-OFF zero-query guards
//   - decimal.js ROUND_HALF_UP FX conversion previews & TT133 account/supplier validation
//   - ProjectExpensesCard live Finance badges, deep links, edit/delete locks, Reset vs Expired Inbox rules,
//     Unmark-billed rules, 50-item liveFinanceStatus cap, Finance-OFF & archived project behavior
//   - VI/EN i18n parity, zero em dashes, zero forbidden terms.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PROJECT_EXPENSE_LIST_LIMIT,
  PROJECT_EXPENSE_LIVE_STATUS_MAX,
  type ProjectExpense,
  type ProjectExpenseListResult,
  type ProjectExpenseLiveFinanceStatusResult,
  type ProjectExpensePassthroughHandoffResult,
  type ProjectMarginSummary,
} from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const queryOptionsLog = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            queryOptionsLog.paths.push(path.join('.'));
            return {
              queryKey: [...path, args?.input ?? {}],
              queryFn: () => Promise.resolve({}),
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
    getCurrentOrg: () => 'demo-org',
  };
});

const { orpc } = await import('../src/lib/api.ts');
const {
  ProjectExpenseVoucherDialog,
  computeExpenseVndPreview,
  initialVoucherDraft,
  validateVoucherDraft,
} = await import('../src/components/projects/project-expense-voucher-dialog.tsx');
const {
  ProjectExpensePassthroughDialog,
  computePassthroughVndPreview,
} = await import('../src/components/projects/project-expense-passthrough-dialog.tsx');
const {
  ProjectExpensesCard,
  canUnmarkExpenseBilled,
  isExpenseFinanceLocked,
  selectLinkedExpenseIdsForLiveStatus,
} = await import('../src/components/projects/project-expenses-card.tsx');

const PROJECT_ID = '01900000-0000-7000-8000-000000000321';

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const sampleMargin: ProjectMarginSummary = {
  currency: 'VND',
  defaultHourlyCostRate: null,
  budgetAmount: '50000000.0000',
  laborMinutesTotal: 0,
  laborHoursTotal: '0.00',
  laborCostAmount: '0.0000',
  expenseTotalAmount: '10000000.0000',
  billableExpenseAmount: '5000000.0000',
  unbilledExpenseAmount: '2500000.0000',
  expenseCount: 4,
  totalActualCostAmount: '10000000.0000',
  grossMarginAmount: '40000000.0000',
  grossMarginPct: '80.00',
  costBurnPct: '20.00',
  costAlertTier: 'none',
  marginStatus: 'healthy',
  weeklyBurnRateAmount: '0.0000',
  estimatedRunwayWeeks: null,
  hasCostData: true,
};

function makeExpense(overrides: Partial<ProjectExpense> = {}): ProjectExpense {
  return {
    id: '01900000-0000-7000-8000-000000000901',
    projectId: PROJECT_ID,
    budgetLineId: null,
    category: 'contractor',
    title: 'Thuê thiết kế landing page',
    vendorName: 'Studio An Bình',
    incurredOn: '2026-11-18',
    amount: '2500000.0000',
    currency: 'VND',
    billable: true,
    billedAt: null,
    invoiceRef: null,
    voucherHandoffStatus: 'none',
    financeVoucherProposalId: null,
    financeInvoiceDraftId: null,
    note: null,
    createdBy: null,
    createdByDisplayName: null,
    canManage: true,
    createdAt: '2026-11-18T03:00:00.000Z',
    updatedAt: '2026-11-18T03:00:00.000Z',
    ...overrides,
  };
}

function collectLeafStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj !== 'object' || obj === null) return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (typeof v === 'object' && v !== null) {
      Object.assign(out, collectLeafStrings(v, key));
    }
  }
  return out;
}

describe('Wave 32C Slice 2 UI: Project Expense Finance Handoff (#10298)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
    queryOptionsLog.paths = [];
  });

  it('computes exact decimal.js ROUND_HALF_UP VND previews and validates TT133 voucher rules', () => {
    // 125.50 USD * 25450 = 3,193,975 VND exact
    expect(computeExpenseVndPreview('125.5000', 'USD', '25450')).toEqual({
      ok: true,
      vndAmount: '3193975',
      parsedRate: '25450',
    });
    // Vietnamese thousands format and half-up rounding: 0.50 * 25451 = 12725.5 -> 12726
    expect(computeExpenseVndPreview('0.50', 'USD', '25.451')).toEqual({
      ok: true,
      vndAmount: '12726',
      parsedRate: '25451',
    });
    // Missing or invalid FX for non-VND
    expect(computeExpenseVndPreview('100', 'EUR', '')).toEqual({ ok: false, errorKey: 'rateRequiredError' });
    expect(computeExpenseVndPreview('100', 'USD', 'abc')).toEqual({ ok: false, errorKey: 'rateInvalidError' });
    // VND never uses exchange rate
    expect(computeExpenseVndPreview('2500000.4000', 'VND', '')).toEqual({
      ok: true,
      vndAmount: '2500000',
      parsedRate: null,
    });

    const usdExpense = makeExpense({ amount: '125.5000', currency: 'USD' });
    const draft = initialVoucherDraft(usdExpense, 'Website Revamp');
    // Missing FX rate for USD
    expect(validateVoucherDraft(draft, 'USD', usdExpense.amount)).toBe('rateRequiredError');

    // Same debit & credit account rejected in both modes
    expect(
      validateVoucherDraft(
        { ...draft, exchangeRate: '25450', cashAccount: '6422', expenseAccount: '6422' },
        'USD',
        usdExpense.amount,
      ),
    ).toBe('voucherSameAccountError');
    expect(
      validateVoucherDraft(
        { ...draft, mode: 'journal_voucher', exchangeRate: '25450', expenseAccount: '6422', creditAccount: '6422' },
        'USD',
        usdExpense.amount,
      ),
    ).toBe('voucherSameAccountError');

    // 331 payable requires supplierPartyId; 3388 does not
    expect(
      validateVoucherDraft(
        {
          ...draft,
          mode: 'journal_voucher',
          exchangeRate: '25450',
          creditAccount: '331',
          supplierPartyId: '',
        },
        'USD',
        usdExpense.amount,
      ),
    ).toBe('voucherSupplierRequiredError');
    expect(
      validateVoucherDraft(
        {
          ...draft,
          mode: 'journal_voucher',
          exchangeRate: '25450',
          creditAccount: '331',
          supplierPartyId: '01900000-0000-7000-8000-000000000555',
        },
        'USD',
        usdExpense.amount,
      ),
    ).toBeNull();
    expect(
      validateVoucherDraft(
        {
          ...draft,
          mode: 'journal_voucher',
          exchangeRate: '25450',
          creditAccount: '3388',
          supplierPartyId: '',
        },
        'USD',
        usdExpense.amount,
      ),
    ).toBeNull();

    // Pass-through per-line VND + per-line VAT preview (matches finance.einvoice_draft.save)
    expect(
      computePassthroughVndPreview(
        [
          { amount: '100.0000', currency: 'USD' },
          { amount: '25.5000', currency: 'USD' },
        ],
        'USD',
        '8%',
        '25450',
      ),
    ).toEqual({
      ok: true,
      subtotalVnd: '3193975',
      vatVnd: '255518',
      totalVnd: '3449493',
      parsedRate: '25450',
    });
    // Per-line VAT rounding check: two 7 VND lines at 8% => round(0.56)=1 each => vat 2, total 16 (not subtotal round(1.12)=1)
    expect(
      computePassthroughVndPreview(
        [
          { amount: '7', currency: 'VND' },
          { amount: '7', currency: 'VND' },
        ],
        'VND',
        '8%',
        '',
      ),
    ).toEqual({
      ok: true,
      subtotalVnd: '14',
      vatVnd: '2',
      totalVnd: '16',
      parsedRate: null,
    });
    expect(
      computePassthroughVndPreview([{ amount: '1000000.0000', currency: 'VND' }], 'VND', 'KCT', ''),
    ).toEqual({
      ok: true,
      subtotalVnd: '1000000',
      vatVnd: '0',
      totalVnd: '1000000',
      parsedRate: null,
    });
  });

  it('enforces strict lazy-mount and zero Finance/Party queries when closed or Finance OFF', () => {
    const expense = makeExpense({ amount: '125.5000', currency: 'USD' });

    // Closed voucher dialog: empty markup, zero queries
    const closedVoucherHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpenseVoucherDialog
          open={false}
          onOpenChange={() => {}}
          slug="demo-org"
          projectId={PROJECT_ID}
          expense={expense}
          financeEnabled
        />,
      ),
    );
    expect(closedVoucherHtml).toBe('');
    expect(queryOptionsLog.paths).toEqual([]);

    // Finance-OFF voucher dialog: empty markup, zero queries even if open=true
    const financeOffVoucherHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpenseVoucherDialog
          open
          onOpenChange={() => {}}
          slug="demo-org"
          projectId={PROJECT_ID}
          expense={expense}
          financeEnabled={false}
        />,
      ),
    );
    expect(financeOffVoucherHtml).toBe('');
    expect(queryOptionsLog.paths).toEqual([]);

    // Closed passthrough dialog: empty markup, zero queries
    const closedPassthroughHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensePassthroughDialog
          open={false}
          onOpenChange={() => {}}
          slug="demo-org"
          projectId={PROJECT_ID}
          financeEnabled
        />,
      ),
    );
    expect(closedPassthroughHtml).toBe('');
    expect(queryOptionsLog.paths).toEqual([]);

    // Open passthrough dialog with Finance OFF: manual-ref mode, ZERO bookEntities/accounts/parties queries
    const handoffKey = orpc.projects.expenses.passthroughHandoff.queryOptions({
      input: { projectId: PROJECT_ID },
    }).queryKey;
    queryOptionsLog.paths = [];
    const handoffFixture: ProjectExpensePassthroughHandoffResult = {
      projectId: PROJECT_ID,
      projectName: 'Dự án A',
      clientPartyId: null,
      projectCurrency: 'USD',
      financeEnabled: false,
      requiresExchangeRate: false,
      expenseCount: 1,
      expenseIds: [expense.id],
      totalAmount: '125.5000',
      lines: [
        {
          expenseId: expense.id,
          category: 'contractor',
          title: expense.title,
          vendorName: expense.vendorName,
          incurredOn: expense.incurredOn,
          amount: expense.amount,
          currency: 'USD',
          suggestedDescription: expense.title,
        },
      ],
      suggestedRef: 'CHI-HO-20261118',
      truncated: false,
    };
    queryClientState.current.setQueryData(handoffKey, handoffFixture);

    const manualPassthroughHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensePassthroughDialog
          open
          onOpenChange={() => {}}
          slug="demo-org"
          projectId={PROJECT_ID}
          financeEnabled={false}
        />,
      ),
    );
    expect(manualPassthroughHtml).toContain('data-testid="expense-passthrough-finance-off-hint"');
    expect(manualPassthroughHtml).not.toContain('expense-passthrough-buyer-picker');
    expect(manualPassthroughHtml).not.toContain('expense-passthrough-fx-input');
    expect(queryOptionsLog.paths).not.toContain('bookEntities.list');
    expect(queryOptionsLog.paths).not.toContain('accounts.list');
    expect(queryOptionsLog.paths).not.toContain('parties.pick');

    // Open USD voucher dialog with Finance ON: mounts FX input and queries Finance accounts/entities
    queryOptionsLog.paths = [];
    const openUsdVoucherHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpenseVoucherDialog
          open
          onOpenChange={() => {}}
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án A"
          expense={expense}
          financeEnabled
        />,
      ),
    );
    expect(openUsdVoucherHtml).toContain('data-testid="project-expense-voucher-dialog"');
    expect(openUsdVoucherHtml).toContain('data-testid="expense-voucher-fx-input"');
    expect(queryOptionsLog.paths).toContain('accounts.list');
    expect(queryOptionsLog.paths).toContain('bookEntities.list');
  });

  it('caps liveFinanceStatus expenseIds at PROJECT_EXPENSE_LIVE_STATUS_MAX (50) and checks lock/unmark helpers', () => {
    const manyLinked = Array.from({ length: 65 }, (_, idx) =>
      makeExpense({
        id: `01900000-0000-7000-8000-${String(idx + 1).padStart(12, '0')}`,
        voucherHandoffStatus: idx % 2 === 0 ? 'proposed' : 'posted',
      }),
    );
    const unlinked = makeExpense({ id: '01900000-0000-7000-8000-999999999999' });
    const selected = selectLinkedExpenseIdsForLiveStatus([unlinked, ...manyLinked]);
    expect(selected).toHaveLength(PROJECT_EXPENSE_LIVE_STATUS_MAX);
    expect(selected).not.toContain(unlinked.id);

    expect(isExpenseFinanceLocked(unlinked)).toBe(false);
    expect(isExpenseFinanceLocked(makeExpense({ voucherHandoffStatus: 'proposed' }))).toBe(true);
    expect(isExpenseFinanceLocked(makeExpense({ financeVoucherProposalId: '01900000-0000-7000-8000-000000000777' }))).toBe(true);
    expect(isExpenseFinanceLocked(makeExpense({ billedAt: '2026-11-19T00:00:00.000Z' }))).toBe(true);
    expect(isExpenseFinanceLocked(makeExpense({ financeInvoiceDraftId: '01900000-0000-7000-8000-000000000888' }))).toBe(true);

    expect(canUnmarkExpenseBilled(makeExpense({ billedAt: '2026-11-19T00:00:00.000Z', financeInvoiceDraftId: null }), null)).toBe(true);
    expect(
      canUnmarkExpenseBilled(
        makeExpense({ billedAt: '2026-11-19T00:00:00.000Z', financeInvoiceDraftId: '01900000-0000-7000-8000-000000000888' }),
        { financeDraftState: 'draft' },
      ),
    ).toBe(false);
    expect(
      canUnmarkExpenseBilled(
        makeExpense({ billedAt: '2026-11-19T00:00:00.000Z', financeInvoiceDraftId: '01900000-0000-7000-8000-000000000888' }),
        { financeDraftState: 'deleted' },
      ),
    ).toBe(true);
  });

  it('renders ProjectExpensesCard lifecycle states, locks, deep links, Finance OFF, and archived guards', () => {
    const idOpen = '01900000-0000-7000-8000-000000000101';
    const idPending = '01900000-0000-7000-8000-000000000102';
    const idPosted = '01900000-0000-7000-8000-000000000103';
    const idRejected = '01900000-0000-7000-8000-000000000104';
    const idExpired = '01900000-0000-7000-8000-000000000105';
    const idManualBilled = '01900000-0000-7000-8000-000000000106';
    const idDraftBilled = '01900000-0000-7000-8000-000000000107';
    const idDeletedDraft = '01900000-0000-7000-8000-000000000108';

    const listInput = { projectId: PROJECT_ID, limit: PROJECT_EXPENSE_LIST_LIMIT, offset: 0 };
    const listKey = orpc.projects.expenses.list.queryOptions({ input: listInput }).queryKey;
    const listResult: ProjectExpenseListResult = {
      projectId: PROJECT_ID,
      projectCurrency: 'VND',
      defaultHourlyCostRate: null,
      totalCount: 8,
      hasMore: false,
      canManageProject: true,
      canWrite: true,
      marginSummary: sampleMargin,
      expenses: [
        makeExpense({ id: idOpen, title: 'Chi phí mở' }),
        makeExpense({
          id: idPending,
          title: 'Chi phí chờ duyệt',
          voucherHandoffStatus: 'proposed',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000202',
        }),
        makeExpense({
          id: idPosted,
          title: 'Chi phí đã ghi sổ',
          voucherHandoffStatus: 'posted',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000203',
        }),
        makeExpense({
          id: idRejected,
          title: 'Chi phí bị từ chối',
          voucherHandoffStatus: 'proposed',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000204',
        }),
        makeExpense({
          id: idExpired,
          title: 'Chi phí đề xuất hết hạn',
          voucherHandoffStatus: 'proposed',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000205',
        }),
        makeExpense({
          id: idManualBilled,
          title: 'Chi hộ ghi tay',
          billedAt: '2026-11-19T00:00:00.000Z',
          invoiceRef: 'INV-MANUAL-01',
        }),
        makeExpense({
          id: idDraftBilled,
          title: 'Chi hộ HĐ nháp',
          billedAt: '2026-11-19T00:00:00.000Z',
          invoiceRef: 'DRAFT-01',
          financeInvoiceDraftId: '01900000-0000-7000-8000-000000000307',
        }),
        makeExpense({
          id: idDeletedDraft,
          title: 'Chi hộ HĐ đã xóa',
          billedAt: '2026-11-19T00:00:00.000Z',
          invoiceRef: 'DRAFT-DEL',
          financeInvoiceDraftId: '01900000-0000-7000-8000-000000000308',
        }),
      ],
    };
    queryClientState.current.setQueryData(listKey, listResult);

    const liveStatus: ProjectExpenseLiveFinanceStatusResult = {
      projectId: PROJECT_ID,
      financeEnabled: true,
      items: [
        {
          expenseId: idPending,
          voucherHandoffStatus: 'proposed',
          effectiveVoucherStatus: 'pending',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000202',
          proposalStatus: 'pending',
          proposalCommand: 'finance.voucher.record',
          proposalDecidedAt: null,
          proposalDecisionNote: null,
          voucherId: null,
          voucherCode: null,
          journalEntryId: null,
          voucherVoided: false,
          canResetProposal: false,
          financeInvoiceDraftId: null,
          invoiceRef: null,
          billedAt: null,
          financeDraftState: null,
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
        },
        {
          expenseId: idPosted,
          voucherHandoffStatus: 'posted',
          effectiveVoucherStatus: 'posted',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000203',
          proposalStatus: 'approved',
          proposalCommand: 'finance.voucher.record',
          proposalDecidedAt: '2026-11-19T01:00:00.000Z',
          proposalDecisionNote: null,
          voucherId: '01900000-0000-7000-8000-000000000403',
          voucherCode: 'PC-2026-009',
          journalEntryId: '01900000-0000-7000-8000-000000000503',
          voucherVoided: false,
          canResetProposal: false,
          financeInvoiceDraftId: null,
          invoiceRef: null,
          billedAt: null,
          financeDraftState: null,
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
        },
        {
          expenseId: idRejected,
          voucherHandoffStatus: 'proposed',
          effectiveVoucherStatus: 'rejected',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000204',
          proposalStatus: 'rejected',
          proposalCommand: 'finance.voucher.record',
          proposalDecidedAt: '2026-11-19T02:00:00.000Z',
          proposalDecisionNote: 'Sai tài khoản 6422',
          voucherId: null,
          voucherCode: null,
          journalEntryId: null,
          voucherVoided: false,
          canResetProposal: true,
          financeInvoiceDraftId: null,
          invoiceRef: null,
          billedAt: null,
          financeDraftState: null,
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
        },
        {
          expenseId: idExpired,
          voucherHandoffStatus: 'proposed',
          effectiveVoucherStatus: 'expired',
          financeVoucherProposalId: '01900000-0000-7000-8000-000000000205',
          proposalStatus: 'expired',
          proposalCommand: 'finance.voucher.record',
          proposalDecidedAt: null,
          proposalDecisionNote: null,
          voucherId: null,
          voucherCode: null,
          journalEntryId: null,
          voucherVoided: false,
          canResetProposal: false,
          financeInvoiceDraftId: null,
          invoiceRef: null,
          billedAt: null,
          financeDraftState: null,
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
        },
        {
          expenseId: idDraftBilled,
          voucherHandoffStatus: 'none',
          effectiveVoucherStatus: 'none',
          financeVoucherProposalId: null,
          proposalStatus: null,
          proposalCommand: null,
          proposalDecidedAt: null,
          proposalDecisionNote: null,
          voucherId: null,
          voucherCode: null,
          journalEntryId: null,
          voucherVoided: false,
          canResetProposal: false,
          financeInvoiceDraftId: '01900000-0000-7000-8000-000000000307',
          invoiceRef: 'DRAFT-01',
          billedAt: '2026-11-19T00:00:00.000Z',
          financeDraftState: 'draft',
          financeDraftTotal: '2700000',
          financeDraftInvoiceNumber: null,
        },
        {
          expenseId: idDeletedDraft,
          voucherHandoffStatus: 'none',
          effectiveVoucherStatus: 'none',
          financeVoucherProposalId: null,
          proposalStatus: null,
          proposalCommand: null,
          proposalDecidedAt: null,
          proposalDecisionNote: null,
          voucherId: null,
          voucherCode: null,
          journalEntryId: null,
          voucherVoided: false,
          canResetProposal: false,
          financeInvoiceDraftId: '01900000-0000-7000-8000-000000000308',
          invoiceRef: 'DRAFT-DEL',
          billedAt: '2026-11-19T00:00:00.000Z',
          financeDraftState: 'deleted',
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
        },
      ],
    };

    const activeProject = { id: PROJECT_ID, name: 'Dự án A', status: 'active' as const, clientPartyId: null };
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          project={activeProject}
          canManage
          financeEnabled
          initialLiveFinanceStatus={liveStatus}
        />,
      ),
    );

    // Open row: voucher CTA, passthrough toolbar button, edit & delete visible, not locked
    expect(html).toContain('data-testid="project-expense-passthrough-btn"');
    expect(html).toContain(`data-testid="propose-expense-voucher-${idOpen}"`);
    expect(html).toContain(`data-testid="edit-project-expense-${idOpen}"`);
    expect(html).toContain(`data-testid="delete-project-expense-${idOpen}"`);
    expect(html).not.toContain(`data-testid="expense-locked-badge-${idOpen}"`);

    // Pending row: locked, no edit/delete, Inbox deep link, no reset
    expect(html).toContain(`data-testid="expense-locked-badge-${idPending}"`);
    expect(html).toContain(`data-testid="expense-inbox-link-${idPending}"`);
    expect(html).not.toContain(`data-testid="edit-project-expense-${idPending}"`);
    expect(html).not.toContain(`data-testid="reset-expense-proposal-${idPending}"`);

    // Posted row: voucher code + Journal deep link
    expect(html).toContain('PC-2026-009');
    expect(html).toContain(`data-testid="expense-journal-link-${idPosted}"`);
    expect(html).toContain('/demo-org/journal#entry-01900000-0000-7000-8000-000000000503');

    // Rejected row: decision note + Reset button
    expect(html).toContain('Sai tài khoản 6422');
    expect(html).toContain(`data-testid="reset-expense-proposal-${idRejected}"`);

    // Expired row: Inbox resubmit link, strictly NO Reset button
    expect(html).toContain(`data-testid="expense-expired-inbox-link-${idExpired}"`);
    expect(html).not.toContain(`data-testid="reset-expense-proposal-${idExpired}"`);

    // Manual billed & deleted draft: Unmark billed shown; Active Finance draft: Sales Invoices link & NO Unmark
    expect(html).toContain(`data-testid="unmark-expense-billed-${idManualBilled}"`);
    expect(html).toContain(`data-testid="expense-invoice-link-${idDraftBilled}"`);
    expect(html).not.toContain(`data-testid="unmark-expense-billed-${idDraftBilled}"`);
    expect(html).toContain(`data-testid="unmark-expense-billed-${idDeletedDraft}"`);

    // Finance OFF: hides voucher CTA, shows Finance-OFF banner, keeps passthrough manual button
    const financeOffHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          project={activeProject}
          canManage
          financeEnabled={false}
          initialLiveFinanceStatus={{ ...liveStatus, financeEnabled: false }}
        />,
      ),
    );
    expect(financeOffHtml).toContain('data-testid="project-expenses-finance-off-hint"');
    expect(financeOffHtml).not.toContain(`data-testid="propose-expense-voucher-${idOpen}"`);
    expect(financeOffHtml).toContain('data-testid="project-expense-passthrough-btn"');

    // Archived project: hides all write/handoff buttons
    const archivedHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectExpensesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ ...activeProject, status: 'archived' }}
          canManage
          financeEnabled
          initialLiveFinanceStatus={liveStatus}
        />,
      ),
    );
    expect(archivedHtml).not.toContain('data-testid="project-expense-add-btn"');
    expect(archivedHtml).not.toContain('data-testid="project-expense-passthrough-btn"');
    expect(archivedHtml).not.toContain(`data-testid="propose-expense-voucher-${idOpen}"`);
    expect(archivedHtml).not.toContain(`data-testid="reset-expense-proposal-${idRejected}"`);
    expect(archivedHtml).not.toContain(`data-testid="unmark-expense-billed-${idManualBilled}"`);
  });

  it('maintains VI/EN i18n parity for projects.expenses with zero em dashes or forbidden terms', () => {
    const viLeaf = collectLeafStrings(viMessages.projects.expenses);
    const enLeaf = collectLeafStrings(en.projects.expenses);
    expect(Object.keys(viLeaf).sort()).toEqual(Object.keys(enLeaf).sort());
    for (const key of Object.keys(viLeaf)) {
      const viVal = viLeaf[key] ?? '';
      const enVal = enLeaf[key] ?? '';
      expect(viVal, `vi ${key}`).not.toMatch(/[\u2013\u2014]/);
      expect(enVal, `en ${key}`).not.toMatch(/[\u2013\u2014]/);
      expect(viVal, `vi ${key}`).not.toMatch(/assistant|trợ lý/i);
      expect(enVal, `en ${key}`).not.toMatch(/assistant|trợ lý/i);
    }
  });
});
