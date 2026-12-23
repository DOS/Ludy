// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 40 S40-4 (issue #11630): Mobile Base-Currency HR Formatting,
// Global Payroll Close & Budget Cards, Global Self-Payslip Deductions, Ly 3 Deterministic
// Checks (llmCost: 0) & AI-Off Fallback, Ops Pulse Watches (en + vi), 5-Trigger Cache Purge,
// @ludy/kernel-contract Zod sync, hygiene, minHeight: 48 touch targets, and #1210 compliance.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { formatBranchLaborVnd } from '../src/screens/hr/branch-coverage-model.ts';
import {
  buildDeterministicBudgetBrief,
  filterBudgetCliffReasonsForPack,
  formatBudgetVnd,
  shouldShowTetCliffCallout,
  type HrBudgetForecastResult,
} from '../src/screens/hr/budget-forecast-model.ts';
import {
  buildDeterministicCommissionBrief,
  formatCommissionMoney,
} from '../src/screens/hr/commission-model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  formatHrMoney,
  formatHrMoneyOrZero,
  formatSignedHrMoneyDelta,
  getHrCurrencyMinorUnits,
  isGlobalHrPack,
  normalizeHrCurrency,
  resolveHrCurrency,
  resolveHrLocalizationPack,
  roundDecimalStringHalfUp,
  subtractNonNegativeDecimalStrings,
} from '../src/screens/hr/currency.ts';
import { HR_BUDGET_FORECAST_MESSAGES } from '../src/screens/hr/i18n-budget-forecast.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_PAYROLL_CLOSE_MESSAGES } from '../src/screens/hr/i18n-payroll-close.ts';
import { HR_PAYSLIPS_MESSAGES } from '../src/screens/hr/i18n-payslips.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  buildDeterministicExecutiveDigest,
  formatExecutiveVnd,
  resolveActionFeedNavigation,
  type HrActionFeedItem,
  type HrExecutiveDashboardResult,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  loadHrGlobalPayrollAiStatus,
  runHrGlobalPayrollBrief,
} from '../src/screens/hr/payroll-close-actions.ts';
import {
  buildDeterministicGlobalPayrollBrief,
  buildGlobalPayrollBriefInput,
  filterCloseHubStepsForPack,
  GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS,
  globalPayrollBriefAiReasonMessageKey,
  globalPayrollBriefAiReasonTone,
  globalPayrollCheckCodeMessageKey,
  globalPayrollCheckTone,
  globalPayrollCheckUnavailableMessageKey,
  HR_GLOBAL_PAYROLL_CHECK_CODES,
  HR_GLOBAL_PAYROLL_QUERY_PREFIX,
  hrAttendancePayPreviewQueryKey,
  hrGlobalPayrollAiStatusQueryKey,
  hrGlobalPayrollBriefQueryKey,
  hrGlobalPayrollScopeKey,
  hrPayrollVietQrQueryKey,
  purgeGlobalPayrollQueries,
  purgeGlobalPayrollQueriesForTrigger,
  purgePayrollCloseQueries,
  resetPayrollCloseRunScopedState,
  resolveAttendancePayReadiness,
  resolveDeterministicGlobalPayrollChecks,
  resolveGlobalPayrollCheckDisplayItems,
  resolveVisibleCloseHubOverallStatus,
  resolveVisibleCloseHubReadiness,
  selectServerGlobalPayrollBrief,
  shouldShowVietQrSection,
  type HrAttendancePayPreviewResult,
  type HrPayrollCloseStep,
  type HrPayrollRunSummary,
} from '../src/screens/hr/payroll-close-model.ts';
import {
  buildDeterministicPayslipSummary,
  buildDeterministicVarianceFallback,
  extractPayslipBreakdownView,
  getVisibleVarianceComponentRows,
  resolveGlobalPayslipDeductions,
  resolvePayslipsSectionPacks,
  type HrPayslipDetail,
  type HrSelfPayslipVariance,
} from '../src/screens/hr/payslips-model.ts';
import { formatRecruitingWage } from '../src/screens/hr/recruiting-model.ts';
import { formatOkrMetricValue } from '../src/screens/hr/self-growth-model.ts';
import { formatStaffExpenseMoney } from '../src/screens/hr/staff-expense-model.ts';
import { formatTripsAdvanceMoney } from '../src/screens/hr/trips-advance-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage40ContractExports {
  zHrGlobalPayrollBriefAsk: ContractSchema;
  zHrGlobalPayrollBriefResult: ContractSchema;
  zHrGlobalPayrollAiStatusInput: ContractSchema;
  zHrGlobalPayrollAiStatusResult: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const RUN_ID_GLOBAL = '00000000-0000-4000-8000-000000040001';
const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-000000040002';
const LINE_ID_GLOBAL = '00000000-0000-4000-8000-000000040003';
const USER_OWNER_ID = '00000000-0000-4000-8000-000000040004';

function resolvePackageEntry(packageRelDir: string): string {
  const pkgDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const relEntry =
    typeof rootExport === 'string'
      ? rootExport
      : (rootExport?.import ?? rootExport?.default ?? pkg.main ?? 'src/index.ts');
  return pathToFileURL(join(pkgDir, relEntry)).href;
}

function makeGlobalRun(overrides?: Partial<HrPayrollRunSummary>): HrPayrollRunSummary {
  return {
    id: RUN_ID_GLOBAL,
    legalEntityId: LEGAL_ENTITY_ID,
    month: '2026-12',
    status: 'draft',
    workingDays: '22',
    currency: 'USD',
    localizationPack: 'global',
    lines: 8,
    refused: 0,
    totals: {
      gross: '48500.50',
      employeeInsurance: '0',
      employerInsurance: '0',
      unionFee: '0',
      taxableIncome: '48500.50',
      pit: '6200.25',
      net: '42300.25',
      employerCost: '48500.50',
    },
    approvedAt: null,
    ...overrides,
  };
}

function makeBudgetForecast(
  overrides?: Partial<HrBudgetForecastResult>,
): HrBudgetForecastResult {
  return {
    legalEntityId: LEGAL_ENTITY_ID,
    fiscalYear: 2026,
    startMonth: '2026-12',
    horizonMonths: 3,
    currency: 'USD',
    localizationPack: 'global',
    revenueBridge: {
      revenueSource: 'manual_target',
      financeAppEnabled: false,
      monthlyRevenueVnd: '180000',
      ytdRevenueVnd: null,
      prior3MonthAvgRevenueVnd: null,
      cashBalanceVnd: null,
      payrollPctOfRevenue: '29.17',
      targetPayrollPctOfRevenue: '30',
      variancePctPoints: '-0.83',
      exceedsTargetRatio: false,
      prior3MonthAvgPayrollPct: '28.5',
      ratioSpikePp: '0.67',
    },
    currentMonthVariance: {
      month: '2026-12',
      scopeType: 'org',
      scopeId: null,
      scopeName: 'Acme Global Inc.',
      budgetCapVnd: '60000',
      actualPayrollVnd: '48500.50',
      actualSource: 'draft_run',
      committedOffersVnd: '4000',
      plannedHiresVnd: '0',
      actualPlusCommittedVnd: '52500.50',
      totalForecastVnd: '52500.50',
      varianceVsActualVnd: '11499.50',
      varianceVsCommittedVnd: '7499.50',
      varianceVsForecastVnd: '7499.50',
      utilizationActualPct: '80.83',
      utilizationCommittedPct: '87.5',
      utilizationForecastPct: '87.5',
      status: 'near_cap',
      activeHeadcount: 8,
      committedOfferHeadcount: 1,
      approvedHeadcount: 10,
    },
    departmentSplits: [],
    branchSplits: [],
    hasDepartments: false,
    hasBranches: false,
    months: [
      {
        month: '2026-12',
        activeHeadcount: 8,
        committedOfferHeadcount: 1,
        plannedHireHeadcount: 0,
        totalHeadcount: 9,
        activeGrossVnd: '48500.50',
        activeEmployerBurdenVnd: '0',
        committedOfferGrossVnd: '4000',
        committedOfferEmployerBurdenVnd: '0',
        plannedHireGrossVnd: '0',
        plannedHireEmployerBurdenVnd: '0',
        totalGrossVnd: '52500.50',
        totalEmployerBurdenVnd: '0',
        tetAccrualVnd: '0',
        tetPayoutCliffVnd: '0',
        totalCashOutflowVnd: '52500.50',
        totalAccruedCostVnd: '52500.50',
        budgetCapVnd: '60000',
        budgetVarianceVnd: '7499.50',
        actualPayrollVnd: '48500.50',
        actualRunStatus: 'draft',
        revenueVnd: '180000',
        payrollPctOfRevenue: '29.17',
        isTetPayoutMonth: false,
        isCashCliff60d: false,
        cliffReasons: [],
      },
    ],
    totals: {
      totalGrossVnd: '145501.50',
      totalEmployerBurdenVnd: '0',
      totalTetAccrualVnd: '0',
      totalTetPayoutCliffVnd: '0',
      totalCashOutflowVnd: '157501.50',
      totalAccruedCostVnd: '157501.50',
      peakMonth: '2026-12',
      peakCashOutflowVnd: '52500.50',
    },
    cashCliffs60d: [],
    committedPipeline: [],
    checks: [],
    hasCommentaryRules: false,
    ...overrides,
  };
}

