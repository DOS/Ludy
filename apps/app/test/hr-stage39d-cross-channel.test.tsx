// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D Slice 5 (S39D-5, #11139): Web cross-channel verification suite covering:
//   - /hr/payroll budget planner zero-setup OPC/SME defaults & 1-click baseline seeding
//   - Auto-hidden unconfigured department/branch splits & Finance-off manual target fallback
//   - Instant "+1 Hire" simulator drawer (including zero-burn 1-person OPC runway display)
//   - AI-off parity (3 deterministic Ly checks llmCost: 0 + tainted/humanApprovalRequired brief)
//   - /hr/recruiting & /hr/my strictly headcount-only quota strip (ZERO VND/salary for non-admins)
//   - Interactive VyTasksRail watch deep-linking (payroll-budget-overrun, hiring-budget-alert),
//     cross-org slug reset, viewer 403 fail-closed, and AI/Vy-off deterministic watch rendering
//   - Exact vi/en i18n key & placeholder parity, full Vietnamese diacritics, zero em/en dashes,
//     and strict #1210 Vy-only compliance (zero "Hỏi Ly" / "Ask Ly" / coworker chat strings)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrBudgetAdvisoryCheckResult,
  HrBudgetBriefResult,
  HrBudgetForecastResult,
  HrBudgetSimulateHireResult,
  HrHeadcountSlotListResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const LE_A = '00000000-0000-7000-8000-000000039d01';
