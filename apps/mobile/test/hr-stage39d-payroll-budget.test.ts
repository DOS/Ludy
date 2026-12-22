// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 39D S39D-4 (issue #11138): Mobile Payroll Budget Forecast Card
// (HrOpsCommandView, owner/admin only, biometric lock, Finance-off manual target fallback,
// 60-day cash cliff, Ly 3 deterministic llmCost: 0 checks & AI-off brief fallback, auto-hidden
// empty dept/branch splits), Salary-Isolated Headcount Slots Card (HrTeamConsoleView, zero VND),
// ops-pulse watch mapping, 5-trigger cache purge, minHeight: 48 touch targets, i18n parity,
// @ludy/kernel-contract Zod sync, hygiene, and #1210 Vy-only compliance.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  loadHrBudgetForecast,
  loadHrHeadcountSlots,
  requestHrBudgetBrief,
} from '../src/screens/hr/budget-forecast-actions.ts';
import {
  BUDGET_CACHE_PURGE_TRIGGERS,
  budgetActualSourceMessageKey,
  budgetBriefAiReasonMessageKey,
  budgetBriefAiReasonTone,
  budgetCheckCodeMessageKey,
  budgetCheckTone,
  budgetCliffReasonMessageKey,
  budgetForecastFailureMessageKey,
  budgetRevenueSourceMessageKey,
  budgetRevenueSourceTone,
  budgetVarianceStatusMessageKey,
  budgetVarianceStatusTone,
  buildDeterministicBudgetBrief,
  buildHrBudgetBriefInput,
  buildHrBudgetForecastInput,
  buildHrHeadcountSlotsInput,
  canViewBudgetForecast,
  canViewHeadcountSlots,
  classifyBudgetForecastError,
  createBudgetForecastGate,
  filterHeadcountSlotsByDepartment,
  formatBudgetDecimal,
  formatBudgetVnd,
  formatSignedBudgetDecimal,
  formatSignedBudgetVnd,
  formatUnsignedBudgetVnd,
  getVisibleBranchSplits,
  getVisibleDepartmentSplits,
  headcountScopeTypeMessageKey,
  headcountSlotsFailureMessageKey,
  headcountSlotStatusTone,
  HR_BUDGET_CHECK_CODES,
  HR_BUDGET_DEFAULT_HORIZON,
  HR_BUDGET_FORECAST_QUERY_PREFIX,
  HR_BUDGET_HORIZON_OPTIONS,
  HR_HEADCOUNT_SLOTS_QUERY_PREFIX,
  hrBudgetForecastQueryKey,
  hrBudgetForecastScopeKey,
  hrHeadcountSlotsQueryKey,
  hrHeadcountSlotsScopeKey,
  isNegativeDecimal,
  isNonZeroDecimal,
  isPositiveDecimal,
  normalizeBudgetHorizon,
  parseSignedDecimalMicroUnits,
  purgeBudgetForecastQueries,
  purgeBudgetQueriesForTrigger,
  purgeHeadcountSlotsQueries,
  resolveDeterministicBudgetChecks,
  resolveHeadcountSlotStatus,
  summarizeHeadcountSlots,
  toSalaryIsolatedHeadcountSlots,
  type HrBudgetForecastResult,
  type HrBudgetScopeVariance,
  type HrHeadcountSlotListResult,
  type HrHeadcountSlotView,
} from '../src/screens/hr/budget-forecast-model.ts';
import { HR_BUDGET_FORECAST_MESSAGES } from '../src/screens/hr/i18n-budget-forecast.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage39dContractExports {
  zHrBudgetForecastGet: ContractSchema;
  zHrBudgetBriefAsk: ContractSchema;
  zHrHeadcountSlotList: ContractSchema;
  zHrHeadcountSlotListResult: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-000000039d01';
const DEPT_SALES_ID = '00000000-0000-4000-8000-000000039d11';
const DEPT_ENG_ID = '00000000-0000-4000-8000-000000039d12';
const BRANCH_HCM_ID = '00000000-0000-4000-8000-000000039d21';
const SLOT_ID_1 = '00000000-0000-4000-8000-000000039d31';
const SLOT_ID_2 = '00000000-0000-4000-8000-000000039d32';
const SLOT_ID_3 = '00000000-0000-4000-8000-000000039d33';
const USER_OWNER_ID = '00000000-0000-4000-8000-000000039d41';
const USER_MANAGER_ID = '00000000-0000-4000-8000-000000039d42';

function resolvePackageEntry(packageRelDir: string): string {
  const pkgDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const relEntry =
    typeof rootExport === 'string'
      ? rootExport
      : (rootExport?.import ?? rootExport?.default ?? pkg.main ?? './src/index.ts');
  return pathToFileURL(join(pkgDir, relEntry)).href;
}

async function loadContractModule(): Promise<HrStage39dContractExports> {
  return (await import(resolvePackageEntry('packages/kernel-contract'))) as HrStage39dContractExports;
}

function makeScopeVariance(overrides: Partial<HrBudgetScopeVariance> = {}): HrBudgetScopeVariance {
  return {
    month: '2026-12',
    scopeType: 'org',
    scopeId: null,
    scopeName: 'Toàn công ty',
    budgetCapVnd: '250000000',
    actualPayrollVnd: '210000000',
    actualSource: 'locked_run',
    committedOffersVnd: '25000000',
    plannedHiresVnd: '18000000',
    actualPlusCommittedVnd: '235000000',
    totalForecastVnd: '253000000',
    varianceVsActualVnd: '40000000',
    varianceVsCommittedVnd: '15000000',
    varianceVsForecastVnd: '-3000000',
    utilizationActualPct: '84',
    utilizationCommittedPct: '94',
    utilizationForecastPct: '101.2',
    status: 'near_cap',
    activeHeadcount: 14,
    committedOfferHeadcount: 1,
    approvedHeadcount: 16,
    ...overrides,
  };
}

