// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 2 (#11386): SSR & unit UI tests for:
//   - ProjectMaterialsCard standalone mode (Finance OFF hides Finance sync button & non-admin stock hint)
//   - ProjectMaterialsCard Finance-ON mode (shows provisional badge, sync button, and non-admin Vietnamese link hint)
//   - ProjectBudgetCard 3-pillar breakdown (Nhân công + Vật tư + Chi phí & Thầu phụ) + provisional material pill
//   - ProjectProfitabilityView material cost column & 3-pillar KPI split
//   - Mobile >= 44px touch targets (min-h-11), VI/EN i18n parity, zero em dashes, zero forbidden terms.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  type ProjectBudgetSummary,
  type ProjectMarginSummary,
  type ProjectMaterialFinanceCatalogResult,
  type ProjectMaterialIssue,
  type ProjectMaterialListResult,
  type ProjectPortfolioProfitabilityResult,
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
const { ProjectMaterialsCard } = await import('../src/components/projects/project-materials-card.tsx');
const { ProjectBudgetCard } = await import('../src/components/projects/project-budget-card.tsx');
const { ProjectProfitabilityView } = await import('../src/components/projects/project-profitability-view.tsx');

const PROJECT_ID = '01900000-0000-7000-8000-00000000036c';
const ISSUE_ID = '01900000-0000-7000-8000-000000005111';
const ITEM_ID = '01900000-0000-7000-8000-000000005222';
const MOVE_ID = '01900000-0000-7000-8000-000000005333';
const CLIENT_ID = '01900000-0000-7000-8000-000000005444';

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
    defaultHourlyCostRate: '200000.0000',
    budgetAmount: '20000000.00',
    laborMinutesTotal: 300,
    laborHoursTotal: '5.00',
    laborCostAmount: '1000000.0000',
    expenseTotalAmount: '2000000.0000',
    billableExpenseAmount: '0.0000',
    unbilledExpenseAmount: '0.0000',
    expenseCount: 1,
    materialCostAmount: '3500000.0000',
    materialIssueCount: 2,
    hasProvisionalMaterialCost: true,
    totalActualCostAmount: '6500000.0000',
    openAdvanceAmount: '0.0000',
    openAdvanceCount: 0,
    committedExposureAmount: '6500000.0000',
    grossMarginAmount: '13500000.0000',
    grossMarginPct: '67.5',
    marginStatus: 'healthy',
    costBurnPct: '32.5',
    costAlertTier: 'none',
    weeklyBurnRateAmount: '1625000.0000',
    estimatedRunwayWeeks: '8.3',
    ...overrides,
  };
}

function sampleMaterialIssue(overrides: Partial<ProjectMaterialIssue> = {}): ProjectMaterialIssue {
  return {
    id: ISSUE_ID,
    projectId: PROJECT_ID,
    taskId: null,
    milestoneId: null,
    budgetLineId: null,
    sourceKind: 'manual',
    financeStockItemId: null,
    financeWarehouseId: null,
    financeStockMoveId: null,
    financeProposalId: null,
    itemCode: 'VT-CAP25',
    itemName: 'Dây cáp điện 2x2.5mm',
    unit: 'cuộn',
    issuedOn: '2026-10-05',
    quantity: '10',
    returnedQuantity: '3',
    netQuantity: '7',
    unitCost: '500000.0000',
    unitCostProvisional: false,
    netCostAmount: '3500000.0000',
    currency: 'VND',
    status: 'partially_returned',
    note: 'Xuất thi công đợt 1',
    returnCount: 1,
    createdBy: null,
    createdByDisplayName: null,
    canManage: true,
    createdAt: '2026-10-05T08:00:00.000Z',
    updatedAt: '2026-10-06T08:00:00.000Z',
    ...overrides,
  };
}

