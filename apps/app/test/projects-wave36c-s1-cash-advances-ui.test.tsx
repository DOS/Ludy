// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 1 (#11385): SSR & unit UI tests for:
//   - ProjectCashAdvancesCard standalone mode (Finance OFF hides Finance TK 141 buttons)
//   - ProjectCashAdvancesCard Finance-ON mode (shows TK 141 proposal button, live badges, Inbox/Journal links)
//   - ProjectBudgetCard open-advance pill (`Tạm ứng chưa quyết toán`) when openAdvanceAmount > 0
//   - ProjectExpensesCard advance-settlement read-only lock badge and hidden edit/delete/voucher buttons
//   - Mobile >= 44px touch targets (min-h-11), VI/EN i18n parity, zero em dashes, zero forbidden terms.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PROJECT_EXPENSE_LIST_LIMIT,
  type ProjectBudgetSummary,
  type ProjectCashAdvance,
  type ProjectCashAdvanceListResult,
  type ProjectCashAdvanceLiveFinanceStatusResult,
  type ProjectExpense,
  type ProjectExpenseListResult,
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

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.resolve({}),
          });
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
const { ProjectCashAdvancesCard } = await import('../src/components/projects/project-cash-advances-card.tsx');
const { ProjectBudgetCard } = await import('../src/components/projects/project-budget-card.tsx');
const { ProjectExpensesCard } = await import('../src/components/projects/project-expenses-card.tsx');

const PROJECT_ID = '01900000-0000-7000-8000-00000000036c';
const ADVANCE_ID = '01900000-0000-7000-8000-000000001411';
const EXPENSE_ID = '01900000-0000-7000-8000-000000002411';
const PROPOSAL_ID = '01900000-0000-7000-8000-000000003411';
const JOURNAL_ID = '01900000-0000-7000-8000-000000004411';

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

function sampleMarginSummary(overrides: Partial<ProjectMarginSummary> = {}): ProjectMarginSummary {
  return {
    currency: 'VND',
    hasCostData: true,
    defaultHourlyCostRate: null,
    budgetAmount: '10000000.0000',
    laborMinutesTotal: 0,
    laborHoursTotal: '0.00',
    laborCostAmount: '0.0000',
    expenseTotalAmount: '6000000.0000',
    billableExpenseAmount: '0.0000',
    unbilledExpenseAmount: '0.0000',
    expenseCount: 1,
    materialCostAmount: '0.0000',
    materialIssueCount: 0,
    hasProvisionalMaterialCost: false,
    totalActualCostAmount: '6000000.0000',
    openAdvanceAmount: '4000000.0000',
    openAdvanceCount: 1,
    committedExposureAmount: '10000000.0000',
    grossMarginAmount: '4000000.0000',
    grossMarginPct: '40.00',
    marginStatus: 'healthy',
    costBurnPct: '60.00',
    costAlertTier: 'none',
    weeklyBurnRateAmount: '1500000.0000',
    estimatedRunwayWeeks: '2.67',
    ...overrides,
  };
}

function sampleAdvance(overrides: Partial<ProjectCashAdvance> = {}): ProjectCashAdvance {
  return {
    id: ADVANCE_ID,
    projectId: PROJECT_ID,
    taskId: null,
    milestoneId: null,
    budgetLineId: null,
    recipientUserId: null,
    recipientPartyId: null,
    recipientName: 'Nguyen Van Hung',
    purpose: 'Tam ung vat tu thi cong dot 1',
    amount: '10000000.0000',
    currency: 'VND',
    advanceDate: '2026-10-01',
    dueDate: '2026-10-10',
    status: 'partially_settled',
    settledExpenseAmount: '6000000.0000',
    returnedCashAmount: '0.0000',
    overspendReimbursedAmount: '0.0000',
    openRemainingAmount: '4000000.0000',
    isOverdue: true,
    financeAdvanceId: null,
    financeAdvanceProposalId: null,
    settlementCount: 1,
    unbridgedReceiptCount: 1,
    unbridgedCashReturnCount: 0,
    note: null,
    createdBy: null,
    createdByDisplayName: null,
    createdAt: '2026-10-01T08:00:00.000Z',
    updatedAt: '2026-10-05T08:00:00.000Z',
    canManage: true,
    ...overrides,
  };
}

