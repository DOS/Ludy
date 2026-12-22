// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D Slice 5 (S39D-5, #11139): Mobile cross-channel security & compliance suite covering:
//   - Zero new apps/mobile/package.json dependencies (pinned dependency audit)
//   - Zero @ludy/kernel-contract and @ludy/l10n-vn imports across all apps/mobile/src/**
//   - HrBudgetForecastCard owner/admin gating + biometric lock + memory wipe + AI-off parity
//   - HrHeadcountSlotsCard strict salary isolation in HrTeamConsoleView (zero VND/salary fields)
//   - 5-trigger clearChildHrQueries cache purge (['hr', 'budget-forecast'] and ['hr', 'headcount-slots'])
//     plus gcTime: 0 / AppState / session.subscribe / host-view wiring
//   - minHeight: 48 touch targets (zero raw Pressable/TouchableOpacity in Stage 39D views)
//   - Strict #1210 Vy-only compliance (zero "Hỏi Ly" / "Ask Ly" / coworker chat strings)
//   - Strict vi/en i18n parity, full Vietnamese diacritics, zero em/en dashes, and mobile hygiene rules
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import {
  loadHrBudgetForecast,
  loadHrHeadcountSlots,
  requestHrBudgetBrief,
} from '../src/screens/hr/budget-forecast-actions.ts';
import {
  BUDGET_CACHE_PURGE_TRIGGERS,
  HR_BUDGET_CHECK_CODES,
  HR_BUDGET_FORECAST_QUERY_PREFIX,
  HR_HEADCOUNT_SLOTS_QUERY_PREFIX,
  buildDeterministicBudgetBrief,
  canViewBudgetForecast,
  canViewHeadcountSlots,
  createBudgetForecastGate,
  getVisibleBranchSplits,
  getVisibleDepartmentSplits,
  hrBudgetForecastQueryKey,
  hrBudgetForecastScopeKey,
  hrHeadcountSlotsQueryKey,
  hrHeadcountSlotsScopeKey,
  purgeBudgetForecastQueries,
  purgeBudgetQueriesForTrigger,
  purgeHeadcountSlotsQueries,
  resolveDeterministicBudgetChecks,
  summarizeHeadcountSlots,
  toSalaryIsolatedHeadcountSlots,
  type HrBudgetForecastResult,
  type HrBudgetScopeVariance,
  type HrHeadcountSlotListResult,
  type HrHeadcountSlotView,
} from '../src/screens/hr/budget-forecast-model.ts';
import { HR_BUDGET_FORECAST_MESSAGES } from '../src/screens/hr/i18n-budget-forecast.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');

const LE_ID = '00000000-0000-4000-8000-000000039d01';
const DEPT_SALES_ID = '00000000-0000-4000-8000-000000039d11';
const BRANCH_Q1_ID = '00000000-0000-4000-8000-000000039d21';
const SLOT_1 = '00000000-0000-4000-8000-000000039d31';
const SLOT_2 = '00000000-0000-4000-8000-000000039d32';
const USER_OWNER = '00000000-0000-4000-8000-000000039d41';
const USER_MGR = '00000000-0000-4000-8000-000000039d42';

const STAGE_39D_MOBILE_FILES = [
  'src/screens/hr/HrBudgetForecastCard.tsx',
  'src/screens/hr/HrHeadcountSlotsCard.tsx',
  'src/screens/hr/HrOpsCommandView.tsx',
  'src/screens/hr/HrTeamConsoleView.tsx',
  'src/screens/hr/HrWorkspaceScreen.tsx',
  'src/screens/hr/budget-forecast-model.ts',
  'src/screens/hr/budget-forecast-actions.ts',
  'src/screens/hr/i18n-budget-forecast.ts',
  'src/screens/hr/i18n-ops-pulse.ts',
  'src/screens/hr/ops-pulse-model.ts',
] as const;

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

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(quy luong|dinh bien|ngan sach|thuong tet|tuyen dung|chi nhanh|phong ban|han muc)\b/i;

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

