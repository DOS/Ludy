// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-5 Wave 2 (#11631, docs/plan/payroll.md section 42):
// Mobile cross-channel security & compliance verification suite covering:
//   - global (USD / JPY / EUR / KWD) vs vn (VND) BigInt ROUND_HALF_UP formatting parity
//     across all Mobile HR formatters with zero VND leaks in Global Mode
//   - Global Payroll Close & Budget cards: 5 visible close steps (hiding bhxh_c12 & VietQR),
//     Tet cliff hiding in Global Mode, Ly 3 deterministic llmCost: 0 checks & AI-off briefs,
//     Global self-payslip deduction extraction, owner/admin RBAC, biometric lock, and offline 0-RPC
//   - Ops Pulse watches (global-payroll-draft-open, global-payroll-missing-payout-details) in en + vi
//   - minHeight: 48 touch targets via shared UI primitives (zero raw Pressable/TouchableOpacity)
//   - Zero @ludy/kernel-contract and @ludy/l10n-vn imports across ALL apps/mobile/src/**,
//     zero new apps/mobile/package.json dependencies, zero forbidden storage/webview/console APIs,
//     zero "Ask Ly" / "Hỏi Ly" (#1210), and zero em/en dashes
//   - All 5 cache-purge triggers (tab-leave, app-background, org-switch, session-revoked, not-linked)
//     across ['hr', 'global-payroll'] and ['hr', 'budget-forecast'] + workspace lifecycle wiring
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import { formatBranchLaborVnd } from '../src/screens/hr/branch-coverage-model.ts';
import {
  BUDGET_CACHE_PURGE_TRIGGERS,
  HR_BUDGET_FORECAST_QUERY_PREFIX,
  buildDeterministicBudgetBrief,
  canViewBudgetForecast,
  createBudgetForecastGate,
  filterBudgetCliffReasonsForPack,
  formatBudgetVnd,
  hrBudgetForecastQueryKey,
  purgeBudgetQueriesForTrigger,
  shouldShowTetCliffCallout,
  type HrBudgetForecastResult,
} from '../src/screens/hr/budget-forecast-model.ts';
import { formatCommissionMoney } from '../src/screens/hr/commission-model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  formatHrMoney,
  formatSignedHrMoneyDelta,
  getHrCurrencyMinorUnits,
  isGlobalHrPack,
} from '../src/screens/hr/currency.ts';
import { HR_BUDGET_FORECAST_MESSAGES } from '../src/screens/hr/i18n-budget-forecast.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_PAYROLL_CLOSE_MESSAGES } from '../src/screens/hr/i18n-payroll-close.ts';
import { HR_PAYSLIPS_MESSAGES } from '../src/screens/hr/i18n-payslips.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  formatExecutiveVnd,
  resolveActionFeedNavigation,
  type HrActionFeedItem,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  loadHrGlobalPayrollAiStatus,
  runHrGlobalPayrollBrief,
} from '../src/screens/hr/payroll-close-actions.ts';
import {
  GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS,
  HR_GLOBAL_PAYROLL_CHECK_CODES,
  HR_GLOBAL_PAYROLL_QUERY_PREFIX,
  buildDeterministicGlobalPayrollBrief,
  filterCloseHubStepsForPack,
  hrGlobalPayrollAiStatusQueryKey,
  hrGlobalPayrollBriefQueryKey,
  hrGlobalPayrollScopeKey,
  purgeGlobalPayrollQueriesForTrigger,
  resolveDeterministicGlobalPayrollChecks,
  resolveVisibleCloseHubReadiness,
  shouldShowVietQrSection,
  type HrPayrollCloseStep,
  type HrPayrollRunSummary,
} from '../src/screens/hr/payroll-close-model.ts';
import {
  buildDeterministicPayslipSummary,
  extractPayslipBreakdownView,
  getVisibleVarianceComponentRows,
  resolveGlobalPayslipDeductions,
  type HrPayslipDetail,
} from '../src/screens/hr/payslips-model.ts';
import { formatRecruitingWage } from '../src/screens/hr/recruiting-model.ts';
import { formatOkrMetricValue } from '../src/screens/hr/self-growth-model.ts';
import { formatStaffExpenseMoney } from '../src/screens/hr/staff-expense-model.ts';
import { formatTripsAdvanceMoney } from '../src/screens/hr/trips-advance-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');

