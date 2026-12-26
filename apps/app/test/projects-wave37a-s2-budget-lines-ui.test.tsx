// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 2 (#11827): Mounted DOM, SSR, and pure unit tests for:
//   - ProjectBudgetLinesCard (6-KPI strip, 5-state variance pills, filters, reorder, changed-field edit patch, advisorSlot)
//   - Formula-safe Export CSV (UTF-8 BOM) & Export XLSX (writeWorkbook + readFirstSheet round-trip)
//   - ProjectBudgetLineImportDialog (TSV/CSV paste, VI/EN template round-trip, canonical XLSX numbers,
//     partial re-import field preservation, multi-row stable removals, macro/formula refusal, bulkUpsert)
//   - ProjectBudgetLineBatchAssignDialog (lazy mount, paginated untagged list, batchAssign)
//   - Optional BOQ line pickers & code badges across Expenses, Materials (+ >200 cursor sync loop),
//     Work Orders, Cash Advances (create/edit/settle), CRM Kickoff, and Change Order Apply
//   - VI/EN i18n parity, zero em/en dashes, zero "trợ lý"/"assistant" wording, min-h-11 mobile targets.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PROJECT_EXPENSE_LIST_LIMIT,
  type ProjectBudgetLine,
  type ProjectBudgetLineVarianceItem,
  type ProjectBudgetLineVarianceSummaryResult,
  type ProjectCashAdvance,
  type ProjectCashAdvanceListResult,
  type ProjectChangeOrderItem,
  type ProjectExpense,
  type ProjectExpenseListResult,
  type ProjectMarginSummary,
  type ProjectMaterialIssue,
  type ProjectMaterialListResult,
  type ProjectMaterialSyncCursor,
  type ProjectMaterialSyncFinanceCostsResult,
  type ProjectWorkOrderItem,
  type ProjectWorkOrderListResult,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';