function makeForecastResult(overrides: Partial<HrBudgetForecastResult> = {}): HrBudgetForecastResult {
  return {
    legalEntityId: LEGAL_ENTITY_ID,
    fiscalYear: 2026,
    startMonth: '2026-12',
    horizonMonths: 6,
    revenueBridge: {
      revenueSource: 'manual_target',
      financeAppEnabled: false,
      monthlyRevenueVnd: '700000000',
      ytdRevenueVnd: null,
      prior3MonthAvgRevenueVnd: null,
      cashBalanceVnd: null,
      payrollPctOfRevenue: '33.57',
      targetPayrollPctOfRevenue: '30',
      variancePctPoints: '3.57',
      exceedsTargetRatio: true,
      prior3MonthAvgPayrollPct: '27.5',
      ratioSpikePp: '6.07',
    },
    currentMonthVariance: makeScopeVariance(),
    departmentSplits: [],
    branchSplits: [],
    hasDepartments: false,
    hasBranches: false,
    months: [
      {
        month: '2026-12',
        activeHeadcount: 14,
        committedOfferHeadcount: 1,
        plannedHireHeadcount: 1,
        totalHeadcount: 16,
        activeGrossVnd: '170000000',
        activeEmployerBurdenVnd: '40000000',
        committedOfferGrossVnd: '20242915',
        committedOfferEmployerBurdenVnd: '4757085',
        plannedHireGrossVnd: '14574899',
        plannedHireEmployerBurdenVnd: '3425101',
        totalGrossVnd: '204817814',
        totalEmployerBurdenVnd: '48182186',
        tetAccrualVnd: '17068151',
        tetPayoutCliffVnd: '0',
        totalCashOutflowVnd: '253000000',
        totalAccruedCostVnd: '270068151',
        budgetCapVnd: '250000000',
        budgetVarianceVnd: '-3000000',
        actualPayrollVnd: '210000000',
        actualRunStatus: 'locked',
        revenueVnd: '700000000',
        payrollPctOfRevenue: '33.57',
        isTetPayoutMonth: false,
        isCashCliff60d: false,
        cliffReasons: [],
      },
      {
        month: '2027-01',
        activeHeadcount: 15,
        committedOfferHeadcount: 1,
        plannedHireHeadcount: 1,
        totalHeadcount: 17,
        activeGrossVnd: '190000000',
        activeEmployerBurdenVnd: '44650000',
        committedOfferGrossVnd: '20000000',
        committedOfferEmployerBurdenVnd: '4700000',
        plannedHireGrossVnd: '0',
        plannedHireEmployerBurdenVnd: '0',
        totalGrossVnd: '210000000',
        totalEmployerBurdenVnd: '49350000',
        tetAccrualVnd: '17500000',
        tetPayoutCliffVnd: '190000000',
        totalCashOutflowVnd: '449350000',
        totalAccruedCostVnd: '276850000',
        budgetCapVnd: '250000000',
        budgetVarianceVnd: '-199350000',
        actualPayrollVnd: null,
        actualRunStatus: 'none',
        revenueVnd: '700000000',
        payrollPctOfRevenue: '64.19',
        isTetPayoutMonth: true,
        isCashCliff60d: true,
        cliffReasons: ['tet_payout', 'committed_offers', 'scheduled_raises'],
      },
    ],
    totals: {
      totalGrossVnd: '1240000000',
      totalEmployerBurdenVnd: '291400000',
      totalTetAccrualVnd: '103333333',
      totalTetPayoutCliffVnd: '190000000',
      totalCashOutflowVnd: '1721400000',
      totalAccruedCostVnd: '1634733333',
      peakMonth: '2027-01',
      peakCashOutflowVnd: '449350000',
    },
    cashCliffs60d: [
      {
        month: '2027-01',
        projectedOutflowVnd: '449350000',
        baselineMonthlyOutflowVnd: '253000000',
        spikeVnd: '196350000',
        spikePct: '77.61',
        reasons: ['tet_payout', 'committed_offers', 'scheduled_raises'],
      },
    ],
    committedPipeline: [],
    checks: [
      {
        code: 'budget_overrun',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        summaryVi: 'Quỹ lương đã tiệm cận ngưỡng cảnh báo từ 90% trở lên ở 1 phạm vi.',
        summaryEn: 'Payroll utilization reached the 90% warning threshold across 1 scope(s).',
      },
      {
        code: 'payroll_revenue_ratio_spike',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        summaryVi: 'Tỷ lệ quỹ lương trên doanh thu đạt 33,57%, vượt mục tiêu 30%.',
        summaryEn: 'Payroll % of Revenue reached 33.57%, exceeding the 30% target.',
      },
      {
        code: 'cash_cliff_60d',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        summaryVi: 'Phát hiện 1 tháng đỉnh chi tiền mặt trong 60 ngày tới (2027-01).',
        summaryEn: 'Detected 1 upcoming 60-day cash-outflow cliff month (2027-01).',
      },
    ],
    hasCommentaryRules: true,
    ...overrides,
  };
}

