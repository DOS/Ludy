// SPDX-License-Identifier: AGPL-3.0-only
// SSR/RTL UI, salary-isolation, watch-routing, #1210 Vy-only compliance, a11y & i18n tests
// for HR Stage 39D S39D-3 (#11137, docs/plan/payroll.md section 41):
// Payroll Budget Planner (/hr/payroll), "+1 Hire" Simulator Drawer, Headcount-Only Quota Strip
// (/hr/recruiting, /hr/my L1 Manager Console), and VyTasksRail watches.
import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrBudgetAdvisoryCheckResult,
  HrBudgetBriefResult,
  HrBudgetForecastResult,
  HrBudgetSimulateHireResult,
  HrHeadcountLineListResult,
  HrHeadcountSlotListResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  HR_WATCH_ID_PREFIX,
  hrWatchHref,
  hrWatchStatus,
  hrWatchesToTasks,
  safeHrHref,
  type HrWatchLabels,
} from '../src/lib/vy-hr-watches.ts';
import { buildVyRailItems } from '../src/lib/vy-today.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
  SheetContent: ({
    closeLabel,
    children,
    ...rest
  }: {
    closeLabel?: string;
    children?: ReactNode;
    [k: string]: unknown;
  }) =>
    createElement(
      'section',
      { 'data-slot': 'sheet-content', 'aria-label': closeLabel, ...rest },
      children,
    ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('header', { 'data-slot': 'sheet-header', ...rest }, children),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('h2', { 'data-slot': 'sheet-title', ...rest }, children),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('p', { 'data-slot': 'sheet-description', ...rest }, children),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-slot': 'sheet-body', ...rest }, children),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('footer', { 'data-slot': 'sheet-footer', ...rest }, children),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        budget: {
          plan: {
            upsert: vi.fn(),
            archive: vi.fn(),
            seedBaseline: vi.fn(),
          },
          headcount: {
            upsert: vi.fn(),
            archive: vi.fn(),
          },
          simulateHire: vi.fn(),
          advisoryCheck: vi.fn(),
          exportXlsx: vi.fn(),
          brief: vi.fn(),
        },
      },
    },
    queryClient: cache.current,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  HrHireSimulatorDrawer,
  formatSignedMonths,
  formatSignedVnd,
  normalizeBudgetMoneyInput,
} = await import('../src/components/hr-hire-simulator-drawer.tsx');
const {
  HrPayrollBudgetPlannerPanel,
  HrPayrollRunBudgetAdvisoryBanner,
  buildAnnualOrgBudgetUpsertInput,
  buildSeedBaselineInput,
  keptMonthlyCapFromSeedResult,
  normalizeBudgetPctInput,
  visibleBudgetSplitViews,
} = await import('../src/components/hr-payroll-budget-planner-panel.tsx');
const {
  HrHeadcountQuotaStrip,
  HrOpeningBudgetAdvisoryBanner,
  groupHeadcountSlotsByScope,
  summarizeHeadcountSlots,
} = await import('../src/components/hr-headcount-quota-strip.tsx');
const { resolvePayrollTabParam } = await import('../src/routes/hr-payroll.tsx');
const { resolveHrMyTabParam } = await import('../src/routes/hr-my.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const LE_ID = '00000000-0000-7000-8000-000000009001';
const DEPT_SALES = '00000000-0000-7000-8000-000000009011';
const DEPT_OPS = '00000000-0000-7000-8000-000000009012';
const BRANCH_HCM = '00000000-0000-7000-8000-000000009021';
const SLOT_1 = '00000000-0000-7000-8000-000000009031';
const SLOT_2 = '00000000-0000-7000-8000-000000009032';
const SLOT_3 = '00000000-0000-7000-8000-000000009033';
const PIPE_1 = '00000000-0000-7000-8000-000000009041';
const RUN_1 = '00000000-0000-7000-8000-000000009051';

function renderWithLocale(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function makeForecast(over: Partial<HrBudgetForecastResult> = {}): HrBudgetForecastResult {
  return {
    legalEntityId: LE_ID,
    fiscalYear: 2026,
    startMonth: '2026-12',
    horizonMonths: 6,
    revenueBridge: {
      revenueSource: 'finance_ledger',
      financeAppEnabled: true,
      monthlyRevenueVnd: '500000000',
      ytdRevenueVnd: '5800000000',
      prior3MonthAvgRevenueVnd: '480000000',
      cashBalanceVnd: '900000000',
      payrollPctOfRevenue: '24.70',
      targetPayrollPctOfRevenue: '25.00',
      variancePctPoints: '-0.30',
      exceedsTargetRatio: false,
      prior3MonthAvgPayrollPct: '21.50',
      ratioSpikePp: '3.20',
    },
    currentMonthVariance: {
      month: '2026-12',
      scopeType: 'org',
      scopeId: null,
      scopeName: 'Toàn công ty',
      budgetCapVnd: '130000000',
      actualPayrollVnd: '100000000',
      actualSource: 'draft_run',
      committedOffersVnd: '23500000',
      plannedHiresVnd: '0',
      actualPlusCommittedVnd: '123500000',
      totalForecastVnd: '123500000',
      varianceVsActualVnd: '30000000',
      varianceVsCommittedVnd: '6500000',
      varianceVsForecastVnd: '6500000',
      utilizationActualPct: '76.92',
      utilizationCommittedPct: '95.00',
      utilizationForecastPct: '95.00',
      status: 'near_cap',
      activeHeadcount: 5,
      committedOfferHeadcount: 1,
      approvedHeadcount: 7,
    },
    departmentSplits: [],
    branchSplits: [],
    hasDepartments: false,
    hasBranches: false,
    months: [
      {
        month: '2026-12',
        activeHeadcount: 5,
        committedOfferHeadcount: 1,
        plannedHireHeadcount: 0,
        totalHeadcount: 6,
        activeGrossVnd: '80000000',
        activeEmployerBurdenVnd: '18800000',
        committedOfferGrossVnd: '20000000',
        committedOfferEmployerBurdenVnd: '4700000',
        plannedHireGrossVnd: '0',
        plannedHireEmployerBurdenVnd: '0',
        totalGrossVnd: '100000000',
        totalEmployerBurdenVnd: '23500000',
        tetAccrualVnd: '8333333',
        tetPayoutCliffVnd: '0',
        totalCashOutflowVnd: '123500000',
        totalAccruedCostVnd: '131833333',
        budgetCapVnd: '130000000',
        budgetVarianceVnd: '6500000',
        actualPayrollVnd: '100000000',
        actualRunStatus: 'draft',
        revenueVnd: '500000000',
        payrollPctOfRevenue: '24.70',
        isTetPayoutMonth: false,
        isCashCliff60d: false,
        cliffReasons: [],
      },
      {
        month: '2027-01',
        activeHeadcount: 6,
        committedOfferHeadcount: 0,
        plannedHireHeadcount: 1,
        totalHeadcount: 7,
        activeGrossVnd: '100000000',
        activeEmployerBurdenVnd: '23500000',
        committedOfferGrossVnd: '0',
        committedOfferEmployerBurdenVnd: '0',
        plannedHireGrossVnd: '15000000',
        plannedHireEmployerBurdenVnd: '3525000',
        totalGrossVnd: '115000000',
        totalEmployerBurdenVnd: '27025000',
        tetAccrualVnd: '9583333',
        tetPayoutCliffVnd: '100000000',
        totalCashOutflowVnd: '242025000',
        totalAccruedCostVnd: '151608333',
        budgetCapVnd: '130000000',
        budgetVarianceVnd: '-112025000',
        actualPayrollVnd: null,
        actualRunStatus: 'none',
        revenueVnd: '500000000',
        payrollPctOfRevenue: '48.41',
        isTetPayoutMonth: true,
        isCashCliff60d: true,
        cliffReasons: ['tet_payout', 'planned_hires'],
      },
    ],
    totals: {
      totalGrossVnd: '215000000',
      totalEmployerBurdenVnd: '50525000',
      totalTetAccrualVnd: '17916666',
      totalTetPayoutCliffVnd: '100000000',
      totalCashOutflowVnd: '365525000',
      totalAccruedCostVnd: '283441666',
      peakMonth: '2027-01',
      peakCashOutflowVnd: '242025000',
    },
    cashCliffs60d: [
      {
        month: '2027-01',
        projectedOutflowVnd: '242025000',
        baselineMonthlyOutflowVnd: '123500000',
        spikeVnd: '118525000',
        spikePct: '95.97',
        reasons: ['tet_payout', 'planned_hires'],
      },
    ],
    committedPipeline: [
      {
        itemKind: 'committed_offer',
        id: PIPE_1,
        label: 'Chuyên viên kinh doanh',
        scopeType: 'org',
        departmentId: null,
        departmentName: null,
        workLocationId: null,
        workLocationName: null,
        effectiveOn: '2026-12-15',
        monthlyGrossDeltaVnd: '20000000',
        monthlyEmployerCostDeltaVnd: '24700000',
        status: 'accepted',
      },
    ],
    checks: [
      {
        code: 'budget_overrun',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        summaryVi: 'Quỹ lương thực chi + cam kết đạt 95% hạn mức tháng.',
        summaryEn: 'Actual plus committed payroll reached 95% of the monthly cap.',
      },
      {
        code: 'payroll_revenue_ratio_spike',
        severity: 'info',
        count: 0,
        llmCost: 0,
        summaryVi: 'Tỷ lệ quỹ lương trên doanh thu trong ngưỡng mục tiêu.',
        summaryEn: 'Payroll % of Revenue stays within target range.',
      },
      {
        code: 'cash_cliff_60d',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        summaryVi: 'Tháng 2027-01 có đỉnh chi tiền mặt thưởng Tết tháng 13.',
        summaryEn: '2027-01 has a Tet 13th-month payout cash cliff.',
      },
    ],
    hasCommentaryRules: false,
    ...over,
  };
}

function makeSimulation(over: Partial<HrBudgetSimulateHireResult> = {}): HrBudgetSimulateHireResult {
  return {
    legalEntityId: LE_ID,
    month: '2026-12',
    scopeType: 'org',
    cashReserveSource: 'finance_ledger',
    cashReserveVnd: '900000000',
    currentMonthlyPayrollCostVnd: '123500000',
    simulation: {
      count: 1,
      perHireMonthlyGrossVnd: '20000000',
      perHireEmployerBurdenVnd: '4700000',
      perHireTetAccrualVnd: '1666667',
      perHireMonthlyCashCostVnd: '24700000',
      perHireMonthlyAccruedCostVnd: '26366667',
      incrementalMonthlyCashCostVnd: '24700000',
      incrementalMonthlyAccruedCostVnd: '26366667',
      incrementalAnnualCashCostVnd: '316400000',
      projectedMonthlyPayrollCostVnd: '148200000',
      monthlyBudgetCapVnd: '130000000',
      budgetVarianceBeforeVnd: '6500000',
      budgetVarianceAfterVnd: '-18200000',
      exceedsBudget: true,
      runwayMonthsBefore: '7.29',
      runwayMonthsAfter: '6.07',
      runwayDeltaMonths: '-1.22',
      employerInsuranceTotalVnd: '4300000',
      unionFeeEmployerVnd: '400000',
      effectiveBurdenRatePct: '23.50',
    },
    ...over,
  };
}

function makeHeadcountSlots(over: Partial<HrHeadcountSlotListResult> = {}): HrHeadcountSlotListResult {
  return {
    legalEntityId: LE_ID,
    fiscalYear: 2026,
    scopeRole: 'manager',
    totalApprovedHeadcount: 5,
    slots: [
      {
        id: SLOT_1,
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        scopeType: 'department',
        departmentId: DEPT_SALES,
        departmentName: 'Kinh doanh',
        workLocationId: null,
        workLocationName: null,
        roleTitle: 'Chuyên viên kinh doanh',
        approvedHeadcount: 3,
        activeHeadcount: 2,
        openJobOpeningCount: 1,
        remainingSlots: 0,
        plannedStartMonth: '2027-01',
        status: 'active',
      },
      {
        id: SLOT_2,
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        scopeType: 'work_location',
        departmentId: null,
        departmentName: null,
        workLocationId: BRANCH_HCM,
        workLocationName: 'Chi nhánh Q1',
        roleTitle: 'Cửa hàng phó',
        approvedHeadcount: 2,
        activeHeadcount: 1,
        openJobOpeningCount: 0,
        remainingSlots: 1,
        plannedStartMonth: null,
        status: 'active',
      },
    ],
    ...over,
  };
}

function makeAdvisory(over: Partial<HrBudgetAdvisoryCheckResult> = {}): HrBudgetAdvisoryCheckResult {
  return {
    legalEntityId: LE_ID,
    targetKind: 'payroll_run',
    month: '2026-12',
    advisoryOnly: true,
    blocked: false,
    advisoryStatus: 'over_budget',
    hasConfiguredBudget: true,
    hasConfiguredHeadcount: true,
    budgetCapVnd: '130000000',
    currentCommittedPayrollVnd: '123500000',
    proposedIncrementalCostVnd: '24700000',
    projectedTotalPayrollVnd: '148200000',
    varianceVnd: '-18200000',
    utilizationPct: '114.00',
    approvedHeadcount: 5,
    activeHeadcount: 5,
    openJobOpeningCount: 1,
    proposedHeadcountDelta: 1,
    remainingSlotsBefore: -1,
    remainingSlotsAfter: -2,
    exceedsHeadcountPlan: true,
    exceedsPayrollCap: true,
    reasons: ['payroll_cap_exceeded', 'headcount_slots_exceeded'],
    ...over,
  };
}

function collectLeafStrings(obj: unknown, prefix = ''): Record<string, string> {
  if (typeof obj === 'string') return { [prefix]: obj };
  if (!obj || typeof obj !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${key}` : key;
    Object.assign(out, collectLeafStrings(value, next));
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

beforeEach(() => {
  cache.current.clear();
});

describe('HR Stage 39D S39D-3: Payroll Budget Planner, +1 Hire Simulator, Headcount Strip & Vy Watches (#11137)', () => {
  it('hides HrPayrollBudgetPlannerPanel completely for non-owner/admin and fails closed on 403', () => {
    const nonAdminHtml = renderWithLocale(
      <HrPayrollBudgetPlannerPanel isOwnerOrAdmin={false} forecastOverride={makeForecast()} />,
      'vi',
    );
    expect(nonAdminHtml).toBe('');

    const forbiddenHtml = renderWithLocale(
      <HrPayrollBudgetPlannerPanel isOwnerOrAdmin={true} errorOverride={{ status: 403, code: 'FORBIDDEN' }} />,
      'vi',
    );
    expect(forbiddenHtml).toBe('');
  });

  it('renders zero-setup OPC onboarding, auto-hides unconfigured dept/branch splits, and renders 3/6/12M timeline + Tet cliff + Ly checks & AI-off brief', () => {
    const opcForecast = makeForecast({
      hasDepartments: false,
      hasBranches: false,
      departmentSplits: [],
      branchSplits: [],
      revenueBridge: {
        ...makeForecast().revenueBridge,
        revenueSource: 'manual_target',
        financeAppEnabled: false,
      },
      currentMonthVariance: {
        ...makeForecast().currentMonthVariance,
        budgetCapVnd: null,
        varianceVsActualVnd: null,
        varianceVsCommittedVnd: null,
        varianceVsForecastVnd: null,
        utilizationActualPct: null,
        utilizationCommittedPct: null,
        utilizationForecastPct: null,
        status: 'no_budget',
      },
    });

    const aiOffBrief: HrBudgetBriefResult = {
      legalEntityId: LE_ID,
      startMonth: '2026-12',
      horizonMonths: 6,
      revenueSource: 'manual_target',
      checks: opcForecast.checks,
      summary: 'Bản tóm tắt xác định: đỉnh dòng tiền tháng 2027-01 cần chuẩn bị quỹ thưởng Tết.',
      highlights: ['Tháng 2027-01 tăng đột biến do thưởng tháng 13.'],
      nextActions: ['Đặt hạn mức quỹ lương hoặc mô phỏng tuyển dụng mới trước khi mở tin tuyển.'],
      ai: { ok: false, reason: 'off' },
      tainted: true,
      humanApprovalRequired: true,
    };

    const headcountLines: HrHeadcountLineListResult = {
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      totalApprovedHeadcount: 1,
      lines: [
        {
          id: SLOT_1,
          legalEntityId: LE_ID,
          fiscalYear: 2026,
          scopeType: 'org',
          departmentId: null,
          departmentName: null,
          workLocationId: null,
          workLocationName: null,
          roleTitle: 'Nhân sự đầu tiên',
          approvedHeadcount: 1,
          plannedMonthlyGrossVnd: '15000000',
          plannedStartMonth: '2027-01',
          status: 'active',
          note: null,
          createdBy: null,
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
        },
      ],
    };

    const viHtml = renderWithLocale(
      <HrPayrollBudgetPlannerPanel
        isOwnerOrAdmin={true}
        forecastOverride={opcForecast}
        headcountLinesOverride={headcountLines}
        briefOverride={aiOffBrief}
        aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
      />,
      'vi',
    );

    // Zero-setup 1-click baseline seeding & manual target fallback badge & explicit fiscal year badge
    expect(viHtml).toContain('data-testid="hr-budget-onboarding-card"');
    expect(viHtml).toContain('data-testid="hr-budget-onboarding-year"');
    expect(viHtml).toContain('Năm tài chính 2026');
    expect(viHtml).toContain('data-testid="hr-budget-seed-last-run"');
    expect(viHtml).toContain('Khởi tạo từ kỳ lương gần nhất');
    expect(viHtml).toContain('Mục tiêu doanh thu nhập tay');

    // Auto-hides unconfigured department and branch split tabs
    expect(viHtml).not.toContain('data-testid="hr-budget-split-tab-department"');
    expect(viHtml).not.toContain('data-testid="hr-budget-split-tab-branch"');
    expect(visibleBudgetSplitViews(opcForecast)).toEqual(['org']);

    // 3/6/12M timeline, Tet cliff, 60d cash cliff, 3-sheet XLSX export button
    expect(viHtml).toContain('data-testid="hr-budget-horizon-3"');
    expect(viHtml).toContain('data-testid="hr-budget-horizon-6"');
    expect(viHtml).toContain('data-testid="hr-budget-horizon-12"');
    expect(viHtml).toContain('data-testid="hr-budget-tet-cliff-2027-01"');
    expect(viHtml).toContain('data-testid="hr-budget-cliff-60d-2027-01"');
    expect(viHtml).toContain('data-testid="hr-budget-export-xlsx"');

    // Timeline footer reconciles Active Gross (80M + 100M = 180M), Offers & Planned Gross (20M + 15M = 35M),
    // separate 13th-month accrual total (17,916,666), and Tet cash payout total (100M).
    expect(viHtml).toContain('data-testid="hr-budget-timeline-total-active-gross"');
    expect(viHtml).toContain('180.000.000');
    expect(viHtml).toContain('data-testid="hr-budget-timeline-total-offers-planned"');
    expect(viHtml).toContain('35.000.000');
    expect(viHtml).toContain('data-testid="hr-budget-timeline-total-tet-accrual"');
    expect(viHtml).toContain('17.916.666');
    expect(viHtml).toContain('data-testid="hr-budget-timeline-total-tet-payout"');
    expect(viHtml).toContain('100.000.000');

    // Ly 3 deterministic llmCost:0 badges + task-framed brief + tainted badge + AI-off fallback
    expect(viHtml).toContain('data-testid="hr-budget-check-budget_overrun"');
    expect(viHtml).toContain('data-testid="hr-budget-check-payroll_revenue_ratio_spike"');
    expect(viHtml).toContain('data-testid="hr-budget-check-cash_cliff_60d"');
    expect(viHtml).toContain('data-testid="hr-budget-ly-brief-btn"');
    expect(viHtml).toContain('data-testid="hr-budget-ly-tainted-badge"');
    expect(viHtml).toContain('data-testid="hr-budget-ly-fallback-note"');
    expect(viHtml).toContain('data-testid="hr-budget-ai-status-notice"');

    // Touch targets >= 44px on mobile
    expect(viHtml).toContain('max-md:min-h-11');

    // Strict #1210 Vy-only compliance: zero "Hỏi Ly" / "Ask Ly" / assistant / chatbot strings
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|assistant|chatbot/i);
  });

  it('shows department and branch split tabs when configured and displays finance_ledger vs unavailable revenue badges', () => {
    const multiScopeForecast = makeForecast({
      hasDepartments: true,
      hasBranches: true,
      departmentSplits: [
        {
          ...makeForecast().currentMonthVariance,
          scopeType: 'department',
          scopeId: DEPT_SALES,
          scopeName: 'Kinh doanh',
        },
      ],
      branchSplits: [
        {
          ...makeForecast().currentMonthVariance,
          scopeType: 'work_location',
          scopeId: BRANCH_HCM,
          scopeName: 'Chi nhánh Q1',
        },
      ],
    });

    expect(visibleBudgetSplitViews(multiScopeForecast)).toEqual(['org', 'department', 'branch']);

    const enHtml = renderWithLocale(
      <HrPayrollBudgetPlannerPanel isOwnerOrAdmin={true} forecastOverride={multiScopeForecast} />,
      'en',
    );
    expect(enHtml).toContain('data-testid="hr-budget-split-tab-org"');
    expect(enHtml).toContain('data-testid="hr-budget-split-tab-department"');
    expect(enHtml).toContain('data-testid="hr-budget-split-tab-branch"');
    expect(enHtml).toContain('Finance ledger');

    const unavailableHtml = renderWithLocale(
      <HrPayrollBudgetPlannerPanel
        isOwnerOrAdmin={true}
        forecastOverride={makeForecast({
          revenueBridge: {
            ...makeForecast().revenueBridge,
            revenueSource: 'unavailable',
            monthlyRevenueVnd: null,
            payrollPctOfRevenue: null,
          },
        })}
      />,
      'en',
    );
    expect(unavailableHtml).toContain('Revenue unavailable');
  });

  it('renders "+1 Hire" simulator drawer with VN 23.5% burden, 13th-month accrual, monthly budget impact, and runway delta', () => {
    const sim = makeSimulation();
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithLocale(
        <HrHireSimulatorDrawer
          open={true}
          onOpenChange={() => undefined}
          legalEntityId={LE_ID}
          month="2026-12"
          departments={[]}
          workLocations={[]}
          resultOverride={sim}
        />,
        locale,
      );
      expect(html).toContain('data-testid="hr-hire-simulator-drawer"');
      expect(html).toContain('data-testid="hr-hire-sim-result"');
      expect(html).toContain('data-testid="hr-hire-sim-burden"');
      expect(html).toContain('data-testid="hr-hire-sim-tet-accrual"');
      expect(html).toContain('data-testid="hr-hire-sim-monthly-impact"');
      expect(html).toContain('data-testid="hr-hire-sim-overrun-banner"');
      expect(html).toContain('data-testid="hr-hire-sim-runway-delta"');
      expect(html).toContain('23.50%');
      expect(html).toContain('-1.22');
      // Auto-hides department & branch dropdowns when 0 configured
      expect(html).not.toContain('data-testid="hr-hire-sim-dept"');
      expect(html).not.toContain('data-testid="hr-hire-sim-branch"');
    }

    // When no monthly budget cap is configured, simulator shows neutral "No budget cap set" badge (not "Within budget cap").
    const noCapHtml = renderWithLocale(
      <HrHireSimulatorDrawer
        open={true}
        onOpenChange={() => undefined}
        legalEntityId={LE_ID}
        month="2026-12"
        departments={[]}
        workLocations={[]}
        resultOverride={makeSimulation({
          simulation: {
            ...makeSimulation().simulation,
            monthlyBudgetCapVnd: null,
            budgetVarianceBeforeVnd: null,
            budgetVarianceAfterVnd: null,
            exceedsBudget: false,
          },
        })}
      />,
      'en',
    );
    expect(noCapHtml).toContain('No monthly budget cap set');
    expect(noCapHtml).not.toContain('Within budget cap');
  });

  it('renders non-blocking payroll run budget advisory banner strictly for owner/admin', () => {
    const hidden = renderWithLocale(
      <HrPayrollRunBudgetAdvisoryBanner
        isOwnerOrAdmin={false}
        runId={RUN_1}
        month="2026-12"
        dataOverride={makeAdvisory()}
      />,
      'vi',
    );
    expect(hidden).toBe('');

    const shownVi = renderWithLocale(
      <HrPayrollRunBudgetAdvisoryBanner
        isOwnerOrAdmin={true}
        runId={RUN_1}
        month="2026-12"
        dataOverride={makeAdvisory()}
      />,
      'vi',
    );
    expect(shownVi).toContain('data-testid="hr-payroll-run-budget-advisory"');
    expect(shownVi).toContain('data-advisory-status="over_budget"');
    expect(shownVi).toContain('Chỉ tham khảo - không chặn duyệt');
  });

  it('renders strictly headcount-only quota strip & manager opening advisory with ZERO VND or salary fields and deduplicates multi-role scopes', () => {
    // Two roles in the same department repeat scope-level activeHeadcount=4, openJobOpeningCount=0:
    // approved sums across roles (3+3=6), while active/open are counted ONCE per scope -> remaining=2.
    const multiRoleDeptSlots = makeHeadcountSlots({
      totalApprovedHeadcount: 6,
      slots: [
        {
          id: SLOT_1,
          legalEntityId: LE_ID,
          fiscalYear: 2026,
          scopeType: 'department',
          departmentId: DEPT_SALES,
          departmentName: 'Kinh doanh',
          workLocationId: null,
          workLocationName: null,
          roleTitle: 'Chuyên viên kinh doanh',
          approvedHeadcount: 3,
          activeHeadcount: 4,
          openJobOpeningCount: 0,
          remainingSlots: 2,
          plannedStartMonth: '2027-01',
          status: 'active',
        },
        {
          id: SLOT_2,
          legalEntityId: LE_ID,
          fiscalYear: 2026,
          scopeType: 'department',
          departmentId: DEPT_SALES,
          departmentName: 'Kinh doanh',
          workLocationId: null,
          workLocationName: null,
          roleTitle: 'Trưởng nhóm kinh doanh',
          approvedHeadcount: 3,
          activeHeadcount: 4,
          openJobOpeningCount: 0,
          remainingSlots: 2,
          plannedStartMonth: null,
          status: 'active',
        },
      ],
    });
    expect(summarizeHeadcountSlots(multiRoleDeptSlots.slots)).toEqual({
      approvedHeadcount: 6,
      activeHeadcount: 4,
      openJobOpeningCount: 0,
      remainingSlots: 2,
      hasFullOrExceeded: false,
    });
    const groupedMultiRole = groupHeadcountSlotsByScope(multiRoleDeptSlots.slots);
    expect(groupedMultiRole).toHaveLength(1);
    expect(groupedMultiRole[0]?.roles).toHaveLength(2);
    expect(groupedMultiRole[0]?.approvedHeadcount).toBe(6);
    expect(groupedMultiRole[0]?.remainingSlots).toBe(2);

    const multiRoleHtml = renderWithLocale(
      <HrHeadcountQuotaStrip
        enabled={true}
        dataOverride={multiRoleDeptSlots}
        entitiesOverride={[
          { id: LE_ID, name: 'Ludy VN' },
          { id: '00000000-0000-7000-8000-000000009002', name: 'Ludy Studio' },
        ]}
      />,
      'en',
    );
    expect(multiRoleHtml).toContain('data-testid="hr-headcount-quota-entity-select"');
    expect(multiRoleHtml).toContain('Approved 6 · Active 4 · Open 0');
    expect(multiRoleHtml).toContain('Approved 3');
    expect(multiRoleHtml).not.toMatch(/VND|₫|gross|salary|payrollCap/i);

    // Single-entity non-forbidden error renders LoadError with retry instead of hiding silently
    const singleEntityErrHtml = renderWithLocale(
      <HrHeadcountQuotaStrip enabled={true} errorOverride={new Error('upstream 500')} />,
      'en',
    );
    expect(singleEntityErrHtml).toContain('data-testid="hr-headcount-quota-strip"');
    expect(singleEntityErrHtml).toContain('upstream 500');

    // Multi-entity strip keeps entity selector mounted even if the selected entity's query fails.
    const multiEntityErrorHtml = renderWithLocale(
      <HrHeadcountQuotaStrip
        enabled={true}
        errorOverride={new Error('network error')}
        entitiesOverride={[
          { id: LE_ID, name: 'Ludy VN' },
          { id: '00000000-0000-7000-8000-000000009002', name: 'Ludy Studio' },
        ]}
      />,
      'en',
    );
    expect(multiEntityErrorHtml).toContain('data-testid="hr-headcount-quota-entity-select"');

    // Overlapping org + department scopes must not double-count org active on top of department active.
    const overlappingOrgAndDept = summarizeHeadcountSlots([
      {
        id: SLOT_3,
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        scopeType: 'org',
        departmentId: null,
        departmentName: null,
        workLocationId: null,
        workLocationName: null,
        roleTitle: 'Toàn công ty',
        approvedHeadcount: 10,
        activeHeadcount: 7,
        openJobOpeningCount: 1,
        remainingSlots: 2,
        plannedStartMonth: null,
        status: 'active',
      },
      ...multiRoleDeptSlots.slots,
    ]);
    expect(overlappingOrgAndDept).toEqual({
      approvedHeadcount: 10,
      activeHeadcount: 7,
      openJobOpeningCount: 1,
      remainingSlots: 2,
      hasFullOrExceeded: false,
    });

    const slots = makeHeadcountSlots();
    // Mixed department + work_location uses non-overlapping primary scope family (department).
    expect(summarizeHeadcountSlots(slots.slots)).toEqual({
      approvedHeadcount: 3,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: 0,
      hasFullOrExceeded: true,
    });

    for (const locale of ['vi', 'en'] as const) {
      const stripHtml = renderWithLocale(
        <HrHeadcountQuotaStrip enabled={true} dataOverride={slots} />,
        locale,
      );
      expect(stripHtml).toContain('data-testid="hr-headcount-quota-strip"');
      expect(stripHtml).toContain('Chuyên viên kinh doanh');
      expect(stripHtml).toContain('Cửa hàng phó');
      // STRICT SALARY ISOLATION: zero VND, currency symbol, gross, salary, or cap fields
      expect(stripHtml).not.toMatch(/VND|₫|gross|salary|payrollCap|lương/i);

      const managerAdvisoryHtml = renderWithLocale(
        <HrOpeningBudgetAdvisoryBanner
          isOwnerOrAdmin={false}
          departmentId={DEPT_SALES}
          slotsOverride={slots}
        />,
        locale,
      );
      expect(managerAdvisoryHtml).toContain('data-testid="hr-opening-budget-advisory-manager"');
      expect(managerAdvisoryHtml).not.toContain('data-testid="hr-opening-budget-advisory-admin"');
      expect(managerAdvisoryHtml).not.toMatch(/VND|₫|gross|salary|payrollCap|lương/i);
    }

    // Manager opening advisory with NO department selected and NO org-scope slots returns ''
    // (never sums unrelated department/branch slots).
    expect(
      renderWithLocale(
        <HrOpeningBudgetAdvisoryBanner isOwnerOrAdmin={false} departmentId={null} slotsOverride={slots} />,
        'vi',
      ),
    ).toBe('');

    // When department has remaining slots (2 left) but a branch is full (0 left),
    // summarizeHeadcountSlots flags hasFullOrExceeded=true across all scopes and renders warning badge.
    const deptOkBranchFull = makeHeadcountSlots({
      slots: [
        {
          id: SLOT_1,
          legalEntityId: LE_ID,
          fiscalYear: 2026,
          scopeType: 'department',
          departmentId: DEPT_SALES,
          departmentName: 'Kinh doanh',
          workLocationId: null,
          workLocationName: null,
          roleTitle: 'Chuyên viên kinh doanh',
          approvedHeadcount: 4,
          activeHeadcount: 2,
          openJobOpeningCount: 0,
          remainingSlots: 2,
          plannedStartMonth: null,
          status: 'active',
        },
        {
          id: SLOT_2,
          legalEntityId: LE_ID,
          fiscalYear: 2026,
          scopeType: 'work_location',
          departmentId: null,
          departmentName: null,
          workLocationId: BRANCH_HCM,
          workLocationName: 'Chi nhánh Q1',
          roleTitle: 'Cửa hàng phó',
          approvedHeadcount: 2,
          activeHeadcount: 2,
          openJobOpeningCount: 0,
          remainingSlots: 0,
          plannedStartMonth: null,
          status: 'active',
        },
      ],
    });
    expect(summarizeHeadcountSlots(deptOkBranchFull.slots)).toEqual({
      approvedHeadcount: 4,
      activeHeadcount: 2,
      openJobOpeningCount: 0,
      remainingSlots: 2,
      hasFullOrExceeded: true,
    });
    const mixedAlertHtml = renderWithLocale(
      <HrHeadcountQuotaStrip enabled={true} dataOverride={deptOkBranchFull} />,
      'en',
    );
    expect(mixedAlertHtml).toContain('data-testid="hr-headcount-quota-scope-alert"');

    // Manager opening advisory for a department with no configured headcount slot (and no org slot) hides cleanly
    // instead of misattributing another department's quota.
    expect(
      renderWithLocale(
        <HrOpeningBudgetAdvisoryBanner
          isOwnerOrAdmin={false}
          departmentId={DEPT_OPS}
          slotsOverride={slots}
        />,
        'vi',
      ),
    ).toBe('');

    // Owner/admin opening advisory includes payroll cap context and remains non-blocking
    const adminAdvisoryHtml = renderWithLocale(
      <HrOpeningBudgetAdvisoryBanner
        isOwnerOrAdmin={true}
        advisoryOverride={makeAdvisory({ targetKind: 'job_opening' })}
      />,
      'vi',
    );
    expect(adminAdvisoryHtml).toContain('data-testid="hr-opening-budget-advisory-admin"');
    expect(adminAdvisoryHtml).toContain('Chỉ tham khảo - không chặn lưu');

    // Fails closed when disabled or forbidden
    expect(renderWithLocale(<HrHeadcountQuotaStrip enabled={false} dataOverride={slots} />, 'vi')).toBe('');
    expect(
      renderWithLocale(
        <HrHeadcountQuotaStrip
          enabled={true}
          errorOverride={{ status: 403, code: 'HR_BUDGET_SLOTS_FORBIDDEN' }}
        />,
        'vi',
      ),
    ).toBe('');
  });

  it('maps payroll-budget-overrun and hiring-budget-alert watches cleanly to validated internal paths and rejects unsafe URLs', () => {
    const overrunCritical: HrActionFeedItem = {
      id: 'payroll-budget-overrun',
      category: 'payroll_budget_overrun',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/payroll',
      tabHint: 'budget',
      severity: 'critical',
    };
    const hiringWarnAdmin: HrActionFeedItem = {
      id: 'hiring-budget-alert',
      category: 'hiring_budget_alert',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/recruiting',
      tabHint: 'headcount_slots',
      severity: 'warn',
    };
    const hiringCriticalManager: HrActionFeedItem = {
      id: 'hiring-budget-alert',
      category: 'hiring_budget_alert',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/my',
      tabHint: 'headcount_slots',
      severity: 'critical',
    };

    expect(hrWatchStatus(overrunCritical)).toBe('needsInput');
    expect(hrWatchStatus(hiringWarnAdmin)).toBe('tracking');
    expect(hrWatchStatus(hiringCriticalManager)).toBe('needsInput');

    expect(hrWatchHref(overrunCritical)).toBe('/hr/payroll?tab=budget');
    expect(hrWatchHref(hiringWarnAdmin)).toBe('/hr/recruiting?tab=headcount_slots');
    expect(hrWatchHref(hiringCriticalManager)).toBe('/hr/my?tab=headcount_slots');

    // Rejects external, protocol-relative, cross-org, and traversal URLs
    for (const bad of [
      'https://evil.example/hr/payroll',
      '//evil.example/hr/payroll',
      '/other-org/hr/payroll',
      '/hr/../settings',
      '/hr/payroll/%2e%2e/secret',
    ]) {
      expect(safeHrHref(bad), bad).toBeNull();
      expect(hrWatchHref({ href: bad, tabHint: 'budget' }), bad).toBeNull();
    }

    const labels: HrWatchLabels = {
      ownerName: 'Ly',
      title: (id) => viMessages.hrEmployees.actionFeed.items[id],
      count: (count) => `${count} mục`,
      due: (date) => `Hạn ${date}`,
      noDue: 'Không có hạn',
      sourceType: 'Nhân sự',
      openStep: 'Mở màn hình HR',
    };

    const tasks = hrWatchesToTasks([overrunCritical, hiringWarnAdmin], labels);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.id).toBe(`${HR_WATCH_ID_PREFIX}payroll-budget-overrun`);
    expect(tasks[0]?.href).toBe('/hr/payroll?tab=budget');
    expect(tasks[1]?.id).toBe(`${HR_WATCH_ID_PREFIX}hiring-budget-alert`);
    expect(tasks[1]?.href).toBe('/hr/recruiting?tab=headcount_slots');

    // Org-scoped Vy rail items for active slug
    const railItems = buildVyRailItems({
      slug: 'acme',
      todayItems: [],
      coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' },
      tasks: [],
      hrWatches: tasks,
      resolveTodayTitle: () => '',
      formatMoney: (a) => a,
      formatDate: (d) => d,
      formatDateTime: (d) => d,
      todayLabel: 'Hôm nay',
      dueLabel: (w) => w,
    });
    expect(railItems.map((i) => i.href)).toEqual([
      '/acme/hr/payroll?tab=budget',
      '/acme/hr/recruiting?tab=headcount_slots',
    ]);

    // Route deep-link tab resolvers
    expect(resolvePayrollTabParam('?tab=budget')).toBe('budget');
    expect(resolvePayrollTabParam('?view=budget')).toBe('budget');
    expect(resolveHrMyTabParam('?tab=headcount_slots')).toBe('overview');
  });

  it('normalizes money and percentage inputs and annualizes monthly caps by 12x for annual org upsert', () => {
    expect(normalizeBudgetMoneyInput('15.000.000', 'vi')).toBe('15000000');
    expect(normalizeBudgetMoneyInput('15,000,000.50', 'en')).toBe('15000000.50');
    expect(normalizeBudgetMoneyInput('-500', 'vi')).toBe('');
    expect(normalizeBudgetPctInput('23,5')).toBe('23.5');
    expect(normalizeBudgetPctInput('100')).toBe('100');
    expect(normalizeBudgetPctInput('120')).toBe('');
    expect(formatSignedVnd((v) => `${v} VND`, '5000000')).toBe('+5000000 VND');
    expect(formatSignedVnd((v) => `${v} VND`, '-5000000')).toBe('-5000000 VND');
    expect(formatSignedMonths('-1.22')).toBe('-1.22');
    expect(formatSignedMonths('0.50')).toBe('+0.50');

    // Manual monthly cap 75M VND/month -> annual payrollCapVnd = 900M VND for periodMonth: null
    const manualUpsert = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      manualMonthlyCapVnd: '75000000',
    });
    expect(manualUpsert).toEqual({
      payload: {
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        periodMonth: null,
        scopeType: 'org',
        payrollCapVnd: '900000000',
        employerBurdenIncluded: true,
      },
      monthlyCapVnd: '75000000',
      sourceKind: 'manual_cap',
    });

    // Target monthly revenue 300M VND x 25% -> monthly cap 75M VND, annual cap 900M VND, annual revenue 3.6B VND
    const ratioUpsert = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      targetMonthlyRevenueVnd: '300000000',
      targetPayrollPctOfRevenue: '25',
    });
    expect(ratioUpsert).toEqual({
      payload: {
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        periodMonth: null,
        scopeType: 'org',
        payrollCapVnd: '900000000',
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: '25',
        employerBurdenIncluded: true,
      },
      monthlyCapVnd: '75000000',
      sourceKind: 'target_revenue_pct',
    });

    // Cap-only edit on an existing plan preserves saved targets, employerBurdenIncluded, and note
    const capOnlyEdit = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      manualMonthlyCapVnd: '80000000',
      manualCapEdited: true,
      targetRevEdited: false,
      targetPctEdited: false,
      existingPlan: {
        payrollCapVnd: '900000000',
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: '40',
        employerBurdenIncluded: false,
        note: 'Gross-only cap',
      },
    });
    expect(capOnlyEdit).toEqual({
      payload: {
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        periodMonth: null,
        scopeType: 'org',
        payrollCapVnd: '960000000',
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: '40',
        employerBurdenIncluded: false,
        note: 'Gross-only cap',
      },
      monthlyCapVnd: '80000000',
      sourceKind: 'manual_cap',
    });

    // Editing ONLY targetRevenueVnd on an existing plan with NO targetPayrollPctOfRevenue preserves
    // the exact stored annual cap verbatim (even when not divisible by 12, never wiping cap to '0').
    const revenueOnlyEditNoPct = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      manualMonthlyCapVnd: '',
      targetMonthlyRevenueVnd: '400000000',
      targetPayrollPctOfRevenue: '',
      manualCapEdited: false,
      targetRevEdited: true,
      targetPctEdited: false,
      existingPlan: {
        payrollCapVnd: '1000000000',
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: null,
        employerBurdenIncluded: true,
        note: null,
      },
    });
    expect(revenueOnlyEditNoPct.payload.payrollCapVnd).toBe('1000000000');
    expect(revenueOnlyEditNoPct.payload.targetRevenueVnd).toBe('4800000000');

    // Target-only edit on an existing plan (changing 25% -> 20% while prefilled cap was 75M) derives new 60M cap
    const targetOnlyEdit = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      manualMonthlyCapVnd: '75000000',
      targetMonthlyRevenueVnd: '300000000',
      targetPayrollPctOfRevenue: '20',
      manualCapEdited: false,
      targetRevEdited: false,
      targetPctEdited: true,
      existingPlan: {
        payrollCapVnd: '900000000',
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: '25',
        employerBurdenIncluded: true,
        note: null,
      },
    });
    expect(targetOnlyEdit).toEqual({
      payload: {
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        periodMonth: null,
        scopeType: 'org',
        payrollCapVnd: '720000000',
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: '20',
        employerBurdenIncluded: true,
      },
      monthlyCapVnd: '60000000',
      sourceKind: 'target_revenue_pct',
    });

    // Explicitly clearing a saved target sends null instead of restoring the old value
    const clearTargetEdit = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      manualMonthlyCapVnd: '80000000',
      targetMonthlyRevenueVnd: '',
      targetPayrollPctOfRevenue: '',
      manualCapEdited: true,
      targetRevEdited: true,
      targetPctEdited: true,
      existingPlan: {
        payrollCapVnd: '900000000',
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: '25',
        employerBurdenIncluded: true,
        note: null,
      },
    });
    expect(clearTargetEdit.payload.targetRevenueVnd).toBeNull();
    expect(clearTargetEdit.payload.targetPayrollPctOfRevenue).toBeNull();

    // Seed baseline defaults to overwriteExisting: false and preserves existing targets, burden flag, and note on overwrite
    const defaultSeed = buildSeedBaselineInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
    });
    expect(defaultSeed).toEqual({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      mode: 'annual_org',
      employerBurdenIncluded: true,
      overwriteExisting: false,
    });

    const overwriteSeed = buildSeedBaselineInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      overwriteExisting: true,
      existingPlan: {
        targetRevenueVnd: '3600000000',
        targetPayrollPctOfRevenue: '30',
        employerBurdenIncluded: false,
        note: 'Board cap',
      },
    });
    expect(overwriteSeed).toEqual({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      mode: 'annual_org',
      targetRevenueVnd: '300000000',
      targetPayrollPctOfRevenue: '30',
      employerBurdenIncluded: false,
      note: 'Board cap',
      overwriteExisting: true,
    });

    // Seed baseline forwards form-typed target revenue and % when no prior locked payroll run exists
    const formTargetsSeed = buildSeedBaselineInput({
      legalEntityId: LE_ID,
      fiscalYear: 2027,
      targetMonthlyRevenueVnd: '250000000',
      targetPayrollPctOfRevenue: '20',
    });
    expect(formTargetsSeed).toEqual({
      legalEntityId: LE_ID,
      fiscalYear: 2027,
      mode: 'annual_org',
      targetRevenueVnd: '250000000',
      targetPayrollPctOfRevenue: '20',
      employerBurdenIncluded: true,
      overwriteExisting: false,
    });

    // When skipped seed returns existing annual 1.2B plan (100M/mo) alongside 75M/mo proposed baseline,
    // keptMonthlyCapFromSeedResult extracts 100M/mo (not the 75M proposed replacement).
    expect(
      keptMonthlyCapFromSeedResult({
        baselineMonthlyCapVnd: '75000000',
        plans: [
          {
            id: SLOT_1,
            legalEntityId: LE_ID,
            fiscalYear: 2026,
            periodMonth: null,
            scopeType: 'org',
            departmentId: null,
            departmentName: null,
            workLocationId: null,
            workLocationName: null,
            payrollCapVnd: '1200000000',
            targetRevenueVnd: null,
            targetPayrollPctOfRevenue: null,
            employerBurdenIncluded: true,
            status: 'active',
            note: null,
            createdBy: null,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    ).toBe('100000000');

    // Non-VND minor unit preservation (#11833): USD (2dp), JPY (0dp), KWD (3dp), and VND (0dp) parity.
    // USD manual cap: 100.50 USD/month -> 1206.00 USD/year (never rounded to 101 -> 1212).
    const usdManual = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      currency: 'USD',
      manualMonthlyCapVnd: '100.50',
    });
    expect(usdManual).toEqual({
      payload: {
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        periodMonth: null,
        scopeType: 'org',
        payrollCapVnd: '1206.00',
        employerBurdenIncluded: true,
      },
      monthlyCapVnd: '100.50',
      sourceKind: 'manual_cap',
    });

    // USD revenue-ratio cap: 402.00 USD/month x 25% = 100.50 USD/month -> 1206.00 USD/year.
    const usdRatio = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      minorUnits: 2,
      targetMonthlyRevenueVnd: '402.00',
      targetPayrollPctOfRevenue: '25',
    });
    expect(usdRatio).toEqual({
      payload: {
        legalEntityId: LE_ID,
        fiscalYear: 2026,
        periodMonth: null,
        scopeType: 'org',
        payrollCapVnd: '1206.00',
        targetRevenueVnd: '4824.00',
        targetPayrollPctOfRevenue: '25',
        employerBurdenIncluded: true,
      },
      monthlyCapVnd: '100.50',
      sourceKind: 'target_revenue_pct',
    });

    // USD existing annual plan ratio edit preserves fractional monthly revenue (4824.60 / 12 = 402.05).
    const usdExistingRatioEdit = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      currency: 'USD',
      manualMonthlyCapVnd: '100.50',
      targetMonthlyRevenueVnd: '402.05',
      targetPayrollPctOfRevenue: '20',
      manualCapEdited: false,
      targetRevEdited: false,
      targetPctEdited: true,
      existingPlan: {
        payrollCapVnd: '1206.00',
        targetRevenueVnd: '4824.60',
        targetPayrollPctOfRevenue: '25',
        employerBurdenIncluded: true,
        note: null,
      },
    });
    expect(usdExistingRatioEdit.monthlyCapVnd).toBe('80.41');
    expect(usdExistingRatioEdit.payload.payrollCapVnd).toBe('964.92');

    // JPY (0 minor units): ROUND_HALF_UP rounds 100000.5 -> 100001 -> 1200012/year in both branches.
    const jpyManual = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      currency: 'JPY',
      manualMonthlyCapVnd: '100000.5',
    });
    expect(jpyManual.monthlyCapVnd).toBe('100001');
    expect(jpyManual.payload.payrollCapVnd).toBe('1200012');

    const jpyRatio = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      currency: 'JPY',
      targetMonthlyRevenueVnd: '400002',
      targetPayrollPctOfRevenue: '25',
    });
    expect(jpyRatio.monthlyCapVnd).toBe('100001');
    expect(jpyRatio.payload.payrollCapVnd).toBe('1200012');
    expect(jpyRatio.payload.targetRevenueVnd).toBe('4800024');

    // KWD (3 minor units): explicit minorUnits: 3 preserves 3dp with ROUND_HALF_UP in both branches,
    // while currency: 'KWD' caps to 2dp matching zHrBudgetNonNegativeMoney / NUMERIC(18, 2) API limits.
    const kwdManual = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      minorUnits: 3,
      manualMonthlyCapVnd: '100.505',
    });
    expect(kwdManual.monthlyCapVnd).toBe('100.505');
    expect(kwdManual.payload.payrollCapVnd).toBe('1206.060');

    const kwdRatio = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      minorUnits: 3,
      targetMonthlyRevenueVnd: '402.020',
      targetPayrollPctOfRevenue: '25',
    });
    expect(kwdRatio.monthlyCapVnd).toBe('100.505');
    expect(kwdRatio.payload.payrollCapVnd).toBe('1206.060');
    expect(kwdRatio.payload.targetRevenueVnd).toBe('4824.240');

    const kwdHalfUp = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      minorUnits: 3,
      manualMonthlyCapVnd: '100.5055',
    });
    expect(kwdHalfUp.monthlyCapVnd).toBe('100.506');
    expect(kwdHalfUp.payload.payrollCapVnd).toBe('1206.072');

    const kwdApiCapped = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      currency: 'KWD',
      manualMonthlyCapVnd: '100.505',
    });
    expect(kwdApiCapped.monthlyCapVnd).toBe('100.51');
    expect(kwdApiCapped.payload.payrollCapVnd).toBe('1206.12');

    // VND (0 minor units) explicit and default parity: 1000000 VND/month -> 12000000 VND/year.
    const vndExplicit = buildAnnualOrgBudgetUpsertInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      currency: 'VND',
      manualMonthlyCapVnd: '1000000',
    });
    expect(vndExplicit.monthlyCapVnd).toBe('1000000');
    expect(vndExplicit.payload.payrollCapVnd).toBe('12000000');

    // Sibling helpers also preserve minor units for non-VND plans.
    expect(
      keptMonthlyCapFromSeedResult({
        currency: 'USD',
        baselineMonthlyCapVnd: '90.00',
        plans: [
          {
            id: SLOT_1,
            legalEntityId: LE_ID,
            fiscalYear: 2026,
            periodMonth: null,
            scopeType: 'org',
            departmentId: null,
            departmentName: null,
            workLocationId: null,
            workLocationName: null,
            payrollCapVnd: '1206.00',
            targetRevenueVnd: null,
            targetPayrollPctOfRevenue: null,
            employerBurdenIncluded: true,
            status: 'active',
            note: null,
            createdBy: null,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    ).toBe('100.50');

    const usdOverwriteSeed = buildSeedBaselineInput({
      legalEntityId: LE_ID,
      fiscalYear: 2026,
      currency: 'USD',
      overwriteExisting: true,
      existingPlan: {
        targetRevenueVnd: '4824.60',
        targetPayrollPctOfRevenue: '25',
        employerBurdenIncluded: true,
        note: null,
      },
    });
    expect(usdOverwriteSeed.targetRevenueVnd).toBe('402.05');
  });

  it('enforces exact VI/EN key & placeholder parity, zero em/en dashes, and #1210 Vy-only compliance', () => {
    const viBudget = collectLeafStrings(viMessages.hrPayroll.budgetPlanner);
    const enBudget = collectLeafStrings(enMessages.hrPayroll.budgetPlanner);
    expect(Object.keys(viBudget).sort()).toEqual(Object.keys(enBudget).sort());
    for (const key of Object.keys(viBudget)) {
      expect(placeholdersOf(viBudget[key]!), `budgetPlanner.${key}`).toEqual(
        placeholdersOf(enBudget[key]!),
      );
    }

    const viQuota = collectLeafStrings(viMessages.hrRecruiting.headcountQuota);
    const enQuota = collectLeafStrings(enMessages.hrRecruiting.headcountQuota);
    expect(Object.keys(viQuota).sort()).toEqual(Object.keys(enQuota).sort());
    for (const key of Object.keys(viQuota)) {
      expect(placeholdersOf(viQuota[key]!), `headcountQuota.${key}`).toEqual(
        placeholdersOf(enQuota[key]!),
      );
    }

    expect(viMessages.hrPayroll.tabs.budget).toBeTruthy();
    expect(enMessages.hrPayroll.tabs.budget).toBeTruthy();

    const allNewStrings = [
      ...Object.values(viBudget),
      ...Object.values(enBudget),
      ...Object.values(viQuota),
      ...Object.values(enQuota),
      viMessages.hrPayroll.tabs.budget,
      enMessages.hrPayroll.tabs.budget,
    ];
    for (const text of allNewStrings) {
      expect(text, `no em/en dash in: ${text}`).not.toMatch(/[\u2014\u2013]/);
      expect(text, `no #1210 violation in: ${text}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|assistant|chatbot/i);
    }
  });
});