const LE_B = '00000000-0000-7000-8000-000000039d02';
const DEPT_SALES = '00000000-0000-7000-8000-000000039d11';
const DEPT_ENG = '00000000-0000-7000-8000-000000039d12';
const BRANCH_Q1 = '00000000-0000-7000-8000-000000039d21';
const SLOT_1 = '00000000-0000-7000-8000-000000039d31';
const SLOT_2 = '00000000-0000-7000-8000-000000039d32';
const RUN_1 = '00000000-0000-7000-8000-000000039d41';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'hoa-mai',
  modules: ['kernel', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  queriedKeys: [] as string[],
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  tasksList: [] as Array<{ id: string; title: string; status: string; createdAt?: string }>,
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

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: state.slug }),
    useSearch: () => state.search,
    useNavigate: () => (opts: { to?: string; href?: string; params?: Record<string, string>; search?: unknown }) => {
      state.navigated.push(opts);
    },
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return h('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? state.desktop : actual.useMediaQuery(query)),
  };
});

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true }, canUseVy: state.canUseVy }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, mailEnabled: true }),
}));

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http-fetch.ts')>();
  return {
    ...actual,
    getCurrentOrg: () => state.slug,
  };
});

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      coworkers: [
        {
          id: 'ent-gm',
          coworkerKey: 'gm' as const,
          status: 'active' as const,
          externalAgentId: 'ext-gm',
          externalGrantId: 'grant-gm',
          updatedAt: '2026-12-20T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options?.input === undefined ? path : [...path, options.input];
            return {
              queryKey,
              queryFn: () => {
                const key = path.join('.');
                state.queriedKeys.push(key);
                if (key === 'me.get') {
                  return Promise.resolve({
                    orgs: [
                      { slug: 'hoa-mai', orgId: 'org-hoa-mai' },
                      { slug: 'sen-hong', orgId: 'org-sen-hong' },
                    ],
                  });
                }
                if (key === 'ai.meter') {
                  return Promise.resolve({
                    aiOn: true,
                    percent: 10,
                    state: 'ok',
                    scope: 'org',
                    resetAt: '2026-12-31T00:00:00Z',
                    used: 10,
                    limit: 100,
                    remaining: 90,
                  });
                }
                if (key === 'hr.today.actionFeed') {
                  if (state.hrActionFeed === null) {
                    return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }));
                  }
                  return Promise.resolve({
                    asOfDate: '2026-12-20',
                    windowDays: 30,
                    legalEntityId: LE_A,
                    llmCost: 0,
                    bucketCounts: {
                      total: state.hrActionFeed.items.length,
                      overdue: 0,
                      within_7d: 0,
                      days_8_15: 0,
                      days_16_30: 0,
                      attention: state.hrActionFeed.items.length,
                    },
                    items: state.hrActionFeed.items,
                    weeklyBrief: [],
                  });
                }
                if (key === 'tasks.list') {
                  return Promise.resolve(state.tasksList);
                }
                if (key === 'today.list') {
                  return Promise.resolve({ items: [] });
                }
                if (key === 'chart.get') {
                  return Promise.resolve({ positions: [] });
                }
                if (key === 'chart.templates') {
                  return Promise.resolve({ templates: [] });
                }
                return Promise.reject(new Error(`unmocked query ${key}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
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
    queryClient: state.qc,
    apiFetch: vi.fn(),
    clientForOrg: () => ({}),
    getCurrentOrg: () => state.slug,
    takeOrgLeftNotice: () => null,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap a scoped DOM once so react-dom/client evaluates safely under Node.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const {
  HrPayrollBudgetPlannerPanel,
  HrPayrollRunBudgetAdvisoryBanner,
  visibleBudgetSplitViews,
} = await import('../src/components/hr-payroll-budget-planner-panel.tsx');
const { HrHireSimulatorDrawer } = await import('../src/components/hr-hire-simulator-drawer.tsx');
const {
  HrHeadcountQuotaStrip,
  HrOpeningBudgetAdvisoryBanner,
  summarizeHeadcountSlots,
} = await import('../src/components/hr-headcount-quota-strip.tsx');
const { resolvePayrollTabParam } = await import('../src/routes/hr-payroll.tsx');
const { resolveHrMyTabParam } = await import('../src/routes/hr-my.tsx');
const { hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import(
  '../src/lib/vy-hr-watches.ts'
);
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');

const APP_ROOT = join(import.meta.dirname, '..');

const STAGE_39D_HR_WEB_FILES = [
  'src/components/hr-payroll-budget-planner-panel.tsx',
  'src/components/hr-hire-simulator-drawer.tsx',
  'src/components/hr-headcount-quota-strip.tsx',
  'src/lib/vy-hr-watches.ts',
  'src/routes/hr-payroll.tsx',
  'src/routes/hr-recruiting.tsx',
  'src/routes/hr-my.tsx',
] as const;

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

function collectLeafStrings(
  obj: unknown,
  prefix = '',
  out = new Map<string, string>(),
): Map<string, string> {
  if (typeof obj === 'string') {
    out.set(prefix, obj);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      collectLeafStrings(v, next, out);
    }
  }
  return out;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)(?=\s*[,}])/g)].map((m) => m[1]!))].sort();
}

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function makeForecast(over: Partial<HrBudgetForecastResult> = {}): HrBudgetForecastResult {
  return {
    legalEntityId: LE_A,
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
      actualSource: 'locked_run',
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
        actualRunStatus: 'locked',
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
    committedPipeline: [],
    checks: [
      {
        code: 'budget_overrun',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        summaryVi: 'Quỹ lương đã tiệm cận ngưỡng 90% hạn mức tháng.',
        summaryEn: 'Payroll reached the 90% monthly budget warning threshold.',
      },
      {
        code: 'payroll_revenue_ratio_spike',
        severity: 'info',
        count: 0,
        llmCost: 0,
        summaryVi: 'Tỷ lệ quỹ lương trên doanh thu nằm trong mục tiêu.',
        summaryEn: 'Payroll % of Revenue is within target.',
      },
      {
        code: 'cash_cliff_60d',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        summaryVi: 'Phát hiện 1 tháng đỉnh chi tiền mặt trong 60 ngày tới (2027-01).',
        summaryEn: 'Detected 1 upcoming 60-day cash cliff month (2027-01).',
      },
    ],
    hasCommentaryRules: true,
    ...over,
  };
}

function makeSimulation(
  over: Partial<HrBudgetSimulateHireResult> = {},
): HrBudgetSimulateHireResult {
  return {
    legalEntityId: LE_A,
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

function makeHeadcountSlots(
  over: Partial<HrHeadcountSlotListResult> = {},
): HrHeadcountSlotListResult {
  return {
    legalEntityId: LE_A,
    fiscalYear: 2026,
    scopeRole: 'manager',
    totalApprovedHeadcount: 5,
    slots: [
      {
        id: SLOT_1,
        legalEntityId: LE_A,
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
        legalEntityId: LE_A,
        fiscalYear: 2026,
        scopeType: 'work_location',
        departmentId: null,
        departmentName: null,
        workLocationId: BRANCH_Q1,
        workLocationName: 'Chi nhánh Quận 1',
        roleTitle: 'Cửa hàng trưởng',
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

function makeAdvisory(
  over: Partial<HrBudgetAdvisoryCheckResult> = {},
): HrBudgetAdvisoryCheckResult {
  return {
    legalEntityId: LE_A,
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

describe('HR Stage 39D S39D-5 Web cross-channel verification (#11139)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.slug = 'hoa-mai';
    state.modules = ['kernel', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.queriedKeys = [];
    state.hrActionFeed = { items: [] };
    state.tasksList = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('verifies /hr/payroll zero-setup OPC defaults, auto-hidden empty splits, Finance-off fallback, "+1 Hire" zero-burn OPC simulator, and AI-off parity', () => {
    // 1. Non-admin sees zero markup (strict owner/admin gating)
    expect(
      renderHtml(<HrPayrollBudgetPlannerPanel isOwnerOrAdmin={false} forecastOverride={makeForecast()} />),
    ).toBe('');
    expect(
      renderHtml(
        <HrPayrollRunBudgetAdvisoryBanner
          isOwnerOrAdmin={false}
          runId={RUN_1}
          month="2026-12"
          dataOverride={makeAdvisory()}
        />,
      ),
    ).toBe('');

    // 2. Zero-setup OPC with no budget cap, Finance off (manual_target), 0 departments & 0 branches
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
      legalEntityId: LE_A,
      startMonth: '2026-12',
      horizonMonths: 6,
      revenueSource: 'manual_target',
      checks: opcForecast.checks,
      summary: 'Kế hoạch quỹ lương xác định: cần chuẩn bị dòng tiền thưởng Tết tháng 2027-01.',
      highlights: ['Tháng 2027-01 có đỉnh chi tiền mặt từ thưởng tháng 13.'],
      nextActions: ['Khởi tạo hạn mức quỹ lương năm 2026 và mô phỏng nhân sự mới.'],
      ai: { ok: false, reason: 'off' },
      tainted: true,
      humanApprovalRequired: true,
    };

    const opcHtml = renderHtml(
      <HrPayrollBudgetPlannerPanel
        isOwnerOrAdmin={true}
        forecastOverride={opcForecast}
        briefOverride={aiOffBrief}
        aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
      />,
      'vi',
    );
    expect(visibleBudgetSplitViews(opcForecast)).toEqual(['org']);
    expect(opcHtml).toContain('data-testid="hr-budget-onboarding-card"');
    expect(opcHtml).toContain('data-testid="hr-budget-seed-last-run"');
    expect(opcHtml).toContain('data-testid="hr-budget-revenue-source-badge"');
    expect(opcHtml).not.toContain('data-testid="hr-budget-split-tab-department"');
    expect(opcHtml).not.toContain('data-testid="hr-budget-split-tab-branch"');
    // AI-off deterministic 3 checks + tainted/fallback notice
    expect(opcHtml).toContain('data-testid="hr-budget-check-budget_overrun"');
    expect(opcHtml).toContain('data-testid="hr-budget-check-payroll_revenue_ratio_spike"');
    expect(opcHtml).toContain('data-testid="hr-budget-check-cash_cliff_60d"');
    expect(opcHtml).toContain('data-testid="hr-budget-ly-tainted-badge"');
    expect(opcHtml).toContain('data-testid="hr-budget-ly-fallback-note"');
    expect(opcHtml).toContain('data-testid="hr-budget-ai-status-notice"');
    expect(opcHtml).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|chatbot/i);

    // 3. Configured department/branch splits appear cleanly when present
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
          scopeId: BRANCH_Q1,
          scopeName: 'Chi nhánh Quận 1',
        },
      ],
    });
    expect(visibleBudgetSplitViews(multiScopeForecast)).toEqual(['org', 'department', 'branch']);

    // 4. "+1 Hire" simulator for zero-burn 1-person OPC (runwayBefore: null, runwayAfter: '8.10', runwayDelta: null)
    const zeroBurnOpcSim = makeSimulation({
      cashReserveSource: 'manual_override',
      cashReserveVnd: '200000000',
      currentMonthlyPayrollCostVnd: '0',
      simulation: {
        ...makeSimulation().simulation,
        projectedMonthlyPayrollCostVnd: '24700000',
        monthlyBudgetCapVnd: null,
        budgetVarianceBeforeVnd: null,
        budgetVarianceAfterVnd: null,
        exceedsBudget: false,
        runwayMonthsBefore: null,
        runwayMonthsAfter: '8.10',
        runwayDeltaMonths: null,
      },
    });
    for (const locale of ['vi', 'en'] as const) {
      const simHtml = renderHtml(
        <HrHireSimulatorDrawer
          open={true}
          onOpenChange={() => undefined}
          legalEntityId={LE_A}
          month="2026-12"
          departments={[]}
          workLocations={[]}
          resultOverride={zeroBurnOpcSim}
        />,
        locale,
      );
      expect(simHtml).toContain('data-testid="hr-hire-simulator-drawer"');
      expect(simHtml).toContain('data-testid="hr-hire-sim-runway"');
      expect(simHtml).toContain('data-testid="hr-hire-sim-runway-after"');
      expect(simHtml).toContain('8.10');
      expect(simHtml).toContain('23.50%');
      expect(simHtml).not.toContain('data-testid="hr-hire-sim-dept"');
      expect(simHtml).not.toContain('data-testid="hr-hire-sim-branch"');
      expect(simHtml).not.toContain('data-testid="hr-hire-sim-overrun-banner"');
    }

    // 5. Cross-org stale mutation guards exist in planner and simulator
    const plannerSrc = stripJsComments(
      readFileSync(join(APP_ROOT, 'src/components/hr-payroll-budget-planner-panel.tsx'), 'utf8'),
    );
    const simSrc = stripJsComments(
      readFileSync(join(APP_ROOT, 'src/components/hr-hire-simulator-drawer.tsx'), 'utf8'),
    );
    expect(plannerSrc).toContain('getCurrentOrg()');
    expect(simSrc).toContain('getCurrentOrg()');
  });

  it('verifies /hr/recruiting & /hr/my strictly headcount-only quota strip (ZERO VND/salary for non-admins) and non-blocking advisory banners', () => {
    const slots = makeHeadcountSlots();
    expect(summarizeHeadcountSlots(slots.slots)).toEqual({
      approvedHeadcount: 3,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: 0,
      hasFullOrExceeded: true,
    });

    for (const locale of ['vi', 'en'] as const) {
      const stripHtml = renderHtml(
        <HrHeadcountQuotaStrip
          id="hr-my-headcount-quota"
          enabled={true}
          dataOverride={slots}
          entitiesOverride={[
            { id: LE_A, name: 'Công ty Hoa Mai' },
            { id: LE_B, name: 'Chi nhánh Miền Nam' },
          ]}
        />,
        locale,
      );
      expect(stripHtml).toContain('data-testid="hr-headcount-quota-strip"');
      expect(stripHtml).toContain('data-testid="hr-headcount-quota-entity-select"');
      expect(stripHtml).toContain('Chuyên viên kinh doanh');
      expect(stripHtml).toContain('Cửa hàng trưởng');
      expect(stripHtml).not.toMatch(/VND|₫|gross|salary|payrollCap|lương/i);

      // Non-admin opening advisory banner is strictly headcount-only (ZERO VND/salary)
      const mgrOpeningAdv = renderHtml(
        <HrOpeningBudgetAdvisoryBanner
          isOwnerOrAdmin={false}
          departmentId={DEPT_SALES}
          slotsOverride={slots}
        />,
        locale,
      );
      expect(mgrOpeningAdv).toContain('data-testid="hr-opening-budget-advisory-manager"');
      expect(mgrOpeningAdv).not.toContain('data-testid="hr-opening-budget-advisory-admin"');
      expect(mgrOpeningAdv).not.toMatch(/VND|₫|gross|salary|payrollCap|lương/i);

      // Unconfigured department hides cleanly for non-admin
      expect(
        renderHtml(
          <HrOpeningBudgetAdvisoryBanner
            isOwnerOrAdmin={false}
            departmentId={DEPT_ENG}
            slotsOverride={slots}
          />,
          locale,
        ),
      ).toBe('');
    }

    // 403 fails closed silently
    expect(
      renderHtml(
        <HrHeadcountQuotaStrip
          enabled={true}
          errorOverride={{ status: 403, code: 'HR_BUDGET_SLOTS_FORBIDDEN' }}
        />,
      ),
    ).toBe('');

    // Static mount checks on /hr/recruiting, /hr/my, /hr/payroll
    const payrollRouteSrc = stripJsComments(
      readFileSync(join(APP_ROOT, 'src/routes/hr-payroll.tsx'), 'utf8'),
    );
    const recruitingRouteSrc = stripJsComments(
      readFileSync(join(APP_ROOT, 'src/routes/hr-recruiting.tsx'), 'utf8'),
    );
    const hrMyRouteSrc = stripJsComments(
      readFileSync(join(APP_ROOT, 'src/routes/hr-my.tsx'), 'utf8'),
    );
    expect(payrollRouteSrc).toContain('HrPayrollBudgetPlannerPanel');
    expect(payrollRouteSrc).toContain('HrPayrollRunBudgetAdvisoryBanner');
    expect(recruitingRouteSrc).toContain('HrHeadcountQuotaStrip');
    expect(recruitingRouteSrc).toContain('HrOpeningBudgetAdvisoryBanner');
    expect(hrMyRouteSrc).toContain('HrHeadcountQuotaStrip');
  });

  it('routes payroll-budget-overrun and hiring-budget-alert watches in VyTasksRail with deep-linking, cross-org reset, viewer 403 fail-closed, and AI-off parity', async () => {
    const ownerOverrunWatch: HrActionFeedItem = {
      id: 'payroll-budget-overrun',
      category: 'payroll_budget_overrun',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      severity: 'critical',
      href: '/hr/payroll',
      tabHint: 'budget',
    };
    // Server emits /hr/payroll + tabHint:'budget' for owners/admins on hiring-budget-alert (modules/hr/src/today.ts)
    const ownerHiringWatch: HrActionFeedItem = {
      id: 'hiring-budget-alert',
      category: 'hiring_budget_alert',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/payroll',
      tabHint: 'budget',
    };
    const mgrHiringWatch: HrActionFeedItem = {
      id: 'hiring-budget-alert',
      category: 'hiring_budget_alert',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'critical',
      href: '/hr/my',
      tabHint: 'headcount_slots',
    };

    expect(hrWatchStatus(ownerOverrunWatch)).toBe('needsInput');
    expect(hrWatchStatus(ownerHiringWatch)).toBe('tracking');
    expect(hrWatchStatus(mgrHiringWatch)).toBe('needsInput');
    expect(hrWatchHref(ownerOverrunWatch)).toBe('/hr/payroll?tab=budget');
    expect(hrWatchHref(ownerHiringWatch)).toBe('/hr/payroll?tab=budget');
    expect(hrWatchHref({ href: '/hr/recruiting', tabHint: 'headcount_slots' })).toBe(
      '/hr/recruiting?tab=headcount_slots',
    );
    expect(hrWatchHref(mgrHiringWatch)).toBe('/hr/my?tab=headcount_slots');
    expect(resolvePayrollTabParam('?tab=budget')).toBe('budget');
    expect(resolveHrMyTabParam('?tab=headcount_slots')).toBe('overview');
    expect(safeHrHref('//evil.example/hr/payroll?tab=budget')).toBeNull();
    expect(safeHrHref('/hr/../payroll')).toBeNull();
    expect(safeHrHref('javascript:alert(1)')).toBeNull();

    const mapped = hrWatchesToTasks([ownerOverrunWatch, ownerHiringWatch, mgrHiringWatch], {
      ownerName: 'Ly',
      title: (id) => id,
      count: (n) => `${n}`,
      due: (d) => d,
      noDue: 'Không hạn',
      sourceType: 'HR',
      openStep: 'Mở Nhân sự',
    });
    expect(mapped.map((item) => ({ id: item.id, href: item.href, status: item.status }))).toEqual([
      { id: 'hr-watch:payroll-budget-overrun', href: '/hr/payroll?tab=budget', status: 'needsInput' },
      { id: 'hr-watch:hiring-budget-alert', href: '/hr/payroll?tab=budget', status: 'tracking' },
      { id: 'hr-watch:hiring-budget-alert', href: '/hr/my?tab=headcount_slots', status: 'needsInput' },
    ]);

    // 1. Interactive VyWorkspacePage 1-click navigation for org 'hoa-mai'
    state.slug = 'hoa-mai';
    state.hrActionFeed = { items: [ownerOverrunWatch, ownerHiringWatch] };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 30; i += 1) {
      if (container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 2) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    const buttons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(buttons).toHaveLength(2);
    await act(async () => {
      buttons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      buttons[1]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([
      { href: '/hoa-mai/hr/payroll?tab=budget' },
      { href: '/hoa-mai/hr/payroll?tab=budget' },
    ]);

    // 2. Cross-org switch to 'sen-hong' on the SAME mounted root and QueryClient updates deep-link prefix immediately
    //    (never leaking /hoa-mai/) and replaces watches when org B's feed loads.
    state.navigated = [];
    state.slug = 'sen-hong';
    state.hrActionFeed = { items: [mgrHiringWatch] };

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    // Even before actionFeed refetches, clicking an existing watch on the same mounted tree uses the new /sen-hong/ slug
    const sameMountButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(sameMountButtons.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      sameMountButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated[0]?.href?.startsWith('/sen-hong/')).toBe(true);

    // Refetching org B's feed on the same QueryClient replaces org A's 2 watches with org B's 1 manager watch
    state.navigated = [];
    await act(async () => {
      await state.qc.invalidateQueries({ queryKey: ['hr', 'today', 'actionFeed'] });
    });
    for (let i = 0; i < 30; i += 1) {
      if (container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 1) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    const orgBButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(orgBButtons).toHaveLength(1);
    await act(async () => {
      orgBButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([{ href: '/sen-hong/hr/my?tab=headcount_slots' }]);

    // 3. Viewer 403 fails closed with 0 budget watches rendered
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.hrActionFeed = null;

    const body403 = domHarness.installScopedDom();
    const container403 = new FakeDomNode(1, 'div');
    body403.appendChild(container403);
    const root403 = createRoot(container403 as unknown as Element);
    domHarness.setMountedRoot(root403);

    await act(async () => {
      root403.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 30; i += 1) {
      const feedState = state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }]);
      if (feedState?.status === 'error') break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }])?.status).toBe(
      'error',
    );
    expect(container403.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);

    // 4. AI/Vy off (canUseVy = false) still renders deterministic HR budget watches
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.slug = 'hoa-mai';
    state.canUseVy = false;
    state.hrActionFeed = { items: [ownerOverrunWatch] };

    const bodyVyOff = domHarness.installScopedDom();
    const containerVyOff = new FakeDomNode(1, 'div');
    bodyVyOff.appendChild(containerVyOff);
    const rootVyOff = createRoot(containerVyOff as unknown as Element);
    domHarness.setMountedRoot(rootVyOff);

    await act(async () => {
      rootVyOff.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 30; i += 1) {
      if (containerVyOff.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 1) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    const vyOffBtns = containerVyOff.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(vyOffBtns).toHaveLength(1);
    await act(async () => {
      vyOffBtns[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([{ href: '/hoa-mai/hr/payroll?tab=budget' }]);
  });

  it('enforces exact vi/en i18n parity, full Vietnamese diacritics, zero em/en dashes, and #1210 Vy-only compliance across Stage 39D Web files', () => {
    for (const rel of STAGE_39D_HR_WEB_FILES) {
      const code = stripJsComments(readFileSync(join(APP_ROOT, rel), 'utf8'));
      expect(code, `${rel} must not contain Hoi Ly / Ask Ly / coworker chat (#1210)`).not.toMatch(
        /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|coworker-chat-drawer|ly-chat-drawer|chatbot/i,
      );
      expect(code, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }
    // vy-workspace.tsx IS Vy's own chat surface (legitimately imports coworker-chat-drawer), so check Ly #1210 & dashes separately
    const vyWorkspaceCode = stripJsComments(
      readFileSync(join(APP_ROOT, 'src/routes/vy-workspace.tsx'), 'utf8'),
    );
    expect(vyWorkspaceCode, 'vy-workspace.tsx must not contain Hoi Ly / Ask Ly / ly-chat-drawer').not.toMatch(
      /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|ly-chat-drawer|chatbot/i,
    );
    expect(vyWorkspaceCode, 'vy-workspace.tsx must not contain Unicode em/en dashes').not.toMatch(
      /[\u2014\u2013]/,
    );

    const errorCodes = [
      'HR_BUDGET_SCOPE_INVALID',
      'HR_BUDGET_PERIOD_MISMATCH',
      'HR_BUDGET_DEPARTMENT_INVALID',
      'HR_BUDGET_WORK_LOCATION_INVALID',
      'HR_BUDGET_PLAN_NOT_FOUND',
      'HR_BUDGET_PLAN_DUPLICATE',
      'HR_HEADCOUNT_LINE_NOT_FOUND',
      'HR_HEADCOUNT_LINE_DUPLICATE',
      'HR_BUDGET_BASELINE_SOURCE_REQUIRED',
      'HR_BUDGET_SLOTS_FORBIDDEN',
      'HR_BUDGET_AMOUNT_OVERFLOW',
      'HR_BUDGET_RULE_UNAVAILABLE',
    ] as const;

    const groups: ReadonlyArray<{ name: string; viObj: unknown; enObj: unknown }> = [
      {
        name: 'hrPayroll.budgetPlanner',
        viObj: viMessages.hrPayroll.budgetPlanner,
        enObj: enMessages.hrPayroll.budgetPlanner,
      },
      {
        name: 'hrPayroll.tabs.budget',
        viObj: { budget: viMessages.hrPayroll.tabs.budget },
        enObj: { budget: enMessages.hrPayroll.tabs.budget },
      },
      {
        name: 'hrRecruiting.headcountQuota',
        viObj: viMessages.hrRecruiting.headcountQuota,
        enObj: enMessages.hrRecruiting.headcountQuota,
      },
      {
        name: 'hrEmployees.actionFeed.stage39d',
        viObj: {
          items: {
            'payroll-budget-overrun':
              viMessages.hrEmployees.actionFeed.items['payroll-budget-overrun'],
            'hiring-budget-alert': viMessages.hrEmployees.actionFeed.items['hiring-budget-alert'],
          },
          brief: {
            payrollBudgetOverrun: viMessages.hrEmployees.actionFeed.brief.payrollBudgetOverrun,
            hiringBudgetAlert: viMessages.hrEmployees.actionFeed.brief.hiringBudgetAlert,
          },
        },
        enObj: {
          items: {
            'payroll-budget-overrun':
              enMessages.hrEmployees.actionFeed.items['payroll-budget-overrun'],
            'hiring-budget-alert': enMessages.hrEmployees.actionFeed.items['hiring-budget-alert'],
          },
          brief: {
            payrollBudgetOverrun: enMessages.hrEmployees.actionFeed.brief.payrollBudgetOverrun,
            hiringBudgetAlert: enMessages.hrEmployees.actionFeed.brief.hiringBudgetAlert,
          },
        },
      },
      {
        name: 'kernelErrors.codes.stage39d',
        viObj: Object.fromEntries(errorCodes.map((c) => [c, viMessages.kernelErrors.codes[c]])),
        enObj: Object.fromEntries(errorCodes.map((c) => [c, enMessages.kernelErrors.codes[c]])),
      },
    ];

    let totalVi = 0;
    let withDiacritics = 0;

    for (const g of groups) {
      const viMap = collectLeafStrings(g.viObj);
      const enMap = collectLeafStrings(g.enObj);
      expect([...viMap.keys()].sort(), `${g.name} key parity`).toEqual([...enMap.keys()].sort());
      expect(viMap.size, `${g.name} non-empty`).toBeGreaterThan(0);

      for (const [key, viVal] of viMap.entries()) {
        const enVal = enMap.get(key)!;
        totalVi += 1;
        if (VI_DIACRITIC_RE.test(viVal)) withDiacritics += 1;
        expect(viVal.trim().length, `${g.name}.${key} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${g.name}.${key} en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${g.name}.${key} placeholder parity`).toEqual(
          extractPlaceholders(enVal),
        );
        expect(viVal, `${g.name}.${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${g.name}.${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${g.name}.${key} vi full diacritics`).not.toMatch(ASCII_STRIPPED_VI_RE);
        expect(viVal, `${g.name}.${key} vi #1210`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|chatbot/i);
        expect(enVal, `${g.name}.${key} en #1210`).not.toMatch(/Hỏi Ly|Ask Ly|assistant|chatbot/i);
      }
    }

    expect(withDiacritics / totalVi).toBeGreaterThanOrEqual(0.95);
  });
});
