// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39A Slice 5 (S39A-5, #10363): Web cross-channel verification suite covering:
//   - Single-location zero-setup hiding (0 branches hides Branch Payroll Cost & branch scope picker)
//   - Strict branch-manager / non-owner salary isolation (fail-closed on role and 403)
//   - AI-off parity (deterministic Ly brief & checks with llmCost: 0, tainted: true, humanApprovalRequired: true)
//   - Strict Vy-only #1210 compliance (zero "Hoi Ly" / "Ask Ly" buttons or coworker chat drawers)
//   - Interactive VyTasksRail watch routing (chuyen-can-near-miss, branch-cost-spike) & viewer fail-closed
//   - Strict vi/en i18n key + placeholder parity, full Vietnamese diacritics, and zero Unicode em/en dashes
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrAttendanceBonusPolicyView,
  HrAttendancePayPreviewResult,
  HrBranchPayrollCostResult,
  HrRecurringAllowanceView,
  HrSelfAttendancePayResult,
  HrWorkLocationView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const LE_ID = '00000000-0000-7000-8000-000000039501';
const RUN_ID = '00000000-0000-7000-8000-000000039502';
const LOC_Q1_ID = '00000000-0000-7000-8000-000000039511';
const LOC_Q7_ID = '00000000-0000-7000-8000-000000039512';
const EMP_1_ID = '00000000-0000-7000-8000-000000039521';
const EMP_2_ID = '00000000-0000-7000-8000-000000039522';
const LINE_1_ID = '00000000-0000-7000-8000-000000039531';
const LINE_2_ID = '00000000-0000-7000-8000-000000039532';
const POL_1_ID = '00000000-0000-7000-8000-000000039541';
const ALLOW_1_ID = '00000000-0000-7000-8000-000000039551';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  tasksList: [] as Array<{ id: string; title: string; status: string; createdAt?: string }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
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
      return createElement('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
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
    getCurrentOrg: () => 'hoa-mai',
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
                if (key === 'me.get') {
                  return Promise.resolve({ orgs: [{ slug: 'hoa-mai', orgId: 'org-hoa-mai' }] });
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
                    legalEntityId: LE_ID,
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
        payroll: {
          recurringAllowances: { list: vi.fn(), create: vi.fn(), update: vi.fn(), deactivate: vi.fn() },
          attendanceBonusPolicies: { list: vi.fn(), create: vi.fn(), update: vi.fn(), archive: vi.fn() },
          attendancePay: { preview: vi.fn() },
          branchCost: { get: vi.fn(), exportXlsx: vi.fn() },
          runs: { syncAttendancePay: vi.fn() },
        },
        self: {
          attendancePay: { get: vi.fn() },
        },
      },
    },
    queryClient: state.qc,
    apiFetch: vi.fn(),
    clientForOrg: () => ({}),
    getCurrentOrg: () => 'hoa-mai',
    takeOrgLeftNotice: () => null,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap a scoped DOM once so react-dom/client can evaluate safely under Node.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { HrRecurringAllowancesPanel } = await import('../src/components/hr-stage8c-panels.tsx');
const {
  HrAttendancePayPanel,
  buildDeterministicAttendancePayPanelBrief,
} = await import('../src/components/hr-attendance-pay-panel.tsx');
const { HrBranchPayrollCostPanel } = await import('../src/components/hr-branch-payroll-cost-panel.tsx');
const { HrSelfAttendancePayCard } = await import('../src/components/hr-self-attendance-pay-card.tsx');
const { resolvePayrollTabParam } = await import('../src/routes/hr-payroll.tsx');
const { hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import('../src/lib/vy-hr-watches.ts');
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');

const APP_ROOT = join(import.meta.dirname, '..');

const STAGE_39A_WEB_FILES = [
  'src/components/hr-attendance-pay-panel.tsx',
  'src/components/hr-branch-payroll-cost-panel.tsx',
  'src/components/hr-self-attendance-pay-card.tsx',
  'src/components/hr-stage8c-panels.tsx',
  'src/lib/vy-hr-watches.ts',
  'src/routes/hr-payroll.tsx',
  'src/routes/hr-my.tsx',
] as const;

const STAGE_39A_BRANCH_MANAGER_FREE_WEB_FILES = [
  'src/routes/hr-attendance.tsx',
  'src/components/hr-kiosk-panel.tsx',
  'src/components/hr-kiosk-offline-queue.tsx',
] as const;

const STAGE_8C_S39A_KEYS = [
  'allowanceDailyAmount',
  'allowanceDailyExempt',
  'allowanceCalcBasis',
  'allowanceCalcBases',
  'allowanceProrateCapDays',
  'allowanceProrateCapDaysPlaceholder',
  'allowanceProrateCapDaysInvalid',
  'allowancePerDayRatePreview',
  'allowancePerDayPitSplitBadge',
  'allowancePerDayCapApplied',
  'allowanceRowCapDays',
  'allowancePerDayUnit',
] as const;

const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(chuyen can|phu cap|an trua|chi nhanh|bang luong|ky luong|nhan vien|quan ly|mien thue|chiu thue|ngay cong|dieu dong|thuong chuyen can|xuat excel)\b/i;

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1');
}