function makePayslipDetail(overrides?: Partial<HrPayslipDetail>): HrPayslipDetail {
  return {
    lineId: LINE_ID_GLOBAL,
    runId: RUN_ID_GLOBAL,
    month: '2026-12',
    status: 'approved',
    currency: 'USD',
    localizationPack: 'global',
    employerName: 'Acme Global Inc.',
    employeeName: 'Alex Rivera',
    figures: {
      gross: '6500.00',
      employeeInsurance: '0',
      employerInsurance: '0',
      unionFee: '0',
      taxableIncome: '6500.00',
      pit: '750.00',
      net: '5549.50',
      employerCost: '6500.00',
    },
    breakdown: {
      pay: {
        baseWage: '6000',
        allowancesTotal: '500',
      },
      deductions: {
        advance: '0',
        damage: '0',
        other: '200.50',
        total: '200.50',
      },
      appliedDeductionRules: [
        {
          ruleId: 'r1',
          code: 'FED_TAX',
          label: 'Federal Withholding',
          kind: 'withholding_tax',
          calcMode: 'pct_of_gross',
          amount: '650.00',
        },
        {
          ruleId: 'r2',
          code: 'HEALTH_PLAN',
          label: 'Medical Plan',
          kind: 'benefit_deduction',
          calcMode: 'flat',
          amount: '200.50',
        },
      ],
    },
    inputs: {},
    ...overrides,
  };
}

describe('Stage 40 S40-4: Multi-currency HR formatting (currency.ts)', () => {
  it('supports 0, 2, 3, and 4 minor-unit ISO currencies with exact BigInt ROUND_HALF_UP precision', () => {
    expect(getHrCurrencyMinorUnits('VND')).toBe(0);
    expect(getHrCurrencyMinorUnits('JPY')).toBe(0);
    expect(getHrCurrencyMinorUnits('KRW')).toBe(0);
    expect(getHrCurrencyMinorUnits('USD')).toBe(2);
    expect(getHrCurrencyMinorUnits('EUR')).toBe(2);
    expect(getHrCurrencyMinorUnits('GBP')).toBe(2);
    expect(getHrCurrencyMinorUnits('SGD')).toBe(2);
    expect(getHrCurrencyMinorUnits('KWD')).toBe(3);
    expect(getHrCurrencyMinorUnits('BHD')).toBe(3);
    expect(getHrCurrencyMinorUnits('CLF')).toBe(4);
    expect(getHrCurrencyMinorUnits('CHF')).toBe(2);

    // 0-decimal currencies
    expect(formatHrMoney('15000000', 'VND', 'vi')).toBe('15.000.000 ₫');
    expect(formatHrMoney('15000000.6', 'VND', 'vi')).toBe('15.000.001 ₫');
    expect(formatHrMoney('350000', 'JPY', 'en')).toBe('350,000 JPY');
    expect(formatHrMoney('350000.5', 'JPY', 'en')).toBe('350,001 JPY');
    expect(formatHrMoney('4200000', 'KRW', 'en')).toBe('4,200,000 KRW');

    // 2-decimal currencies (whole omits .00, fractional pads to 2dp)
    expect(formatHrMoney('5000', 'USD', 'en')).toBe('5,000 USD');
    expect(formatHrMoney('5000.00', 'USD', 'en')).toBe('5,000 USD');
    expect(formatHrMoney('5000.5', 'USD', 'en')).toBe('5,000.50 USD');
    expect(formatHrMoney('5000.555', 'USD', 'en')).toBe('5,000.56 USD');
    expect(formatHrMoney('3450.25', 'EUR', 'vi')).toBe('3.450,25 EUR');
    expect(formatHrMoney('3450.25', 'EUR', 'en')).toBe('3,450.25 EUR');

    // 3-decimal currencies (KWD/BHD)
    expect(formatHrMoney('1250', 'KWD', 'en')).toBe('1,250 KWD');
    expect(formatHrMoney('1250.5', 'KWD', 'en')).toBe('1,250.500 KWD');
    expect(formatHrMoney('1250.5005', 'KWD', 'en')).toBe('1,250.501 KWD');
    expect(formatHrMoney('800.125', 'BHD', 'vi')).toBe('800,125 BHD');

    // 4-decimal currency (CLF)
    expect(formatHrMoney('42.12', 'CLF', 'en')).toBe('42.1200 CLF');
    expect(formatHrMoney('42.12345', 'CLF', 'en')).toBe('42.1235 CLF');
  });

  it('maintains arbitrary BigInt precision with zero float drift and normalizes negative zero and NaN', () => {
    // Exceeds Number.MAX_SAFE_INTEGER (9007199254740991)
    expect(formatHrMoney('9007199254740993.25', 'USD', 'en')).toBe('9,007,199,254,740,993.25 USD');
    expect(formatHrMoney('9007199254740993.255', 'USD', 'en')).toBe('9,007,199,254,740,993.26 USD');
    expect(roundDecimalStringHalfUp('9007199254740993.255', 2)).toEqual({
      negative: false,
      intPart: '9007199254740993',
      fracPart: '26',
      isZero: false,
    });
    expect(subtractNonNegativeDecimalStrings('9007199254740993.50', ['0.25'])).toBe(
      '9007199254740993.25',
    );
    expect(subtractNonNegativeDecimalStrings('100', ['250'])).toBe('0');

    // Negative zero and invalid input normalization
    expect(formatHrMoney('-0', 'USD', 'en')).toBe('0 USD');
    expect(formatHrMoney('-0.001', 'USD', 'en')).toBe('0 USD');
    expect(formatSignedHrMoneyDelta('-0.001', 'USD', 'en')).toBe('0 USD');
    expect(formatSignedHrMoneyDelta('NaN', 'VND', 'vi')).toBe('0 ₫');
    expect(formatSignedHrMoneyDelta('NaN', 'USD', 'en')).toBe('0 USD');
    expect(formatSignedHrMoneyDelta('0', 'EUR', 'en')).toBe('0 EUR');
    expect(formatSignedHrMoneyDelta('150.5', 'USD', 'en')).toBe('+150.50 USD');
    expect(formatSignedHrMoneyDelta('-50', 'USD', 'en')).toBe('-50 USD');
    expect(formatSignedHrMoneyDelta('-50.25', 'KWD', 'en')).toBe('-50.250 KWD');
    expect(formatHrMoneyOrZero(null, 'EUR', 'en')).toBe('0 EUR');
  });

  it('resolves currency and localizationPack with legacy Vietnam defaults', () => {
    expect(DEFAULT_HR_CURRENCY).toBe('VND');
    expect(DEFAULT_HR_LOCALIZATION_PACK).toBe('vn');
    expect(normalizeHrCurrency('usd')).toBe('USD');
    expect(normalizeHrCurrency('invalid')).toBe('VND');
    expect(resolveHrCurrency(null, 'EUR')).toBe('EUR');
    expect(resolveHrCurrency('SGD', 'EUR')).toBe('SGD');
    expect(resolveHrCurrency(undefined, undefined)).toBe('VND');
    expect(resolveHrLocalizationPack('global')).toBe('global');
    expect(resolveHrLocalizationPack(null, 'global')).toBe('global');
    expect(resolveHrLocalizationPack(undefined, undefined)).toBe('vn');
    expect(isGlobalHrPack('global')).toBe(true);
    expect(isGlobalHrPack('vn')).toBe(false);
    expect(isGlobalHrPack(null)).toBe(false);
  });

  it('threads org baseCurrency consistently across all HR view-model formatters while keeping VN parity', () => {
    expect(formatExecutiveVnd('4200.5', 'en', 'USD')).toBe('4,200.50 USD');
    expect(formatBudgetVnd('9500.25', 'en', 'EUR')).toBe('9,500.25 EUR');
    expect(formatBranchLaborVnd('120000', 'en', 'JPY')).toBe('120,000 JPY');
    expect(formatCommissionMoney('320.125', 'en', 'KWD')).toBe('320.125 KWD');
    expect(formatStaffExpenseMoney('45.5', 'en', 'USD')).toBe('45.50 USD');
    expect(formatTripsAdvanceMoney('1200', 'en', 'SGD')).toBe('1,200 SGD');
    expect(formatRecruitingWage('5500', 'en', 'USD')).toBe('5,500 USD');
    expect(formatOkrMetricValue('25000', 'currency', null, 'en', 'USD')).toBe('25,000 USD');

    // Legacy VN defaults stay 100% identical (including high-precision fractional VND pass-through)
    expect(formatExecutiveVnd('15000000', 'vi')).toBe('15.000.000 ₫');
    expect(formatExecutiveVnd('9999999999999999.75', 'vi')).toBe('9.999.999.999.999.999,75 ₫');
    expect(formatBudgetVnd('15000000', 'vi')).toBe('15.000.000 ₫');
    expect(formatBudgetVnd('9999999999999999.75', 'vi')).toBe('9.999.999.999.999.999,75 ₫');
    expect(formatStaffExpenseMoney('250000', 'vi')).toBe('250.000 ₫');
    expect(formatTripsAdvanceMoney('2000000', 'vi')).toBe('2.000.000 ₫');
  });
});