function makeForecastResult(
  overrides: Partial<HrBudgetForecastResult> = {},
): HrBudgetForecastResult {
  return {
    legalEntityId: LE_ID,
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
    checks: [],
    hasCommentaryRules: true,
    ...overrides,
  };
}

function makeSlot(overrides: Partial<HrHeadcountSlotView> = {}): HrHeadcountSlotView {
  return {
    id: SLOT_1,
    legalEntityId: LE_ID,
    fiscalYear: 2026,
    scopeType: 'department',
    departmentId: DEPT_SALES_ID,
    departmentName: 'Kinh doanh',
    workLocationId: null,
    workLocationName: null,
    roleTitle: 'Chuyên viên kinh doanh',
    approvedHeadcount: 4,
    activeHeadcount: 2,
    openJobOpeningCount: 1,
    remainingSlots: 1,
    plannedStartMonth: '2027-01',
    status: 'active',
    ...overrides,
  };
}

function makeSlotsResult(
  overrides: Partial<HrHeadcountSlotListResult> = {},
): HrHeadcountSlotListResult {
  const slots = overrides.slots ?? [
    makeSlot(),
    makeSlot({
      id: SLOT_2,
      scopeType: 'work_location',
      departmentId: null,
      departmentName: null,
      workLocationId: BRANCH_Q1_ID,
      workLocationName: 'Chi nhánh Quận 1',
      roleTitle: 'Cửa hàng trưởng',
      approvedHeadcount: 2,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: -1,
      plannedStartMonth: null,
    }),
  ];
  return {
    legalEntityId: LE_ID,
    fiscalYear: 2026,
    scopeRole: 'manager',
    slots,
    totalApprovedHeadcount: slots.reduce((sum, s) => sum + s.approvedHeadcount, 0),
    ...overrides,
  };
}