function makeHeadcountSlot(overrides: Partial<HrHeadcountSlotView> = {}): HrHeadcountSlotView {
  return {
    id: SLOT_ID_1,
    legalEntityId: LEGAL_ENTITY_ID,
    fiscalYear: 2026,
    scopeType: 'department',
    departmentId: DEPT_SALES_ID,
    departmentName: 'Kinh doanh',
    workLocationId: null,
    workLocationName: null,
    roleTitle: 'Chuyên viên kinh doanh B2B',
    approvedHeadcount: 6,
    activeHeadcount: 4,
    openJobOpeningCount: 1,
    remainingSlots: 1,
    plannedStartMonth: '2027-01',
    status: 'active',
    ...overrides,
  };
}

function makeHeadcountSlotResult(
  overrides: Partial<HrHeadcountSlotListResult> = {},
): HrHeadcountSlotListResult {
  const slots = overrides.slots ?? [
    makeHeadcountSlot(),
    makeHeadcountSlot({
      id: SLOT_ID_2,
      departmentId: DEPT_ENG_ID,
      departmentName: 'Kỹ thuật',
      roleTitle: 'Kỹ sư phần mềm',
      approvedHeadcount: 4,
      activeHeadcount: 4,
      openJobOpeningCount: 0,
      remainingSlots: 0,
      plannedStartMonth: null,
    }),
    makeHeadcountSlot({
      id: SLOT_ID_3,
      scopeType: 'work_location',
      departmentId: null,
      departmentName: null,
      workLocationId: BRANCH_HCM_ID,
      workLocationName: 'Chi nhánh Quận 1',
      roleTitle: 'Cửa hàng trưởng',
      approvedHeadcount: 2,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: -1,
      plannedStartMonth: '2027-02',
    }),
  ];
  return {
    legalEntityId: LEGAL_ENTITY_ID,
    fiscalYear: 2026,
    scopeRole: 'manager',
    slots,
    totalApprovedHeadcount: slots.reduce((sum, s) => sum + s.approvedHeadcount, 0),
    ...overrides,
  };
}

function makeMockClient(overrides: {
  forecastGet?: ReturnType<typeof vi.fn>;
  brief?: ReturnType<typeof vi.fn>;
  slots?: ReturnType<typeof vi.fn>;
} = {}): LudyClient {
  return {
    hr: {
      budget: {
        forecast: {
          get: overrides.forecastGet ?? vi.fn(async () => makeForecastResult()),
        },
        brief:
          overrides.brief ??
          vi.fn(async () => buildDeterministicBudgetBrief(makeForecastResult(), 'vi', 'off')),
        headcount: {
          slots: overrides.slots ?? vi.fn(async () => makeHeadcountSlotResult()),
        },
      },
    },
  } as unknown as LudyClient;
}

describe('Stage 39D contract Zod schema alignment', () => {
  it('builds payloads that validate cleanly against @ludy/kernel-contract Stage 39D schemas', async () => {
    const contract = await loadContractModule();

    const forecastInput = buildHrBudgetForecastInput({
      legalEntityId: LEGAL_ENTITY_ID,
      startMonth: '2026-12',
      horizonMonths: 12,
    });
    expect(forecastInput).toEqual({
      legalEntityId: LEGAL_ENTITY_ID,
      startMonth: '2026-12',
      horizonMonths: 12,
    });
    expect(contract.zHrBudgetForecastGet.safeParse(forecastInput).success).toBe(true);

    // Invalid horizon/month gracefully normalize to strict-schema defaults
    const normalizedForecastInput = buildHrBudgetForecastInput({
      startMonth: '2026-99',
      horizonMonths: 99,
    });
    expect(normalizedForecastInput).toEqual({ horizonMonths: HR_BUDGET_DEFAULT_HORIZON });
    expect(contract.zHrBudgetForecastGet.safeParse(normalizedForecastInput).success).toBe(true);

    const briefInput = buildHrBudgetBriefInput({
      legalEntityId: LEGAL_ENTITY_ID,
      startMonth: '2026-12',
      horizonMonths: 3,
      lang: 'en',
    });
    expect(contract.zHrBudgetBriefAsk.safeParse(briefInput).success).toBe(true);

    const slotsInput = buildHrHeadcountSlotsInput({
      legalEntityId: LEGAL_ENTITY_ID,
      fiscalYear: 2026,
    });
    expect(contract.zHrHeadcountSlotList.safeParse(slotsInput).success).toBe(true);

    const outOfRangeYearInput = buildHrHeadcountSlotsInput({ fiscalYear: 1999 });
    expect(outOfRangeYearInput).toEqual({});
    expect(contract.zHrHeadcountSlotList.safeParse(outOfRangeYearInput).success).toBe(true);

    // Salary-isolated projection matches strict zHrHeadcountSlotListResult
    const projected = toSalaryIsolatedHeadcountSlots(makeHeadcountSlotResult());
    expect(contract.zHrHeadcountSlotListResult.safeParse(projected).success).toBe(true);
  });
});