function sampleListResult(overrides: Partial<ProjectMaterialListResult> = {}): ProjectMaterialListResult {
  return {
    projectId: PROJECT_ID,
    projectCurrency: 'VND',
    items: [sampleMaterialIssue()],
    totalCount: 1,
    hasMore: false,
    summary: {
      totalIssuedCount: 1,
      activeIssueCount: 1,
      totalNetCostAmount: '3500000.0000',
      provisionalCount: 0,
      hasProvisionalCost: false,
      manualCount: 1,
      financeStockCount: 0,
    },
    canManageProject: true,
    canWrite: true,
    canDirectStockWrite: true,
    marginSummary: sampleMarginSummary({ hasProvisionalMaterialCost: false }),
    ...overrides,
  };
}

function sampleCatalogResult(
  overrides: Partial<ProjectMaterialFinanceCatalogResult> = {},
): ProjectMaterialFinanceCatalogResult {
  return {
    projectId: PROJECT_ID,
    projectCurrency: 'VND',
    financeEnabled: true,
    bookCurrency: 'VND',
    canDirectStockWrite: true,
    month: '2026-10',
    items: [
      {
        id: ITEM_ID,
        legalEntityId: PROJECT_ID,
        code: 'THEP-10',
        name: 'Thép phi 10',
        unit: 'cây',
        stockAccount: '156',
        onHand: '20',
        unitCost: '250000',
        provisional: true,
        costingMethod: 'monthly_weighted_average',
        trackLots: false,
      },
    ],
    warehouses: [
      {
        id: null,
        legalEntityId: PROJECT_ID,
        code: 'KHO-CHINH',
        name: 'Kho chính',
        isDefault: true,
        active: true,
        persisted: false,
      },
    ],
    outboundMoves: [],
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

describe('Wave 36C Slice 2 UI: ProjectMaterialsCard, 3-pillar BudgetCard, Profitability & i18n (#11386)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
  });

  it('renders standalone ProjectMaterialsCard with Finance OFF and hides Finance sync & non-admin stock hints', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMaterialsCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={false}
          initialListData={sampleListResult()}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-materials-card"');
    expect(html).toContain('Xuất kho vật tư dự án');
    expect(html).toContain('VT-CAP25 - Dây cáp điện 2x2.5mm');
    expect(html).toContain('data-testid="materials-net-cost-total"');
    expect(html).toContain(`data-testid="material-return-btn-${ISSUE_ID}"`);
    expect(html).toContain(`data-testid="material-edit-btn-${ISSUE_ID}"`);
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('data-testid="materials-sync-costs-btn"');
    expect(html).not.toContain('data-testid="materials-non-admin-hint"');
  });

  it('renders Finance-ON provisional badge, sync button, and non-admin Vietnamese stock-link guidance', () => {
    const financeIssue = sampleMaterialIssue({
      sourceKind: 'finance_stock',
      financeStockItemId: ITEM_ID,
      financeStockMoveId: MOVE_ID,
      unitCostProvisional: true,
    });
    const listData = sampleListResult({
      items: [financeIssue],
      canDirectStockWrite: false,
      summary: {
        totalIssuedCount: 1,
        activeIssueCount: 1,
        totalNetCostAmount: '3500000.0000',
        provisionalCount: 1,
        hasProvisionalCost: true,
        manualCount: 0,
        financeStockCount: 1,
      },
    });

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMaterialsCard
          slug="demo-org"
          projectId={PROJECT_ID}
          canManage={true}
          canView={true}
          projectCurrency="VND"
          financeEnabled={true}
          initialListData={listData}
          initialCatalogData={sampleCatalogResult({ canDirectStockWrite: false })}
        />,
      ),
    );

    expect(html).toContain('data-testid="materials-provisional-badge"');
    expect(html).toContain(`data-testid="material-provisional-badge-${ISSUE_ID}"`);
    expect(html).toContain('data-testid="materials-sync-costs-btn"');
    expect(html).toContain('Đồng bộ giá vốn cuối kỳ');
    expect(html).toContain('data-testid="materials-non-admin-hint"');
    expect(html).toContain('Liên kết phiếu xuất kho');
    // Finance-linked rows cannot be edited via manual edit button.
    expect(html).not.toContain(`data-testid="material-edit-btn-${ISSUE_ID}"`);
  });

  it('renders 3-pillar breakdown (Nhân công + Vật tư + Chi phí & Thầu phụ) and provisional pill in ProjectBudgetCard', () => {
    const budgetSummary: ProjectBudgetSummary = {
      billingMode: 'fixed_fee',
      currency: 'VND',
      budgetAmount: '20000000.00',
      spentAmount: '0.00',
      unbilledAmount: '0.00',
      remainingAmount: '20000000.00',
      burnPct: '0.0',
      budgetHours: null,
      hoursUsed: '5.00',
      remainingHours: null,
      hoursBurnPct: null,
      status: 'healthy',
      hasBudget: true,
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetCard
          summary={budgetSummary}
          marginSummary={sampleMarginSummary()}
          canManage={true}
        />,
      ),
    );

    expect(html).toContain('Nhân công');
    expect(html).toContain('Vật tư');
    expect(html).toContain('Chi phí &amp; Thầu phụ');
    expect(html).toContain('data-testid="project-material-cost-breakdown"');
    expect(html).toContain('data-testid="project-material-provisional-pill"');
    expect(html).toContain('Có giá vốn vật tư tạm tính');
  });

  it('renders material cost column and 3-pillar KPI cost split in ProjectProfitabilityView', () => {
    const profData: ProjectPortfolioProfitabilityResult = {
      asOfDate: '2026-10-15',
      fromOn: null,
      toOn: null,
      canViewFinancials: true,
      totalsByCurrency: [
        {
          currency: 'VND',
          projectCount: 1,
          healthyCount: 1,
          thinCount: 0,
          negativeCount: 0,
          noneCount: 0,
          billedRevenueAmount: '20000000.0000',
          unbilledWipAmount: '0.0000',
          recognizedRevenueAmount: '20000000.0000',
          laborCostAmount: '1000000.0000',
          directExpenseAmount: '2000000.0000',
          materialCostAmount: '3500000.0000',
          totalCostAmount: '6500000.0000',
          netProfitAmount: '13500000.0000',
          netMarginPct: '67.5',
          marginHealth: 'healthy',
          totalLoggedMinutes: 300,
          billableLoggedMinutes: 300,
          nonBillableLoggedMinutes: 0,
          totalLoggedHours: '5.00',
          billableLoggedHours: '5.00',
          nonBillableLoggedHours: '0.00',
          effectiveHourlyRate: '4000000',
        },
      ],
      clients: [
        {
          clientPartyId: CLIENT_ID,
          clientPartyName: 'Acme Build JSC',
          currency: 'VND',
          projectCount: 1,
          billedRevenueAmount: '20000000.0000',
          unbilledWipAmount: '0.0000',
          recognizedRevenueAmount: '20000000.0000',
          laborCostAmount: '1000000.0000',
          directExpenseAmount: '2000000.0000',
          materialCostAmount: '3500000.0000',
          totalCostAmount: '6500000.0000',
          netProfitAmount: '13500000.0000',
          netMarginPct: '67.5',
          marginHealth: 'healthy',
          totalLoggedMinutes: 300,
          billableLoggedMinutes: 300,
          nonBillableLoggedMinutes: 0,
          totalLoggedHours: '5.00',
          billableLoggedHours: '5.00',
          nonBillableLoggedHours: '0.00',
          effectiveHourlyRate: '4000000',
        },
      ],
      projects: [
        {
          projectId: PROJECT_ID,
          projectName: 'Site Construction A',
          status: 'active',
          visibility: 'org',
          billingMode: 'fixed_fee',
          currency: 'VND',
          contractBudgetAmount: '20000000.0000',
          retainerHoursCap: null,
          retainerHoursUsedRatio: null,
          clientPartyId: CLIENT_ID,
          clientPartyName: 'Acme Build JSC',
          ownerUserId: null,
          ownerName: null,
          hasBillableMilestones: true,
          billedMilestonesAmount: '20000000.0000',
          unbilledMilestonesAmount: '0.0000',
          billedTimeAmount: '0.0000',
          unbilledTimeAmount: '0.0000',
          billedExpenseAmount: '0.0000',
          unbilledExpenseAmount: '0.0000',
          billedRevenueAmount: '20000000.0000',
          unbilledWipAmount: '0.0000',
          recognizedRevenueAmount: '20000000.0000',
          laborCostAmount: '1000000.0000',
          directExpenseAmount: '2000000.0000',
          materialCostAmount: '3500000.0000',
          totalCostAmount: '6500000.0000',
          netProfitAmount: '13500000.0000',
          netMarginPct: '67.5',
          marginHealth: 'healthy',
          totalLoggedMinutes: 300,
          billableLoggedMinutes: 300,
          nonBillableLoggedMinutes: 0,
          totalLoggedHours: '5.00',
          billableLoggedHours: '5.00',
          nonBillableLoggedHours: '0.00',
          effectiveHourlyRate: '4000000',
        },
      ],
      truncated: false,
    };

    queryClientState.current.setQueryData(
      orpc.projects.portfolioProfitability.queryOptions({ input: {} }).queryKey,
      profData,
    );
    queryClientState.current.setQueryData(
      orpc.projects.portfolioUtilization.queryOptions({
        input: { fromOn: '2026-09-16', toOn: '2026-10-15' },
      }).queryKey,
      {
        asOfDate: '2026-10-15',
        fromOn: '2026-09-16',
        toOn: '2026-10-15',
        canViewUtilization: true,
        scope: 'org',
        hrSyncStatus: 'hr_unavailable',
        workingDaysInRange: 22,
        holidayDays: 0,
        holidays: [],
        teamTotals: {
          memberCount: 0,
          grossCapacityMinutes: 0,
          availableCapacityMinutes: 0,
          grossCapacityHours: '0.00',
          availableCapacityHours: '0.00',
          totalLoggedMinutes: 0,
          billableLoggedMinutes: 0,
          nonBillableLoggedMinutes: 0,
          totalLoggedHours: '0.00',
          billableLoggedHours: '0.00',
          nonBillableLoggedHours: '0.00',
          billableUtilizationPct: null,
          totalUtilizationPct: null,
          billableRatioPct: null,
          status: 'no_capacity',
          overloadedCount: 0,
          highCount: 0,
          optimalCount: 0,
          underutilizedCount: 0,
          noCapacityCount: 0,
        },
        members: [],
        truncated: false,
      },
    );

    const html = renderToStaticMarkup(
      wrap('vi', <ProjectProfitabilityView slug="demo-org" todayVnOverride="2026-10-15" />),
    );

    expect(html).toContain('Vật tư');
    expect(html).toContain(`data-testid="profitability-client-material-${CLIENT_ID}-VND"`);
    expect(html).toContain('3.500.000 VND');
  });

  it('maintains 100% VI/EN i18n key parity for projects.materials, budget & profitability with zero em dashes and Vy-only compliance', () => {
    const viMat = viMessages.projects.materials as Record<string, unknown>;
    const enMat = en.projects.materials as Record<string, unknown>;
    expect(collectKeyPaths(viMat)).toEqual(collectKeyPaths(enMat));

    const viBudget = viMessages.projects.budget as Record<string, unknown>;
    const enBudget = en.projects.budget as Record<string, unknown>;
    expect(collectKeyPaths(viBudget)).toEqual(collectKeyPaths(enBudget));

    const viProf = viMessages.projects.profitability as Record<string, unknown>;
    const enProf = en.projects.profitability as Record<string, unknown>;
    expect(collectKeyPaths(viProf)).toEqual(collectKeyPaths(enProf));

    for (const val of [...collectLeafValues(viMat), ...collectLeafValues(enMat)]) {
      expect(val).not.toContain('\u2014');
      expect(val.toLowerCase()).not.toContain('hỏi ly');
      expect(val.toLowerCase()).not.toContain('hỏi uy');
      expect(val.toLowerCase()).not.toContain('hỏi dy');
    }
  });
});