describe('HR Stage 39D S39D-5 Mobile cross-channel security & compliance verification (#11139)', () => {
  it('enforces zero new apps/mobile/package.json dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(
      [...PINNED_MOBILE_DEPENDENCIES].sort(),
    );
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual(
      [...PINNED_MOBILE_DEV_DEPENDENCIES].sort(),
    );
  });

  it('enforces HrBudgetForecastCard owner/admin gating, biometric lock + memory wipe, offline 0-RPC, and AI-off parity', async () => {
    expect(canViewBudgetForecast('owner')).toBe(true);
    expect(canViewBudgetForecast('admin')).toBe(true);
    expect(canViewBudgetForecast('member')).toBe(false);
    expect(canViewBudgetForecast('viewer')).toBe(false);

    const forecastGet = vi.fn(async () => makeForecastResult());
    const brief = vi.fn(async () => buildDeterministicBudgetBrief(makeForecastResult(), 'vi', 'off'));
    const client = {
      hr: {
        budget: {
          forecast: { get: forecastGet },
          brief,
          headcount: { slots: vi.fn(async () => makeSlotsResult()) },
        },
      },
    } as unknown as LudyClient;

    // Non-admin roles and offline calls make ZERO network RPCs
    for (const deniedRole of ['member', 'viewer'] as const) {
      expect(await loadHrBudgetForecast({ client }, deniedRole, { horizonMonths: 6 })).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(
        await requestHrBudgetBrief({ client }, deniedRole, { horizonMonths: 6, lang: 'vi' }),
      ).toEqual({
        ok: false,
        reason: 'forbidden',
      });
    }
    expect(
      (await loadHrBudgetForecast({ client, isOffline: true }, 'owner', { horizonMonths: 6 })).ok,
    ).toBe(false);
    expect(
      (await requestHrBudgetBrief({ client, isOffline: true }, 'owner', { horizonMonths: 6, lang: 'vi' }))
        .ok,
    ).toBe(false);
    expect(forecastGet).not.toHaveBeenCalled();
    expect(brief).not.toHaveBeenCalled();

    // Biometric lock gate unlocks cleanly and purges memory on background, tab-leave, org-switch, session-inactive
    let purgeCount = 0;
    const scopeKeyA = 'https://api.example.test:hoa-mai:owner:owner';
    const scopeKeyB = 'https://api.example.test:sen-hong:owner:owner';
    const gate = createBudgetForecastGate({
      authenticate: async () => true,
      level: async () => 'biometric',
      purgeQueries: () => {
        purgeCount += 1;
      },
      isScopeActive: () => true,
    });
    gate.syncContext({
      scopeKey: scopeKeyA,
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(await gate.unlock(scopeKeyA, 'Mở khóa quỹ lương')).toEqual({ ok: true });
    expect(gate.snapshot().status).toBe('unlocked');

    gate.lock('app-background');
    expect(gate.snapshot().status).toBe('locked');
    expect(purgeCount).toBeGreaterThanOrEqual(1);

    // Re-unlock then switch org scope -> immediate re-lock + purge
    expect(await gate.unlock(scopeKeyA, 'Mở khóa quỹ lương')).toEqual({ ok: true });
    const purgesBeforeOrgSwitch = purgeCount;
    gate.syncContext({
      scopeKey: scopeKeyB,
      isActiveTab: true,
      isAppActive: true,
      isBackgrounded: false,
      isSessionActive: true,
    });
    expect(gate.snapshot().status).toBe('locked');
    expect(purgeCount).toBeGreaterThan(purgesBeforeOrgSwitch);

    // Auto-hidden empty splits & AI-off deterministic 3 checks (llmCost: 0) + fallback brief
    const forecast = makeForecastResult();
    expect(getVisibleDepartmentSplits(forecast)).toEqual([]);
    expect(getVisibleBranchSplits(forecast)).toEqual([]);

    const checks = resolveDeterministicBudgetChecks(forecast);
    expect(checks.map((c) => c.code)).toEqual([...HR_BUDGET_CHECK_CODES]);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(checks.every((c) => c.severity === 'warn')).toBe(true);

    const detBrief = buildDeterministicBudgetBrief(forecast, 'vi', 'off');
    expect(detBrief.tainted).toBe(true);
    expect(detBrief.humanApprovalRequired).toBe(true);
    expect(detBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(detBrief.checks.every((c) => c.llmCost === 0)).toBe(true);

    // Static lifecycle & gcTime:0 verification on HrBudgetForecastCard & HrOpsCommandView
    const forecastCardSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrBudgetForecastCard.tsx'), 'utf8'),
    );
    expect(forecastCardSrc).toContain('gcTime: 0');
    expect(forecastCardSrc).toContain('createBudgetForecastGate');
    expect(forecastCardSrc).toContain('AppState.addEventListener');
    expect(forecastCardSrc).toContain('session.subscribe');
    expect(forecastCardSrc).toContain('purgeBudgetForecastQueries');

    const opsViewSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'), 'utf8'),
    );
    expect(opsViewSrc).toContain('HrBudgetForecastCard');
    expect(opsViewSrc).toContain('canViewBudgetForecast(role)');
    expect(opsViewSrc).toContain('purgeBudgetForecastQueries(qc)');
  });

  it('enforces HrHeadcountSlotsCard strict salary isolation in HrTeamConsoleView with zero VND/salary exposure', async () => {
    expect(canViewHeadcountSlots('owner')).toBe(true);
    expect(canViewHeadcountSlots('admin')).toBe(true);
    expect(canViewHeadcountSlots('member')).toBe(true);
    expect(canViewHeadcountSlots('viewer')).toBe(false);

    // Defensive projection strips any unexpected monetary keys
    const poisoned = {
      ...makeSlotsResult(),
      payrollCapVnd: '500000000',
      slots: [
        {
          ...makeSlot(),
          plannedMonthlyGrossVnd: '28000000',
          salaryVnd: '28000000',
          budgetCapVnd: '150000000',
        },
      ],
    } as unknown as HrHeadcountSlotListResult;

    const stripped = toSalaryIsolatedHeadcountSlots(poisoned);
    const strippedJson = JSON.stringify(stripped);
    expect(strippedJson).not.toMatch(/payrollCapVnd|plannedMonthlyGrossVnd|salaryVnd|budgetCapVnd|28000000|500000000/);

    const client = {
      hr: {
        budget: {
          headcount: { slots: vi.fn(async () => poisoned) },
        },
      },
    } as unknown as LudyClient;
    const outcome = await loadHrHeadcountSlots({ client }, { fiscalYear: 2026 });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(JSON.stringify(outcome.value)).not.toMatch(
        /payrollCapVnd|plannedMonthlyGrossVnd|salaryVnd|budgetCapVnd|28000000/,
      );
      const summary = summarizeHeadcountSlots(outcome.value.slots);
      expect(summary.totalApproved).toBe(4);
      expect(summary.totalRemaining).toBe(1);
    }

    // Static salary-isolation audit on HrHeadcountSlotsCard and HrTeamConsoleView
    const slotsCardSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrHeadcountSlotsCard.tsx'), 'utf8'),
    );
    expect(slotsCardSrc).not.toMatch(
      /formatMoney|formatBudgetVnd|loadHrBudgetForecast|requestHrBudgetBrief|payrollCap|plannedMonthlyGross|budgetCap|VND|₫/,
    );
    expect(slotsCardSrc).toContain('AppState.addEventListener');
    expect(slotsCardSrc).toContain('session.subscribe');
    expect(slotsCardSrc).toContain('purgeHeadcountSlotsQueries');

    const teamConsoleSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrTeamConsoleView.tsx'), 'utf8'),
    );
    expect(teamConsoleSrc).toContain('HrHeadcountSlotsCard');
    expect(teamConsoleSrc).toContain('purgeHeadcountSlotsQueries');
    expect(teamConsoleSrc).not.toMatch(
      /HrBudgetForecastCard|loadHrBudgetForecast|requestHrBudgetBrief|payrollCapVnd|plannedMonthlyGrossVnd|baseWage|grossVnd|employerCostVnd/,
    );
  });

  it('enforces 5-trigger clearChildHrQueries cache purge for [hr, budget-forecast] and [hr, headcount-slots], Ops Pulse mapping, and minHeight: 48 touch targets', () => {
    expect([...HR_BUDGET_FORECAST_QUERY_PREFIX]).toEqual(['hr', 'budget-forecast']);
    expect([...HR_HEADCOUNT_SLOTS_QUERY_PREFIX]).toEqual(['hr', 'headcount-slots']);
    expect([...BUDGET_CACHE_PURGE_TRIGGERS]).toEqual([
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
      'not-linked',
    ]);

    const qc = new QueryClient();
    const forecastKey = hrBudgetForecastQueryKey('https://api.example.test', 'hoa-mai', USER_OWNER, 6);
    const slotsKey = hrHeadcountSlotsQueryKey('https://api.example.test', 'hoa-mai', USER_MGR, 2026);
    expect(hrBudgetForecastScopeKey('https://api.example.test', 'hoa-mai')).toEqual([
      'hr',
      'budget-forecast',
      'https://api.example.test',
      'hoa-mai',
    ]);
    expect(hrHeadcountSlotsScopeKey('https://api.example.test', 'hoa-mai')).toEqual([
      'hr',
      'headcount-slots',
      'https://api.example.test',
      'hoa-mai',
    ]);

    for (const trigger of BUDGET_CACHE_PURGE_TRIGGERS) {
      qc.setQueryData(forecastKey, makeForecastResult());
      qc.setQueryData(slotsKey, makeSlotsResult());

      purgeBudgetQueriesForTrigger(qc, trigger);

      expect(
        qc.getQueriesData({ queryKey: [...HR_BUDGET_FORECAST_QUERY_PREFIX] }),
        `${trigger} purges budget-forecast`,
      ).toHaveLength(0);
      expect(
        qc.getQueriesData({ queryKey: [...HR_HEADCOUNT_SLOTS_QUERY_PREFIX] }),
        `${trigger} purges headcount-slots`,
      ).toHaveLength(0);
    }

    qc.setQueryData(forecastKey, makeForecastResult());
    purgeBudgetForecastQueries(qc);
    expect(qc.getQueriesData({ queryKey: [...HR_BUDGET_FORECAST_QUERY_PREFIX] })).toHaveLength(0);

    qc.setQueryData(slotsKey, makeSlotsResult());
    purgeHeadcountSlotsQueries(qc);
    expect(qc.getQueriesData({ queryKey: [...HR_HEADCOUNT_SLOTS_QUERY_PREFIX] })).toHaveLength(0);

    // Static clearChildHrQueries verification in HrWorkspaceScreen
    const workspaceSrc = stripJsComments(
      readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'), 'utf8'),
    );
    expect(workspaceSrc).toContain('function clearChildHrQueries');
    expect(workspaceSrc).toContain('purgeBudgetForecastQueries(qc)');
    expect(workspaceSrc).toContain('purgeHeadcountSlotsQueries(qc)');
    expect(workspaceSrc).toContain('HR_BUDGET_FORECAST_QUERY_PREFIX');
    expect(workspaceSrc).toContain('HR_HEADCOUNT_SLOTS_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrBudgetForecastScopeKey(serverUrl, orgSlug)');
    expect(workspaceSrc).toContain('hrHeadcountSlotsScopeKey(serverUrl, orgSlug)');

    // Ops Pulse watch mapping & navigation parity
    expect(actionFeedItemTitleKey('payroll-budget-overrun')).toBe(
      'hr.ops.feed.items.payroll-budget-overrun',
    );
    expect(actionFeedItemTitleKey('hiring-budget-alert')).toBe(
      'hr.ops.feed.items.hiring-budget-alert',
    );
    expect(actionFeedBriefMessageKey('payrollBudgetOverrun')).toBe(
      'hr.ops.feed.brief.payrollBudgetOverrun',
    );
    expect(actionFeedBriefMessageKey('hiringBudgetAlert')).toBe(
      'hr.ops.feed.brief.hiringBudgetAlert',
    );
    expect(
      resolveActionFeedNavigation(
        { id: 'payroll-budget-overrun', category: 'payroll_budget_overrun', href: '/hr/payroll' },
        { canOpenTeam: true },
      ),
    ).toEqual({ kind: 'web-only', guidanceKey: 'hr.ops.feed.guidance.payroll' });
    expect(
      resolveActionFeedNavigation(
        { id: 'hiring-budget-alert', category: 'hiring_budget_alert', href: '/hr/my' },
        { canOpenTeam: true },
      ),
    ).toEqual({ kind: 'in-app', targetTab: 'team', buttonLabelKey: 'hr.ops.feed.actions.openTeam' });

    // minHeight: 48 touch targets via shared UI primitives (zero raw Pressable/Touchable)
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    const themeSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/theme.ts'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');
    expect(themeSrc).toContain('minHeight: 48');
    for (const rel of [
      'src/screens/hr/HrBudgetForecastCard.tsx',
      'src/screens/hr/HrHeadcountSlotsCard.tsx',
    ]) {
      const src = stripJsComments(readFileSync(join(MOBILE_ROOT, rel), 'utf8'));
      expect(src, `${rel} must use minHeight:48 UI primitives, not raw Pressable`).not.toMatch(
        /<Pressable|<TouchableOpacity|<TouchableHighlight/,
      );
    }
  });

  it('enforces #1210 Vy-only compliance, strict vi/en i18n parity, and full apps/mobile/src hygiene rules', () => {
    for (const rel of STAGE_39D_MOBILE_FILES) {
      const code = stripJsComments(readFileSync(join(MOBILE_ROOT, rel), 'utf8'));
      expect(code, `${rel} no Hoi Ly / Ask Ly / coworker chat (#1210)`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer|chatbot/i,
      );
      expect(code, `${rel} no em/en dashes`).not.toMatch(/[\u2014\u2013]/);
      expect(code, `${rel} no Buffer usage in Hermes mobile`).not.toMatch(/\bBuffer\./);
    }

    const viKeys = Object.keys(HR_BUDGET_FORECAST_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_BUDGET_FORECAST_MESSAGES.en).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(80);

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    const opsPulseKeys = [
      'hr.ops.feed.items.payroll-budget-overrun',
      'hr.ops.feed.items.hiring-budget-alert',
      'hr.ops.feed.brief.payrollBudgetOverrun',
      'hr.ops.feed.brief.hiringBudgetAlert',
    ] as const;

    const pairs: Array<{ key: MessageKey; vi: string; en: string }> = [
      ...viKeys.map((k) => {
        const msgKey = k as keyof typeof HR_BUDGET_FORECAST_MESSAGES.vi;
        return {
          key: msgKey,
          vi: HR_BUDGET_FORECAST_MESSAGES.vi[msgKey],
          en: HR_BUDGET_FORECAST_MESSAGES.en[msgKey],
        };
      }),
      ...opsPulseKeys.map((k) => ({
        key: k,
        vi: HR_OPS_PULSE_MESSAGES.vi[k],
        en: HR_OPS_PULSE_MESSAGES.en[k],
      })),
    ];

    let withDiacritics = 0;
    for (const pair of pairs) {
      expect(pair.vi.trim().length, `${pair.key} vi non-empty`).toBeGreaterThan(0);
      expect(pair.en.trim().length, `${pair.key} en non-empty`).toBeGreaterThan(0);
      expect(tVi(pair.key).trim().length, `${pair.key} translator vi`).toBeGreaterThan(0);
      expect(tEn(pair.key).trim().length, `${pair.key} translator en`).toBeGreaterThan(0);
      expect(extractPlaceholders(pair.vi), `${pair.key} placeholder parity`).toEqual(
        extractPlaceholders(pair.en),
      );
      expect(pair.vi, `${pair.key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(pair.en, `${pair.key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(pair.vi, `${pair.key} vi full diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
      expect(pair.vi, `${pair.key} vi #1210`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|chatbot/i);
      expect(pair.en, `${pair.key} en #1210`).not.toMatch(/Hỏi Ly|Ask Ly|assistant|chatbot/i);
      if (VI_DIACRITIC_RE.test(pair.vi)) withDiacritics += 1;
    }
    expect(withDiacritics / pairs.length).toBeGreaterThanOrEqual(0.95);

    // Full hygiene & forbidden import compliance across ALL apps/mobile/src/**
    const allSrcFiles = collectSourceFiles(MOBILE_SRC);
    expect(allSrcFiles.length).toBeGreaterThan(0);
    for (const full of allSrcFiles) {
      const rel = full.slice(MOBILE_ROOT.length + 1);
      const code = stripJsComments(readFileSync(full, 'utf8'));
      expect(code, `${rel} must not import @ludy/kernel-contract`).not.toContain(
        '@ludy/kernel-contract',
      );
      expect(code, `${rel} must not import @ludy/l10n-vn`).not.toContain('@ludy/l10n-vn');
      expect(code, `${rel} must not use forbidden storage`).not.toMatch(
        /\b(AsyncStorage|localStorage|sessionStorage|expo-sqlite|MMKV)\b/,
      );
      expect(code, `${rel} must not use forbidden browser/webview APIs`).not.toMatch(
        /\b(WebView|Linking\.openURL|InAppBrowser)\b/,
      );
      expect(code, `${rel} must not call console.*`).not.toMatch(
        /\bconsole\.(log|info|debug|warn|error|trace)\s*\(/,
      );
      if (rel !== 'src/platform/secure-store.ts') {
        expect(code, `${rel} must not import expo-secure-store`).not.toContain('expo-secure-store');
      }
      if (rel !== 'src/platform/audio-file-port.ts') {
        expect(code, `${rel} must not import expo-file-system`).not.toContain('expo-file-system');
      }
    }
  });
});