describe('RBAC gating & strict salary isolation', () => {
  it('strictly restricts HrBudgetForecastCard and payroll budget RPCs to owner and admin', async () => {
    expect(canViewBudgetForecast('owner')).toBe(true);
    expect(canViewBudgetForecast('admin')).toBe(true);
    expect(canViewBudgetForecast('member')).toBe(false);
    expect(canViewBudgetForecast('viewer')).toBe(false);

    expect(canViewHeadcountSlots('owner')).toBe(true);
    expect(canViewHeadcountSlots('admin')).toBe(true);
    expect(canViewHeadcountSlots('member')).toBe(true);
    expect(canViewHeadcountSlots('viewer')).toBe(false);

    const forecastGet = vi.fn(async () => makeForecastResult());
    const brief = vi.fn(async () =>
      buildDeterministicBudgetBrief(makeForecastResult(), 'vi', 'off'),
    );
    const client = makeMockClient({ forecastGet, brief });

    // Non-admin roles must never trigger network requests
    for (const blockedRole of ['member', 'viewer'] as const) {
      const forecastOutcome = await loadHrBudgetForecast({ client }, blockedRole, {
        horizonMonths: 6,
      });
      expect(forecastOutcome).toEqual({ ok: false, reason: 'forbidden' });

      const briefOutcome = await requestHrBudgetBrief({ client }, blockedRole, {
        horizonMonths: 6,
        lang: 'vi',
      });
      expect(briefOutcome).toEqual({ ok: false, reason: 'forbidden' });
    }
    expect(forecastGet).not.toHaveBeenCalled();
    expect(brief).not.toHaveBeenCalled();

    // Owner and admin succeed
    const ownerOutcome = await loadHrBudgetForecast({ client }, 'owner', { horizonMonths: 6 });
    expect(ownerOutcome.ok).toBe(true);
    expect(forecastGet).toHaveBeenCalledTimes(1);
  });

  it('strictly isolates HrHeadcountSlotsCard from VND, salary, and budget-cap fields', async () => {
    const poisonedPayload = {
      ...makeHeadcountSlotResult(),
      payrollCapVnd: '999999999',
      slots: [
        {
          ...makeHeadcountSlot(),
          plannedMonthlyGrossVnd: '25000000',
          budgetCapVnd: '200000000',
          salaryVnd: '30000000',
        },
      ],
    } as unknown as HrHeadcountSlotListResult;

    const slotsFn = vi.fn(async () => poisonedPayload);
    const client = makeMockClient({ slots: slotsFn });

    const outcome = await loadHrHeadcountSlots({ client }, { fiscalYear: 2026 });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      const serialized = JSON.stringify(outcome.value);
      expect(serialized).not.toContain('payrollCapVnd');
      expect(serialized).not.toContain('plannedMonthlyGrossVnd');
      expect(serialized).not.toContain('budgetCapVnd');
      expect(serialized).not.toContain('salaryVnd');
      expect(serialized).not.toContain('25000000');
      expect(outcome.value.slots).toHaveLength(1);
      expect(outcome.value.slots[0]?.approvedHeadcount).toBe(6);
      expect(outcome.value.slots[0]?.activeHeadcount).toBe(4);
      expect(outcome.value.slots[0]?.openJobOpeningCount).toBe(1);
      expect(outcome.value.slots[0]?.remainingSlots).toBe(1);
    }

    // Static source inspection: HrHeadcountSlotsCard never imports money formatters or forecast RPCs
    const slotsCardSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrHeadcountSlotsCard.tsx'),
      'utf8',
    );
    const codeOnly = slotsCardSrc
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    expect(codeOnly).not.toMatch(
      /formatMoney|formatBudgetVnd|loadHrBudgetForecast|requestHrBudgetBrief|payrollCap|plannedMonthlyGross|budgetCap|VND|₫/,
    );
  });

  it('filters headcount slots by department while preserving branch slots and summarizes counts without double-counting shared scopes or overlapping scope types', () => {
    const allSlots = makeHeadcountSlotResult().slots;
    const filtered = filterHeadcountSlotsByDepartment(allSlots, DEPT_SALES_ID);
    expect(filtered.map((s) => s.id)).toEqual([SLOT_ID_1, SLOT_ID_3]);

    expect(resolveHeadcountSlotStatus(allSlots[0]!)).toBe('available');
    expect(resolveHeadcountSlotStatus(allSlots[1]!)).toBe('full');
    expect(resolveHeadcountSlotStatus(allSlots[2]!)).toBe('exceeded');

    expect(headcountSlotStatusTone('available')).toBe('success');
    expect(headcountSlotStatusTone('full')).toBe('warn');
    expect(headcountSlotStatusTone('exceeded')).toBe('danger');

    // Two distinct departments + one work_location: never sum overlapping department + branch pools
    const mixedSummary = summarizeHeadcountSlots(allSlots);
    expect(mixedSummary.primaryScopeType).toBe('department');
    expect(mixedSummary.totalApproved).toBe(10);
    expect(mixedSummary.totalActive).toBe(8);
    expect(mixedSummary.totalOpenings).toBe(1);
    expect(mixedSummary.totalRemaining).toBe(1);
    expect(mixedSummary.exceededCount).toBe(1);
    expect(mixedSummary.fullCount).toBe(1);
    expect(mixedSummary.byScopeType).toEqual([
      {
        scopeType: 'department',
        scopeCount: 2,
        totalApproved: 10,
        totalActive: 8,
        totalOpenings: 1,
        totalRemaining: 1,
        exceededCount: 0,
        fullCount: 1,
      },
      {
        scopeType: 'work_location',
        scopeCount: 1,
        totalApproved: 2,
        totalActive: 2,
        totalOpenings: 1,
        totalRemaining: -1,
        exceededCount: 1,
        fullCount: 0,
      },
    ]);

    // Two role lines inside ONE department: server repeats active/openings/remaining per scope
    // (approved 5 + 2 = 7, active 2, openings 1, remaining 4) -> must NOT double-count to 4/2/8!
    const sameDeptTwoRoles = [
      makeHeadcountSlot({
        id: SLOT_ID_1,
        roleTitle: 'Account Executive',
        approvedHeadcount: 5,
        activeHeadcount: 2,
        openJobOpeningCount: 1,
        remainingSlots: 4,
      }),
      makeHeadcountSlot({
        id: SLOT_ID_2,
        departmentId: DEPT_SALES_ID,
        departmentName: 'Kinh doanh',
        roleTitle: 'Sales Support',
        approvedHeadcount: 2,
        activeHeadcount: 2,
        openJobOpeningCount: 1,
        remainingSlots: 4,
      }),
    ];
    const sameDeptSummary = summarizeHeadcountSlots(sameDeptTwoRoles);
    expect(sameDeptSummary.primaryScopeType).toBe('department');
    expect(sameDeptSummary.totalApproved).toBe(7);
    expect(sameDeptSummary.totalActive).toBe(2);
    expect(sameDeptSummary.totalOpenings).toBe(1);
    expect(sameDeptSummary.totalRemaining).toBe(4);
    expect(sameDeptSummary.byScopeType).toHaveLength(1);
    expect(sameDeptSummary.byScopeType[0]?.scopeCount).toBe(1);

    // Org + department lines for owner/admin: org is primary, never added to department counts
    const orgAndDept = [
      makeHeadcountSlot({
        id: SLOT_ID_3,
        scopeType: 'org',
        departmentId: null,
        departmentName: null,
        roleTitle: 'Toàn công ty',
        approvedHeadcount: 15,
        activeHeadcount: 10,
        openJobOpeningCount: 2,
        remainingSlots: 3,
      }),
      ...sameDeptTwoRoles,
    ];
    const orgSummary = summarizeHeadcountSlots(orgAndDept);
    expect(orgSummary.primaryScopeType).toBe('org');
    expect(orgSummary.totalApproved).toBe(15);
    expect(orgSummary.totalActive).toBe(10);
    expect(orgSummary.totalOpenings).toBe(2);
    expect(orgSummary.totalRemaining).toBe(3);
    expect(orgSummary.byScopeType.map((g) => g.scopeType)).toEqual(['org', 'department']);
  });
});

