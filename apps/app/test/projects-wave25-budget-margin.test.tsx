// SPDX-License-Identifier: AGPL-3.0-only
// Wave 25 Slice 1 (#9539, Refs #9538): Unit & SSR rendering tests for internal labor cost rates,
// non-labor ProjectExpensesCard CRUD/validation, ProjectBudgetCard margin telemetry, Portfolio margin column/CSV, and i18n keys.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PROJECT_EXPENSE_LIST_LIMIT,
  type ProjectBudgetSummary,
  type ProjectExpenseListResult,
  type ProjectMarginSummary,
  type ProjectPortfolioItem,
  type ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';
import { buildPortfolioCsv } from '../src/lib/project-portfolio.ts';
import {
  buildTimeEntrySubmitPayload,
  formatSignedDecimalMoney,
  isValidCostRateInput,
  isValidExpenseAmountInput,
} from '../src/lib/projects-time.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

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
  return { orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('../src/components/notes-panel.tsx', () => ({
  notesInstalled: () => true,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({
    to,
    params: _params,
    children,
    ...rest
  }: {
    to: string;
    params?: unknown;
    children: ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={to} {...(rest as object)}>
      {children}
    </a>
  ),
}));

const { orpc } = await import('../src/lib/api.ts');
const {
  ProjectBudgetCard,
  ProjectBudgetSection,
  isValidBudgetCostRateInput,
} = await import('../src/components/projects/project-budget-card.tsx');
const {
  ProjectExpensesCard,
  initialExpenseDraft,
  validateExpenseDraft,
} = await import('../src/components/projects/project-expenses-card.tsx');
const { buildProjectDetailsUpdateInput } = await import('../src/components/project-task-dialog.tsx');
const { ProjectPortfolioView } = await import('../src/components/projects/project-portfolio-view.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '01900000-0000-7000-8000-000000000801';

const baseBudgetSummary: ProjectBudgetSummary = {
  billingMode: 'fixed_fee',
  currency: 'VND',
  budgetAmount: '10000000.00',
  spentAmount: '4000000.00',
  unbilledAmount: '4000000.00',
  remainingAmount: '6000000.00',
  burnPct: '40.0',
  budgetHours: '40.00',
  hoursUsed: '20.00',
  remainingHours: '20.00',
  hoursBurnPct: '50.0',
  status: 'healthy',
  hasBudget: true,
};

const thinMarginSummary: ProjectMarginSummary = {
  currency: 'VND',
  defaultHourlyCostRate: '200000.0000',
  budgetAmount: '10000000.00',
  laborMinutesTotal: 1500,
  laborHoursTotal: '25.00',
  laborCostAmount: '5000000.0000',
  expenseTotalAmount: '3500000.0000',
  billableExpenseAmount: '1500000.0000',
  unbilledExpenseAmount: '1500000.0000',
  expenseCount: 2,
  totalActualCostAmount: '8500000.0000',
  grossMarginAmount: '1500000.0000',
  grossMarginPct: '15.0',
  costBurnPct: '85.0',
  costAlertTier: 'warning_80',
  marginStatus: 'thin',
  weeklyBurnRateAmount: '2125000.0000',
  estimatedRunwayWeeks: '0.7',
  hasCostData: true,
};

const negativeMarginSummary: ProjectMarginSummary = {
  ...thinMarginSummary,
  expenseTotalAmount: '7000000.0000',
  totalActualCostAmount: '12000000.0000',
  grossMarginAmount: '-2000000.0000',
  grossMarginPct: '-20.0',
  costBurnPct: '120.0',
  costAlertTier: 'over_100',
  marginStatus: 'negative',
  estimatedRunwayWeeks: '0.0',
};

beforeEach(() => {
  queryClientState.current.clear();
});

describe('Wave 25 Slice 1 helpers, validation, and SSR UI (#9539, Refs #9538)', () => {
  it('validates 4-decimal cost rates and expense amounts and formats signed money without float drift', () => {
    expect(isValidCostRateInput('')).toBe(true);
    expect(isValidCostRateInput('200000.1234')).toBe(true);
    expect(isValidCostRateInput('-500')).toBe(false);
    expect(isValidCostRateInput('100.12345')).toBe(false);
    expect(isValidBudgetCostRateInput('150000.5')).toBe(true);

    expect(isValidExpenseAmountInput('2500000.5')).toBe(true);
    expect(isValidExpenseAmountInput('0')).toBe(false);
    expect(isValidExpenseAmountInput('0.0000')).toBe(false);
    expect(isValidExpenseAmountInput('-100')).toBe(false);
    expect(isValidExpenseAmountInput('')).toBe(false);

    expect(formatSignedDecimalMoney('-2000000.0000', 'vi')).toBe('-2.000.000');
    expect(formatSignedDecimalMoney('-2000000.2500', 'en')).toBe('-2,000,000.25');
    expect(formatSignedDecimalMoney('-0.0000', 'vi')).toBe('0');

    expect(validateExpenseDraft(initialExpenseDraft(null))).toBe('titleRequiredError');
    expect(
      validateExpenseDraft({
        ...initialExpenseDraft(null),
        title: 'Thuê quay dựng video',
        incurredOn: '2026-02-31',
        amount: '500000',
      }),
    ).toBe('dateRequiredError');
    expect(
      validateExpenseDraft({
        ...initialExpenseDraft(null),
        title: 'Thuê quay dựng video',
        incurredOn: '2026-11-20',
        amount: '0',
      }),
    ).toBe('amountInvalidError');
    expect(
      validateExpenseDraft({
        ...initialExpenseDraft(null),
        title: 'Thuê quay dựng video',
        incurredOn: '2026-11-20',
        amount: '2500000.5',
      }),
    ).toBeNull();
  });

  it('includes costRate in buildTimeEntrySubmitPayload only when manager canEditCostRate is true and includes defaultHourlyCostRate in settings builder', () => {
    const baseForm = {
      taskId: '',
      startedAt: '2026-11-20T09:00',
      endedAt: '2026-11-20T10:00',
      durationMinutes: '60',
      timingMode: 'duration' as const,
      billable: true,
      hourlyRate: '500000',
      costRate: '180000.5',
      note: 'Chi phí nội bộ',
    };

    const memberPayload = buildTimeEntrySubmitPayload(baseForm, null, undefined, false);
    expect(memberPayload.ok).toBe(true);
    if (memberPayload.ok && memberPayload.mode === 'create') {
      expect('costRate' in memberPayload.payload).toBe(false);
    }

    const managerPayload = buildTimeEntrySubmitPayload(baseForm, null, undefined, true);
    expect(managerPayload.ok).toBe(true);
    if (managerPayload.ok && managerPayload.mode === 'create') {
      expect(managerPayload.payload.costRate).toBe('180000.5');
    }

    const badManagerCost = buildTimeEntrySubmitPayload({ ...baseForm, costRate: '-10' }, null, undefined, true);
    expect(badManagerCost).toEqual({ ok: false, errorKey: 'invalidCostRateError' });

    const details = buildProjectDetailsUpdateInput({
      projectId: PROJECT_ID,
      name: 'Chiến dịch Q4',
      description: null,
      visibility: 'org',
      currentVisibility: 'org',
      cyclesEnabled: false,
      cycleDurationWeeks: 2,
      pointsEnabled: false,
      defaultHourlyCostRate: '220000.5',
    });
    expect(details.defaultHourlyCostRate).toBe('220000.5');
  });

  it('renders margin telemetry inside ProjectBudgetCard (with and without formal budget cap)', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectBudgetCard summary={baseBudgetSummary} marginSummary={thinMarginSummary} canManage />),
    );
    expect(html).toContain('data-testid="project-margin-telemetry"');
    expect(html).toContain('8.500.000 VND');
    expect(html).toContain('1.500.000 VND');
    expect(html).toContain('Biên mỏng');
    expect(html).toContain('Chi phí 80%+');
    expect(html).toContain('0,7 tuần');

    // Standalone cost card works when no budget cap is configured yet (zero-setup SME path).
    const emptyBudget: ProjectBudgetSummary = {
      ...baseBudgetSummary,
      billingMode: null,
      budgetAmount: null,
      remainingAmount: null,
      burnPct: null,
      budgetHours: null,
      remainingHours: null,
      hoursBurnPct: null,
      status: 'none',
      hasBudget: false,
    };
    const standaloneHtml = renderToStaticMarkup(
      wrap('en', <ProjectBudgetSection projectId={PROJECT_ID} summary={emptyBudget} marginSummary={negativeMarginSummary} canManage />),
    );
    expect(standaloneHtml).toContain('Actual cost &amp; Gross margin');
    expect(standaloneHtml).toContain('-2,000,000 VND');
    expect(standaloneHtml).toContain('Negative margin');
  });

  it('renders ProjectExpensesCard in vi and en with 44px touch targets and hides empty card for non-managers', () => {
    const listInput = {
      projectId: PROJECT_ID,
      limit: PROJECT_EXPENSE_LIST_LIMIT,
      offset: 0,
    };
    const listKey = orpc.projects.expenses.list.queryOptions({ input: listInput }).queryKey;
    const emptyResult: ProjectExpenseListResult = {
      projectId: PROJECT_ID,
      projectCurrency: 'VND',
      defaultHourlyCostRate: null,
      expenses: [],
      totalCount: 0,
      hasMore: false,
      canManageProject: false,
      canWrite: true,
      marginSummary: { ...thinMarginSummary, expenseCount: 0, expenseTotalAmount: '0.0000' },
    };
    queryClientState.current.setQueryData(listKey, emptyResult);
    expect(
      renderToStaticMarkup(
        wrap('vi', <ProjectExpensesCard projectId={PROJECT_ID} canManage={false} projectCurrency="VND" />),
      ),
    ).toBe('');

    const filledResult: ProjectExpenseListResult = {
      ...emptyResult,
      canManageProject: true,
      totalCount: 1,
      expenses: [
        {
          id: '01900000-0000-7000-8000-000000000901',
          projectId: PROJECT_ID,
          budgetLineId: null,
          category: 'contractor',
          title: 'Thuê quay dựng video',
          vendorName: 'Studio Minh Anh',
          incurredOn: '2026-11-18',
          amount: '2500000.0000',
          currency: 'VND',
          billable: true,
          billedAt: null,
          invoiceRef: null,
          voucherHandoffStatus: 'none',
          financeVoucherProposalId: null,
          financeInvoiceDraftId: null,
          note: 'Đợt 1',
          createdBy: null,
          createdByDisplayName: null,
          canManage: true,
          createdAt: '2026-11-18T03:00:00.000Z',
          updatedAt: '2026-11-18T03:00:00.000Z',
        },
      ],
      marginSummary: thinMarginSummary,
    };
    queryClientState.current.setQueryData(listKey, filledResult);

    const managerHtml = renderToStaticMarkup(
      wrap('vi', <ProjectExpensesCard projectId={PROJECT_ID} canManage projectCurrency="VND" />),
    );
    expect(managerHtml).toContain('data-testid="project-expenses-card"');
    expect(managerHtml).toContain('Thuê quay dựng video');
    expect(managerHtml).toContain('2.500.000 VND');
    expect(managerHtml).toContain('min-h-11');
    expect(managerHtml).toContain('data-testid="edit-project-expense-01900000-0000-7000-8000-000000000901"');

    const enHtml = renderToStaticMarkup(
      wrap('en', <ProjectExpensesCard projectId={PROJECT_ID} canManage projectCurrency="VND" />),
    );
    expect(enHtml).toContain('Non-labor project expenses');
    expect(enHtml).toContain('2,500,000 VND');
  });

  it('renders Portfolio actual cost + negative margin badge and neutralizes negative CSV margin formulas', () => {
    const portfolioItem: ProjectPortfolioItem = {
      id: PROJECT_ID,
      name: 'Chiến dịch Tết',
      description: null,
      ownerUserId: null,
      ownerName: 'Minh Anh',
      status: 'active',
      visibility: 'org',
      startOn: '2026-11-01',
      targetOn: '2026-12-31',
      derivedStartOn: null,
      derivedTargetOn: null,
      healthStatus: 'at_risk',
      totalTasks: 5,
      completedTasks: 2,
      inProgressTasks: 2,
      overdueTasks: 1,
      completionPct: 40,
      milestones: [],
      budgetSummary: baseBudgetSummary,
      marginSummary: negativeMarginSummary,
      canManage: true,
      canWrite: true,
      updatedAt: '2026-11-20T00:00:00.000Z',
    };

    const overview: ProjectPortfolioOverviewResult = {
      asOfDate: '2026-11-20',
      projects: [portfolioItem],
      owners: [],
      workload: [],
      totals: {
        projectCount: 1,
        onTrackCount: 0,
        atRiskCount: 1,
        offTrackCount: 0,
        unsetHealthCount: 0,
        totalTasks: 5,
        completedTasks: 2,
        overdueTasks: 1,
      },
      canWrite: true,
      truncated: false,
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioView
          slug="acme"
          data={overview}
          isPending={false}
          error={null}
          isFetching={false}
          refetch={() => undefined}
          healthFilter="all"
          ownerFilter=""
          search=""
          includeArchived={false}
          onHealthFilterChange={() => undefined}
          onOwnerFilterChange={() => undefined}
          onSearchChange={() => undefined}
          onIncludeArchivedChange={() => undefined}
        />,
      ),
    );
    expect(html).toContain(`data-testid="portfolio-margin-cell-${PROJECT_ID}"`);
    expect(html).toContain('Chi 12.000.000 VND');
    expect(html).toContain('Lỗ 20%');

    const csv = buildPortfolioCsv([portfolioItem], {
      headers: {
        project: 'Project',
        status: 'Status',
        visibility: 'Visibility',
        health: 'Health',
        startOn: 'Start',
        targetOn: 'Target',
        scheduleSource: 'Source',
        progress: 'Progress',
        tasks: 'Tasks',
        overdue: 'Overdue',
        budgetBurn: 'Budget',
        actualCost: 'Actual cost',
        grossMargin: 'Gross margin (%)',
        owner: 'Owner',
      },
      statusLabels: { active: 'Active' },
      visibilityLabels: { org: 'Org', private: 'Private' },
      healthLabels: { at_risk: 'At risk' },
      scheduleSourceExplicit: 'Explicit',
      scheduleSourceDerived: 'Derived',
      scheduleSourceUnset: 'Unset',
      unassignedOwner: 'Unassigned',
    });
    expect(csv).toContain('12000000.0000 VND');
    expect(csv).toContain(`'-20.0%`);

    // Unpriced project (hasCostData=false) leaves CSV actualCost and grossMargin empty instead of exporting 100.0%.
    const unpricedItem: ProjectPortfolioItem = {
      ...portfolioItem,
      id: '01900000-0000-7000-8000-000000000889',
      name: 'Unpriced Project',
      marginSummary: {
        ...negativeMarginSummary,
        totalActualCostAmount: '0.0000',
        grossMarginAmount: '10000000.0000',
        grossMarginPct: '100.0',
        marginStatus: 'none',
        costAlertTier: 'none',
        hasCostData: false,
      },
    };
    const unpricedCsv = buildPortfolioCsv([unpricedItem], {
      headers: {
        project: 'Project',
        status: 'Status',
        visibility: 'Visibility',
        health: 'Health',
        startOn: 'Start',
        targetOn: 'Target',
        scheduleSource: 'Source',
        progress: 'Progress',
        tasks: 'Tasks',
        overdue: 'Overdue',
        budgetBurn: 'Budget',
        actualCost: 'Actual cost',
        grossMargin: 'Gross margin (%)',
        owner: 'Owner',
      },
      statusLabels: { active: 'Active' },
      visibilityLabels: { org: 'Org', private: 'Private' },
      healthLabels: { at_risk: 'At risk' },
      scheduleSourceExplicit: 'Explicit',
      scheduleSourceDerived: 'Derived',
      scheduleSourceUnset: 'Unset',
      unassignedOwner: 'Unassigned',
    });
    expect(unpricedCsv).not.toContain('100.0%');
    expect(unpricedCsv).toContain('50%,,,Minh Anh');
  });

  it('registers expense command labels and Wave 25 error codes in both vi and en catalogs', () => {
    expect(viMessages.commands.projects.expense.list).toBeTruthy();
    expect(viMessages.commands.projects.expense.create).toBeTruthy();
    expect(viMessages.commands.projects.expense.update).toBeTruthy();
    expect(viMessages.commands.projects.expense.delete).toBeTruthy();
    expect(en.commands.projects.expense.list).toBeTruthy();
    expect(en.commands.projects.expense.create).toBeTruthy();
    expect(en.commands.projects.expense.update).toBeTruthy();
    expect(en.commands.projects.expense.delete).toBeTruthy();

    for (const code of [
      'PROJECT_INVALID_COST_RATE',
      'PROJECT_EXPENSE_NOT_FOUND',
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
      'PROJECT_EXPENSE_INVALID_AMOUNT',
      'PROJECT_EXPENSE_ALREADY_BILLED',
    ] as const) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
    }
  });
});