const LE_ID = '00000000-0000-4000-8000-000000040501';
const RUN_ID = '00000000-0000-4000-8000-000000040511';
const LINE_ID = '00000000-0000-4000-8000-000000040521';
const USER_OWNER = '00000000-0000-4000-8000-000000040531';

const PINNED_MOBILE_DEPENDENCIES = [
  '@ludy/client',
  '@tanstack/react-query',
  'expo',
  'expo-audio',
  'expo-crypto',
  'expo-file-system',
  'expo-local-authentication',
  'expo-secure-store',
  'expo-web-browser',
  'react',
  'react-native',
] as const;

const PINNED_MOBILE_DEV_DEPENDENCIES = ['@types/react'] as const;

const STAGE_40_MOBILE_FILES = [
  'src/screens/hr/currency.ts',
  'src/screens/hr/HrWorkspaceScreen.tsx',
  'src/screens/hr/HrOpsCommandView.tsx',
  'src/screens/hr/HrPayrollCloseSection.tsx',
  'src/screens/hr/HrBudgetForecastCard.tsx',
  'src/screens/hr/HrPayslipsView.tsx',
  'src/screens/hr/HrOpsPulseSection.tsx',
  'src/screens/hr/payroll-close-model.ts',
  'src/screens/hr/payroll-close-actions.ts',
  'src/screens/hr/budget-forecast-model.ts',
  'src/screens/hr/payslips-model.ts',
  'src/screens/hr/ops-pulse-model.ts',
  'src/screens/hr/i18n-payroll-close.ts',
  'src/screens/hr/i18n-budget-forecast.ts',
  'src/screens/hr/i18n-payslips.ts',
  'src/screens/hr/i18n-ops-pulse.ts',
] as const;

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

function stripJsComments(source: string): string {
  return source.replace(
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match, stringLiteral: string | undefined) => stringLiteral ?? '',
  );
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      files.push(full);
    }
  }
  return files;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)(?=\s*[,}])/g)].map((m) => m[1]!))].sort();
}

function makeGlobalRun(overrides: Partial<HrPayrollRunSummary> = {}): HrPayrollRunSummary {
  return {
    id: RUN_ID,
    legalEntityId: LE_ID,
    month: '2026-12',
    status: 'draft',
    workingDays: '22',
    currency: 'USD',
    localizationPack: 'global',
    lines: 5,
    refused: 0,
    totals: {
      gross: '32500.50',
      employeeInsurance: '0',
      employerInsurance: '0',
      unionFee: '0',
      taxableIncome: '32500.50',
      pit: '4100.25',
      net: '28400.25',
      employerCost: '32500.50',
    },
    approvedAt: null,
    ...overrides,
  };
}