import { XlsxError, readFirstSheet, zipStored } from '../src/lib/xlsx.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  queryPaths: [] as string[],
  budgetLinesList: [] as ProjectBudgetLine[],
  varianceSummary: null as ProjectBudgetLineVarianceSummaryResult | null,
  expensesList: [] as ProjectExpense[],
  materialsList: [] as ProjectMaterialIssue[],
  workOrdersList: [] as ProjectWorkOrderItem[],
  cashAdvancesList: [] as ProjectCashAdvance[],
  updateLineCalls: [] as Array<Record<string, unknown>>,
  bulkUpsertCalls: [] as Array<Record<string, unknown>>,
  batchAssignCalls: [] as Array<Record<string, unknown>>,
  reorderCalls: [] as Array<Record<string, unknown>>,
  createFromCrmQuoteCalls: [] as Array<Record<string, unknown>>,
  changeOrderApplyCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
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
  DialogClose: ({
    children,
    render,
    ...rest
  }: {
    children?: ReactNode;
    render?: ReactNode;
    [key: string]: unknown;
  }) =>
    render ? (
      <div {...rest}>{children}</div>
    ) : (
      <button type="button" {...rest}>
        {children}
      </button>
    ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const fullPath = path.join('.');
            rpcState.queryPaths.push(fullPath);
            return {
              queryKey: ['orpc', ...path, args?.input ?? {}],
              queryFn: async () => {
                if (fullPath === 'projects.budgetLines.list') {
                  return {
                    projectId: PROJECT_ID,
                    projectCurrency: 'VND',
                    lines: rpcState.budgetLinesList,
                    activeCount: rpcState.budgetLinesList.filter((l) => l.status !== 'archived').length,
                    canManageProject: true,
                    canWrite: true,
                  };
                }
                if (fullPath === 'projects.budgetLines.varianceSummary' && rpcState.varianceSummary) {
                  return rpcState.varianceSummary;
                }
                if (fullPath === 'projects.expenses.list') {
                  return {
                    projectId: PROJECT_ID,
                    projectCurrency: 'VND',
                    defaultHourlyCostRate: null,
                    expenses: rpcState.expensesList,
                    totalCount: rpcState.expensesList.length,
                    hasMore: false,
                    canManageProject: true,
                    canWrite: true,
                    marginSummary: sampleMarginSummary(),
                  } satisfies ProjectExpenseListResult;
                }
                if (fullPath === 'projects.materials.list') {
                  return {
                    projectId: PROJECT_ID,
                    projectCurrency: 'VND',
                    items: rpcState.materialsList,
                    totalCount: rpcState.materialsList.length,
                    hasMore: false,
                    summary: {
                      totalIssuedCount: rpcState.materialsList.length,
                      activeIssueCount: rpcState.materialsList.length,
                      totalNetCostAmount: '1000000.0000',
                      provisionalCount: 0,
                      hasProvisionalCost: false,
                      manualCount: rpcState.materialsList.length,
                      financeStockCount: 0,
                    },
                    canManageProject: true,
                    canWrite: true,
                    canDirectStockWrite: false,
                    marginSummary: sampleMarginSummary(),
                  } satisfies ProjectMaterialListResult;
                }
                if (fullPath === 'projects.workOrders.list') {
                  return {
                    projectId: PROJECT_ID,
                    financeEnabled: false,
                    items: rpcState.workOrdersList,
                    total: rpcState.workOrdersList.length,
                    summary: {
                      totalCount: rpcState.workOrdersList.length,
                      openCount: rpcState.workOrdersList.length,
                      submittedCount: 0,
                      acceptedCount: 0,
                      agreedTotalByCurrency: { VND: '0.0000', USD: '0.0000', EUR: '0.0000' },
                      acceptedTotalByCurrency: { VND: '0.0000', USD: '0.0000', EUR: '0.0000' },
                    },
                  } satisfies ProjectWorkOrderListResult;
                }
                if (fullPath === 'projects.cashAdvances.list') {
                  return {
                    projectId: PROJECT_ID,
                    projectCurrency: 'VND',
                    items: rpcState.cashAdvancesList,
                    totalCount: rpcState.cashAdvancesList.length,
                    hasMore: false,
                    summary: {
                      totalAdvancedAmount: '2000000.0000',
                      totalSettledExpenseAmount: '0.0000',
                      totalReturnedCashAmount: '0.0000',
                      totalOverspendAmount: '0.0000',
                      openAdvanceAmount: '2000000.0000',
                      openAdvanceCount: rpcState.cashAdvancesList.length,
                      overdueOpenCount: 0,
                    },
                    linkedExpenseIds: [],
                    canManageProject: true,
                    canWrite: true,
                    marginSummary: sampleMarginSummary(),
                  } satisfies ProjectCashAdvanceListResult;
                }
                if (fullPath === 'projects.listTemplates') return { templates: [] };
                if (fullPath === 'projects.sopPlaybooks.list') return { playbooks: [] };
                if (fullPath === 'projects.milestones.list') return { milestones: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            return {
              ...opts,
              mutationFn: async (input: Record<string, unknown>) => {
                if (fullPath === 'projects.budgetLines.update') {
                  rpcState.updateLineCalls.push(input);
                  return { line: sampleBudgetLineItem() };
                }
                if (fullPath === 'projects.budgetLines.bulkUpsert') {
                  rpcState.bulkUpsertCalls.push(input);
                  return {
                    projectId: PROJECT_ID,
                    createdCount: Array.isArray(input.items) ? input.items.length : 0,
                    updatedCount: 0,
                    lines: [],
                  };
                }
                if (fullPath === 'projects.budgetLines.batchAssign') {
                  rpcState.batchAssignCalls.push(input);
                  return {
                    projectId: PROJECT_ID,
                    budgetLineId: input.budgetLineId ?? null,
                    updatedCount: Array.isArray(input.items) ? input.items.length : 0,
                    updatedByKind: { expense: 1, material_issue: 1, work_order: 0, cash_advance: 0 },
                  };
                }
                if (fullPath === 'projects.budgetLines.reorder') {
                  rpcState.reorderCalls.push(input);
                  return { projectId: PROJECT_ID, reorderedCount: 2, lines: [] };
                }
                if (fullPath === 'projects.createFromCrmQuote') {
                  rpcState.createFromCrmQuoteCalls.push(input);
                  return {
                    projectId: PROJECT_ID,
                    budgetCurrency: 'VND',
                    taskIds: [],
                    createdMilestonesCount: 1,
                    createdBudgetLinesCount: 1,
                    playbookRunId: null,
                    playbookTasksCreatedCount: 0,
                    portalLinkId: null,
                  };
                }
                if (fullPath === 'projects.changeOrders.apply') {
                  rpcState.changeOrderApplyCalls.push(input);
                  return {
                    changeOrder: sampleChangeOrder(),
                    projectBudgetAmount: '15000000.00',
                    projectBudgetHours: null,
                    projectTargetOn: null,
                    appliedMilestoneId: null,
                    appliedBudgetLineId: LINE_1_ID,
                  };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') return () => Promise.resolve({});
        return makeProxy([...path, prop]);
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    clientForOrg: () => makeProxy([]),
    queryClient: rpcState.queryClient,
    errorMessage: String,
    getCurrentOrg: () => 'demo-org',
  };
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
const { TooltipProvider } = await import('@ludy/ui/components/tooltip');
await bootstrapDom.teardownScopedDom();

const {
  ProjectBudgetLinesCard,
  buildBudgetLinesCsv,
  buildBudgetLinesXlsx,
  deriveBudgetLineDisplayStatus,
  neutralizeSpreadsheetCell,
} = await import('../src/components/projects/project-budget-lines-card.tsx');
const {
  ProjectBudgetLineImportDialog,
  buildBudgetLineTemplateXlsx,
  isAmbiguousNumericText,
  normalizeImportNumericString,
  parseBudgetLineImportMatrix,
  parseDelimitedText,
  sheetRowsToCellMatrix,
  sheetRowsToMatrix,
} = await import('../src/components/projects/project-budget-line-import-dialog.tsx');
const { ProjectBudgetLineBatchAssignDialog } = await import(
  '../src/components/projects/project-budget-line-batch-assign-dialog.tsx'
);
const { ProjectExpensesCard } = await import(
  '../src/components/projects/project-expenses-card.tsx'
);
const { ProjectMaterialsCard, runMaterialFinanceCostSyncLoop } = await import(
  '../src/components/projects/project-materials-card.tsx'
);
const { ProjectWorkOrdersCard } = await import(
  '../src/components/projects/project-work-orders-card.tsx'
);
const { ProjectWorkOrderFormDialog } = await import(
  '../src/components/projects/project-work-order-form-dialog.tsx'
);
const { ProjectCashAdvancesCard } = await import(
  '../src/components/projects/project-cash-advances-card.tsx'
);
const { QuoteProjectKickoffDialog } = await import(
  '../src/components/projects/quote-project-kickoff-dialog.tsx'
);
const { ProjectChangeOrderApplyDialog } = await import(
  '../src/components/projects/project-change-order-dialogs.tsx'
);

const PROJECT_ID = '01900000-0000-7000-8000-000000037a01';
const LINE_1_ID = '01900000-0000-7000-8000-000000037a11';
const LINE_2_ID = '01900000-0000-7000-8000-000000037a12';
const LINE_3_ID = '01900000-0000-7000-8000-000000037a13';
const LINE_4_ID = '01900000-0000-7000-8000-000000037a14';
const LINE_5_ID = '01900000-0000-7000-8000-000000037a15';
const EXPENSE_1_ID = '01900000-0000-7000-8000-000000037a21';
const MATERIAL_1_ID = '01900000-0000-7000-8000-000000037a31';
const WORK_ORDER_1_ID = '01900000-0000-7000-8000-000000037a41';
const ADVANCE_1_ID = '01900000-0000-7000-8000-000000037a51';
const QUOTE_1_ID = '01900000-0000-7000-8000-000000037a61';
const CO_1_ID = '01900000-0000-7000-8000-000000037a71';

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={rpcState.queryClient}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

function sampleMarginSummary(): ProjectMarginSummary {
  return {
    currency: 'VND',
    hasCostData: true,
    defaultHourlyCostRate: null,
    budgetAmount: '50000000.00',
    laborMinutesTotal: 0,
    laborHoursTotal: '0.00',
    laborCostAmount: '0.0000',
    expenseTotalAmount: '5000000.0000',
    billableExpenseAmount: '0.0000',
    unbilledExpenseAmount: '0.0000',
    expenseCount: 1,
    materialCostAmount: '1000000.0000',
    materialIssueCount: 1,
    hasProvisionalMaterialCost: false,
    totalActualCostAmount: '6000000.0000',
    openAdvanceAmount: '2000000.0000',
    openAdvanceCount: 1,
    committedExposureAmount: '8000000.0000',
    grossMarginAmount: '44000000.0000',
    grossMarginPct: '88.0',
    marginStatus: 'healthy',
    costBurnPct: '12.0',
    costAlertTier: 'none',
    weeklyBurnRateAmount: '1500000.0000',
    estimatedRunwayWeeks: '29.3',
  };
}

function sampleBudgetLineItem(
  overrides: Partial<ProjectBudgetLineVarianceItem> = {},
): ProjectBudgetLineVarianceItem {
  return {
    id: LINE_1_ID,
    projectId: PROJECT_ID,
    code: 'BOQ-01',
    name: 'Dây cáp điện chính',
    category: 'materials',
    unit: 'cuộn',
    plannedQuantity: '10',
    plannedUnitRate: '1000000.0000',
    plannedAmount: '10000000.0000',
    revisedAmount: '10000000.0000',
    currency: 'VND',
    milestoneId: null,
    changeOrderId: null,
    sourceKind: 'manual',
    sourceQuoteLineNo: null,
    alertThresholdPct: 80,
    status: 'active',
    sortOrder: 0,
    note: null,
    createdBy: null,
    createdByDisplayName: null,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    actualExpenseAmount: '3000000.0000',
    actualMaterialAmount: '1000000.0000',
    actualAmount: '4000000.0000',
    committedWorkOrderAmount: '0.0000',
    committedAdvanceAmount: '0.0000',
    committedAmount: '0.0000',
    totalExposureAmount: '4000000.0000',
    remainingAmount: '6000000.0000',
    varianceAmount: '6000000.0000',
    actualUtilizationPct: '40.00',
    exposureUtilizationPct: '40.00',
    varianceStatus: 'healthy',
    expenseCount: 1,
    materialIssueCount: 1,
    openWorkOrderCount: 0,
    openAdvanceCount: 0,
    ...overrides,
  };
}

function sampleVarianceSummary(
  lines: ProjectBudgetLineVarianceItem[],
): ProjectBudgetLineVarianceSummaryResult {
  return {
    projectId: PROJECT_ID,
    projectCurrency: 'VND',
    lines,
    unallocated: {
      laborCostAmount: '0.0000',
      actualExpenseAmount: '1500000.0000',
      actualMaterialAmount: '0.0000',
      actualAmount: '1500000.0000',
      committedWorkOrderAmount: '0.0000',
      committedAdvanceAmount: '500000.0000',
      committedAmount: '500000.0000',
      totalExposureAmount: '2000000.0000',
      expenseCount: 1,
      materialIssueCount: 0,
      openWorkOrderCount: 0,
      openAdvanceCount: 1,
    },
    totals: {
      plannedTotal: '30000000.0000',
      revisedTotal: '32000000.0000',
      laborCostTotal: '0.0000',
      actualExpenseTotal: '18000000.0000',
      actualMaterialTotal: '4000000.0000',
      actualTotal: '22000000.0000',
      committedWorkOrderTotal: '5000000.0000',
      committedAdvanceTotal: '2000000.0000',
      committedTotal: '7000000.0000',
      totalExposureTotal: '29000000.0000',
      remainingTotal: '3000000.0000',
      varianceTotal: '10000000.0000',
      activeLineCount: lines.length,
      lockedLineCount: 0,
      overBudgetLineCount: 2,
      warningLineCount: 1,
      projectBudgetAmount: '50000000.0000',
      budgetAllocationDelta: '18000000.0000',
    },
    byCategory: [],
    marginSummary: sampleMarginSummary(),
  };
}

function sampleChangeOrder(
  overrides: Partial<ProjectChangeOrderItem> = {},
): ProjectChangeOrderItem {
  return {
    id: CO_1_ID,
    projectId: PROJECT_ID,
    seqNo: 1,
    code: 'CO-01',
    title: 'Phát sinh tủ điện phụ',
    description: null,
    amountDelta: '5000000.00',
    currency: 'VND',
    hoursDeltaMinutes: 0,
    scheduleDeltaDays: 0,
    status: 'approved',
    portalLinkId: null,
    approvedVia: 'internal',
    esignEnvelopeId: null,
    decisionNote: null,
    decidedByName: 'Owner',
    decidedByUserId: null,
    decidedAt: '2026-10-10T00:00:00Z',
    appliedMilestoneId: null,
    appliedBy: null,
    appliedAt: null,
    tainted: false,
    createdBy: null,
    createdAt: '2026-10-09T00:00:00Z',
    updatedAt: '2026-10-10T00:00:00Z',
    ...overrides,
  };
}

const flushAsync = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

const domHarness = createScopedDomHarness();

beforeEach(() => {
  rpcState.queryClient.clear();
  rpcState.queryPaths = [];
  rpcState.budgetLinesList = [];
  rpcState.varianceSummary = null;
  rpcState.expensesList = [];
  rpcState.materialsList = [];
  rpcState.workOrdersList = [];
  rpcState.cashAdvancesList = [];
  rpcState.updateLineCalls = [];
  rpcState.bulkUpsertCalls = [];
  rpcState.batchAssignCalls = [];
  rpcState.reorderCalls = [];
  rpcState.createFromCrmQuoteCalls = [];
  rpcState.changeOrderApplyCalls = [];
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('Wave 37A Slice 2: ProjectBudgetLinesCard & 5-state variance pills (#11827)', () => {
  it('derives all 5 display statuses deterministically using decimal.js without float drift', () => {
    expect(
      deriveBudgetLineDisplayStatus({
        varianceStatus: 'no_budget',
        actualAmount: '0.0000',
        revisedAmount: '0.0000',
      }),
    ).toBe('no_budget');
    expect(
      deriveBudgetLineDisplayStatus({
        varianceStatus: 'healthy',
        actualAmount: '4000000.0000',
        revisedAmount: '10000000.0000',
      }),
    ).toBe('under');
    expect(
      deriveBudgetLineDisplayStatus({
        varianceStatus: 'warning',
        actualAmount: '8500000.0000',
        revisedAmount: '10000000.0000',
      }),
    ).toBe('warning');
    expect(
      deriveBudgetLineDisplayStatus({
        varianceStatus: 'over_budget',
        actualAmount: '8000000.0000',
        revisedAmount: '10000000.0000',
      }),
    ).toBe('over_committed');
    expect(
      deriveBudgetLineDisplayStatus({
        varianceStatus: 'over_budget',
        actualAmount: '11000000.0000',
        revisedAmount: '10000000.0000',
      }),
    ).toBe('over_budget');
  });

  it('hides card for non-managers and renders 6-KPI strip, all 5 status pills, advisorSlot, and min-h-11 targets for managers', () => {
    const hiddenHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetLinesCard projectId={PROJECT_ID} canManage={false} canView={false} />,
      ),
    );
    expect(hiddenHtml).toBe('');

    const lines = [
      sampleBudgetLineItem({ id: LINE_1_ID, code: 'BOQ-01', varianceStatus: 'no_budget', revisedAmount: '0.0000', actualAmount: '0.0000' }),
      sampleBudgetLineItem({ id: LINE_2_ID, code: 'BOQ-02', varianceStatus: 'healthy', actualAmount: '2000000.0000', revisedAmount: '10000000.0000' }),
      sampleBudgetLineItem({ id: LINE_3_ID, code: 'BOQ-03', varianceStatus: 'warning', actualAmount: '8500000.0000', revisedAmount: '10000000.0000', exposureUtilizationPct: '85.00' }),
      sampleBudgetLineItem({ id: LINE_4_ID, code: 'BOQ-04', varianceStatus: 'over_budget', actualAmount: '7000000.0000', committedAmount: '4000000.0000', revisedAmount: '10000000.0000', exposureUtilizationPct: '110.00' }),
      sampleBudgetLineItem({ id: LINE_5_ID, code: 'BOQ-05', varianceStatus: 'over_budget', actualAmount: '12000000.0000', revisedAmount: '10000000.0000', remainingAmount: '-2000000.0000', exposureUtilizationPct: '120.00' }),
    ];
    const summary = sampleVarianceSummary(lines);

    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetLinesCard
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Nhà xưởng A', status: 'active' }}
          canManage
          canView
          projectCurrency="VND"
          initialVarianceSummary={summary}
          advisorSlot={<div data-testid="wave37a-s3-advisor-slot">Vy BOQ slot</div>}
        />,
      ),
    );

    expect(viHtml).toContain('data-testid="project-budget-lines-card"');
    expect(viHtml).toContain('data-testid="budget-lines-kpi-strip"');
    expect(viHtml).toContain('data-testid="budget-lines-kpi-planned"');
    expect(viHtml).toContain('data-testid="budget-lines-kpi-revised"');
    expect(viHtml).toContain('data-testid="budget-lines-kpi-actual"');
    expect(viHtml).toContain('data-testid="budget-lines-kpi-committed"');
    expect(viHtml).toContain('data-testid="budget-lines-kpi-remaining"');
    expect(viHtml).toContain('data-testid="budget-lines-kpi-untagged"');
    expect(viHtml).toContain('data-testid="wave37a-s3-advisor-slot"');
    expect(viHtml).toContain('Chưa đặt dự toán');
    expect(viHtml).toContain('Trong dự toán');
    expect(viHtml).toContain('Cảnh báo');
    expect(viHtml).toContain('Vượt cam kết');
    expect(viHtml).toContain('Vượt dự toán');
    expect(viHtml).toContain('min-h-11');
  });

  it('triggers projects.budgetLines.reorder on move-down and sends only changed fields when editing a line', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const lines = [
      sampleBudgetLineItem({ id: LINE_1_ID, code: 'BOQ-01', sortOrder: 0, note: 'Ghi chú cũ' }),
      sampleBudgetLineItem({ id: LINE_2_ID, code: 'BOQ-02', sortOrder: 1 }),
    ];
    const summary = sampleVarianceSummary(lines);

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'en',
          <ProjectBudgetLinesCard
            projectId={PROJECT_ID}
            project={{ id: PROJECT_ID, name: 'Warehouse A', status: 'active' }}
            canManage
            canView
            projectCurrency="VND"
            initialVarianceSummary={summary}
          />,
        ),
      );
      await flushAsync();
    });

    const moveDownBtn = container.querySelector(`[data-testid="budget-line-move-down-${LINE_1_ID}"]`);
    expect(moveDownBtn).not.toBeNull();
    await act(async () => {
      moveDownBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(rpcState.reorderCalls).toHaveLength(1);
    expect(rpcState.reorderCalls[0]?.orderedIds).toEqual([LINE_2_ID, LINE_1_ID]);

    // Open Edit dialog and change only the name: plannedAmount and revisedAmount must be omitted!
    const editBtn = container.querySelector(`[data-testid="budget-line-edit-${LINE_1_ID}"]`);
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const nameInput = container.querySelector('[data-testid="budget-line-name-input"]');
    expect(nameInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(nameInput!, 'Dây cáp điện nâng cấp');
      await flushAsync();
    });

    const form = nameInput!.closest('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(rpcState.updateLineCalls).toHaveLength(1);
    expect(rpcState.updateLineCalls[0]?.name).toBe('Dây cáp điện nâng cấp');
    expect('plannedAmount' in (rpcState.updateLineCalls[0] ?? {})).toBe(false);
    expect('revisedAmount' in (rpcState.updateLineCalls[0] ?? {})).toBe(false);

    // Re-open Edit dialog and clear plannedAmount while qty & rate exist: both plannedQuantity and plannedUnitRate must be sent so server recomputes plannedAmount
    const editBtn2 = container.querySelector(`[data-testid="budget-line-edit-${LINE_1_ID}"]`);
    expect(editBtn2).not.toBeNull();
    await act(async () => {
      editBtn2!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const plannedInput = container.querySelector('[data-testid="budget-line-planned-amount-input"]');
    expect(plannedInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(plannedInput!, '');
      await flushAsync();
    });

    const form2 = plannedInput!.closest('form');
    expect(form2).not.toBeNull();
    await act(async () => {
      form2!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(rpcState.updateLineCalls).toHaveLength(2);
    expect(rpcState.updateLineCalls[1]?.plannedQuantity).toBe('10');
    expect(rpcState.updateLineCalls[1]?.plannedUnitRate).toBe('1000000.0000');
    expect('plannedAmount' in (rpcState.updateLineCalls[1] ?? {})).toBe(false);
  });
});

describe('Wave 37A Slice 2: Formula-safe CSV & XLSX Export (#11827)', () => {
  it('neutralizes = + - @ \\t \\r formula prefixes in text cells while keeping signed numeric amounts parseable in CSV and XLSX', async () => {
    expect(neutralizeSpreadsheetCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(neutralizeSpreadsheetCell('+1+2')).toBe("'+1+2");
    expect(neutralizeSpreadsheetCell('-500000.0000')).toBe("'-500000.0000");
    expect(neutralizeSpreadsheetCell('@CMD')).toBe("'@CMD");
    expect(neutralizeSpreadsheetCell('\t=1')).toBe("'\t=1");
    expect(neutralizeSpreadsheetCell('\r=1')).toBe("'\r=1");
    expect(neutralizeSpreadsheetCell('  =HYPERLINK("x")')).toBe("'  =HYPERLINK(\"x\")");
    expect(neutralizeSpreadsheetCell('BOQ-01')).toBe('BOQ-01');

    const dangerousLine = sampleBudgetLineItem({
      id: LINE_1_ID,
      code: '=HYPERLINK("http://evil")',
      name: '+CMD("calc")',
      unit: '-1+1',
      note: '@IMPORTXML("http://evil")',
      remainingAmount: '-250000.0000',
    });
    const summary = sampleVarianceSummary([dangerousLine]);
    const labels = {
      sheetName: 'BOQ Budget',
      headers: {
        code: 'Code',
        name: 'Line name',
        category: 'Category',
        unit: 'Unit',
        planned: 'Planned',
        revised: 'Revised',
        actual: 'Actual',
        committed: 'Committed',
        remaining: 'Remaining',
        utilizationPct: 'Utilization %',
        status: 'Status',
        note: 'Note',
      },
      categoryLabels: en.projects.budgetLines.categories,
      statusLabels: en.projects.budgetLines.statuses,
      untaggedLabel: 'Untagged',
      totalsLabel: 'Project total',
    };

    const csv = buildBudgetLinesCsv(summary, labels);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"\'=HYPERLINK(""http://evil"")"');
    expect(csv).toContain("'+CMD");
    expect(csv).toContain("'-1+1");
    // System-generated signed decimal in numeric col 8 remains a clean number
    expect(csv).toContain(',-250000.0000,');
    expect(csv).not.toContain("'-250000.0000");

    const xlsxBytes = buildBudgetLinesXlsx(summary, labels);
    const parsedBack = await readFirstSheet(xlsxBytes, { refuseMacros: true, refuseFormulas: true });
    const matrix = sheetRowsToMatrix(parsedBack);
    expect(matrix[0]?.[0]).toBe('Code');
    expect(matrix[1]?.[0]).toBe("'=HYPERLINK(\"http://evil\")");
    expect(matrix[1]?.[1]).toBe("'+CMD(\"calc\")");
    expect(matrix[1]?.[3]).toBe("'-1+1");
    expect(matrix[1]?.[8]).toBe('-250000.0000');
    expect(matrix[1]?.[11]).toBe("'@IMPORTXML(\"http://evil\")");
  });
});

describe('Wave 37A Slice 2: ProjectBudgetLineImportDialog & Client-Side XLSX Guards (#11827)', () => {
  it('preserves canonical decimals (1.125, 0.500), handles VI/EN template round-trip, omits absent columns on partial re-import, and refuses macro/formula workbooks', async () => {
    // Canonical numbers & pasted decimals never inflate 1000x
    expect(normalizeImportNumericString('1.125', true)).toBe('1.125');
    expect(normalizeImportNumericString('1.125', false)).toBe('1.125');
    expect(normalizeImportNumericString('0.500', false)).toBe('0.500');
    expect(normalizeImportNumericString('0,500', false)).toBe('0.500');
    expect(normalizeImportNumericString('1.500.000', false)).toBe('1500000');
    expect(normalizeImportNumericString('12,500,000', false)).toBe('12500000');
    expect(normalizeImportNumericString('500.000,25', false)).toBe('500000.25');

    // Ambiguous pasted/CSV single-group numbers (500.000 / 1.500 / 500,000) are rejected across quantity, rate, and amount
    expect(isAmbiguousNumericText('500.000', false)).toBe(true);
    expect(isAmbiguousNumericText('1.500', false)).toBe(true);
    expect(isAmbiguousNumericText('500,000', false)).toBe(true);
    expect(isAmbiguousNumericText('500.000', true)).toBe(false);
    expect(isAmbiguousNumericText('1.500', true)).toBe(false);
    expect(isAmbiguousNumericText('0.500', false)).toBe(false);
    expect(isAmbiguousNumericText('1.500.000', false)).toBe(false);

    const ambiguousTsv = [
      'Code\tLine name\tQuantity\tUnit rate\tPlanned amount',
      'BOQ-AMB1\tSingle dot money\t\t\t500.000',
      'BOQ-AMB2\tSingle comma rate\t2\t500,000\t',
      'BOQ-AMB3\tSingle dot quantity\t1.500\t500000\t',
    ].join('\n');
    const ambiguousRows = parseBudgetLineImportMatrix(parseDelimitedText(ambiguousTsv));
    expect(ambiguousRows).toHaveLength(3);
    expect(ambiguousRows[0]?.errors).toContain('ambiguousNumber');
    expect(ambiguousRows[0]?.item).toBeNull();
    expect(ambiguousRows[1]?.errors).toContain('ambiguousNumber');
    expect(ambiguousRows[1]?.resolvedPlannedAmount).toBeNull();
    expect(ambiguousRows[1]?.item).toBeNull();
    expect(ambiguousRows[2]?.errors).toContain('ambiguousNumber');
    expect(ambiguousRows[2]?.resolvedPlannedAmount).toBeNull();
    expect(ambiguousRows[2]?.item).toBeNull();

    // Vietnamese headers including "Dự toán gốc" & "Cảnh báo %" + "Công tác / Di chuyển"
    const tsv = [
      'Mã\tTên hạng mục\tNhóm chi phí\tĐVT\tKhối lượng\tĐơn giá\tDự toán gốc\tCảnh báo %\tGhi chú',
      'BOQ-01\tDây điện\tVật tư\tcuộn\t10\t1.500.000\t\t80\tĐợt 1',
      'BOQ-02\tThi công điện\tThầu phụ\tgói\t\t\t12,500,000\t90\t',
      'BOQ-03\tChi phí đi lại\tCông tác / Di chuyển\tlượt\t\t\t2.000.000\t85\t',
      'boq-01\tTrùng mã\tKhác\t\t\t\t1000000\t\t',
    ].join('\n');

    const rows = parseBudgetLineImportMatrix(parseDelimitedText(tsv));
    expect(rows).toHaveLength(4);
    expect(rows[0]?.errors).toEqual([]);
    expect(rows[0]?.category).toBe('materials');
    expect(rows[0]?.resolvedPlannedAmount).toBe('15000000.0000');
    expect(rows[1]?.errors).toEqual([]);
    expect(rows[1]?.category).toBe('subcontractor');
    expect(rows[1]?.resolvedPlannedAmount).toBe('12500000.0000');
    expect(rows[1]?.alertThresholdPct).toBe(90);
    expect(rows[2]?.errors).toEqual([]);
    expect(rows[2]?.category).toBe('travel');
    expect(rows[2]?.resolvedPlannedAmount).toBe('2000000.0000');
    expect(rows[3]?.errors).toContain('duplicateCode');

    // Partial re-import (Code, Name, Planned amount only) omits absent columns & inherits existing category
    const partialCsv = ['Code,Line name,Planned amount', 'BOQ-01,Updated name,9000000'].join('\n');
    const partialRows = parseBudgetLineImportMatrix(parseDelimitedText(partialCsv), {
      existingLines: [{ code: 'BOQ-01', category: 'equipment' }],
    });
    expect(partialRows).toHaveLength(1);
    expect(partialRows[0]?.errors).toEqual([]);
    expect(partialRows[0]?.item?.category).toBe('equipment');
    expect('unit' in (partialRows[0]?.item ?? {})).toBe(false);
    expect('note' in (partialRows[0]?.item ?? {})).toBe(false);
    expect('plannedQuantity' in (partialRows[0]?.item ?? {})).toBe(false);
    expect('alertThresholdPct' in (partialRows[0]?.item ?? {})).toBe(false);

    // Template XLSX round-trip in both VI and EN
    for (const lang of ['vi', 'en'] as const) {
      const msg = lang === 'vi' ? viMessages.projects.budgetLines : en.projects.budgetLines;
      const tplBytes = buildBudgetLineTemplateXlsx({
        sheetName: msg.import.templateSheetName,
        headers: [
          msg.columns.code,
          msg.columns.name,
          msg.columns.category,
          msg.columns.unit,
          msg.columns.quantity,
          msg.columns.unitRate,
          msg.columns.plannedAmount,
          msg.columns.threshold,
          msg.columns.note,
        ],
        sampleRow: ['BOQ-T1', 'Gói mẫu', 'materials', 'tấn', '1.25', '1000000', '', '75', ''],
      });
      const sheet = await readFirstSheet(tplBytes, { refuseMacros: true, refuseFormulas: true });
      const parsedTpl = parseBudgetLineImportMatrix(sheetRowsToCellMatrix(sheet));
      expect(parsedTpl).toHaveLength(1);
      expect(parsedTpl[0]?.errors).toEqual([]);
      expect(parsedTpl[0]?.plannedQuantity).toBe('1.25');
      expect(parsedTpl[0]?.resolvedPlannedAmount).toBe('1250000.0000');
      expect(parsedTpl[0]?.alertThresholdPct).toBe(75);
    }

    // Numeric XLSX cells preserve exact decimals (1.125), strip Excel binary64 float noise
    // (1.1000000000000001 -> 1.1, 2.2999999999999998 -> 2.3), expand scientific notation (1.5E+7),
    // and still reject genuine excess decimal precision (1.1234567).
    expect(normalizeImportNumericString('1.1000000000000001', true)).toBe('1.1');
    expect(normalizeImportNumericString('2.2999999999999998', true)).toBe('2.3');
    expect(normalizeImportNumericString('1.5E+7', true)).toBe('15000000');
    expect(normalizeImportNumericString('1.1234567', true)).toBe('1.1234567');

    const encoder = new TextEncoder();
    const numericXlsx = zipStored([
      {
        name: 'xl/worksheets/sheet1.xml',
        data: encoder.encode(
          '<worksheet><sheetData>' +
            '<row r="1"><c r="A1" t="inlineStr"><is><t>Code</t></is></c><c r="B1" t="inlineStr"><is><t>Line name</t></is></c><c r="C1" t="inlineStr"><is><t>Quantity</t></is></c><c r="D1" t="inlineStr"><is><t>Unit rate</t></is></c><c r="E1" t="inlineStr"><is><t>Planned amount</t></is></c></row>' +
            '<row r="2"><c r="A2" t="inlineStr"><is><t>BOQ-N1</t></is></c><c r="B2" t="inlineStr"><is><t>Thép</t></is></c><c r="C2" t="n"><v>1.125</v></c><c r="D2" t="n"><v>2000000</v></c></row>' +
            '<row r="3"><c r="A3" t="inlineStr"><is><t>BOQ-N2</t></is></c><c r="B3" t="inlineStr"><is><t>Cáp 1.1</t></is></c><c r="C3" t="n"><v>1.1000000000000001</v></c><c r="D3" t="n"><v>1000000</v></c></row>' +
            '<row r="4"><c r="A4" t="inlineStr"><is><t>BOQ-N3</t></is></c><c r="B4" t="inlineStr"><is><t>Ống 2.3</t></is></c><c r="C4" t="n"><v>2.2999999999999998</v></c><c r="D4" t="n"><v>1000000</v></c></row>' +
            '<row r="5"><c r="A5" t="inlineStr"><is><t>BOQ-N4</t></is></c><c r="B5" t="inlineStr"><is><t>Gói lớn</t></is></c><c r="E5" t="n"><v>1.5E+7</v></c></row>' +
            '</sheetData></worksheet>',
        ),
      },
    ]);
    const numericSheet = await readFirstSheet(numericXlsx, { refuseMacros: true, refuseFormulas: true });
    const numericParsed = parseBudgetLineImportMatrix(sheetRowsToCellMatrix(numericSheet));
    expect(numericParsed).toHaveLength(4);
    expect(numericParsed[0]?.errors).toEqual([]);
    expect(numericParsed[0]?.plannedQuantity).toBe('1.125');
    expect(numericParsed[0]?.resolvedPlannedAmount).toBe('2250000.0000');
    expect(numericParsed[1]?.errors).toEqual([]);
    expect(numericParsed[1]?.plannedQuantity).toBe('1.1');
    expect(numericParsed[1]?.resolvedPlannedAmount).toBe('1100000.0000');
    expect(numericParsed[2]?.errors).toEqual([]);
    expect(numericParsed[2]?.plannedQuantity).toBe('2.3');
    expect(numericParsed[2]?.resolvedPlannedAmount).toBe('2300000.0000');
    expect(numericParsed[3]?.errors).toEqual([]);
    expect(numericParsed[3]?.resolvedPlannedAmount).toBe('15000000.0000');

    // Macro workbook is rejected
    const macroZip = zipStored([
      { name: 'xl/vbaProject.bin', data: encoder.encode('macro') },
      { name: 'xl/worksheets/sheet1.xml', data: encoder.encode('<worksheet><sheetData/></worksheet>') },
    ]);
    await expect(
      readFirstSheet(macroZip, { refuseMacros: true, refuseFormulas: true }),
    ).rejects.toMatchObject({ name: 'XlsxError', reason: 'macro' } satisfies Partial<XlsxError>);

    // Formula workbook is rejected
    const formulaZip = zipStored([
      {
        name: 'xl/worksheets/sheet1.xml',
        data: encoder.encode(
          '<worksheet><sheetData><row r="1"><c r="A1"><f>SUM(B1:B2)</f><v>10</v></c></row></sheetData></worksheet>',
        ),
      },
    ]);
    await expect(
      readFirstSheet(formulaZip, { refuseMacros: true, refuseFormulas: true }),
    ).rejects.toMatchObject({ name: 'XlsxError', reason: 'formula' } satisfies Partial<XlsxError>);
  });

  it('keeps stable source row indices across two consecutive removals and submits remaining canonical seeded rows', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBudgetLineImportDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_ID}
            projectCurrency="VND"
            initialRows={[
              { code: 'BOQ-01', name: 'Dòng 1', category: 'materials', plannedAmount: '1000000' },
              { code: 'BOQ-02', name: 'Dòng 2', category: 'materials', plannedAmount: '2000000' },
              {
                code: 'BOQ-03',
                name: 'Dòng 3',
                category: 'materials',
                plannedQuantity: '1.125',
                plannedUnitRate: '1000000',
              },
            ]}
          />,
        ),
      );
      await flushAsync();
    });

    // Row 2 (BOQ-01) and Row 3 (BOQ-02) removed consecutively; Row 4 (BOQ-03) stays intact
    const removeRow2 = container.querySelector('[data-testid="budget-line-import-remove-2"]');
    expect(removeRow2).not.toBeNull();
    await act(async () => {
      removeRow2!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const removeRow3 = container.querySelector('[data-testid="budget-line-import-remove-3"]');
    expect(removeRow3).not.toBeNull();
    await act(async () => {
      removeRow3!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const submitBtn = container.querySelector('[data-testid="budget-line-import-submit-btn"]');
    expect(submitBtn).not.toBeNull();
    expect(submitBtn?.disabled).toBe(false);
    await act(async () => {
      submitBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(rpcState.bulkUpsertCalls).toHaveLength(1);
    const items = rpcState.bulkUpsertCalls[0]?.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]?.code).toBe('BOQ-03');
    expect(items[0]?.plannedQuantity).toBe('1.125');
  });
});

describe('Wave 37A Slice 2: ProjectBudgetLineBatchAssignDialog (#11827)', () => {
  it('fires 0 queries while closed and submits selected untagged items to batchAssign when open', async () => {
    const closedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetLineBatchAssignDialog
          open={false}
          onOpenChange={() => undefined}
          projectId={PROJECT_ID}
          projectCurrency="VND"
          budgetLines={[sampleBudgetLineItem()]}
        />,
      ),
    );
    expect(closedHtml).toBe('');
    expect(rpcState.queryPaths).toEqual([]);

    rpcState.expensesList = [
      {
        id: EXPENSE_1_ID,
        projectId: PROJECT_ID,
        budgetLineId: null,
        category: 'contractor',
        title: 'Chi phí thuê cẩu',
        vendorName: 'Cẩu ABC',
        incurredOn: '2026-10-12',
        amount: '3000000.0000',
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
        canManage: true,
        createdAt: '2026-10-12T00:00:00Z',
        updatedAt: '2026-10-12T00:00:00Z',
      },
    ];

    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectBudgetLineBatchAssignDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_ID}
            projectCurrency="VND"
            budgetLines={[sampleBudgetLineItem()]}
            initialSuggestions={[
              { kind: 'expense', id: EXPENSE_1_ID, suggestedBudgetLineId: LINE_1_ID },
            ]}
          />,
        ),
      );
      await flushAsync();
    });

    const submitBtn = container.querySelector('[data-testid="batch-assign-submit-btn"]');
    expect(submitBtn).not.toBeNull();
    await act(async () => {
      submitBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(rpcState.batchAssignCalls).toHaveLength(1);
    expect(rpcState.batchAssignCalls[0]?.budgetLineId).toBe(LINE_1_ID);
    expect(rpcState.batchAssignCalls[0]?.items).toEqual([{ kind: 'expense', id: EXPENSE_1_ID }]);
  });
});