describe('Biometric gate discipline (createPayrollCloseGate) & immediate memory wipe', () => {
  it('starts locked, blocks without device lock or on cancel, unlocks, and wipes memory on hide/background/leave/switch', async () => {
    const qc = new QueryClient();
    const forecastKey = hrBudgetForecastQueryKey('https://ludy.vn', 'acme', USER_OWNER_ID, 6);
    const purgeSpy = vi.fn(() => purgeBudgetForecastQueries(qc));

    let deviceLevel: 'none' | 'passcode' | 'biometric' = 'none';
    let authAnswer = false;
    const gate = createBudgetForecastGate({
      authenticate: async () => authAnswer,
      level: async () => deviceLevel,
      purgeQueries: purgeSpy,
      isScopeActive: () => true,
    });

    expect(gate.snapshot().status).toBe('locked');

    // No device lock -> refused and stays locked
    const noLock = await gate.unlock('scope-a', 'Unlock');
    expect(noLock).toEqual({ ok: false, reason: 'no-device-lock' });
    expect(gate.snapshot().status).toBe('locked');
    expect(gate.snapshot().lastError).toBe('no-device-lock');

    // Biometric cancelled -> stays locked
    deviceLevel = 'biometric';
    authAnswer = false;
    const cancelled = await gate.unlock('scope-a', 'Unlock');
    expect(cancelled).toEqual({ ok: false, reason: 'biometric-cancelled' });
    expect(gate.snapshot().status).toBe('locked');

    // Biometric confirmed -> unlocked
    authAnswer = true;
    const ok = await gate.unlock('scope-a', 'Unlock');
    expect(ok).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');

    // Populate memory cache and verify immediate wipe on user-hide
    qc.setQueryData(forecastKey, makeForecastResult());
    expect(qc.getQueryData(forecastKey)).toBeDefined();
    gate.lock('user-hide');
    expect(gate.snapshot().status).toBe('locked');
    expect(qc.getQueryData(forecastKey)).toBeUndefined();

    // Re-unlock and verify immediate wipe on app-background via syncContext
    await gate.unlock('scope-a', 'Unlock');
    qc.setQueryData(forecastKey, makeForecastResult());
    gate.syncContext({
      scopeKey: 'scope-a',
      isActiveTab: true,
      isAppActive: false,
      isBackgrounded: true,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(qc.getQueryData(forecastKey)).toBeUndefined();

    // Re-unlock and verify immediate wipe on org-switch
    await gate.unlock('scope-a', 'Unlock');
    qc.setQueryData(forecastKey, makeForecastResult());
    gate.syncContext({
      scopeKey: 'scope-b',
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(qc.getQueryData(forecastKey)).toBeUndefined();

    expect(purgeSpy).toHaveBeenCalled();

    // Verify HrBudgetForecastCard disables prefetch while locked, checks live gate before fetch & MFA refetch, and keeps zero stale/gc retention
    const forecastCardSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrBudgetForecastCard.tsx'),
      'utf8',
    );
    expect(forecastCardSrc).toContain('createBudgetForecastGate');
    expect(forecastCardSrc).toContain('enabled: isUnlocked');
    expect(forecastCardSrc).toContain('if (signal.aborted || !isLiveUnlocked())');
    expect(forecastCardSrc).toContain('if (isLiveUnlocked())');
    expect(forecastCardSrc).toContain('staleTime: 0');
    expect(forecastCardSrc).toContain('gcTime: 0');

    // Verify HrHeadcountSlotsCard gates query execution on AppState isAppActive
    const slotsCardSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrHeadcountSlotsCard.tsx'),
      'utf8',
    );
    expect(slotsCardSrc).toContain('enabled: !isReadOnly && isActive && isAppActive && canAccess');
  });
});

describe('Decimal-string formatting, auto-hidden empty splits, Finance-off fallback & Ly checks', () => {
  it('formats large decimal VND strings and percentages via exact BigInt without JS floats', () => {
    expect(formatBudgetVnd('9999999999999999.75', 'vi')).toBe('9.999.999.999.999.999,75 ₫');
    expect(formatBudgetVnd('235000000', 'en')).toBe('235,000,000 ₫');
    expect(formatSignedBudgetVnd('15000000', 'vi')).toBe('+15.000.000 ₫');
    expect(formatSignedBudgetVnd('-3000000', 'vi')).toBe('-3.000.000 ₫');
    expect(formatSignedBudgetVnd('0', 'vi')).toBe('0 ₫');
    expect(formatUnsignedBudgetVnd('-3000000', 'vi')).toBe('3.000.000 ₫');
    expect(formatUnsignedBudgetVnd('15000000', 'en')).toBe('15,000,000 ₫');

    expect(formatBudgetDecimal('33.57', 'vi')).toBe('33,57');
    expect(formatSignedBudgetDecimal('3.57', 'en')).toBe('+3.57');
    expect(formatSignedBudgetDecimal('-2.5', 'en')).toBe('-2.5');

    expect(parseSignedDecimalMicroUnits('1234567890123456.123456')).toBe(1234567890123456123456n);
    expect(parseSignedDecimalMicroUnits('-0.000001')).toBe(-1n);
    expect(isPositiveDecimal('0.01')).toBe(true);
    expect(isNegativeDecimal('-0.01')).toBe(true);
    expect(isNonZeroDecimal('0.00')).toBe(false);
    expect(normalizeBudgetHorizon(3)).toBe(3);
    expect(normalizeBudgetHorizon(6)).toBe(6);
    expect(normalizeBudgetHorizon(12)).toBe(12);
    expect(normalizeBudgetHorizon(9)).toBe(6);
    expect(HR_BUDGET_HORIZON_OPTIONS).toEqual([3, 6, 12]);
  });

  it('auto-hides empty department and branch splits when unconfigured', () => {
    const emptyForecast = makeForecastResult({
      hasDepartments: false,
      hasBranches: false,
      departmentSplits: [makeScopeVariance({ scopeType: 'department', scopeId: DEPT_SALES_ID })],
      branchSplits: [makeScopeVariance({ scopeType: 'work_location', scopeId: BRANCH_HCM_ID })],
    });
    expect(getVisibleDepartmentSplits(emptyForecast)).toEqual([]);
    expect(getVisibleBranchSplits(emptyForecast)).toEqual([]);

    const configuredForecast = makeForecastResult({
      hasDepartments: true,
      hasBranches: true,
      departmentSplits: [
        makeScopeVariance({
          scopeType: 'department',
          scopeId: DEPT_SALES_ID,
          scopeName: 'Kinh doanh',
        }),
        makeScopeVariance({
          scopeType: 'department',
          scopeId: DEPT_ENG_ID,
          scopeName: 'Phòng trống',
          budgetCapVnd: null,
          actualPayrollVnd: '0',
          committedOffersVnd: '0',
          plannedHiresVnd: '0',
          actualPlusCommittedVnd: '0',
          totalForecastVnd: '0',
          activeHeadcount: 0,
          committedOfferHeadcount: 0,
          approvedHeadcount: 0,
          status: 'no_budget',
        }),
      ],
      branchSplits: [
        makeScopeVariance({
          scopeType: 'work_location',
          scopeId: BRANCH_HCM_ID,
          scopeName: 'Chi nhánh Quận 1',
        }),
      ],
    });
    expect(getVisibleDepartmentSplits(configuredForecast)).toHaveLength(1);
    expect(getVisibleDepartmentSplits(configuredForecast)[0]?.scopeId).toBe(DEPT_SALES_ID);
    expect(getVisibleBranchSplits(configuredForecast)).toHaveLength(1);
  });

  it('surfaces all 3 Ly deterministic llmCost: 0 checks and 100% AI-off deterministic fallback brief', () => {
    const forecastWithoutChecks = makeForecastResult({ checks: [] });
    const checks = resolveDeterministicBudgetChecks(forecastWithoutChecks);
    expect(checks.map((c) => c.code)).toEqual(HR_BUDGET_CHECK_CODES);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(checks.find((c) => c.code === 'budget_overrun')?.severity).toBe('warn');
    expect(checks.find((c) => c.code === 'payroll_revenue_ratio_spike')?.severity).toBe('warn');
    expect(checks.find((c) => c.code === 'cash_cliff_60d')?.severity).toBe('warn');

    const briefVi = buildDeterministicBudgetBrief(forecastWithoutChecks, 'vi', 'off');
    expect(briefVi.tainted).toBe(true);
    expect(briefVi.humanApprovalRequired).toBe(true);
    expect(briefVi.ai).toEqual({ ok: false, reason: 'off' });
    expect(briefVi.revenueSource).toBe('manual_target');
    expect(briefVi.highlights.some((h) => h.includes('doanh thu mục tiêu thủ công'))).toBe(true);
    expect(briefVi.highlights.some((h) => h.includes('2027-01'))).toBe(true);
    expect(briefVi.nextActions.length).toBeGreaterThanOrEqual(2);

    const briefEn = buildDeterministicBudgetBrief(forecastWithoutChecks, 'en', 'budget');
    expect(briefEn.ai).toEqual({ ok: false, reason: 'budget' });
    expect(briefEn.highlights.some((h) => h.includes('manual target revenue'))).toBe(true);
  });

  it('classifies errors cleanly across budget forecast and headcount slots', () => {
    expect(classifyBudgetForecastError({ code: 'RATE_LIMITED', status: 429 }).reason).toBe(
      'rate-limited',
    );
    expect(classifyBudgetForecastError({ code: 'VALIDATION', status: 422 }).reason).toBe(
      'validation',
    );
    expect(classifyBudgetForecastError({ code: 'FORBIDDEN', status: 403 }).reason).toBe(
      'forbidden',
    );

    expect(budgetForecastFailureMessageKey('forbidden')).toBe('hr.ops.budget.error.forbidden');
    expect(budgetForecastFailureMessageKey('validation')).toBe('hr.ops.budget.error.validation');
    expect(budgetForecastFailureMessageKey('rate-limited')).toBe('hr.ops.budget.error.rateLimited');
    expect(headcountSlotsFailureMessageKey('forbidden')).toBe(
      'hr.team.headcountSlots.error.forbidden',
    );
    expect(headcountSlotsFailureMessageKey('rate-limited')).toBe(
      'hr.team.headcountSlots.error.rateLimited',
    );
  });
});

describe('5-trigger cache purge registration and runtime behavior', () => {
  it('cancels and removes both [hr, budget-forecast] and [hr, headcount-slots] across all 5 triggers', () => {
    expect(HR_BUDGET_FORECAST_QUERY_PREFIX).toEqual(['hr', 'budget-forecast']);
    expect(HR_HEADCOUNT_SLOTS_QUERY_PREFIX).toEqual(['hr', 'headcount-slots']);
    expect(BUDGET_CACHE_PURGE_TRIGGERS).toEqual([
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
      'not-linked',
    ]);

    const qc = new QueryClient();
    const cancelSpy = vi.spyOn(qc, 'cancelQueries');
    const forecastKey = hrBudgetForecastQueryKey('https://ludy.vn', 'acme', USER_OWNER_ID, 6);
    const slotsKey = hrHeadcountSlotsQueryKey('https://ludy.vn', 'acme', USER_MANAGER_ID, 2026);

    expect(hrBudgetForecastScopeKey('https://ludy.vn', 'acme')).toEqual([
      'hr',
      'budget-forecast',
      'https://ludy.vn',
      'acme',
    ]);
    expect(hrHeadcountSlotsScopeKey('https://ludy.vn', 'acme')).toEqual([
      'hr',
      'headcount-slots',
      'https://ludy.vn',
      'acme',
    ]);

    for (const trigger of BUDGET_CACHE_PURGE_TRIGGERS) {
      qc.setQueryData(forecastKey, makeForecastResult());
      qc.setQueryData(slotsKey, makeHeadcountSlotResult());

      purgeBudgetQueriesForTrigger(qc, trigger);

      expect(qc.getQueryData(forecastKey), `budget-forecast purged on ${trigger}`).toBeUndefined();
      expect(qc.getQueryData(slotsKey), `headcount-slots purged on ${trigger}`).toBeUndefined();
    }

    qc.setQueryData(forecastKey, makeForecastResult());
    purgeBudgetForecastQueries(qc);
    expect(qc.getQueryData(forecastKey)).toBeUndefined();

    qc.setQueryData(slotsKey, makeHeadcountSlotResult());
    purgeHeadcountSlotsQueries(qc);
    expect(qc.getQueryData(slotsKey)).toBeUndefined();

    expect(cancelSpy).toHaveBeenCalled();
  });

  it('wires both budget-forecast and headcount-slots purges into HrWorkspaceScreen and host views', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('purgeBudgetForecastQueries(qc)');
    expect(workspaceSrc).toContain('purgeHeadcountSlotsQueries(qc)');
    expect(workspaceSrc).toContain('HR_BUDGET_FORECAST_QUERY_PREFIX');
    expect(workspaceSrc).toContain('HR_HEADCOUNT_SLOTS_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrBudgetForecastScopeKey(serverUrl, orgSlug)');
    expect(workspaceSrc).toContain('hrHeadcountSlotsScopeKey(serverUrl, orgSlug)');

    const opsSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsSrc).toContain('HrBudgetForecastCard');
    expect(opsSrc).toContain('canViewBudgetForecast(role)');
    expect(opsSrc).toContain('purgeBudgetForecastQueries(qc)');

    const teamSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrTeamConsoleView.tsx'),
      'utf8',
    );
    expect(teamSrc).toContain('HrHeadcountSlotsCard');
    expect(teamSrc).toContain('purgeHeadcountSlotsQueries(qc)');
  });
});