describe('Stage 40 S40-4: Global Payroll Close, Ly 3 Deterministic Checks & Zod Sync', () => {
  const sampleSteps: HrPayrollCloseStep[] = [
    {
      id: 'preclose_inputs',
      status: 'done',
      blockingCount: 0,
      warningCount: 0,
      targetRoute: '/hr/attendance',
      targetSectionAnchor: 'preclose',
    },
    {
      id: 'run_approval',
      status: 'done',
      blockingCount: 0,
      warningCount: 0,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: 'run',
    },
    {
      id: 'gl_reconcile',
      status: 'done',
      blockingCount: 0,
      warningCount: 0,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: 'gl',
    },
    {
      id: 'bhxh_c12',
      status: 'pending',
      blockingCount: 1,
      warningCount: 1,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: 'bhxh',
    },
    {
      id: 'disbursement_bank',
      status: 'warning',
      blockingCount: 0,
      warningCount: 1,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: 'bank',
    },
    {
      id: 'payslip_delivery',
      status: 'pending',
      blockingCount: 0,
      warningCount: 0,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: 'payslips',
    },
  ];

  it('hides bhxh_c12 step and VietQR section in Global Mode while keeping 100% VN parity', () => {
    const globalSteps = filterCloseHubStepsForPack(sampleSteps, 'global');
    expect(globalSteps.map((s) => s.id)).not.toContain('bhxh_c12');
    expect(globalSteps).toHaveLength(5);
    expect(resolveVisibleCloseHubReadiness(globalSteps)).toEqual({
      completed: 3,
      total: 5,
      pct: 60,
    });

    const vnSteps = filterCloseHubStepsForPack(sampleSteps, 'vn');
    expect(vnSteps).toHaveLength(6);
    expect(vnSteps.map((s) => s.id)).toContain('bhxh_c12');
    expect(resolveVisibleCloseHubReadiness(vnSteps)).toEqual({
      completed: 3,
      total: 6,
      pct: 50,
    });

    // Global overallStatus derives from visible 5 steps (ignoring hidden bhxh_c12)
    const allFiveDone: HrPayrollCloseStep[] = [
      {
        id: 'preclose_inputs',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/attendance',
        targetSectionAnchor: 'preclose',
      },
      {
        id: 'run_approval',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: 'run',
      },
      {
        id: 'gl_reconcile',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: 'gl',
      },
      {
        id: 'bhxh_c12',
        status: 'warning',
        blockingCount: 0,
        warningCount: 1,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: 'bhxh',
      },
      {
        id: 'disbursement_bank',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: 'bank',
      },
      {
        id: 'payslip_delivery',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: 'payslips',
      },
    ];
    const fiveVisible = filterCloseHubStepsForPack(allFiveDone, 'global');
    expect(
      resolveVisibleCloseHubOverallStatus({
        steps: fiveVisible,
        runState: 'approved',
        fallbackOverallStatus: 'attention',
        pack: 'global',
      }),
    ).toBe('ready');
    expect(
      resolveVisibleCloseHubOverallStatus({
        steps: fiveVisible,
        runState: 'closed',
        fallbackOverallStatus: 'attention',
        pack: 'global',
      }),
    ).toBe('closed');
    expect(
      resolveVisibleCloseHubOverallStatus({
        steps: allFiveDone,
        runState: 'approved',
        fallbackOverallStatus: 'attention',
        pack: 'vn',
      }),
    ).toBe('attention');

    // Global Mode ignores Vietnam-only meal_pit_cap_exceeded in attendance-pay readiness
    const mealCapPreview: HrAttendancePayPreviewResult = {
      runId: RUN_ID_GLOBAL,
      legalEntityId: LEGAL_ENTITY_ID,
      month: '2026-12',
      runStatus: 'approved',
      standardWorkingDays: '22',
      llmCost: 0,
      rows: [],
      totals: {
        employeeCount: 5,
        qualifiedCount: 5,
        forfeitedCount: 0,
        nearMissCount: 0,
        changedLineCount: 0,
        manualOverrideCount: 0,
        mealPitCapExceededCount: 2,
        computedAttendanceBonusTotal: '500',
        currentAttendanceBonusTotal: '500',
        attendanceBonusDiffTotal: '0',
        computedPerDayAllowanceTotal: '1000',
        computedPerDayTaxExemptTotal: '800',
        computedPerDayTaxableTotal: '200',
        currentPerDayAllowanceTotal: '1000',
        perDayAllowanceDiffTotal: '0',
      },
      deterministicChecks: [
        {
          code: 'meal_pit_cap_exceeded',
          severity: 'warn',
          count: 2,
          aliases: ['Employee #1', 'Employee #2'],
          llmCost: 0,
          summaryVi: 'Vuot muc an ca mien thue TNCN.',
          summaryEn: 'Meal PIT cap exceeded.',
        },
      ],
    };
    const globalAttPay = resolveAttendancePayReadiness(mealCapPreview, 'global');
    expect(globalAttPay.status).toBe('synced');
    expect(globalAttPay.mealPitCapExceededCount).toBe(0);
    expect(globalAttPay.checks).toHaveLength(0);
    const vnAttPay = resolveAttendancePayReadiness(mealCapPreview, 'vn');
    expect(vnAttPay.status).toBe('attention');
    expect(vnAttPay.mealPitCapExceededCount).toBe(2);
    expect(vnAttPay.checks).toHaveLength(1);

    // VietQR strictly VN + VND only
    expect(shouldShowVietQrSection('vn', 'VND')).toBe(true);
    expect(shouldShowVietQrSection('vn', 'USD')).toBe(false);
    expect(shouldShowVietQrSection('global', 'VND')).toBe(false);
    expect(shouldShowVietQrSection('global', 'USD')).toBe(false);
  });

  it('surfaces all 3 Ly deterministic llmCost: 0 checks and detects VN statutory leakage', () => {
    const cleanChecks = resolveDeterministicGlobalPayrollChecks({
      run: makeGlobalRun(),
      missingPayoutCount: 2,
      varianceAnomalyCount: 1,
    });
    expect(cleanChecks.map((c) => c.code)).toEqual([...HR_GLOBAL_PAYROLL_CHECK_CODES]);
    expect(cleanChecks.every((c) => c.llmCost === 0)).toBe(true);
    expect(cleanChecks[0]?.count).toBe(2);
    expect(cleanChecks[0]?.severity).toBe('warn');
    expect(cleanChecks[1]?.count).toBe(1);
    expect(cleanChecks[1]?.severity).toBe('warn');
    expect(cleanChecks[2]?.count).toBe(0);
    expect(cleanChecks[2]?.severity).toBe('info');

    // Non-zero BHXH/BHYT/BHTN/KPCD triggers global_vn_statutory_leak_guard
    const leakyRun = makeGlobalRun({
      totals: {
        ...makeGlobalRun().totals,
        employeeInsurance: '125.00',
      },
    });
    const leakChecks = resolveDeterministicGlobalPayrollChecks({ run: leakyRun });
    const leakGuard = leakChecks.find((c) => c.code === 'global_vn_statutory_leak_guard');
    expect(leakGuard?.count).toBe(1);
    expect(leakGuard?.severity).toBe('warn');
    expect(leakGuard?.llmCost).toBe(0);

    for (const code of HR_GLOBAL_PAYROLL_CHECK_CODES) {
      expect(globalPayrollCheckCodeMessageKey(code)).toMatch(/^hr\.payrollClose\.global\.ly\.check\./);
      expect(globalPayrollCheckUnavailableMessageKey(code)).toMatch(
        /^hr\.payrollClose\.global\.ly\.checkUnavailable\./,
      );
    }

    // Missing upstream bank-summary / close-hub data stays unavailable (never false all-clear)
    const pendingItems = resolveGlobalPayrollCheckDisplayItems({
      run: makeGlobalRun(),
      missingPayoutCount: null,
      varianceAnomalyCount: null,
    });
    expect(pendingItems[0]?.unavailable).toBe(true);
    expect(pendingItems[1]?.unavailable).toBe(true);
    expect(pendingItems[2]?.unavailable).toBe(false);
    const partialFallback = buildDeterministicGlobalPayrollBrief({
      run: makeGlobalRun(),
      locale: 'en',
      orgBaseCurrency: 'USD',
      missingPayoutCount: null,
      varianceAnomalyCount: null,
      reason: 'unavailable',
    });
    expect(partialFallback.highlights.join(' ')).not.toContain('All 3 deterministic checks are clear');
    expect(partialFallback.highlights.join(' ')).toContain('unavailable');

    // Feeding a local fallback brief back through selectServerGlobalPayrollBrief MUST keep
    // checks unavailable while queries are pending, and MUST let late-arriving counts win
    const localBriefState = { source: 'local' as const, data: partialFallback };
    const afterLocalFallbackWhilePending = resolveGlobalPayrollCheckDisplayItems({
      brief: selectServerGlobalPayrollBrief(localBriefState),
      run: makeGlobalRun(),
      missingPayoutCount: null,
      varianceAnomalyCount: null,
    });
    expect(afterLocalFallbackWhilePending[0]?.unavailable).toBe(true);
    expect(afterLocalFallbackWhilePending[1]?.unavailable).toBe(true);

    const afterQueriesResolve = resolveGlobalPayrollCheckDisplayItems({
      brief: selectServerGlobalPayrollBrief(localBriefState),
      run: makeGlobalRun(),
      missingPayoutCount: 3,
      varianceAnomalyCount: 0,
    });
    expect(afterQueriesResolve[0]?.unavailable).toBe(false);
    expect(afterQueriesResolve[0]?.check.count).toBe(3);
    expect(afterQueriesResolve[0]?.check.severity).toBe('warn');

    // Server brief overrides live counts with authoritative server checks
    const serverBriefState = {
      source: 'server' as const,
      data: buildDeterministicGlobalPayrollBrief({
        run: makeGlobalRun(),
        locale: 'en',
        orgBaseCurrency: 'USD',
        missingPayoutCount: 1,
        varianceAnomalyCount: 2,
      }),
    };
    const fromServerBrief = resolveGlobalPayrollCheckDisplayItems({
      brief: selectServerGlobalPayrollBrief(serverBriefState),
      run: makeGlobalRun(),
      missingPayoutCount: null,
      varianceAnomalyCount: null,
    });
    expect(fromServerBrief[0]?.unavailable).toBe(false);
    expect(fromServerBrief[0]?.check.count).toBe(1);
    expect(fromServerBrief[1]?.unavailable).toBe(false);
    expect(fromServerBrief[1]?.check.count).toBe(2);

    // Pre-brief global_net_variance_outlier stays unavailable until hr.payroll.globalBrief runs
    // (never displays Close Hub's >20% / refused-lines count under the >=25% Global label).
    const preBriefItems = resolveGlobalPayrollCheckDisplayItems({
      run: makeGlobalRun(),
      missingPayoutCount: 0,
      varianceAnomalyCount: null,
    });
    expect(preBriefItems[0]?.unavailable).toBe(false);
    expect(preBriefItems[0]?.check.count).toBe(0);
    expect(preBriefItems[1]?.unavailable).toBe(true);
    expect(preBriefItems[1]?.check.severity).toBe('info');
    expect(preBriefItems[1]?.check.count).toBe(0);
    expect(preBriefItems[1]?.check.summaryEn).toContain('unavailable');
    expect(preBriefItems[1]?.check.summaryEn).toContain('25%');
    expect(preBriefItems[1]?.check.summaryEn).not.toContain('20%');
    expect(preBriefItems[1]?.check.summaryEn).not.toContain('refused');
    expect(preBriefItems[1]?.check.summaryVi).toContain('25%');
    expect(preBriefItems[1]?.check.summaryVi).not.toContain('20%');

    const preBriefFallback = buildDeterministicGlobalPayrollBrief({
      run: makeGlobalRun(),
      locale: 'en',
      orgBaseCurrency: 'USD',
      missingPayoutCount: 0,
      varianceAnomalyCount: null,
      reason: 'off',
    });
    expect(preBriefFallback.highlights.join(' ')).not.toContain('All 3 deterministic checks are clear');
    expect(preBriefFallback.highlights.join(' ')).toContain('unavailable');
    expect(preBriefFallback.highlights.join(' ')).toContain('25%');

    // Explicit >=25% variance counts and authoritative server brief results render +/-25% wording
    const globalThresholdItem = resolveGlobalPayrollCheckDisplayItems({
      run: makeGlobalRun(),
      missingPayoutCount: 0,
      varianceAnomalyCount: 2,
    })[1];
    expect(globalThresholdItem?.unavailable).toBe(false);
    expect(globalThresholdItem?.check.severity).toBe('warn');
    expect(globalThresholdItem?.check.count).toBe(2);
    expect(globalThresholdItem?.check.summaryEn).toContain('25%');
    expect(globalThresholdItem?.check.summaryEn).not.toContain('20%');
    expect(globalThresholdItem?.check.summaryEn).not.toContain('refused');
    expect(globalThresholdItem?.check.summaryVi).toContain('25%');
    expect(globalThresholdItem?.check.summaryVi).not.toContain('20%');

    // Server globalBrief with 0 >=25% outliers (e.g. a +22% line that Close Hub >20% would flag)
    // overrides the pre-brief unavailable state cleanly with severity 'info' and count 0.
    const serverClearBrief = {
      source: 'server' as const,
      data: buildDeterministicGlobalPayrollBrief({
        run: makeGlobalRun(),
        locale: 'en',
        orgBaseCurrency: 'USD',
        missingPayoutCount: 0,
        varianceAnomalyCount: 0,
      }),
    };
    const afterServerGlobalBrief = resolveGlobalPayrollCheckDisplayItems({
      brief: selectServerGlobalPayrollBrief(serverClearBrief),
      run: makeGlobalRun(),
      missingPayoutCount: 0,
      varianceAnomalyCount: null,
    });
    expect(afterServerGlobalBrief[1]?.unavailable).toBe(false);
    expect(afterServerGlobalBrief[1]?.check.severity).toBe('info');
    expect(afterServerGlobalBrief[1]?.check.count).toBe(0);
    expect(afterServerGlobalBrief[1]?.check.summaryEn).toContain('25%');

    expect(globalPayrollCheckTone({ severity: 'warn', count: 1 })).toBe('warn');
    expect(globalPayrollCheckTone({ severity: 'info', count: 0 })).toBe('info');
    expect(globalPayrollBriefAiReasonTone('ok')).toBe('info');
    expect(globalPayrollBriefAiReasonTone('off')).toBe('info');
    expect(globalPayrollBriefAiReasonTone('budget')).toBe('warn');
    expect(globalPayrollBriefAiReasonMessageKey('off')).toBe('hr.payrollClose.global.ly.aiState.off');
  });

  it('builds 100% deterministic AI-off Global Payroll brief in en & vi matching kernel-contract Zod', async () => {
    const contract = (await import(
      resolvePackageEntry('packages/kernel-contract')
    )) as unknown as HrStage40ContractExports;

    const inputRes = buildGlobalPayrollBriefInput({ runId: RUN_ID_GLOBAL, lang: 'en' });
    expect(inputRes.ok).toBe(true);
    if (inputRes.ok) {
      expect(contract.zHrGlobalPayrollBriefAsk.safeParse(inputRes.payload).success).toBe(true);
    }
    expect(buildGlobalPayrollBriefInput({ runId: '   ', lang: 'en' })).toEqual({
      ok: false,
      reason: 'invalid-run-id',
    });

    for (const [currency, expectedToken] of [
      ['USD', 'USD'],
      ['EUR', 'EUR'],
      ['JPY', 'JPY'],
      ['KWD', 'KWD'],
    ] as const) {
      const briefEn = buildDeterministicGlobalPayrollBrief({
        run: makeGlobalRun({ currency }),
        locale: 'en',
        orgBaseCurrency: currency,
        missingPayoutCount: 1,
        reason: 'off',
      });
      expect(contract.zHrGlobalPayrollBriefResult.safeParse(briefEn).success).toBe(true);
      expect(briefEn.currency).toBe(currency);
      expect(briefEn.localizationPack).toBe('global');
      expect(briefEn.tainted).toBe(true);
      expect(briefEn.humanApprovalRequired).toBe(true);
      expect(briefEn.ai).toEqual({ ok: false, reason: 'off' });
      expect(briefEn.summary).toContain(expectedToken);
      expect(briefEn.summary).not.toMatch(/VND|₫|BHXH|VietQR/);

      const briefVi = buildDeterministicGlobalPayrollBrief({
        run: makeGlobalRun({ currency }),
        locale: 'vi',
        orgBaseCurrency: currency,
        reason: 'budget',
      });
      expect(contract.zHrGlobalPayrollBriefResult.safeParse(briefVi).success).toBe(true);
      expect(briefVi.summary).toContain(expectedToken);
      expect(briefVi.summary).not.toMatch(/VND|₫|BHXH|VietQR/);
    }

    expect(contract.zHrGlobalPayrollAiStatusInput.safeParse({}).success).toBe(true);
    expect(
      contract.zHrGlobalPayrollAiStatusResult.safeParse({
        aiStopped: false,
        aiBudgetSpent: false,
      }).success,
    ).toBe(true);
  });

  it('enforces RBAC, biometric gate, and offline guards on Global Payroll actions', async () => {
    const globalAiStatus = vi.fn().mockResolvedValue({ aiStopped: false, aiBudgetSpent: false });
    const globalBrief = vi.fn().mockResolvedValue(
      buildDeterministicGlobalPayrollBrief({ run: makeGlobalRun(), locale: 'en' }),
    );
    const client = {
      hr: {
        payroll: {
          globalAiStatus,
          globalBrief,
        },
      },
    } as unknown as LudyClient;

    // Non-owner/admin blocked client-side before any network call
    expect(await loadHrGlobalPayrollAiStatus({ client }, 'member')).toEqual({
      ok: false,
      reason: 'forbidden',
    });
    expect(
      await runHrGlobalPayrollBrief({ client }, { runId: RUN_ID_GLOBAL, lang: 'en' }, 'viewer'),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(globalAiStatus).not.toHaveBeenCalled();
    expect(globalBrief).not.toHaveBeenCalled();

    // Locked biometric gate blocks call
    expect(
      await runHrGlobalPayrollBrief(
        { client, isGateUnlocked: () => false },
        { runId: RUN_ID_GLOBAL, lang: 'en' },
        'owner',
      ),
    ).toEqual({ ok: false, reason: 'biometric-locked' });

    // Offline blocks call
    expect(await loadHrGlobalPayrollAiStatus({ client, isOffline: true }, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });

    // Owner unlocked happy path
    const statusRes = await loadHrGlobalPayrollAiStatus(
      { client, isGateUnlocked: () => true },
      'owner',
    );
    expect(statusRes).toEqual({ ok: true, value: { aiStopped: false, aiBudgetSpent: false } });
    expect(globalAiStatus).toHaveBeenCalledWith({});

    const briefRes = await runHrGlobalPayrollBrief(
      { client, isGateUnlocked: () => true },
      { runId: RUN_ID_GLOBAL, lang: 'en' },
      'admin',
    );
    expect(briefRes.ok).toBe(true);
    expect(globalBrief).toHaveBeenCalledWith({ runId: RUN_ID_GLOBAL, lang: 'en' });
  });
});

describe('Stage 40 S40-4: Global Budget Forecast & Payslips Parity', () => {
  const tVi = createTranslator('vi');
  const tEn = createTranslator('en');

  it('hides Tet 13th-month cliff cues in Global Mode and formats Budget Brief in org baseCurrency', () => {
    expect(filterBudgetCliffReasonsForPack(['tet_payout', 'committed_offers'], 'global')).toEqual([
      'committed_offers',
    ]);
    expect(filterBudgetCliffReasonsForPack(['tet_payout', 'committed_offers'], 'vn')).toEqual([
      'tet_payout',
      'committed_offers',
    ]);

    expect(shouldShowTetCliffCallout('25000', 'global')).toBe(false);
    expect(shouldShowTetCliffCallout('25000', 'vn')).toBe(true);
    expect(shouldShowTetCliffCallout('0', 'vn')).toBe(false);

    const briefUsd = buildDeterministicBudgetBrief(
      makeBudgetForecast({ currency: 'USD' }),
      'en',
      'off',
      'USD',
    );
    expect(briefUsd.summary).toContain('USD');
    expect(briefUsd.summary).not.toMatch(/VND|₫/);

    const briefKwd = buildDeterministicBudgetBrief(
      makeBudgetForecast({ currency: 'KWD' }),
      'en',
      'off',
      'KWD',
    );
    expect(briefKwd.summary).toContain('KWD');
    expect(briefKwd.summary).not.toMatch(/VND|₫/);

    const briefVn = buildDeterministicBudgetBrief(
      makeBudgetForecast({ currency: 'VND', localizationPack: 'vn' }),
      'vi',
      'off',
      'VND',
    );
    expect(briefVn.summary).toContain('₫');
  });

  it('extracts Global voluntary deduction rules without double-counting and hides VN statutory labels on payslips', () => {
    const detail = makePayslipDetail();
    const breakdown = extractPayslipBreakdownView(detail);
    expect(breakdown.appliedDeductionRules).toHaveLength(2);
    expect(breakdown.appliedDeductionRules[0]?.label).toBe('Federal Withholding');

    // pit = 750.00 minus FED_TAX 650.00 -> residualWithholding = 100
    // deductions.other = 200.50 minus HEALTH_PLAN 200.50 -> residualOtherDeduction = '0'
    const globalDed = resolveGlobalPayslipDeductions(detail, breakdown);
    expect(globalDed.appliedRules).toHaveLength(2);
    expect(globalDed.residualWithholding).toBe('100');
    expect(globalDed.residualOtherDeduction).toBe('0');

    // When withholding rules fully cover pit, residualWithholding is 0 (no double-counting)
    const exactDetail = makePayslipDetail({
      figures: { ...detail.figures, pit: '650.00' },
    });
    expect(resolveGlobalPayslipDeductions(exactDetail, breakdown).residualWithholding).toBe('0');

    // Global variance hides employeeInsurance row; VN keeps it
    const globalVarianceRows = getVisibleVarianceComponentRows('global');
    expect(globalVarianceRows.map((r) => r.key)).not.toContain('employeeInsurance');
    const vnVarianceRows = getVisibleVarianceComponentRows('vn');
    expect(vnVarianceRows.map((r) => r.key)).toContain('employeeInsurance');

    // Deterministic payslip summary in Global Mode uses USD and zero BHXH/PIT/VND
    const summaryEn = buildDeterministicPayslipSummary(detail, 'en', tEn, 'USD', 'global');
    expect(summaryEn).toContain('USD');
    expect(summaryEn).not.toMatch(/VND|₫|BHXH|\bPIT\b/);

    // VN payslip summary preserves exact VND/BHXH/PIT parity
    const vnDetail = makePayslipDetail({
      currency: 'VND',
      localizationPack: 'vn',
      figures: {
        gross: '20000000',
        employeeInsurance: '2100000',
        employerInsurance: '4300000',
        unionFee: '400000',
        taxableIncome: '17900000',
        pit: '500000',
        net: '17400000',
        employerCost: '24700000',
      },
    });
    const summaryVn = buildDeterministicPayslipSummary(vnDetail, 'vi', tVi, 'VND', 'vn');
    expect(summaryVn).toContain('₫');
    expect(summaryVn).toContain('Bảo hiểm');

    // Deterministic variance fallback uses org baseCurrency for first-month & compared states
    const firstMonthVariance: HrSelfPayslipVariance = {
      hasComparison: false,
      current: {
        lineId: LINE_ID_GLOBAL,
        runId: RUN_ID_GLOBAL,
        month: '2026-12',
        currency: 'EUR',
        localizationPack: 'global',
        gross: '5200',
        baseWage: '5000',
        allowances: '200',
        overtimeAndNight: '0',
        bonusAndRetro: '0',
        employeeInsurance: '0',
        pit: '700',
        deductions: '0',
        expenseReimbursement: '0',
        net: '4500',
      },
      previous: null,
      deltas: null,
      direction: null,
      netChangePct: null,
      grossChangePct: null,
      drivers: [],
      unconfirmedCount: 0,
      disputedCount: 0,
    };
    const firstFallback = buildDeterministicVarianceFallback(
      firstMonthVariance,
      2026,
      'en',
      tEn,
      'EUR',
    );
    expect(firstFallback).toContain('4,500 EUR');
    expect(firstFallback).not.toMatch(/VND|₫/);

    const comparedVariance: HrSelfPayslipVariance = {
      ...firstMonthVariance,
      hasComparison: true,
      previous: {
        lineId: LINE_ID_GLOBAL,
        runId: RUN_ID_GLOBAL,
        month: '2026-11',
        currency: 'EUR',
        localizationPack: 'global',
        gross: '5000',
        baseWage: '5000',
        allowances: '0',
        overtimeAndNight: '0',
        bonusAndRetro: '0',
        employeeInsurance: '0',
        pit: '650',
        deductions: '0',
        expenseReimbursement: '0',
        net: '4350',
      },
      deltas: {
        gross: '200',
        baseWage: '0',
        allowances: '200',
        overtimeAndNight: '0',
        bonusAndRetro: '0',
        employeeInsurance: '0',
        pit: '50',
        deductions: '0',
        expenseReimbursement: '0',
        net: '150',
      },
      direction: 'up',
      netChangePct: '3.4',
      grossChangePct: '4.0',
      drivers: ['allowance_changed'],
    };
    const comparedFallback = buildDeterministicVarianceFallback(
      comparedVariance,
      2026,
      'en',
      tEn,
      'EUR',
    );
    expect(comparedFallback).toContain('2026-12');
    expect(comparedFallback).not.toMatch(/VND|₫/);
  });

  it('decouples variance and YTD packs from historical VN payslip detail in a migrated Global org', () => {
    // Migrated Global org viewing an archived historical VN payslip:
    // VN statutory breakdown stays ONLY on the historical detail card; current variance & YTD stay Global.
    const migratedViewingHistoricalVn = resolvePayslipsSectionPacks({
      orgLocalizationPack: 'global',
      detailLocalizationPack: 'vn',
      varianceCurrentLocalizationPack: 'global',
    });
    expect(migratedViewingHistoricalVn).toEqual({
      screenPack: 'global',
      detailPack: 'vn',
      variancePack: 'global',
      ytdPack: 'global',
    });
    expect(
      getVisibleVarianceComponentRows(migratedViewingHistoricalVn.variancePack).map((r) => r.key),
    ).not.toContain('employeeInsurance');

    // Migrated Global org while hub variance has not loaded yet: archived VN detail must not revert Global header/variance/YTD
    const migratedBeforeHubLoaded = resolvePayslipsSectionPacks({
      orgLocalizationPack: 'global',
      detailLocalizationPack: 'vn',
      varianceCurrentLocalizationPack: null,
    });
    expect(migratedBeforeHubLoaded).toEqual({
      screenPack: 'global',
      detailPack: 'vn',
      variancePack: 'global',
      ytdPack: 'global',
    });

    // Migrated Global org before its first Global run (latest variance is still a VN run):
    // variance matches its own VN snapshot while org header and YTD stay Global
    const migratedBeforeFirstGlobalRun = resolvePayslipsSectionPacks({
      orgLocalizationPack: 'global',
      detailLocalizationPack: 'vn',
      varianceCurrentLocalizationPack: 'vn',
    });
    expect(migratedBeforeFirstGlobalRun).toEqual({
      screenPack: 'global',
      detailPack: 'vn',
      variancePack: 'vn',
      ytdPack: 'global',
    });

    // Pure VN org keeps full VN parity across all sections
    const pureVn = resolvePayslipsSectionPacks({
      orgLocalizationPack: 'vn',
      detailLocalizationPack: 'vn',
      varianceCurrentLocalizationPack: 'vn',
    });
    expect(pureVn).toEqual({
      screenPack: 'vn',
      detailPack: 'vn',
      variancePack: 'vn',
      ytdPack: 'vn',
    });

    // Omitted org pack with Global latest variance and archived VN detail keeps variance/YTD Global
    const omittedOrgWithGlobalVariance = resolvePayslipsSectionPacks({
      orgLocalizationPack: null,
      detailLocalizationPack: 'vn',
      varianceCurrentLocalizationPack: 'global',
    });
    expect(omittedOrgWithGlobalVariance).toEqual({
      screenPack: 'global',
      detailPack: 'vn',
      variancePack: 'global',
      ytdPack: 'global',
    });
  });

  it('formats deterministic executive & commission briefs in org baseCurrency', () => {
    const execData: HrExecutiveDashboardResult = {
      legalEntityId: LEGAL_ENTITY_ID,
      legalEntityName: 'Acme Global',
      asOfMonth: '2026-12',
      windowMonths: 6,
      months: ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'],
      llmCost: 0,
      kpis: {
        activeHeadcount: 12,
        startHeadcount: 10,
        newHiresCount: 3,
        leaversCount: 1,
        turnoverRatePct: '8.3',
        latestPayrollMonth: '2026-12',
        latestPayrollStatus: 'draft',
        payrollGrossTotal: '60000',
        payrollNetTotal: '51000',
        payrollEmployerCostTotal: '60000',
        leaveLiabilityAmount: '4500.50',
        remainingLeaveDaysTotal: '18',
        leaveLiabilityEmployees: 9,
      },
      departments: [],
      monthlyTotals: [],
      trends: {
        payrollByDepartment: [],
        overtimeByDepartment: [],
        headcountByDepartment: [],
      },
    };
    const digest = buildDeterministicExecutiveDigest(execData, 'en', 'off', 'USD');
    expect(digest.summary).toContain('USD');
    expect(digest.highlights.join(' ')).toContain('4,500.50 USD');
    expect(digest.summary).not.toMatch(/VND|₫/);

    const commBrief = buildDeterministicCommissionBrief({
      legalEntityId: LEGAL_ENTITY_ID,
      periodMonth: '2026-12',
      scope: 'org',
      items: [],
      summary: {
        draftCount: 2,
        approvedCount: 3,
        rejectedCount: 0,
        cancelledCount: 0,
        syncedCount: 1,
        unsyncedApprovedCount: 2,
        eligibleRevenueVnd: '0',
        grossCommissionVnd: '4500.50',
        totalClawbackVnd: '200',
        rawNetVnd: '4300.50',
        payableCommissionVnd: '4300.50',
        carryoverClawbackVnd: '0',
        art102FloorApplied: false,
      },
      locale: 'en',
      currency: 'USD',
    });
    expect(commBrief.summary).toContain('4,300.50 USD');
    expect(commBrief.summary).not.toMatch(/VND|₫/);
  });
});

describe('Stage 40 S40-4: Ops Pulse Watches (en + vi)', () => {
  const tVi = createTranslator('vi');
  const tEn = createTranslator('en');

  it('maps global-payroll-draft-open and global-payroll-missing-payout-details cleanly in en and vi', () => {
    const draftItem: HrActionFeedItem = {
      id: 'global-payroll-draft-open',
      category: 'global_payroll_draft_open',
      bucket: 'attention',
      severity: 'warn',
      count: 1,
      dueDate: '2026-12-31',
      daysRemaining: 9,
      href: '/hr/payroll',
    };
    const payoutItem: HrActionFeedItem = {
      id: 'global-payroll-missing-payout-details',
      category: 'global_payroll_missing_payout_details',
      bucket: 'attention',
      severity: 'critical',
      count: 3,
      dueDate: '2026-12-31',
      daysRemaining: 9,
      href: '/hr/employees',
    };

    expect(actionFeedItemTitleKey(draftItem.id)).toBe('hr.ops.feed.items.global-payroll-draft-open');
    expect(actionFeedItemTitleKey(payoutItem.id)).toBe(
      'hr.ops.feed.items.global-payroll-missing-payout-details',
    );
    expect(tVi(actionFeedItemTitleKey(draftItem.id)).length).toBeGreaterThan(0);
    expect(tEn(actionFeedItemTitleKey(draftItem.id)).length).toBeGreaterThan(0);
    expect(tVi(actionFeedItemTitleKey(payoutItem.id)).length).toBeGreaterThan(0);
    expect(tEn(actionFeedItemTitleKey(payoutItem.id)).length).toBeGreaterThan(0);

    expect(tVi(actionFeedBriefMessageKey('globalPayrollDraftOpen'), { count: '2' })).toContain('2');
    expect(tEn(actionFeedBriefMessageKey('globalPayrollDraftOpen'), { count: '2' })).toContain('2');
    expect(
      tVi(actionFeedBriefMessageKey('globalPayrollMissingPayoutDetails'), { count: '4' }),
    ).toContain('4');
    expect(
      tEn(actionFeedBriefMessageKey('globalPayrollMissingPayoutDetails'), { count: '4' }),
    ).toContain('4');

    expect(resolveActionFeedNavigation(draftItem, { canOpenTeam: true })).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.payroll',
    });
    expect(resolveActionFeedNavigation(payoutItem, { canOpenTeam: true })).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.employees',
    });
  });
});