function makeGlobalForecast(overrides: Partial<HrBudgetForecastResult> = {}): HrBudgetForecastResult {
  return {
    legalEntityId: LE_ID,
    fiscalYear: 2026,
    startMonth: '2026-12',
    horizonMonths: 3,
    currency: 'USD',
    localizationPack: 'global',
    revenueBridge: {
      revenueSource: 'finance_ledger',
      financeAppEnabled: true,
      monthlyRevenueVnd: '120000.00',
      ytdRevenueVnd: '1400000.00',
      prior3MonthAvgRevenueVnd: '115000.00',
      cashBalanceVnd: '240000.00',
      payrollPctOfRevenue: '27.08',
      targetPayrollPctOfRevenue: '30',
      variancePctPoints: '-2.92',
      exceedsTargetRatio: false,
      prior3MonthAvgPayrollPct: '26.50',
      ratioSpikePp: '0.58',
    },
    currentMonthVariance: {
      month: '2026-12',
      scopeType: 'org',
      scopeId: null,
      scopeName: 'Acme Global Inc.',
      budgetCapVnd: '40000.00',
      actualPayrollVnd: '32500.50',
      actualSource: 'draft_run',
      committedOffersVnd: '4000.00',
      plannedHiresVnd: '0',
      actualPlusCommittedVnd: '36500.50',
      totalForecastVnd: '36500.50',
      varianceVsActualVnd: '7499.50',
      varianceVsCommittedVnd: '3499.50',
      varianceVsForecastVnd: '3499.50',
      utilizationActualPct: '81.25',
      utilizationCommittedPct: '91.25',
      utilizationForecastPct: '91.25',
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
        activeGrossVnd: '32500.50',
        activeEmployerBurdenVnd: '0',
        committedOfferGrossVnd: '4000.00',
        committedOfferEmployerBurdenVnd: '0',
        plannedHireGrossVnd: '0',
        plannedHireEmployerBurdenVnd: '0',
        totalGrossVnd: '36500.50',
        totalEmployerBurdenVnd: '0',
        tetAccrualVnd: '0',
        tetPayoutCliffVnd: '0',
        totalCashOutflowVnd: '36500.50',
        totalAccruedCostVnd: '36500.50',
        budgetCapVnd: '40000.00',
        budgetVarianceVnd: '3499.50',
        actualPayrollVnd: '32500.50',
        actualRunStatus: 'draft',
        revenueVnd: '120000.00',
        payrollPctOfRevenue: '27.08',
        isTetPayoutMonth: false,
        isCashCliff60d: false,
        cliffReasons: [],
      },
    ],
    totals: {
      totalGrossVnd: '109501.50',
      totalEmployerBurdenVnd: '0',
      totalTetAccrualVnd: '0',
      totalTetPayoutCliffVnd: '0',
      totalCashOutflowVnd: '109501.50',
      totalAccruedCostVnd: '109501.50',
      peakMonth: '2026-12',
      peakCashOutflowVnd: '36500.50',
    },
    cashCliffs60d: [],
    committedPipeline: [],
    checks: [],
    hasCommentaryRules: false,
    ...overrides,
  };
}

function makePayslip(overrides: Partial<HrPayslipDetail> = {}): HrPayslipDetail {
  return {
    lineId: LINE_ID,
    runId: RUN_ID,
    month: '2026-12',
    status: 'approved',
    currency: 'USD',
    localizationPack: 'global',
    employerName: 'Acme Global Inc.',
    employeeName: 'Alice Morgan',
    figures: {
      gross: '5500.00',
      employeeInsurance: '0',
      employerInsurance: '0',
      unionFee: '0',
      taxableIncome: '5500.00',
      pit: '550.00',
      net: '4800.00',
      employerCost: '5500.00',
    },
    breakdown: {
      pay: { baseWage: '5500.00', allowancesTotal: '0' },
      deductions: { advance: '0', damage: '0', other: '150.00', total: '150.00' },
      appliedDeductionRules: [
        {
          ruleId: 'r1',
          code: 'FED_TAX',
          label: 'Federal Withholding',
          kind: 'withholding_tax',
          calcMode: 'pct_of_gross',
          amount: '550.00',
        },
        {
          ruleId: 'r2',
          code: 'HEALTH',
          label: 'Medical Plan',
          kind: 'benefit_deduction',
          calcMode: 'flat',
          amount: '150.00',
        },
      ],
    },
    inputs: {},
    ...overrides,
  };
}