function sampleListResult(overrides: Partial<ProjectCashAdvanceListResult> = {}): ProjectCashAdvanceListResult {
  return {
    projectId: PROJECT_ID,
    projectCurrency: 'VND',
    items: [sampleAdvance()],
    totalCount: 1,
    hasMore: false,
    summary: {
      totalAdvancedAmount: '10000000.0000',
      totalSettledExpenseAmount: '6000000.0000',
      totalReturnedCashAmount: '0.0000',
      totalOverspendAmount: '0.0000',
      openAdvanceAmount: '4000000.0000',
      openAdvanceCount: 1,
      overdueOpenCount: 1,
    },
    linkedExpenseIds: [EXPENSE_ID],
    canManageProject: true,
    canWrite: true,
    marginSummary: sampleMarginSummary(),
    ...overrides,
  };
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

function collectLeafValues(obj: Record<string, unknown>): string[] {
  const vals: string[] = [];
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') vals.push(v);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      vals.push(...collectLeafValues(v as Record<string, unknown>));
    }
  }
  return vals;
}

describe('Wave 36C Slice 1 UI: ProjectCashAdvancesCard, Budget pill, Expense lock & i18n (#11385)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
  });

  it('renders standalone ProjectCashAdvancesCard when Finance is OFF and hides Finance TK 141 proposal buttons', () => {
    const listData = sampleListResult();

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={false}
          initialListData={listData}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-cash-advances-card"');
    expect(html).toContain('Tạm ứng dự án (TK 141)');
    expect(html).toContain('Tam ung vat tu thi cong dot 1');
    expect(html).toContain('data-testid="cash-advances-open-total"');
    expect(html).toContain('data-testid="cash-advance-settle-btn-' + ADVANCE_ID + '"');
    expect(html).toContain('data-testid="cash-advance-return-btn-' + ADVANCE_ID + '"');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('data-testid="cash-advance-propose-finance-btn-' + ADVANCE_ID + '"');
    expect(html).not.toContain('data-testid="cash-advance-propose-settlement-btn-' + ADVANCE_ID + '"');
  });

  it('shows Finance TK 141 proposal buttons, live Finance badge, and Journal link when Finance is ON', () => {
    const linkedAdv = sampleAdvance({
      financeAdvanceId: '01900000-0000-7000-8000-000000009999',
      financeAdvanceProposalId: PROPOSAL_ID,
      unbridgedReceiptCount: 2,
    });
    const listData = sampleListResult({ items: [linkedAdv] });
    const liveData: ProjectCashAdvanceLiveFinanceStatusResult = {
      projectId: PROJECT_ID,
      financeEnabled: true,
      items: [
        {
          advanceId: ADVANCE_ID,
          financeAdvanceId: '01900000-0000-7000-8000-000000009999',
          financeAdvanceStatus: 'disbursed',
          financeAdvanceAmount: '10000000',
          financeAdvanceSettledAmount: '0',
          financeAdvanceRemainingAmount: '10000000',
          financeAdvanceCurrency: 'VND',
          financeAdvanceProposalId: PROPOSAL_ID,
          financeAdvanceProposalStatus: 'executed',
          financeAdvanceDecisionNote: null,
          financePayoutVoucherId: '01900000-0000-7000-8000-000000008888',
          financePayoutJournalEntryId: JOURNAL_ID,
          settlementClaims: [],
        },
      ],
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          initialListData={listData}
          initialLiveFinanceStatus={liveData}
        />,
      ),
    );

    expect(html).toContain('data-testid="cash-advance-finance-badge-' + ADVANCE_ID + '"');
    expect(html).toContain('Đã chi TK 141');
    expect(html).toContain('data-testid="cash-advance-journal-link-' + ADVANCE_ID + '"');
    expect(html).toContain('data-testid="cash-advance-propose-settlement-btn-' + ADVANCE_ID + '"');
  });

  it('displays rejected settlement claim decision note and Reset settlement link button for recovery', () => {
    const linkedAdv = sampleAdvance({
      financeAdvanceId: '01900000-0000-7000-8000-000000009999',
      financeAdvanceProposalId: PROPOSAL_ID,
      unbridgedReceiptCount: 0,
    });
    const liveData: ProjectCashAdvanceLiveFinanceStatusResult = {
      projectId: PROJECT_ID,
      financeEnabled: true,
      items: [
        {
          advanceId: ADVANCE_ID,
          financeAdvanceId: '01900000-0000-7000-8000-000000009999',
          financeAdvanceStatus: 'disbursed',
          financeAdvanceAmount: '10000000',
          financeAdvanceSettledAmount: '0',
          financeAdvanceRemainingAmount: '10000000',
          financeAdvanceCurrency: 'VND',
          financeAdvanceProposalId: PROPOSAL_ID,
          financeAdvanceProposalStatus: 'executed',
          financeAdvanceDecisionNote: null,
          financePayoutVoucherId: '01900000-0000-7000-8000-000000008888',
          financePayoutJournalEntryId: JOURNAL_ID,
          settlementClaims: [
            {
              settlementId: '01900000-0000-7000-8000-000000007777',
              financeClaimId: '01900000-0000-7000-8000-000000006666',
              financeClaimStatus: 'rejected',
              financeClaimProposalId: '01900000-0000-7000-8000-000000005555',
              financeClaimProposalStatus: 'rejected',
              financeClaimDecisionNote: 'Thieu chung tu goc',
              settlementJournalEntryId: null,
              deltaVoucherId: null,
            },
          ],
        },
      ],
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          initialListData={sampleListResult({ items: [linkedAdv] })}
          initialLiveFinanceStatus={liveData}
        />,
      ),
    );

    expect(html).toContain('data-testid="cash-advance-settlement-claim-alert-' + ADVANCE_ID + '"');
    expect(html).toContain('Thieu chung tu goc');
    expect(html).toContain('data-testid="cash-advance-reset-settlement-btn-' + ADVANCE_ID + '"');
  });

  it('guards the unreconciled cash-return notice against pending refund_now claims and open partial returns', () => {
    const baseLive: ProjectCashAdvanceLiveFinanceStatusResult = {
      projectId: PROJECT_ID,
      financeEnabled: true,
      items: [
        {
          advanceId: ADVANCE_ID,
          financeAdvanceId: '01900000-0000-7000-8000-000000009999',
          financeAdvanceStatus: 'disbursed',
          financeAdvanceAmount: '10000000',
          financeAdvanceSettledAmount: '0',
          financeAdvanceRemainingAmount: '10000000',
          financeAdvanceCurrency: 'VND',
          financeAdvanceProposalId: PROPOSAL_ID,
          financeAdvanceProposalStatus: 'executed',
          financeAdvanceDecisionNote: null,
          financePayoutVoucherId: '01900000-0000-7000-8000-000000008888',
          financePayoutJournalEntryId: JOURNAL_ID,
          settlementClaims: [],
        },
      ],
    };

    // Case A: normal refund_now claim pending approval -> unbridgedCashReturnCount is 0, notice MUST NOT appear.
    const pendingRefundHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          initialListData={sampleListResult({
            items: [
              sampleAdvance({
                status: 'settled',
                openRemainingAmount: '0.0000',
                returnedCashAmount: '4000000.0000',
                financeAdvanceId: '01900000-0000-7000-8000-000000009999',
                unbridgedReceiptCount: 0,
                unbridgedCashReturnCount: 0,
              }),
            ],
          })}
          initialLiveFinanceStatus={{
            ...baseLive,
            items: [
              {
                ...baseLive.items[0]!,
                settlementClaims: [
                  {
                    settlementId: '01900000-0000-7000-8000-000000007777',
                    financeClaimId: '01900000-0000-7000-8000-000000006666',
                    financeClaimStatus: 'pending_approval',
                    financeClaimProposalId: '01900000-0000-7000-8000-000000005555',
                    financeClaimProposalStatus: 'pending',
                    financeClaimDecisionNote: null,
                    settlementJournalEntryId: null,
                    deltaVoucherId: null,
                  },
                ],
              },
            ],
          }}
        />,
      ),
    );
    expect(pendingRefundHtml).not.toContain(`data-testid="cash-advance-unreconciled-return-alert-${ADVANCE_ID}"`);

    // Case B: still-open advance with partial cash return -> notice MUST NOT appear.
    queryClientState.current.clear();
    const openPartialReturnHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          initialListData={sampleListResult({
            items: [
              sampleAdvance({
                status: 'partially_settled',
                openRemainingAmount: '3000000.0000',
                returnedCashAmount: '1000000.0000',
                financeAdvanceId: '01900000-0000-7000-8000-000000009999',
                unbridgedReceiptCount: 0,
                unbridgedCashReturnCount: 1,
              }),
            ],
          })}
          initialLiveFinanceStatus={baseLive}
        />,
      ),
    );
    expect(openPartialReturnHtml).not.toContain(`data-testid="cash-advance-unreconciled-return-alert-${ADVANCE_ID}"`);

    // Case C: settled advance with unbridged cash-only return & no pending/resettable claims -> notice DOES appear.
    queryClientState.current.clear();
    const cashOnlyClosedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          initialListData={sampleListResult({
            items: [
              sampleAdvance({
                status: 'settled',
                openRemainingAmount: '0.0000',
                returnedCashAmount: '10000000.0000',
                settledExpenseAmount: '0.0000',
                financeAdvanceId: '01900000-0000-7000-8000-000000009999',
                unbridgedReceiptCount: 0,
                unbridgedCashReturnCount: 1,
              }),
            ],
          })}
          initialLiveFinanceStatus={baseLive}
        />,
      ),
    );
    expect(cashOnlyClosedHtml).toContain(`data-testid="cash-advance-unreconciled-return-alert-${ADVANCE_ID}"`);
  });

  it('hides Finance advance disbursement button for already settled standalone advances', () => {
    const settledAdv = sampleAdvance({
      status: 'settled',
      openRemainingAmount: '0.0000',
      settledExpenseAmount: '10000000.0000',
      isOverdue: false,
    });
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          initialListData={sampleListResult({ items: [settledAdv] })}
        />,
      ),
    );
    expect(html).not.toContain('data-testid="cash-advance-propose-finance-btn-' + ADVANCE_ID + '"');
  });

  it('displays the open-advance pill on ProjectBudgetCard when openAdvanceAmount > 0', () => {
    const budgetSummary: ProjectBudgetSummary = {
      hasBudget: true,
      billingMode: 'fixed_fee',
      currency: 'VND',
      budgetAmount: '10000000.00',
      budgetHours: null,
      spentAmount: '0.00',
      unbilledAmount: '0.00',
      hoursUsed: '0.00',
      remainingAmount: '10000000.00',
      remainingHours: null,
      burnPct: '0.0',
      hoursBurnPct: null,
      status: 'healthy',
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetCard
          summary={budgetSummary}
          marginSummary={sampleMarginSummary({ openAdvanceAmount: '4000000.0000', openAdvanceCount: 1 })}
          canManage={true}
          canViewFinancials={true}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-open-advance-pill"');
    expect(html).toContain('Tạm ứng chưa quyết toán');
  });

  it('locks advance-linked expenses in ProjectExpensesCard with read-only badge and hides edit/delete/voucher buttons', () => {
    const expense: ProjectExpense = {
      id: EXPENSE_ID,
      projectId: PROJECT_ID,
      budgetLineId: null,
      category: 'equipment',
      title: 'Hoa don thiet bi tu tam ung',
      vendorName: 'Cua hang Son Minh',
      incurredOn: '2026-10-05',
      amount: '6000000.0000',
      currency: 'VND',
      billable: false,
      billedAt: null,
      invoiceRef: null,
      financeInvoiceDraftId: null,
      financeVoucherProposalId: null,
      voucherHandoffStatus: 'none',
      note: null,
      createdBy: null,
      createdByDisplayName: null,
      createdAt: '2026-10-05T08:00:00.000Z',
      updatedAt: '2026-10-05T08:00:00.000Z',
      canManage: true,
    };
    const expenseList: ProjectExpenseListResult = {
      projectId: PROJECT_ID,
      projectCurrency: 'VND',
      defaultHourlyCostRate: null,
      expenses: [expense],
      totalCount: 1,
      hasMore: false,
      canManageProject: true,
      canWrite: true,
      marginSummary: sampleMarginSummary(),
    };
    const listQueryOpts = orpc.projects.expenses.list.queryOptions({
      input: { projectId: PROJECT_ID, limit: PROJECT_EXPENSE_LIST_LIMIT, offset: 0 },
    });
    queryClientState.current.setQueryData(listQueryOpts.queryKey, expenseList);

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          advanceLinkedExpenseIds={new Set([EXPENSE_ID])}
        />,
      ),
    );

    expect(html).toContain(`data-testid="expense-advance-locked-badge-${EXPENSE_ID}"`);
    expect(html).not.toContain(`data-testid="edit-project-expense-${EXPENSE_ID}"`);
    expect(html).not.toContain(`data-testid="delete-project-expense-${EXPENSE_ID}"`);
    expect(html).not.toContain(`data-testid="propose-expense-voucher-${EXPENSE_ID}"`);
  });

  it('maintains 100% VI/EN i18n key parity for projects.cashAdvances with zero em dashes and zero forbidden assistant copy', () => {
    const viKeys = collectKeyPaths(viMessages.projects.cashAdvances as unknown as Record<string, unknown>);
    const enKeys = collectKeyPaths(en.projects.cashAdvances as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);

    const allValues = [
      ...collectLeafValues(viMessages.projects.cashAdvances as unknown as Record<string, unknown>),
      ...collectLeafValues(en.projects.cashAdvances as unknown as Record<string, unknown>),
      viMessages.projects.budget.openAdvancePill,
      en.projects.budget.openAdvancePill,
      viMessages.projects.expenses.advanceSettlementLockedBadge,
      viMessages.projects.expenses.advanceSettlementLockedTooltip,
      en.projects.expenses.advanceSettlementLockedBadge,
      en.projects.expenses.advanceSettlementLockedTooltip,
    ];
    for (const val of allValues) {
      expect(val).not.toContain('\u2014');
      expect(val.toLowerCase()).not.toContain('trợ lý');
      expect(val.toLowerCase()).not.toContain('assistant');
    }
  });
});