describe('Stage 40 S40-4: 5-Trigger Cache Purge for Global Payroll Queries', () => {
  it('purges ["hr", "global-payroll"] across all 5 triggers without touching unrelated queries', () => {
    expect(GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS).toEqual([
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
      'not-linked',
    ]);
    expect(HR_GLOBAL_PAYROLL_QUERY_PREFIX).toEqual(['hr', 'global-payroll']);

    for (const trigger of GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS) {
      const qc = new QueryClient();
      const statusKey = hrGlobalPayrollAiStatusQueryKey(
        'https://demo.ludy.vn',
        'acme-global',
        USER_OWNER_ID,
      );
      const briefKey = hrGlobalPayrollBriefQueryKey(
        'https://demo.ludy.vn',
        'acme-global',
        USER_OWNER_ID,
        RUN_ID_GLOBAL,
        'en',
      );
      const scopeKey = hrGlobalPayrollScopeKey('https://demo.ludy.vn', 'acme-global');
      const unrelatedKey = ['approvals', 'list'];

      expect(statusKey.slice(0, 4)).toEqual([...scopeKey]);
      expect(briefKey.slice(0, 4)).toEqual([...scopeKey]);

      qc.setQueryData(statusKey, { aiStopped: false, aiBudgetSpent: false });
      qc.setQueryData(
        briefKey,
        buildDeterministicGlobalPayrollBrief({ run: makeGlobalRun(), locale: 'en' }),
      );
      qc.setQueryData(unrelatedKey, { count: 1 });

      purgeGlobalPayrollQueriesForTrigger(qc, trigger);

      expect(qc.getQueryData(statusKey)).toBeUndefined();
      expect(qc.getQueryData(briefKey)).toBeUndefined();
      expect(qc.getQueryData(unrelatedKey)).toEqual({ count: 1 });
    }

    // purgePayrollCloseQueries also cascades into purgeGlobalPayrollQueries
    const qcCascade = new QueryClient();
    const k = hrGlobalPayrollAiStatusQueryKey('https://demo.ludy.vn', 'acme-global', USER_OWNER_ID);
    qcCascade.setQueryData(k, { aiStopped: false, aiBudgetSpent: false });
    purgePayrollCloseQueries(qcCascade);
    expect(qcCascade.getQueryData(k)).toBeUndefined();

    // Direct purgeGlobalPayrollQueries helper
    const qcDirect = new QueryClient();
    qcDirect.setQueryData(k, { aiStopped: false, aiBudgetSpent: false });
    purgeGlobalPayrollQueries(qcDirect);
    expect(qcDirect.getQueryData(k)).toBeUndefined();
  });

  it('wires Global Payroll purge and Global MFA recovery across HrWorkspaceScreen, HrOpsCommandView, and HrPayrollCloseSection', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('purgeGlobalPayrollQueries(qc)');
    expect(workspaceSrc).toContain('HR_GLOBAL_PAYROLL_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrGlobalPayrollScopeKey(serverUrl, orgSlug)');
    expect(workspaceSrc).toContain('hrOrgDetailScopeKey(serverUrl, orgSlug)');

    const opsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsSrc).toContain('purgeGlobalPayrollQueries(qc)');

    const payrollCloseSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrPayrollCloseSection.tsx'),
      'utf8',
    );
    expect(payrollCloseSrc).toContain('globalPayrollCheckCodeMessageKey');
    expect(payrollCloseSrc).toContain('globalPayrollCheckUnavailableMessageKey');
    expect(payrollCloseSrc).toContain('resolveGlobalPayrollCheckDisplayItems');
    expect(payrollCloseSrc).toContain('selectServerGlobalPayrollBrief');
    expect(payrollCloseSrc).toContain('resolveVisibleCloseHubOverallStatus');
    expect(payrollCloseSrc).toContain('runHrGlobalPayrollBrief');
    expect(payrollCloseSrc).toContain('loadHrGlobalPayrollAiStatus');
    expect(payrollCloseSrc).toContain('hrGlobalPayrollAiStatusQueryKey');
    expect(payrollCloseSrc).toContain('purgePayrollCloseQueries(qc)');
    // Workspace must gate money views on orgDetailQuery readiness and refetch on retry
    expect(workspaceSrc).toContain('isOrgDetailPending');
    expect(workspaceSrc).toContain('orgDetailErrorReason');
    expect(workspaceSrc).toContain('orgDetailQuery.refetch()');
    // Behavioral test for run-change reset (Run A -> Run B -> ''): clears brief, VietQR state & stale caches without throwing
    const qcRunSwitch = new QueryClient();
    const runA = RUN_ID_GLOBAL;
    const runB = '00000000-0000-4000-8000-000000040099';
    const vietQrKeyA = hrPayrollVietQrQueryKey('https://demo.ludy.vn', 'acme-global', USER_OWNER_ID, runA);
    const attPayKeyA = hrAttendancePayPreviewQueryKey('https://demo.ludy.vn', 'acme-global', USER_OWNER_ID, runA);
    const attPayKeyB = hrAttendancePayPreviewQueryKey('https://demo.ludy.vn', 'acme-global', USER_OWNER_ID, runB);
    qcRunSwitch.setQueryData(vietQrKeyA, { items: [] });
    qcRunSwitch.setQueryData(attPayKeyA, { runId: runA });
    qcRunSwitch.setQueryData(attPayKeyB, { runId: runB });

    let epoch = 0;
    let auditCleared = 0;
    let briefCleared = 0;
    let vietQrCleared = 0;

    // Switch Run A -> Run B
    resetPayrollCloseRunScopedState({
      qc: qcRunSwitch,
      nextRunId: runB,
      bumpRequestEpoch: () => {
        epoch += 1;
      },
      clearAuditState: () => {
        auditCleared += 1;
      },
      clearGlobalBriefState: () => {
        briefCleared += 1;
      },
      clearVietQrState: () => {
        vietQrCleared += 1;
      },
    });
    expect(epoch).toBe(1);
    expect(auditCleared).toBe(1);
    expect(briefCleared).toBe(1);
    expect(vietQrCleared).toBe(1);
    expect(qcRunSwitch.getQueryData(vietQrKeyA)).toBeUndefined();
    expect(qcRunSwitch.getQueryData(attPayKeyA)).toBeUndefined();
    expect(qcRunSwitch.getQueryData(attPayKeyB)).toEqual({ runId: runB });

    // Clear active run (Run B -> '')
    const vietQrKeyB = hrPayrollVietQrQueryKey('https://demo.ludy.vn', 'acme-global', USER_OWNER_ID, runB);
    qcRunSwitch.setQueryData(vietQrKeyB, { items: [] });
    resetPayrollCloseRunScopedState({
      qc: qcRunSwitch,
      nextRunId: '',
      bumpRequestEpoch: () => {
        epoch += 1;
      },
      clearAuditState: () => {
        auditCleared += 1;
      },
      clearGlobalBriefState: () => {
        briefCleared += 1;
      },
      clearVietQrState: () => {
        vietQrCleared += 1;
      },
    });
    expect(epoch).toBe(2);
    expect(briefCleared).toBe(2);
    expect(vietQrCleared).toBe(2);
    expect(qcRunSwitch.getQueryData(vietQrKeyB)).toBeUndefined();
    expect(qcRunSwitch.getQueryData(attPayKeyB)).toBeUndefined();

    expect(payrollCloseSrc).toContain('resetPayrollCloseRunScopedState');
    expect(payrollCloseSrc).not.toContain('setGlobalBriefResult');
    expect(payrollCloseSrc).toContain('hr.payrollClose.global.ly.privacyBadge');
    expect(payrollCloseSrc).toContain('hr.payrollClose.ly.privacyBadge');
    // Close Hub's >20% varianceAnomalyCount must never be wired into Global >=25% Ly checks/briefs
    expect(payrollCloseSrc).not.toMatch(
      /varianceAnomalyCount:\s*(?:closeHub|closeHubQuery\.data)\?\.gates\.runApproval\.varianceAnomalyCount/,
    );
    // MFA step-up banner must render outside the VietQR-only branch so Global Mode can recover from kernel-step-up
    expect(payrollCloseSrc.indexOf('{showMfaBanner ?')).toBeLessThan(
      payrollCloseSrc.indexOf('{showVietQr ?'),
    );

    const payslipsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrPayslipsView.tsx'),
      'utf8',
    );
    expect(payslipsSrc).toContain('resolvePayslipsSectionPacks');
    expect(payslipsSrc).toContain('isGlobalVariance');
    expect(payslipsSrc).toContain('isGlobalYtd');
    expect(payslipsSrc).toContain('getVisibleVarianceComponentRows(variancePack)');
    expect(payslipsSrc).not.toContain(
      'activeDetail?.localizationPack ?? variance?.current?.localizationPack',
    );
    expect(payslipsSrc).toContain('hr.payslips.global.variance.drivers.pit_changed');
    expect(payslipsSrc).toContain("driver !== 'insurance_changed'");
  });
});