describe('Wave 37A Slice 2: Cost Line Pickers, Badges & Material Sync Cursor Loop (#11827)', () => {
  it('runs cursor pagination loop across >200 material provisional items until hasMore is false', async () => {
    const receivedCursors: Array<ProjectMaterialSyncCursor | undefined> = [];
    const responses: ProjectMaterialSyncFinanceCostsResult[] = [
      {
        projectId: PROJECT_ID,
        checkedCount: 200,
        processedCount: 200,
        updatedCount: 150,
        finalizedCount: 120,
        stillProvisionalCount: 80,
        hasMore: true,
        nextCursor: { issuedOn: '2026-10-05', id: MATERIAL_1_ID },
        remainingProvisionalCount: 45,
        marginSummary: sampleMarginSummary(),
      },
      {
        projectId: PROJECT_ID,
        checkedCount: 45,
        processedCount: 45,
        updatedCount: 30,
        finalizedCount: 45,
        stillProvisionalCount: 0,
        hasMore: false,
        nextCursor: null,
        remainingProvisionalCount: 0,
        marginSummary: sampleMarginSummary(),
      },
    ];

    let callIndex = 0;
    const result = await runMaterialFinanceCostSyncLoop(
      async (input) => {
        receivedCursors.push(input.cursor);
        return responses[callIndex++]!;
      },
      { projectId: PROJECT_ID },
    );

    expect(receivedCursors).toEqual([
      undefined,
      { issuedOn: '2026-10-05', id: MATERIAL_1_ID },
    ]);
    expect(result.batches).toBe(2);
    expect(result.processedCount).toBe(245);
    expect(result.updatedCount).toBe(180);
    expect(result.finalizedCount).toBe(165);
    expect(result.remainingProvisionalCount).toBe(0);
    expect(result.stoppedEarly).toBe(false);
  });

  it('renders BOQ line code badges on Expenses, Materials, Work Orders, Cash Advances and optional picker in Work Order Form', () => {
    const boqLines = [sampleBudgetLineItem({ id: LINE_1_ID, code: 'BOQ-MAT-01', name: 'Vật tư điện' })];

    const expenseList: ProjectExpenseListResult = {
      projectId: PROJECT_ID,
      projectCurrency: 'VND',
      defaultHourlyCostRate: null,
      expenses: [
        {
          id: EXPENSE_1_ID,
          projectId: PROJECT_ID,
          budgetLineId: LINE_1_ID,
          category: 'equipment',
          title: 'Mua kìm bấm cốt',
          vendorName: null,
          incurredOn: '2026-10-05',
          amount: '500000.0000',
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
          canManage: true,
          createdAt: '2026-10-05T00:00:00Z',
          updatedAt: '2026-10-05T00:00:00Z',
        },
      ],
      totalCount: 1,
      hasMore: false,
      canManageProject: true,
      canWrite: true,
      marginSummary: sampleMarginSummary(),
    };
    rpcState.queryClient.setQueryData(
      [
        'orpc',
        'projects',
        'expenses',
        'list',
        { projectId: PROJECT_ID, limit: PROJECT_EXPENSE_LIST_LIMIT, offset: 0 },
      ],
      expenseList,
    );
    const expHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensesCard
          projectId={PROJECT_ID}
          canManage
          canView
          financeEnabled={false}
          budgetLines={boqLines}
        />,
      ),
    );
    expect(expHtml).toContain(`data-testid="expense-budget-line-badge-${EXPENSE_1_ID}"`);
    expect(expHtml).toContain('BOQ-MAT-01');

    const matHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMaterialsCard
          projectId={PROJECT_ID}
          canManage
          canView
          financeEnabled={false}
          budgetLines={boqLines}
          initialListData={{
            projectId: PROJECT_ID,
            projectCurrency: 'VND',
            items: [
              {
                id: MATERIAL_1_ID,
                projectId: PROJECT_ID,
                taskId: null,
                milestoneId: null,
                budgetLineId: LINE_1_ID,
                sourceKind: 'manual',
                financeStockItemId: null,
                financeWarehouseId: null,
                financeStockMoveId: null,
                financeProposalId: null,
                itemCode: 'CAP-01',
                itemName: 'Cáp đồng',
                unit: 'cuộn',
                issuedOn: '2026-10-05',
                quantity: '5',
                returnedQuantity: '0',
                netQuantity: '5',
                unitCost: '200000.0000',
                unitCostProvisional: false,
                netCostAmount: '1000000.0000',
                currency: 'VND',
                status: 'issued',
                note: null,
                returnCount: 0,
                createdBy: null,
                createdByDisplayName: null,
                canManage: true,
                createdAt: '2026-10-05T00:00:00Z',
                updatedAt: '2026-10-05T00:00:00Z',
              },
            ],
            totalCount: 1,
            hasMore: false,
            summary: {
              totalIssuedCount: 1,
              activeIssueCount: 1,
              totalNetCostAmount: '1000000.0000',
              provisionalCount: 0,
              hasProvisionalCost: false,
              manualCount: 1,
              financeStockCount: 0,
            },
            canManageProject: true,
            canWrite: true,
            canDirectStockWrite: false,
            marginSummary: sampleMarginSummary(),
          }}
        />,
      ),
    );
    expect(matHtml).toContain(`data-testid="material-budget-line-badge-${MATERIAL_1_ID}"`);
    expect(matHtml).toContain('BOQ-MAT-01');

    const woItem: ProjectWorkOrderItem = {
      id: WORK_ORDER_1_ID,
      projectId: PROJECT_ID,
      taskId: null,
      milestoneId: null,
      budgetLineId: LINE_1_ID,
      vendorPartyId: null,
      vendorName: 'Đội thi công Nam',
      vendorKind: 'person',
      vendorContact: null,
      vendorTaxCode: null,
      title: 'Lắp đặt tủ điện',
      scopeMd: null,
      agreedAmount: '4000000.0000',
      currency: 'VND',
      vatRate: 'KCT',
      dueOn: '2026-10-20',
      status: 'sent',
      acceptedAmount: null,
      acceptedVatAmount: null,
      acceptedAt: null,
      acceptedBy: null,
      expenseId: null,
      financeProposalId: null,
      payableStatus: 'none',
      hasActiveLink: true,
      linkExpiresAt: '2026-11-01T00:00:00Z',
      linkRevokedAt: null,
      latestRoundNo: 0,
      latestClaimedAmount: null,
      pitReminderRequired: true,
      createdBy: null,
      createdAt: '2026-10-05T00:00:00Z',
      updatedAt: '2026-10-05T00:00:00Z',
    };
    const woCardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrdersCard
          projectId={PROJECT_ID}
          canManage
          canView
          budgetLines={boqLines}
          initialListData={{
            projectId: PROJECT_ID,
            financeEnabled: false,
            items: [woItem],
            total: 1,
            summary: {
              totalCount: 1,
              openCount: 1,
              submittedCount: 0,
              acceptedCount: 0,
              agreedTotalByCurrency: { VND: '4000000.0000', USD: '0.0000', EUR: '0.0000' },
              acceptedTotalByCurrency: { VND: '0.0000', USD: '0.0000', EUR: '0.0000' },
            },
          }}
        />,
      ),
    );
    expect(woCardHtml).toContain(`data-testid="work-order-budget-line-badge-${WORK_ORDER_1_ID}"`);
    expect(woCardHtml).toContain('BOQ-MAT-01');

    const woDialogHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrderFormDialog
          open
          onOpenChange={() => undefined}
          projectId={PROJECT_ID}
          projectCurrency="VND"
          financeEnabled={false}
          budgetLines={boqLines}
          editingWorkOrder={null}
        />,
      ),
    );
    expect(woDialogHtml).toContain('data-testid="work-order-budget-line-select"');
    expect(woDialogHtml).toContain('BOQ-MAT-01');

    const advHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCashAdvancesCard
          projectId={PROJECT_ID}
          canManage
          canView
          financeEnabled={false}
          budgetLines={boqLines}
          initialListData={{
            projectId: PROJECT_ID,
            projectCurrency: 'VND',
            items: [
              {
                id: ADVANCE_1_ID,
                projectId: PROJECT_ID,
                taskId: null,
                milestoneId: null,
                budgetLineId: LINE_1_ID,
                recipientUserId: null,
                recipientPartyId: null,
                recipientName: 'Nguyễn Văn B',
                advanceDate: '2026-10-05',
                dueDate: '2026-10-20',
                amount: '2000000.0000',
                currency: 'VND',
                purpose: 'Tạm ứng mua vật tư phụ',
                note: null,
                status: 'open',
                settledExpenseAmount: '0.0000',
                returnedCashAmount: '0.0000',
                openRemainingAmount: '2000000.0000',
                overspendReimbursedAmount: '0.0000',
                settlementCount: 0,
                unbridgedReceiptCount: 0,
                unbridgedCashReturnCount: 0,
                isOverdue: false,
                financeAdvanceId: null,
                financeAdvanceProposalId: null,
                createdBy: null,
                createdByDisplayName: null,
                canManage: true,
                createdAt: '2026-10-05T00:00:00Z',
                updatedAt: '2026-10-05T00:00:00Z',
              },
            ],
            totalCount: 1,
            hasMore: false,
            summary: {
              totalAdvancedAmount: '2000000.0000',
              totalSettledExpenseAmount: '0.0000',
              totalReturnedCashAmount: '0.0000',
              totalOverspendAmount: '0.0000',
              openAdvanceAmount: '2000000.0000',
              openAdvanceCount: 1,
              overdueOpenCount: 0,
            },
            linkedExpenseIds: [],
            canManageProject: true,
            canWrite: true,
            marginSummary: sampleMarginSummary(),
          }}
        />,
      ),
    );
    expect(advHtml).toContain(`data-testid="cash-advance-budget-line-badge-${ADVANCE_1_ID}"`);
    expect(advHtml).toContain(`data-testid="cash-advance-edit-btn-${ADVANCE_1_ID}"`);
    expect(advHtml).toContain('BOQ-MAT-01');
  });

  it('supports createBudgetLinesFromQuote checkbox in QuoteProjectKickoffDialog and budgetLineAction in Change Order Apply modal', async () => {
    const kickoffHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <QuoteProjectKickoffDialog
          open
          onOpenChange={() => undefined}
          slug="demo-org"
          quote={{
            id: QUOTE_1_ID,
            dealTitle: 'Gói thi công điện nhẹ',
            partyName: 'Công ty Minh Long',
            number: 'BG-2026-01',
            revision: 1,
            status: 'accepted',
            currency: 'VND',
            subtotal: '20000000.00',
            total: '20000000.00',
            lines: [
              {
                lineNo: 1,
                kind: 'item',
                description: 'Lắp đặt cáp mạng',
                quantity: '1',
                unit: 'gói',
                unitPrice: '20000000.00',
                discountPercent: '0',
                vatRate: 'KCT',
                amount: '20000000.00',
                vatAmount: '0.00',
                stockItemId: null,
                selected: true,
              },
            ],
          }}
        />,
      ),
    );
    expect(kickoffHtml).toContain('data-testid="quote-kickoff-budget-lines-toggle"');

    // Change Order Apply modal renders budgetLineAction selector and blocks negative line adjustment
    const boqLines = [
      sampleBudgetLineItem({
        id: LINE_1_ID,
        code: 'BOQ-01',
        name: 'Vật tư điện',
        revisedAmount: '3000000.0000',
      }),
    ];
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectChangeOrderApplyDialog
            open
            onOpenChange={() => undefined}
            project={{
              id: PROJECT_ID,
              name: 'Dự án A',
              status: 'active',
              visibility: 'org',
              targetOn: '2026-12-01',
            }}
            currency="VND"
            currentBudgetAmount="10000000.00"
            currentBudgetHours={null}
            changeOrder={sampleChangeOrder({ amountDelta: '-4000000.00' })}
            budgetLines={boqLines}
          />,
        ),
      );
      await flushAsync();
    });

    const modeSelect = container.querySelector('[data-testid="change-order-apply-budget-line-mode"]');
    expect(modeSelect).not.toBeNull();
    await act(async () => {
      for (const opt of modeSelect!.options) opt.selected = opt.value === 'adjust_existing';
      modeSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const lineSelect = container.querySelector('[data-testid="change-order-apply-budget-line-select"]');
    expect(lineSelect).not.toBeNull();
    await act(async () => {
      for (const opt of lineSelect!.options) opt.selected = opt.value === LINE_1_ID;
      lineSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const confirmBtn = container.querySelector('[data-testid="change-order-apply-confirm"]');
    expect(confirmBtn?.disabled).toBe(true);
  });
});