describe('HR Stage 40 S40-5 Mobile cross-channel security & compliance verification (#11631)', () => {
  it('verifies global (USD/JPY/KWD) vs vn (VND) formatting parity across all Mobile HR formatters', () => {
    expect(DEFAULT_HR_CURRENCY).toBe('VND');
    expect(DEFAULT_HR_LOCALIZATION_PACK).toBe('vn');
    expect(isGlobalHrPack('global')).toBe(true);
    expect(isGlobalHrPack('vn')).toBe(false);

    expect(getHrCurrencyMinorUnits('USD')).toBe(2);
    expect(getHrCurrencyMinorUnits('JPY')).toBe(0);
    expect(getHrCurrencyMinorUnits('VND')).toBe(0);
    expect(getHrCurrencyMinorUnits('KWD')).toBe(3);

    // USD (2dp), JPY (0dp), VND (0dp) with arbitrary BigInt precision & zero VND leaks
    expect(formatHrMoney('5000.5', 'USD', 'en')).toBe('5,000.50 USD');
    expect(formatHrMoney('9007199254740993.255', 'USD', 'en')).toBe('9,007,199,254,740,993.26 USD');
    expect(formatHrMoney('550000', 'JPY', 'en')).toBe('550,000 JPY');
    expect(formatHrMoney('15000000', 'VND', 'vi')).toBe('15.000.000 ₫');
    expect(formatSignedHrMoneyDelta('250.5', 'USD', 'en')).toBe('+250.50 USD');
    expect(formatSignedHrMoneyDelta('-1000', 'JPY', 'en')).toBe('-1,000 JPY');

    // Every Mobile HR screen view-model formatter respects org baseCurrency and preserves VN default
    expect(formatBudgetVnd('12500.5', 'en', 'USD')).toBe('12,500.50 USD');
    expect(formatBudgetVnd('480000', 'en', 'JPY')).toBe('480,000 JPY');
    expect(formatBudgetVnd('15000000', 'vi')).toBe('15.000.000 ₫');
    expect(formatExecutiveVnd('6400.25', 'en', 'USD')).toBe('6,400.25 USD');
    expect(formatBranchLaborVnd('320000', 'en', 'JPY')).toBe('320,000 JPY');
    expect(formatCommissionMoney('420.5', 'en', 'USD')).toBe('420.50 USD');
    expect(formatStaffExpenseMoney('85.25', 'en', 'USD')).toBe('85.25 USD');
    expect(formatTripsAdvanceMoney('1200', 'en', 'JPY')).toBe('1,200 JPY');
    expect(formatRecruitingWage('7500', 'en', 'USD')).toBe('7,500 USD');
    expect(formatOkrMetricValue('50000', 'currency', null, 'en', 'USD')).toBe('50,000 USD');
  });

  it('verifies Global Payroll Close & Budget cards, Ly 3 checks, AI-off briefs, RBAC, biometric lock & offline 0-RPC', async () => {
    const steps: HrPayrollCloseStep[] = [
      { id: 'preclose_inputs', status: 'done', blockingCount: 0, warningCount: 0, targetRoute: '/hr/attendance', targetSectionAnchor: 'preclose' },
      { id: 'run_approval', status: 'done', blockingCount: 0, warningCount: 0, targetRoute: '/hr/payroll', targetSectionAnchor: 'run' },
      { id: 'gl_reconcile', status: 'done', blockingCount: 0, warningCount: 0, targetRoute: '/hr/payroll', targetSectionAnchor: 'gl' },
      { id: 'bhxh_c12', status: 'pending', blockingCount: 1, warningCount: 1, targetRoute: '/hr/payroll', targetSectionAnchor: 'bhxh' },
      { id: 'disbursement_bank', status: 'done', blockingCount: 0, warningCount: 0, targetRoute: '/hr/payroll', targetSectionAnchor: 'bank' },
      { id: 'payslip_delivery', status: 'done', blockingCount: 0, warningCount: 0, targetRoute: '/hr/payroll', targetSectionAnchor: 'payslips' },
    ];

    // Global Close hides bhxh_c12 (5 steps = 100%) and VietQR; VN keeps 6 steps & VietQR for VND.
    const globalSteps = filterCloseHubStepsForPack(steps, 'global');
    expect(globalSteps).toHaveLength(5);
    expect(globalSteps.map((s) => s.id)).not.toContain('bhxh_c12');
    expect(resolveVisibleCloseHubReadiness(globalSteps)).toEqual({ completed: 5, total: 5, pct: 100 });
    expect(shouldShowVietQrSection('global', 'USD')).toBe(false);
    expect(shouldShowVietQrSection('global', 'VND')).toBe(false);
    expect(shouldShowVietQrSection('vn', 'VND')).toBe(true);

    // Budget card hides Tet 13th-month cliff for Global while keeping VN parity.
    expect(filterBudgetCliffReasonsForPack(['tet_payout', 'committed_offers'], 'global')).toEqual(['committed_offers']);
    expect(filterBudgetCliffReasonsForPack(['tet_payout', 'committed_offers'], 'vn')).toEqual([
      'tet_payout',
      'committed_offers',
    ]);
    expect(shouldShowTetCliffCallout('35000', 'global')).toBe(false);
    expect(shouldShowTetCliffCallout('35000', 'vn')).toBe(true);

    const budgetBriefUsd = buildDeterministicBudgetBrief(makeGlobalForecast({ currency: 'USD' }), 'en', 'off', 'USD');
    expect(budgetBriefUsd.summary).toContain('USD');
    expect(budgetBriefUsd.summary).not.toMatch(/VND|₫/);
    const budgetBriefJpy = buildDeterministicBudgetBrief(makeGlobalForecast({ currency: 'JPY' }), 'en', 'off', 'JPY');
    expect(budgetBriefJpy.summary).toContain('JPY');
    expect(budgetBriefJpy.summary).not.toMatch(/VND|₫/);

    // Ly 3 deterministic checks (llmCost: 0) & AI-off deterministic payroll brief in USD and JPY.
    const checks = resolveDeterministicGlobalPayrollChecks({
      run: makeGlobalRun(),
      missingPayoutCount: 1,
      varianceAnomalyCount: 1,
    });
    expect(checks.map((c) => c.code)).toEqual([...HR_GLOBAL_PAYROLL_CHECK_CODES]);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);

    for (const ccy of ['USD', 'JPY'] as const) {
      const brief = buildDeterministicGlobalPayrollBrief({
        run: makeGlobalRun({ currency: ccy }),
        locale: 'en',
        orgBaseCurrency: ccy,
        missingPayoutCount: 1,
        reason: 'off',
      });
      expect(brief.currency).toBe(ccy);
      expect(brief.tainted).toBe(true);
      expect(brief.humanApprovalRequired).toBe(true);
      expect(brief.ai).toEqual({ ok: false, reason: 'off' });
      expect(brief.summary).toContain(ccy);
      expect(brief.summary).not.toMatch(/VND|₫|BHXH|VietQR/);
    }

    // Global payslip deductions avoid double counting and hide VN statutory variance rows.
    const slip = makePayslip();
    const bd = extractPayslipBreakdownView(slip);
    const ded = resolveGlobalPayslipDeductions(slip, bd);
    expect(ded.appliedRules).toHaveLength(2);
    expect(ded.residualWithholding).toBe('0');
    expect(ded.residualOtherDeduction).toBe('0');
    expect(getVisibleVarianceComponentRows('global').map((r) => r.key)).not.toContain('employeeInsurance');
    expect(getVisibleVarianceComponentRows('vn').map((r) => r.key)).toContain('employeeInsurance');
    const tEn = createTranslator('en');
    const slipSummary = buildDeterministicPayslipSummary(slip, 'en', tEn, 'USD', 'global');
    expect(slipSummary).toContain('USD');
    expect(slipSummary).not.toMatch(/VND|₫|BHXH|\bPIT\b/);

    // RBAC, biometric lock, and offline 0-RPC guards.
    expect(canViewBudgetForecast('owner')).toBe(true);
    expect(canViewBudgetForecast('admin')).toBe(true);
    expect(canViewBudgetForecast('member')).toBe(false);
    expect(canViewBudgetForecast('viewer')).toBe(false);

    const globalAiStatus = vi.fn();
    const globalBrief = vi.fn();
    const client = {
      hr: { payroll: { globalAiStatus, globalBrief } },
    } as unknown as LudyClient;
    expect(await loadHrGlobalPayrollAiStatus({ client }, 'member')).toEqual({ ok: false, reason: 'forbidden' });
    expect(await runHrGlobalPayrollBrief({ client }, { runId: RUN_ID, lang: 'en' }, 'viewer')).toEqual({
      ok: false,
      reason: 'forbidden',
    });
    expect(
      await runHrGlobalPayrollBrief({ client, isGateUnlocked: () => false }, { runId: RUN_ID, lang: 'en' }, 'owner'),
    ).toEqual({ ok: false, reason: 'biometric-locked' });
    expect(await loadHrGlobalPayrollAiStatus({ client, isOffline: true }, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(globalAiStatus).not.toHaveBeenCalled();
    expect(globalBrief).not.toHaveBeenCalled();

    let purges = 0;
    const gate = createBudgetForecastGate({
      authenticate: async () => true,
      level: async () => 'biometric',
      purgeQueries: () => {
        purges += 1;
      },
      isScopeActive: () => true,
    });
    gate.syncContext({
      scopeKey: 'https://api.example.test:acme-us:owner:owner',
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(await gate.unlock('https://api.example.test:acme-us:owner:owner', 'Unlock')).toEqual({ ok: true });
    gate.lock('app-background');
    expect(gate.snapshot().status).toBe('locked');
    expect(purges).toBeGreaterThanOrEqual(1);
  });

  it('verifies Ops Pulse watches (en + vi), all 5 cache-purge triggers, and minHeight: 48 touch targets', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    const draftWatch: HrActionFeedItem = {
      id: 'global-payroll-draft-open',
      category: 'global_payroll_draft_open',
      bucket: 'attention',
      severity: 'warn',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/payroll',
    };
    const payoutWatch: HrActionFeedItem = {
      id: 'global-payroll-missing-payout-details',
      category: 'global_payroll_missing_payout_details',
      bucket: 'attention',
      severity: 'critical',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees',
    };

    expect(actionFeedItemTitleKey(draftWatch.id)).toBe('hr.ops.feed.items.global-payroll-draft-open');
    expect(actionFeedItemTitleKey(payoutWatch.id)).toBe('hr.ops.feed.items.global-payroll-missing-payout-details');
    expect(tVi(actionFeedItemTitleKey(draftWatch.id)).trim().length).toBeGreaterThan(0);
    expect(tEn(actionFeedItemTitleKey(draftWatch.id)).trim().length).toBeGreaterThan(0);
    expect(tVi(actionFeedBriefMessageKey('globalPayrollDraftOpen'), { count: '1' })).toContain('1');
    expect(tEn(actionFeedBriefMessageKey('globalPayrollMissingPayoutDetails'), { count: '2' })).toContain('2');
    expect(resolveActionFeedNavigation(draftWatch, { canOpenTeam: true })).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.payroll',
    });
    expect(resolveActionFeedNavigation(payoutWatch, { canOpenTeam: true })).toEqual({
      kind: 'web-only',
      guidanceKey: 'hr.ops.feed.guidance.employees',
    });

    // All 5 cache-purge triggers purge both global-payroll and budget-forecast without disturbing unrelated cache.
    const expectedTriggers = ['tab-leave', 'app-background', 'org-switch', 'session-revoked', 'not-linked'];
    expect([...GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS]).toEqual(expectedTriggers);
    expect([...BUDGET_CACHE_PURGE_TRIGGERS]).toEqual(expectedTriggers);
    expect([...HR_GLOBAL_PAYROLL_QUERY_PREFIX]).toEqual(['hr', 'global-payroll']);
    expect([...HR_BUDGET_FORECAST_QUERY_PREFIX]).toEqual(['hr', 'budget-forecast']);

    const scopeKey = hrGlobalPayrollScopeKey('https://demo.ludy.vn', 'acme-us');
    const statusKey = hrGlobalPayrollAiStatusQueryKey('https://demo.ludy.vn', 'acme-us', USER_OWNER);
    const briefKey = hrGlobalPayrollBriefQueryKey('https://demo.ludy.vn', 'acme-us', USER_OWNER, RUN_ID, 'en');
    const budgetKey = hrBudgetForecastQueryKey('https://demo.ludy.vn', 'acme-us', USER_OWNER, 3);
    expect(statusKey.slice(0, 4)).toEqual([...scopeKey]);
    expect(briefKey.slice(0, 4)).toEqual([...scopeKey]);

    for (const trigger of GLOBAL_PAYROLL_CACHE_PURGE_TRIGGERS) {
      const qc = new QueryClient();
      const unrelatedKey = ['inbox', 'summary'];
      qc.setQueryData(statusKey, { aiStopped: false, aiBudgetSpent: false });
      qc.setQueryData(briefKey, buildDeterministicGlobalPayrollBrief({ run: makeGlobalRun(), locale: 'en' }));
      qc.setQueryData(budgetKey, makeGlobalForecast());
      qc.setQueryData(unrelatedKey, { count: 3 });

      purgeGlobalPayrollQueriesForTrigger(qc, trigger);
      purgeBudgetQueriesForTrigger(qc, trigger);

      expect(qc.getQueryData(statusKey), `${trigger} purges status`).toBeUndefined();
      expect(qc.getQueryData(briefKey), `${trigger} purges brief`).toBeUndefined();
      expect(qc.getQueryData(budgetKey), `${trigger} purges budget`).toBeUndefined();
      expect(qc.getQueryData(unrelatedKey), `${trigger} keeps unrelated`).toEqual({ count: 3 });
    }

    // Workspace & screen lifecycle wiring verification.
    const workspaceSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'), 'utf8'),
    );
    expect(workspaceSrc).toContain('function clearChildHrQueries');
    expect(workspaceSrc).toContain('purgeGlobalPayrollQueries(qc)');
    expect(workspaceSrc).toContain('purgeBudgetForecastQueries(qc)');
    expect(workspaceSrc).toContain('HR_GLOBAL_PAYROLL_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrGlobalPayrollScopeKey(serverUrl, orgSlug)');

    const budgetCardSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrBudgetForecastCard.tsx'), 'utf8'),
    );
    expect(budgetCardSrc).toContain('gcTime: 0');
    expect(budgetCardSrc).toContain('AppState.addEventListener');
    expect(budgetCardSrc).toContain('session.subscribe');

    // minHeight: 48 touch targets via shared UI primitives (zero raw Pressable/Touchable).
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    const themeSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/theme.ts'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');
    expect(themeSrc).toContain('minHeight: 48');
    for (const rel of [
      'src/screens/hr/HrPayrollCloseSection.tsx',
      'src/screens/hr/HrBudgetForecastCard.tsx',
      'src/screens/hr/HrPayslipsView.tsx',
      'src/screens/hr/HrOpsPulseSection.tsx',
    ]) {
      const src = stripJsComments(readFileSync(join(MOBILE_ROOT, rel), 'utf8'));
      expect(src, `${rel} must use minHeight:48 UI primitives`).not.toMatch(
        /<Pressable\b|<TouchableOpacity\b|<TouchableHighlight\b/,
      );
    }
  });

  it('enforces zero new dependencies, zero @ludy/kernel-contract/@ludy/l10n-vn imports in apps/mobile/src/**, #1210 & i18n parity', () => {
    // 1. Pinned mobile dependencies (zero new packages).
    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEPENDENCIES].sort());
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEV_DEPENDENCIES].sort());

    // 2. Stage 40 mobile files: SPDX header, zero dashes, zero Ask Ly / Hoi Ly (#1210), zero Buffer.
    for (const rel of STAGE_40_MOBILE_FILES) {
      const raw = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(raw.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), `${rel} SPDX`).toBe(true);
      const code = stripJsComments(raw);
      expect(code, `${rel} no #1210 Ask Ly`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer|chatbot/i,
      );
      expect(code, `${rel} no em/en dashes`).not.toMatch(/[\u2014\u2013]/);
      expect(code, `${rel} no Buffer`).not.toMatch(/\bBuffer\./);
    }

    // 3. Full apps/mobile/src/** hygiene & forbidden import audit.
    const allSrcFiles = collectSourceFiles(MOBILE_SRC);
    expect(allSrcFiles.length).toBeGreaterThan(0);
    for (const full of allSrcFiles) {
      const rel = full.slice(MOBILE_ROOT.length + 1);
      const code = stripJsComments(readFileSync(full, 'utf8'));
      expect(code, `${rel} no @ludy/kernel-contract`).not.toContain('@ludy/kernel-contract');
      expect(code, `${rel} no @ludy/l10n-vn`).not.toContain('@ludy/l10n-vn');
      expect(code, `${rel} no forbidden storage`).not.toMatch(
        /\b(AsyncStorage|localStorage|sessionStorage|expo-sqlite|MMKV)\b/,
      );
      expect(code, `${rel} no forbidden webview/linking`).not.toMatch(/\b(WebView|Linking\.openURL|InAppBrowser)\b/);
      expect(code, `${rel} no console.*`).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\s*\(/);
      if (rel !== 'src/platform/secure-store.ts') {
        expect(code, `${rel} no expo-secure-store`).not.toContain('expo-secure-store');
      }
      if (rel !== 'src/platform/audio-file-port.ts') {
        expect(code, `${rel} no expo-file-system`).not.toContain('expo-file-system');
      }
    }

    // 4. Full vi/en i18n key & placeholder parity across Stage 40 HR mobile dictionaries.
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    let totalVi = 0;
    let withDiacritics = 0;
    for (const [name, dict] of [
      ['HR_PAYROLL_CLOSE_MESSAGES', HR_PAYROLL_CLOSE_MESSAGES],
      ['HR_BUDGET_FORECAST_MESSAGES', HR_BUDGET_FORECAST_MESSAGES],
      ['HR_PAYSLIPS_MESSAGES', HR_PAYSLIPS_MESSAGES],
      ['HR_OPS_PULSE_MESSAGES', HR_OPS_PULSE_MESSAGES],
    ] as const) {
      const viKeys = Object.keys(dict.vi).sort();
      const enKeys = Object.keys(dict.en).sort();
      expect(enKeys, `${name} key parity`).toEqual(viKeys);
      for (const k of viKeys) {
        const viVal = (dict.vi as Record<string, string>)[k] ?? '';
        const enVal = (dict.en as Record<string, string>)[k] ?? '';
        totalVi += 1;
        if (VI_DIACRITIC_RE.test(viVal)) withDiacritics += 1;
        expect(viVal.trim().length, `${name}.vi.${k}`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${name}.en.${k}`).toBeGreaterThan(0);
        expect(tVi(k as MessageKey).trim().length, `${name}.tVi.${k}`).toBeGreaterThan(0);
        expect(tEn(k as MessageKey).trim().length, `${name}.tEn.${k}`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${name}.${k} placeholders`).toEqual(extractPlaceholders(enVal));
        expect(viVal, `${name}.vi.${k} no dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${name}.en.${k} no dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${name}.vi.${k} #1210`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|chatbot/i);
        expect(enVal, `${name}.en.${k} #1210`).not.toMatch(/Hỏi Ly|Ask Ly|assistant|chatbot/i);
      }
    }
    expect(withDiacritics / totalVi).toBeGreaterThanOrEqual(0.9);
  });
});