describe('Stage 40 S40-4: Hygiene, Zero Hardcoded VND Leaks, Touch Targets, #1210 & i18n Parity', () => {
  const hrScreensToCheck = [
    'src/screens/hr/HrWorkspaceScreen.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrPayrollCloseSection.tsx',
    'src/screens/hr/HrBudgetForecastCard.tsx',
    'src/screens/hr/HrPayslipsView.tsx',
    'src/screens/hr/HrBranchPayrollCostCard.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrAttendanceView.tsx',
    'src/screens/hr/HrSelfAttendancePayCard.tsx',
    'src/screens/hr/HrTripsAdvanceView.tsx',
    'src/screens/hr/HrStaffExpenseSection.tsx',
    'src/screens/hr/HrTeamConsoleView.tsx',
    'src/screens/hr/HrStaffExpenseApprovalSection.tsx',
    'src/screens/hr/HrSelfGrowthView.tsx',
    'src/screens/hr/HrSelfCommissionSection.tsx',
    'src/screens/hr/HrCommissionApprovalSection.tsx',
    'src/screens/hr/HrRecruitingSection.tsx',
  ] as const;

  const newAndCoreFiles = [
    'src/screens/hr/currency.ts',
    'src/screens/hr/payroll-close-model.ts',
    'src/screens/hr/payroll-close-actions.ts',
    'src/screens/hr/budget-forecast-model.ts',
    'src/screens/hr/payslips-model.ts',
    'src/screens/hr/i18n-payroll-close.ts',
    'src/screens/hr/i18n-budget-forecast.ts',
    'src/screens/hr/i18n-payslips.ts',
    'src/screens/hr/i18n-ops-pulse.ts',
  ] as const;

  it('eliminates hardcoded VND formatting calls across all Mobile HR screen components', () => {
    for (const rel of hrScreensToCheck) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must not hardcode VND in formatMoney/formatHrMoney`).not.toMatch(
        /format(?:Hr)?Money\([^)]*['"]VND['"]/,
      );
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, rel).not.toMatch(/[\u2014\u2013]/);
      expect(src, rel).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
      expect(src, rel).not.toMatch(/from\s+['"]@ludy\/(kernel-contract|l10n-vn)['"]/);
    }
  });

  it('keeps currency.ts and Stage 40 models free of prohibited imports, dashes, console, and Ask Ly UI', () => {
    for (const rel of newAndCoreFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, rel).not.toMatch(/[\u2014\u2013]/);
      expect(src, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(src, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, rel).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
    }
  });

  it('uses shared minHeight: 48 touch-target primitives in Global Payroll, Budget, and Payslips screens', () => {
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');

    for (const rel of [
      'src/screens/hr/HrPayrollCloseSection.tsx',
      'src/screens/hr/HrBudgetForecastCard.tsx',
      'src/screens/hr/HrPayslipsView.tsx',
    ]) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must use shared minHeight: 48 primitives`).not.toMatch(
        /<Pressable\b|<TouchableOpacity\b/,
      );
    }
  });

  it('preserves exact vi and en key and placeholder parity across Stage 40 HR i18n dictionaries', () => {
    for (const [name, dict] of [
      ['HR_PAYROLL_CLOSE_MESSAGES', HR_PAYROLL_CLOSE_MESSAGES],
      ['HR_BUDGET_FORECAST_MESSAGES', HR_BUDGET_FORECAST_MESSAGES],
      ['HR_PAYSLIPS_MESSAGES', HR_PAYSLIPS_MESSAGES],
      ['HR_OPS_PULSE_MESSAGES', HR_OPS_PULSE_MESSAGES],
    ] as const) {
      const viKeys = Object.keys(dict.vi).sort();
      const enKeys = Object.keys(dict.en).sort();
      expect(enKeys, name).toEqual(viKeys);
      for (const key of viKeys) {
        const viVal = (dict.vi as Record<string, string>)[key] ?? '';
        const enVal = (dict.en as Record<string, string>)[key] ?? '';
        expect(viVal.trim(), `${name}.vi.${key}`).not.toBe('');
        expect(enVal.trim(), `${name}.en.${key}`).not.toBe('');
        const viPh = viVal.match(/\{\w+\}/g)?.sort() ?? [];
        const enPh = enVal.match(/\{\w+\}/g)?.sort() ?? [];
        expect(enPh, `${name}.${key} placeholders`).toEqual(viPh);
        expect(viVal, `${name}.vi.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${name}.en.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${name}.vi.${key}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
        expect(enVal, `${name}.en.${key}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
      }
    }
  });
});