describe('Ops-pulse watch mapping, minHeight: 48 touch targets, i18n parity, hygiene & #1210 compliance', () => {
  it('maps payroll-budget-overrun and hiring-budget-alert watches cleanly in ops-pulse', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    expect(tVi(actionFeedItemTitleKey('payroll-budget-overrun')).length).toBeGreaterThan(0);
    expect(tEn(actionFeedItemTitleKey('payroll-budget-overrun')).length).toBeGreaterThan(0);
    expect(tVi(actionFeedItemTitleKey('hiring-budget-alert')).length).toBeGreaterThan(0);
    expect(tEn(actionFeedItemTitleKey('hiring-budget-alert')).length).toBeGreaterThan(0);

    expect(tVi(actionFeedBriefMessageKey('payrollBudgetOverrun'), { count: '2' })).toContain('2');
    expect(tEn(actionFeedBriefMessageKey('hiringBudgetAlert'), { count: '3' })).toContain('3');

    expect(
      resolveActionFeedNavigation(
        {
          id: 'payroll-budget-overrun',
          category: 'payroll_budget_overrun',
          href: '/hr/payroll',
        },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.payroll',
    });

    expect(
      resolveActionFeedNavigation(
        {
          id: 'hiring-budget-alert',
          category: 'hiring_budget_alert',
          href: '/hr/my',
        },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'in-app',
      targetTab: 'team',
      buttonLabelKey: 'hr.ops.feed.actions.openTeam',
    });
  });

  it('enforces minHeight: 48 shared primitives and exact vi/en key & placeholder parity', () => {
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src', 'ui', 'parts.tsx'), 'utf8');
    const themeSrc = readFileSync(join(MOBILE_ROOT, 'src', 'ui', 'theme.ts'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');
    expect(themeSrc).toContain('minHeight: 48');

    for (const rel of [
      'src/screens/hr/HrBudgetForecastCard.tsx',
      'src/screens/hr/HrHeadcountSlotsCard.tsx',
    ]) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must use minHeight:48 button/chip primitives`).not.toMatch(
        /<Pressable|<TouchableOpacity|<TouchableHighlight/,
      );
    }

    const viKeys = Object.keys(HR_BUDGET_FORECAST_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_BUDGET_FORECAST_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    for (const st of ['within_budget', 'near_cap', 'over_budget', 'no_budget'] as const) {
      expect(tVi(budgetVarianceStatusMessageKey(st)).length).toBeGreaterThan(0);
      expect(budgetVarianceStatusTone(st)).toBeTruthy();
    }
    for (const src of ['locked_run', 'draft_run', 'active_run_rate'] as const) {
      expect(tVi(budgetActualSourceMessageKey(src)).length).toBeGreaterThan(0);
    }
    for (const rev of ['finance_ledger', 'manual_target', 'unavailable'] as const) {
      expect(tVi(budgetRevenueSourceMessageKey(rev, false)).length).toBeGreaterThan(0);
      expect(tVi(budgetRevenueSourceMessageKey(rev, true)).length).toBeGreaterThan(0);
      expect(budgetRevenueSourceTone(rev)).toBeTruthy();
    }
    expect(budgetRevenueSourceMessageKey('manual_target', false)).toBe(
      'hr.ops.budget.revenue.source.manual_target_finance_off',
    );
    expect(budgetRevenueSourceMessageKey('manual_target', true)).toBe(
      'hr.ops.budget.revenue.source.manual_target',
    );
    for (const cliff of ['tet_payout', 'committed_offers', 'scheduled_raises', 'planned_hires'] as const) {
      expect(tVi(budgetCliffReasonMessageKey(cliff)).length).toBeGreaterThan(0);
    }
    for (const code of HR_BUDGET_CHECK_CODES) {
      expect(tVi(budgetCheckCodeMessageKey(code), { count: '1' })).toContain('1');
      expect(budgetCheckTone({ severity: 'warn', count: 1 })).toBe('warn');
      expect(budgetCheckTone({ severity: 'info', count: 0 })).toBe('info');
    }
    for (const reason of ['ok', 'off', 'budget', 'rate_limited', 'refused', 'unavailable'] as const) {
      expect(tEn(budgetBriefAiReasonMessageKey(reason)).length).toBeGreaterThan(0);
      expect(budgetBriefAiReasonTone(reason)).toBeTruthy();
    }
    for (const scopeType of ['org', 'department', 'work_location'] as const) {
      expect(tVi(headcountScopeTypeMessageKey(scopeType)).length).toBeGreaterThan(0);
      expect(tEn(headcountScopeTypeMessageKey(scopeType)).length).toBeGreaterThan(0);
    }

    for (const [key, viVal] of Object.entries(HR_BUDGET_FORECAST_MESSAGES.vi)) {
      const enVal =
        HR_BUDGET_FORECAST_MESSAGES.en[key as keyof typeof HR_BUDGET_FORECAST_MESSAGES.en];
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(enVal.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        viVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
      expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(enVal, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
    }

    const i18nSrc = readFileSync(join(MOBILE_ROOT, 'src', 'i18n.ts'), 'utf8');
    expect(i18nSrc).toContain('...HR_BUDGET_FORECAST_MESSAGES.vi');
    expect(i18nSrc).toContain('...HR_BUDGET_FORECAST_MESSAGES.en');
  });

  it('passes static hygiene, SPDX header, Vy-only #1210 compliance, and zero-prohibited-imports checks', () => {
    const newAndTouchedFiles = [
      'src/screens/hr/i18n-budget-forecast.ts',
      'src/screens/hr/budget-forecast-model.ts',
      'src/screens/hr/budget-forecast-actions.ts',
      'src/screens/hr/HrBudgetForecastCard.tsx',
      'src/screens/hr/HrHeadcountSlotsCard.tsx',
      'src/screens/hr/HrOpsCommandView.tsx',
      'src/screens/hr/HrTeamConsoleView.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
      'src/screens/hr/ops-pulse-model.ts',
    ];

    for (const rel of newAndTouchedFiles) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const firstLine = content.split('\n', 1)[0] ?? '';
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

      expect(firstLine, rel).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(content, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(content, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(content, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(codeOnly, rel).not.toMatch(/\bBuffer\b/);
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(codeOnly, rel).not.toMatch(
        /AsyncStorage|async-storage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      expect(codeOnly, rel).not.toMatch(
        /ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}|ListHeaderComponent=\{null\}/,
      );
    }
  });
});