function collectLeafStrings(obj: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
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
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

function renderStatic(element: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{element}</I18nProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_LOCATIONS: HrWorkLocationView[] = [
  {
    id: LOC_Q1_ID,
    legalEntityId: LE_ID,
    code: 'Q1',
    name: 'Chi nhánh Quận 1',
    address: '100 Lê Lợi',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: LOC_Q7_ID,
    legalEntityId: LE_ID,
    code: 'Q7',
    name: 'Chi nhánh Quận 7',
    address: '200 Nguyễn Văn Linh',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

const SAMPLE_POLICIES: HrAttendanceBonusPolicyView[] = [
  {
    id: POL_1_ID,
    legalEntityId: LE_ID,
    name: 'Thưởng Chuyên cần tiêu chuẩn',
    bonusAmount: '500000',
    maxLateCount: 0,
    maxEarlyLeaveCount: 0,
    maxUnpaidLeaveDays: '0',
    minWorkedDays: '22',
    allowMissingCheckout: false,
    workLocationId: null,
    workLocationName: null,
    departmentId: null,
    departmentName: null,
    active: true,
    effectiveFrom: null,
    effectiveTo: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

const SAMPLE_PREVIEW: HrAttendancePayPreviewResult = {
  runId: RUN_ID,
  legalEntityId: LE_ID,
  month: '2026-12',
  runStatus: 'draft',
  standardWorkingDays: '26',
  llmCost: 0,
  rows: [
    {
      lineId: LINE_1_ID,
      employeeId: EMP_1_ID,
      employeeName: 'Nguyễn Văn An',
      departmentId: null,
      departmentName: 'Vận hành',
      homeLocationId: LOC_Q1_ID,
      homeLocationName: 'Chi nhánh Quận 1',
      standardDays: '26',
      workedDays: '26',
      lateCount: 0,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0',
      missingCheckoutCount: 0,
      policyId: POL_1_ID,
      policyName: 'Thưởng Chuyên cần tiêu chuẩn',
      policyScope: 'org_default',
      qualified: true,
      nearMiss: false,
      nearMissReason: null,
      failedReasons: [],
      computedAttendanceBonus: '500000',
      currentAttendanceBonus: '0',
      attendanceBonusDiff: '500000',
      attendanceBonusManualOverride: false,
      perDayAllowances: [
        {
          allowanceId: ALLOW_1_ID,
          code: 'lunch',
          label: 'Phụ cấp ăn trưa theo ngày công',
          dailyRate: '50000',
          prorateCapDays: null,
          effectiveDays: '26',
          capped: false,
          amount: '1300000',
          taxExemptAmount: '1200000',
          taxableAmount: '100000',
          capLimit: '1200000',
          capExceeded: true,
        },
      ],
      computedPerDayAllowanceTotal: '1300000',
      computedPerDayTaxExemptTotal: '1200000',
      computedPerDayTaxableTotal: '100000',
      currentPerDayAllowanceTotal: '0',
      perDayAllowanceDiff: '1300000',
      allowancesManualOverride: false,
      mealPitCapExceeded: true,
      hasDiff: true,
    },
    {
      lineId: LINE_2_ID,
      employeeId: EMP_2_ID,
      employeeName: 'Trần Thị Bình',
      departmentId: null,
      departmentName: 'Bán hàng',
      homeLocationId: LOC_Q7_ID,
      homeLocationName: 'Chi nhánh Quận 7',
      standardDays: '26',
      workedDays: '25',
      lateCount: 1,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0',
      missingCheckoutCount: 0,
      policyId: POL_1_ID,
      policyName: 'Thưởng Chuyên cần tiêu chuẩn',
      policyScope: 'org_default',
      qualified: false,
      nearMiss: true,
      nearMissReason: 'late_count_exceeded',
      failedReasons: ['late_count_exceeded'],
      computedAttendanceBonus: '0',
      currentAttendanceBonus: '0',
      attendanceBonusDiff: '0',
      attendanceBonusManualOverride: false,
      perDayAllowances: [],
      computedPerDayAllowanceTotal: '0',
      computedPerDayTaxExemptTotal: '0',
      computedPerDayTaxableTotal: '0',
      currentPerDayAllowanceTotal: '0',
      perDayAllowanceDiff: '0',
      allowancesManualOverride: false,
      mealPitCapExceeded: false,
      hasDiff: false,
    },
  ],
  totals: {
    employeeCount: 2,
    qualifiedCount: 1,
    forfeitedCount: 1,
    nearMissCount: 1,
    manualOverrideCount: 0,
    mealPitCapExceededCount: 1,
    changedLineCount: 1,
    computedAttendanceBonusTotal: '500000',
    currentAttendanceBonusTotal: '0',
    attendanceBonusDiffTotal: '500000',
    computedPerDayAllowanceTotal: '1300000',
    computedPerDayTaxExemptTotal: '1200000',
    computedPerDayTaxableTotal: '100000',
    currentPerDayAllowanceTotal: '0',
    perDayAllowanceDiffTotal: '1300000',
  },
  deterministicChecks: [
    {
      code: 'chuyen_can_near_miss',
      severity: 'warn',
      count: 1,
      aliases: ['E2'],
      summaryVi: '1 nhân sự sát ngưỡng mất thưởng Chuyên cần (E2).',
      summaryEn: '1 employee near-miss on attendance bonus (E2).',
      llmCost: 0,
    },
    {
      code: 'meal_pit_cap_exceeded',
      severity: 'info',
      count: 1,
      aliases: ['E1'],
      summaryVi: '1 nhân sự vượt trần miễn thuế ăn trưa 1.200.000 đ/tháng (E1).',
      summaryEn: '1 employee exceeded the 1,200,000 VND/month meal PIT cap (E1).',
      llmCost: 0,
    },
  ],
};

const SAMPLE_BRANCH_COST: HrBranchPayrollCostResult = {
  legalEntityId: LE_ID,
  runId: RUN_ID,
  month: '2026-12',
  runStatus: 'approved',
  hasBranches: true,
  frozen: true,
  frozenAt: '2026-12-31T10:00:00Z',
  legacySnapshotMissing: false,
  computedAt: '2026-12-31T10:00:00Z',
  llmCost: 0,
  branches: [
    {
      workLocationId: LOC_Q1_ID,
      workLocationCode: 'Q1',
      workLocationName: 'Chi nhánh Quận 1',
      employeeCount: 5,
      grossVnd: '80000000',
      employerBhxhVnd: '14000000',
      employerBhytVnd: '2400000',
      employerBhtnVnd: '800000',
      employerUnionVnd: '1600000',
      overtimeVnd: '4500000',
      attendanceBonusVnd: '2500000',
      perDayAllowanceVnd: '6000000',
      netVnd: '69000000',
      employerCostVnd: '98800000',
      floaterHoursLent: '16',
      floaterHoursBorrowed: '0',
      floaterCostLentVnd: '3200000',
      floaterCostBorrowedVnd: '0',
      netFloaterCostVnd: '-3200000',
      allocationMethod: 'hours_weighted',
      priorMonthEmployerCostVnd: '80000000',
      momDeltaVnd: '18800000',
      momDeltaPct: '23.50',
    },
    {
      workLocationId: LOC_Q7_ID,
      workLocationCode: 'Q7',
      workLocationName: 'Chi nhánh Quận 7',
      employeeCount: 3,
      grossVnd: '45000000',
      employerBhxhVnd: '7875000',
      employerBhytVnd: '1350000',
      employerBhtnVnd: '450000',
      employerUnionVnd: '900000',
      overtimeVnd: '1200000',
      attendanceBonusVnd: '1000000',
      perDayAllowanceVnd: '3600000',
      netVnd: '39000000',
      employerCostVnd: '55575000',
      floaterHoursLent: '0',
      floaterHoursBorrowed: '16',
      floaterCostLentVnd: '0',
      floaterCostBorrowedVnd: '3200000',
      netFloaterCostVnd: '3200000',
      allocationMethod: 'hours_weighted',
      priorMonthEmployerCostVnd: '54000000',
      momDeltaVnd: '1575000',
      momDeltaPct: '2.92',
    },
  ],
  floaterTransfers: [
    {
      fromWorkLocationId: LOC_Q1_ID,
      fromWorkLocationCode: 'Q1',
      fromWorkLocationName: 'Chi nhánh Quận 1',
      toWorkLocationId: LOC_Q7_ID,
      toWorkLocationCode: 'Q7',
      toWorkLocationName: 'Chi nhánh Quận 7',
      floaterEmployeeCount: 1,
      hours: '16',
      costVnd: '3200000',
    },
  ],
  totals: {
    employeeCount: 8,
    grossVnd: '125000000',
    employerBhxhVnd: '21875000',
    employerBhytVnd: '3750000',
    employerBhtnVnd: '1250000',
    employerUnionVnd: '2500000',
    overtimeVnd: '5700000',
    attendanceBonusVnd: '3500000',
    perDayAllowanceVnd: '9600000',
    netVnd: '108000000',
    employerCostVnd: '154375000',
    floaterHoursLent: '16',
    floaterHoursBorrowed: '16',
    floaterCostLentVnd: '3200000',
    floaterCostBorrowedVnd: '3200000',
    runGrossVnd: '125000000',
    runNetVnd: '108000000',
    runEmployerCostVnd: '154375000',
    reconciliationDriftVnd: '0',
  },
  priorMonth: {
    month: '2026-11',
    runId: null,
    employerCostVnd: '134000000',
    momDeltaVnd: '20375000',
    momDeltaPct: '15.21',
  },
  deterministicChecks: [
    {
      code: 'branch_labor_cost_spike',
      severity: 'warn',
      count: 1,
      aliases: ['B1'],
      summaryVi: 'Chi nhánh B1 tăng 23.50% chi phí nhân sự so với tháng trước.',
      summaryEn: 'Branch B1 employer cost increased 23.50% vs prior month.',
      llmCost: 0,
    },
  ],
};

const SAMPLE_SELF_ATTENDANCE_PAY: HrSelfAttendancePayResult = {
  month: '2026-12',
  asOfDate: '2026-12-20',
  employeeId: EMP_1_ID,
  legalEntityId: LE_ID,
  metrics: {
    standardDays: '26',
    workedDays: '18',
    paidLeaveDays: '0',
    unpaidLeaveDays: '0',
    lateCount: 0,
    earlyLeaveCount: 0,
    missingCheckoutCount: 0,
  },
  attendanceBonus: {
    policyId: POL_1_ID,
    policyName: 'Thưởng Chuyên cần tiêu chuẩn',
    policyScope: 'org_default',
    bonusAmount: '500000',
    thresholds: {
      maxLateCount: 0,
      maxEarlyLeaveCount: 0,
      maxUnpaidLeaveDays: '0',
      minWorkedDays: '22',
      allowMissingCheckout: false,
    },
    qualified: false,
    nearMiss: true,
    nearMissReason: 'min_worked_days_not_met',
    failedReasons: ['min_worked_days_not_met'],
    awardedAmount: '0',
    forfeitedAmount: '500000',
    remainingMargins: {
      lateRemaining: 0,
      earlyLeaveRemaining: 0,
      unpaidLeaveDaysRemaining: '0',
      workedDaysShortfall: '4',
      missingCheckoutAllowed: false,
    },
  },
  perWorkedDayAllowances: [
    {
      allowanceId: ALLOW_1_ID,
      code: 'lunch',
      label: 'Phụ cấp ăn trưa theo ngày công',
      dailyRate: '50000',
      prorateCapDays: '26',
      effectiveDays: '18',
      capped: false,
      accruedAmount: '900000',
      taxExemptAmount: '900000',
      taxableAmount: '0',
      capLimit: '1200000',
      capExceeded: false,
    },
  ],
  perWorkedDayTotals: {
    accruedTotal: '900000',
    taxExemptTotal: '900000',
    taxableTotal: '0',
    mealCapMonthlyLimit: '1200000',
    mealAccruedAmount: '900000',
    mealTaxExemptUsed: '900000',
    mealCapRemaining: '300000',
    mealCapExceeded: false,
  },
};

const SAMPLE_ALLOWANCE_ROW: HrRecurringAllowanceView = {
  id: ALLOW_1_ID,
  legalEntityId: LE_ID,
  employeeId: EMP_1_ID,
  employeeName: 'Nguyễn Văn An',
  code: 'lunch',
  label: 'Phụ cấp ăn trưa theo ngày công',
  amount: '50000',
  taxExemptAmount: '50000',
  taxableAmount: '0',
  calcBasis: 'per_worked_day',
  prorateCapDays: '22',
  capLimit: '1200000',
  capExceeded: false,
  capRuleId: 'vn.lunch.2025-06',
  namedInContract: true,
  effectiveFrom: null,
  effectiveTo: null,
  active: true,
  note: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

describe('HR Stage 39A S39A-5 Web cross-channel security & compliance verification (#10363)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.modules = ['kernel', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.hrActionFeed = { items: [] };
    state.tasksList = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.qc.clear();
    setActiveLocale('vi');
  });

  it('enforces single-location zero-setup hiding (0 branches hides Branch Payroll Cost UI & branch pickers)', () => {
    // 1. Branch Payroll Cost panel returns empty markup when 0 branches are configured
    const noBranchesHtml = renderStatic(
      <HrBranchPayrollCostPanel
        isOwnerOrAdmin={true}
        dataOverride={{ ...SAMPLE_BRANCH_COST, hasBranches: false, branches: [], floaterTransfers: [] }}
      />,
      'vi',
    );
    expect(noBranchesHtml).toBe('');

    // 2. Attendance Pay panel hides branch scope selector when org has 0 branches
    const noBranchAttendanceHtml = renderStatic(
      <HrAttendancePayPanel
        runId={RUN_ID}
        legalEntityId={LE_ID}
        month="2026-12"
        draft={true}
        policiesOverride={SAMPLE_POLICIES}
        previewOverride={SAMPLE_PREVIEW}
        workLocationsOverride={[]}
        departmentsOverride={[]}
      />,
      'vi',
    );
    expect(noBranchAttendanceHtml).not.toContain('data-testid="hr-attendance-policy-branch-field"');

    // 3. Self-service Attendance Pay card hides completely when org configures neither policy nor per-day allowance
    const emptySelfHtml = renderStatic(
      <HrSelfAttendancePayCard
        enabled={true}
        dataOverride={{
          ...SAMPLE_SELF_ATTENDANCE_PAY,
          attendanceBonus: null,
          perWorkedDayAllowances: [],
          perWorkedDayTotals: {
            ...SAMPLE_SELF_ATTENDANCE_PAY.perWorkedDayTotals,
            accruedTotal: '0',
            taxExemptTotal: '0',
            mealAccruedAmount: '0',
            mealTaxExemptUsed: '0',
            mealCapRemaining: '1200000',
          },
        }}
      />,
      'vi',
    );
    expect(emptySelfHtml).toBe('');

    // 4. Payroll route gates branch_cost tab on owner/admin + configured branches
    const payrollRouteSrc = readFileSync(join(APP_ROOT, 'src/routes/hr-payroll.tsx'), 'utf8');
    expect(payrollRouteSrc).toContain('canViewBranchCost');
    expect(payrollRouteSrc).toContain('effectiveTab');
    expect(resolvePayrollTabParam('?tab=branch_cost')).toBe('branch_cost');
    expect(resolvePayrollTabParam('?tab=attendance_pay')).toBe('attendance_pay');
    expect(resolvePayrollTabParam('?tab=invalid')).toBe('payroll');
  });

  it('enforces strict branch-manager / non-owner salary isolation across Web surfaces', () => {
    // Non-owner/admin renders zero markup
    expect(
      renderStatic(<HrBranchPayrollCostPanel isOwnerOrAdmin={false} dataOverride={SAMPLE_BRANCH_COST} />, 'vi'),
    ).toBe('');
    expect(
      renderStatic(<HrBranchPayrollCostPanel isOwnerOrAdmin={false} dataOverride={SAMPLE_BRANCH_COST} />, 'en'),
    ).toBe('');

    // 403 / FORBIDDEN query error fails closed with zero salary leakage
    const forbiddenHtml = renderStatic(
      <HrBranchPayrollCostPanel isOwnerOrAdmin={true} errorOverride={{ status: 403, code: 'FORBIDDEN' }} />,
      'vi',
    );
    expect(forbiddenHtml).toBe('');

    // Attendance / kiosk manager surfaces never query branch cost or attendance pay or embed salary panels
    const forbiddenSalarySurfaceRe =
      /\b(branchCost|branch_cost|HrBranchPayrollCostPanel|attendancePay|attendance_pay|employerCostVnd|attendanceBonusVnd|perDayAllowanceVnd)\b/i;
    for (const rel of STAGE_39A_BRANCH_MANAGER_FREE_WEB_FILES) {
      const code = stripJsComments(readFileSync(join(APP_ROOT, rel), 'utf8'));
      expect(code, `${rel} must never query or render branch payroll cost / attendance pay`).not.toMatch(
        forbiddenSalarySurfaceRe,
      );
    }
  });

  it('proves AI-off parity (llmCost: 0, tainted: true, humanApprovalRequired: true) and zero PII in deterministic brief', () => {
    for (const locale of ['vi', 'en'] as const) {
      const brief = buildDeterministicAttendancePayPanelBrief(SAMPLE_PREVIEW, locale, (v) => `${v} VND`);
      expect(brief.llmCost).toBe(0);
      expect(brief.tainted).toBe(true);
      expect(brief.humanApprovalRequired).toBe(true);
      expect(brief.mode).toBe('deterministic_fallback');
      expect(brief.summary.trim().length).toBeGreaterThan(0);
      expect(brief.highlights.length).toBeGreaterThan(0);
      expect(brief.nextActions.length).toBeGreaterThan(0);

      // Brief uses pseudonyms (E1/E2) and never leaks employee real names
      const combined = [brief.summary, ...brief.highlights, ...brief.nextActions].join(' ');
      expect(combined).toContain('E2');
      expect(combined).not.toContain('Nguyễn Văn An');
      expect(combined).not.toContain('Trần Thị Bình');
      expect(combined).not.toMatch(/[\u2014\u2013]/);
      expect(combined).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|trợ lý\s+Ly|assistant\s+Ly|chatbot/i);
    }

    const htmlWithBrief = renderStatic(
      <HrAttendancePayPanel
        runId={RUN_ID}
        legalEntityId={LE_ID}
        month="2026-12"
        draft={true}
        policiesOverride={SAMPLE_POLICIES}
        previewOverride={SAMPLE_PREVIEW}
        workLocationsOverride={SAMPLE_LOCATIONS}
        departmentsOverride={[]}
        lyBriefOverride={buildDeterministicAttendancePayPanelBrief(SAMPLE_PREVIEW, 'vi', (v) => `${v} VND`)}
      />,
      'vi',
    );
    expect(htmlWithBrief).toContain('data-testid="hr-attendance-policy-branch-field"');
    expect(htmlWithBrief).toContain('data-testid="hr-attendance-pay-deterministic-checks"');
    expect(htmlWithBrief).toContain('data-testid="hr-attendance-pay-ly-tainted-badge"');
    expect(htmlWithBrief).toContain('data-testid="hr-attendance-pay-ly-fallback-badge"');
  });

  it('enforces strict Vy-only #1210 compliance, zero browser storage, SPDX headers, and zero em/en dashes', () => {
    const forbiddenCoworkerChatRe =
      /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|Cộng sự nhân sự Ly|chatbot|coworker-chat-drawer|coworkerChatSwitcher/i;
    const forbiddenStorageRe = /\b(localStorage|sessionStorage|indexedDB|openDatabase|localForage)\b/i;

    for (const rel of STAGE_39A_WEB_FILES) {
      const raw = readFileSync(join(APP_ROOT, rel), 'utf8');
      const code = stripJsComments(raw);
      expect(raw.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), `${rel} SPDX header`).toBe(true);
      expect(code, `${rel} forbidden coworker chat framing (#1210)`).not.toMatch(forbiddenCoworkerChatRe);
      expect(code, `${rel} must never touch browser storage`).not.toMatch(forbiddenStorageRe);
      expect(raw, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }

    // Render every Stage 39A Web component in both vi and en and verify rendered HTML
    for (const locale of ['vi', 'en'] as const) {
      const renderedViews = [
        {
          name: 'HrRecurringAllowancesPanel',
          html: renderStatic(
            <HrRecurringAllowancesPanel
              initialCalcBasis="per_worked_day"
              standardWorkingDays="26"
              employeesOverride={[{ id: EMP_1_ID, name: 'Nguyễn Văn An' }]}
              allowancesOverride={[SAMPLE_ALLOWANCE_ROW]}
            />,
            locale,
          ),
        },
        {
          name: 'HrAttendancePayPanel',
          html: renderStatic(
            <HrAttendancePayPanel
              runId={RUN_ID}
              legalEntityId={LE_ID}
              month="2026-12"
              draft={true}
              policiesOverride={SAMPLE_POLICIES}
              previewOverride={SAMPLE_PREVIEW}
              workLocationsOverride={SAMPLE_LOCATIONS}
              departmentsOverride={[]}
              lyBriefOverride={buildDeterministicAttendancePayPanelBrief(SAMPLE_PREVIEW, locale, (v) => `${v} VND`)}
            />,
            locale,
          ),
        },
        {
          name: 'HrBranchPayrollCostPanel',
          html: renderStatic(
            <HrBranchPayrollCostPanel isOwnerOrAdmin={true} runId={RUN_ID} dataOverride={SAMPLE_BRANCH_COST} />,
            locale,
          ),
        },
        {
          name: 'HrSelfAttendancePayCard',
          html: renderStatic(<HrSelfAttendancePayCard enabled={true} dataOverride={SAMPLE_SELF_ATTENDANCE_PAY} />, locale),
        },
      ];

      for (const view of renderedViews) {
        expect(view.html.length, `${view.name} (${locale}) rendered`).toBeGreaterThan(0);
        expect(view.html, `${view.name} (${locale}) no Hoi Ly/chatbot (#1210)`).not.toMatch(forbiddenCoworkerChatRe);
        expect(view.html, `${view.name} (${locale}) no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      }
    }
  });

  it('routes chuyen-can-near-miss and branch-cost-spike watches in VyTasksRail with 1-click navigation and viewer fail-closed', async () => {
    const nearMissWatch: HrActionFeedItem = {
      id: 'chuyen-can-near-miss',
      category: 'chuyen_can_near_miss',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/payroll',
      tabHint: 'attendance_pay',
    };
    const branchSpikeWatch: HrActionFeedItem = {
      id: 'branch-cost-spike',
      category: 'branch_cost_spike',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/payroll',
      tabHint: 'branch_cost',
    };

    expect(hrWatchStatus(nearMissWatch)).toBe('readyForReview');
    expect(hrWatchStatus(branchSpikeWatch)).toBe('readyForReview');
    expect(hrWatchHref(nearMissWatch)).toBe('/hr/payroll?tab=attendance_pay');
    expect(hrWatchHref(branchSpikeWatch)).toBe('/hr/payroll?tab=branch_cost');
    expect(safeHrHref('//evil.example/hr/payroll?tab=branch_cost')).toBeNull();
    expect(safeHrHref('/hr/../payroll')).toBeNull();
    expect(safeHrHref('javascript:alert(1)')).toBeNull();

    const mapped = hrWatchesToTasks([nearMissWatch, branchSpikeWatch], {
      ownerName: 'Ly',
      title: (id) => id,
      count: (n) => `${n}`,
      due: (d) => d,
      noDue: 'Không hạn',
      sourceType: 'HR',
      openStep: 'Mở Bảng lương',
    });
    expect(mapped.map((t) => ({ id: t.id, owner: t.owner, status: t.status, href: t.href }))).toEqual([
      {
        id: 'hr-watch:chuyen-can-near-miss',
        owner: 'Ly',
        status: 'readyForReview',
        href: '/hr/payroll?tab=attendance_pay',
      },
      {
        id: 'hr-watch:branch-cost-spike',
        owner: 'Ly',
        status: 'readyForReview',
        href: '/hr/payroll?tab=branch_cost',
      },
    ]);

    // Interactive VyWorkspacePage 1-click rail navigation for both S39A watches
    state.hrActionFeed = { items: [nearMissWatch, branchSpikeWatch] };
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

    const watchButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(watchButtons).toHaveLength(2);

    await act(async () => {
      watchButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      watchButtons[1]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([
      { href: '/hoa-mai/hr/payroll?tab=attendance_pay' },
      { href: '/hoa-mai/hr/payroll?tab=branch_cost' },
    ]);

    // Viewer fails closed on hr.today.actionFeed -> 0 S39A watch buttons
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.canUseVy = false;
    state.hrActionFeed = null;

    const bodyViewer = domHarness.installScopedDom();
    const containerViewer = new FakeDomNode(1, 'div');
    bodyViewer.appendChild(containerViewer);
    const rootViewer = createRoot(containerViewer as unknown as Element);
    domHarness.setMountedRoot(rootViewer);

    await act(async () => {
      rootViewer.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 30; i += 1) {
      const feedState = state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }]);
      if (containerViewer.querySelector('[data-testid="coworker-chat-status"]') !== null && feedState?.status === 'error') {
        break;
      }
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }])?.status).toBe('error');
    expect(containerViewer.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);
  });

  it('enforces strict vi/en i18n parity, placeholder parity, Vietnamese diacritics, and zero em/en dashes', () => {
    const stage8cVi: Record<string, unknown> = {};
    const stage8cEn: Record<string, unknown> = {};
    for (const k of STAGE_8C_S39A_KEYS) {
      stage8cVi[k] = viMessages.hrPayroll.stage8c[k];
      stage8cEn[k] = enMessages.hrPayroll.stage8c[k];
    }

    const groups: ReadonlyArray<{ name: string; viObj: unknown; enObj: unknown }> = [
      { name: 'hrPayroll.tabs', viObj: viMessages.hrPayroll.tabs, enObj: enMessages.hrPayroll.tabs },
      {
        name: 'hrPayroll.attendancePay',
        viObj: viMessages.hrPayroll.attendancePay,
        enObj: enMessages.hrPayroll.attendancePay,
      },
      {
        name: 'hrPayroll.branchCost',
        viObj: viMessages.hrPayroll.branchCost,
        enObj: enMessages.hrPayroll.branchCost,
      },
      { name: 'hrMy.attendancePay', viObj: viMessages.hrMy.attendancePay, enObj: enMessages.hrMy.attendancePay },
      { name: 'hrPayroll.stage8c.s39a', viObj: stage8cVi, enObj: stage8cEn },
      {
        name: 'hrEmployees.actionFeed.items.stage39a',
        viObj: {
          'chuyen-can-near-miss': viMessages.hrEmployees.actionFeed.items['chuyen-can-near-miss'],
          'branch-cost-spike': viMessages.hrEmployees.actionFeed.items['branch-cost-spike'],
        },
        enObj: {
          'chuyen-can-near-miss': enMessages.hrEmployees.actionFeed.items['chuyen-can-near-miss'],
          'branch-cost-spike': enMessages.hrEmployees.actionFeed.items['branch-cost-spike'],
        },
      },
    ];

    let totalViStrings = 0;
    let viStringsWithDiacritics = 0;

    for (const g of groups) {
      const viMap = collectLeafStrings(g.viObj);
      const enMap = collectLeafStrings(g.enObj);
      expect([...viMap.keys()].sort(), `${g.name} key parity`).toEqual([...enMap.keys()].sort());
      expect(viMap.size, `${g.name} non-empty group`).toBeGreaterThan(0);

      for (const [key, viVal] of viMap.entries()) {
        const enVal = enMap.get(key)!;
        totalViStrings += 1;
        if (VI_DIACRITIC_RE.test(viVal)) {
          viStringsWithDiacritics += 1;
        }
        expect(viVal.trim().length, `${g.name}.${key} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${g.name}.${key} en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${g.name}.${key} placeholder parity`).toEqual(extractPlaceholders(enVal));
        expect(viVal, `${g.name}.${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${g.name}.${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${g.name}.${key} vi full diacritics (no stripped ASCII Vietnamese)`).not.toMatch(
          ASCII_STRIPPED_VI_RE,
        );
        expect(viVal, `${g.name}.${key} vi no Hoi Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
        expect(enVal, `${g.name}.${key} en no Ask Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|chatbot/i);
      }
    }

    // Virtually every Vietnamese label carries diacritics (allowing pure placeholder formats like "{used} / {limit}")
    expect(viStringsWithDiacritics / totalViStrings).toBeGreaterThanOrEqual(0.95);
  });
});