describe('Wave 37A Slice 2: VI/EN i18n parity, hygiene & kernel error codes (#11827)', () => {
  function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    if (typeof obj === 'string') {
      out[prefix] = obj;
      return out;
    }
    if (typeof obj === 'object' && obj !== null) {
      for (const [k, v] of Object.entries(obj)) {
        const nextPrefix = prefix ? `${prefix}.${k}` : k;
        Object.assign(out, flattenStrings(v, nextPrefix));
      }
    }
    return out;
  }

  it('maintains 100% VI/EN parity with zero em/en dashes and zero assistant wording', () => {
    const viBoq = flattenStrings(viMessages.projects.budgetLines, 'projects.budgetLines');
    const enBoq = flattenStrings(en.projects.budgetLines, 'projects.budgetLines');
    expect(Object.keys(viBoq).sort()).toEqual(Object.keys(enBoq).sort());

    const forbidden = /\u2014|\u2013|trợ lý|assistant/i;
    for (const [key, val] of [...Object.entries(viBoq), ...Object.entries(enBoq)]) {
      expect(val, `forbidden text in ${key}`).not.toMatch(forbidden);
    }

    expect(Object.keys(viMessages.projects.expenses).sort()).toEqual(
      Object.keys(en.projects.expenses).sort(),
    );
    expect(Object.keys(viMessages.projects.cashAdvances).sort()).toEqual(
      Object.keys(en.projects.cashAdvances).sort(),
    );
    expect(Object.keys(viMessages.projects.materials).sort()).toEqual(
      Object.keys(en.projects.materials).sort(),
    );
    expect(Object.keys(viMessages.projects.workOrders).sort()).toEqual(
      Object.keys(en.projects.workOrders).sort(),
    );
    expect(Object.keys(viMessages.projects.changeOrders.applyDialog).sort()).toEqual(
      Object.keys(en.projects.changeOrders.applyDialog).sort(),
    );
    expect(Object.keys(viMessages.quotes.projectKickoff).sort()).toEqual(
      Object.keys(en.quotes.projectKickoff).sort(),
    );

    // Verify all S1 budget line error codes remain registered in KERNEL_ERROR_CODES
    for (const code of [
      'BUDGET_LINE_NEGATIVE_REVISED_AMOUNT',
      'PROJECT_BUDGET_LINES_MAX',
      'PROJECT_BUDGET_LINE_ARCHIVED',
      'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
      'PROJECT_BUDGET_LINE_DUPLICATE_CODE_IN_BATCH',
      'PROJECT_BUDGET_LINE_INVALID_AMOUNT',
      'PROJECT_BUDGET_LINE_INVALID_QUANTITY',
      'PROJECT_BUDGET_LINE_LOCKED',
      'PROJECT_BUDGET_LINE_NOT_FOUND',
    ] as const) {
      expect(KERNEL_ERROR_CODES).toContain(code);
    }
  });
});
