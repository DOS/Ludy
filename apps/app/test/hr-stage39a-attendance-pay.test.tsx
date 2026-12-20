// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, decimal.js per-worked-day preview, Chuyen can policy/preview, branch payroll cost,
// self-service progress card, Vy watch deep links, and VI/EN i18n checks for HR Stage 39A Slice 3 (#10361).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrAttendanceBonusPolicyView,
  HrAttendancePayPreviewResult,
  HrBranchPayrollCostResult,
  HrRecurringAllowanceView,
  HrSelfAttendancePayResult,
  HrWorkLocationView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { hrWatchHref, hrWatchStatus, hrWatchesToTasks, type HrWatchLabels } from '../src/lib/vy-hr-watches.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, to, params, ...rest }: Record<string, unknown>) => {
    const p = (params ?? {}) as Record<string, string>;
    const href = String(to ?? '').replace(/\$(\w+)/g, (_m, k: string) => p[k] ?? '');
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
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
    queryClient: cache.current,
    apiFetch: vi.fn(),
    clientForOrg: () => ({}),
    getCurrentOrg: () => 'demo-org',
    takeOrgLeftNotice: () => null,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  HrRecurringAllowancesPanel,
  computePerWorkedDayAllowancePreview,
} = await import('../src/components/hr-stage8c-panels.tsx');
const {
  HrAttendancePayPanel,
  buildDeterministicAttendancePayPanelBrief,
} = await import('../src/components/hr-attendance-pay-panel.tsx');
const {
  HrBranchPayrollCostPanel,
  formatMomPctBadge,
  formatSignedVndDelta,
} = await import('../src/components/hr-branch-payroll-cost-panel.tsx');
const {
  HrSelfAttendancePayCard,
  computeMealCapProgressPct,
} = await import('../src/components/hr-self-attendance-pay-card.tsx');
const { resolvePayrollTabParam, stateOf } = await import('../src/routes/hr-payroll.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafStrings(node: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof node === 'string') {
    out[prefix] = node;
    return out;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      Object.assign(out, collectLeafStrings(v, next));
    }
  }
  return out;
}

const LE_ID = '00000000-0000-7000-8000-000000003901';
const RUN_ID = '00000000-0000-7000-8000-000000003902';
const EMP_1 = '00000000-0000-7000-8000-000000003903';
const EMP_2 = '00000000-0000-7000-8000-000000003904';
const LINE_1 = '00000000-0000-7000-8000-000000003905';
const LINE_2 = '00000000-0000-7000-8000-000000003906';
const LOC_1 = '00000000-0000-7000-8000-000000003907';
const LOC_2 = '00000000-0000-7000-8000-000000003908';
const POL_1 = '00000000-0000-7000-8000-000000003909';
const ALLOW_1 = '00000000-0000-7000-8000-000000003910';

const SAMPLE_LOCATIONS: HrWorkLocationView[] = [
  {
    id: LOC_1,
    legalEntityId: LE_ID,
    code: 'Q1',
    name: 'Chi nhanh Quan 1',
    address: '123 Le Loi, Q1',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
  },
  {
    id: LOC_2,
    legalEntityId: LE_ID,
    code: 'Q7',
    name: 'Chi nhanh Quan 7',
    address: '456 Nguyen Van Linh, Q7',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
  },
];

const SAMPLE_POLICIES: HrAttendanceBonusPolicyView[] = [
  {
    id: POL_1,
    legalEntityId: LE_ID,
    name: 'Thuong Chuyen can chuan',
    bonusAmount: '500000',
    maxLateCount: 1,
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
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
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
      lineId: LINE_1,
      employeeId: EMP_1,
      employeeName: 'Nguyen Van An',
      departmentId: null,
      departmentName: 'Van hanh',
      homeLocationId: LOC_1,
      homeLocationName: 'Chi nhanh Quan 1',
      standardDays: '26',
      workedDays: '26',
      lateCount: 0,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0',
      missingCheckoutCount: 0,
      policyId: POL_1,
      policyName: 'Thuong Chuyen can chuan',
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
          allowanceId: ALLOW_1,
          code: 'lunch',
          label: 'Phu cap an trua theo ngay cong',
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
      lineId: LINE_2,
      employeeId: EMP_2,
      employeeName: 'Tran Thi Binh',
      departmentId: null,
      departmentName: 'Ban hang',
      homeLocationId: LOC_2,
      homeLocationName: 'Chi nhanh Quan 7',
      standardDays: '26',
      workedDays: '25',
      lateCount: 2,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0',
      missingCheckoutCount: 0,
      policyId: POL_1,
      policyName: 'Thuong Chuyen can chuan',
      policyScope: 'org_default',
      qualified: false,
      nearMiss: true,
      nearMissReason: 'late_count_exceeded',
      failedReasons: ['late_count_exceeded'],
      computedAttendanceBonus: '0',
      currentAttendanceBonus: '500000',
      attendanceBonusDiff: '-500000',
      attendanceBonusManualOverride: true,
      perDayAllowances: [],
      computedPerDayAllowanceTotal: '0',
      computedPerDayTaxExemptTotal: '0',
      computedPerDayTaxableTotal: '0',
      currentPerDayAllowanceTotal: '0',
      perDayAllowanceDiff: '0',
      allowancesManualOverride: false,
      mealPitCapExceeded: false,
      hasDiff: true,
    },
  ],
  totals: {
    employeeCount: 2,
    qualifiedCount: 1,
    forfeitedCount: 1,
    nearMissCount: 1,
    manualOverrideCount: 1,
    mealPitCapExceededCount: 1,
    changedLineCount: 2,
    computedAttendanceBonusTotal: '500000',
    currentAttendanceBonusTotal: '500000',
    attendanceBonusDiffTotal: '0',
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
      summaryVi: '1 nhan su sat nguong mat thuong Chuyen can (E2).',
      summaryEn: '1 employee near-miss on attendance bonus (E2).',
      llmCost: 0,
    },
    {
      code: 'meal_pit_cap_exceeded',
      severity: 'info',
      count: 1,
      aliases: ['E1'],
      summaryVi: '1 nhan su vuot tran mien thue an trua 1.200.000 d/thang (E1).',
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
      workLocationId: LOC_1,
      workLocationCode: 'Q1',
      workLocationName: 'Chi nhanh Quan 1',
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
      priorMonthEmployerCostVnd: '82000000',
      momDeltaVnd: '16800000',
      momDeltaPct: '20.49',
    },
    {
      workLocationId: LOC_2,
      workLocationCode: 'Q7',
      workLocationName: 'Chi nhanh Quan 7',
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
      fromWorkLocationId: LOC_1,
      fromWorkLocationCode: 'Q1',
      fromWorkLocationName: 'Chi nhanh Quan 1',
      toWorkLocationId: LOC_2,
      toWorkLocationCode: 'Q7',
      toWorkLocationName: 'Chi nhanh Quan 7',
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
    employerCostVnd: '136000000',
    momDeltaVnd: '18375000',
    momDeltaPct: '13.51',
  },
  deterministicChecks: [
    {
      code: 'branch_labor_cost_spike',
      severity: 'warn',
      count: 1,
      aliases: ['B1'],
      summaryVi: 'Chi nhanh Quan 1 tang 20.49% chi phi nhan su so voi thang truoc.',
      summaryEn: 'Branch Q1 employer cost increased 20.49% vs prior month.',
      llmCost: 0,
    },
  ],
};

const SAMPLE_SELF_ATTENDANCE_PAY: HrSelfAttendancePayResult = {
  month: '2026-12',
  asOfDate: '2026-12-20',
  employeeId: EMP_1,
  legalEntityId: LE_ID,
  metrics: {
    standardDays: '26',
    workedDays: '18',
    paidLeaveDays: '0',
    unpaidLeaveDays: '0',
    lateCount: 1,
    earlyLeaveCount: 0,
    missingCheckoutCount: 0,
  },
  attendanceBonus: {
    policyId: POL_1,
    policyName: 'Thuong Chuyen can chuan',
    policyScope: 'org_default',
    bonusAmount: '500000',
    thresholds: {
      maxLateCount: 1,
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
      allowanceId: ALLOW_1,
      code: 'lunch',
      label: 'Phu cap an trua theo ngay cong',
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

describe('HR Stage 39A Slice 3 Web UI (#10361)', () => {
  beforeEach(() => cache.current.clear());

  it('computes exact decimal.js per-worked-day lunch allowance preview with 1,200,000 VND monthly PIT cap and day cap', () => {
    // 50,000 VND/day * 26 worked days = 1,300,000 VND -> 1,200,000 PIT-exempt + 100,000 taxable
    const overCap = computePerWorkedDayAllowancePreview({
      code: 'lunch',
      dailyRateStr: '50000',
      dailyExemptStr: '',
      standardWorkingDaysStr: '26',
      prorateCapDaysStr: '',
      refMonth: '2026-12',
    });
    expect(overCap.valid).toBe(true);
    expect(overCap.effectiveDays).toBe('26');
    expect(overCap.cappedByDays).toBe(false);
    expect(overCap.estimatedMonthlyTotal).toBe('1300000');
    expect(overCap.capLimit).toBe('1200000');
    expect(overCap.exemptAmount).toBe('1200000');
    expect(overCap.taxableAmount).toBe('100000');
    expect(overCap.capExceeded).toBe(true);

    // Capped at 22 days: 50,000 * 22 = 1,100,000 VND -> 1,100,000 PIT-exempt + 0 taxable
    const capped = computePerWorkedDayAllowancePreview({
      code: 'lunch',
      dailyRateStr: '50000',
      dailyExemptStr: '',
      standardWorkingDaysStr: '26',
      prorateCapDaysStr: '22',
      refMonth: '2026-12',
    });
    expect(capped.valid).toBe(true);
    expect(capped.effectiveDays).toBe('22');
    expect(capped.cappedByDays).toBe(true);
    expect(capped.estimatedMonthlyTotal).toBe('1100000');
    expect(capped.exemptAmount).toBe('1100000');
    expect(capped.taxableAmount).toBe('0');
    expect(capped.capExceeded).toBe(false);

    // Non-lunch capped code (phone, statutory cap 1,000,000 VND/month) with blank dailyExemptStr defaults to statutory cap like backend
    const phoneBlankExempt = computePerWorkedDayAllowancePreview({
      code: 'phone',
      dailyRateStr: '50000',
      dailyExemptStr: '',
      standardWorkingDaysStr: '26',
      prorateCapDaysStr: '',
      refMonth: '2026-12',
    });
    expect(phoneBlankExempt.valid).toBe(true);
    expect(phoneBlankExempt.estimatedMonthlyTotal).toBe('1300000');
    expect(phoneBlankExempt.capLimit).toBe('1000000');
    expect(phoneBlankExempt.exemptAmount).toBe('1000000');
    expect(phoneBlankExempt.taxableAmount).toBe('300000');
    expect(phoneBlankExempt.capExceeded).toBe(true);
  });

  it('renders HrRecurringAllowancesPanel with calcBasis toggle, prorateCapDays, and per-worked-day PIT split preview', () => {
    const sampleRow: HrRecurringAllowanceView = {
      id: ALLOW_1,
      legalEntityId: LE_ID,
      employeeId: EMP_1,
      employeeName: 'Nguyen Van An',
      code: 'lunch',
      label: 'Phu cap an trua theo ngay cong',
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

    const htmlVi = wrap(
      <HrRecurringAllowancesPanel
        initialCalcBasis="per_worked_day"
        standardWorkingDays="26"
        employeesOverride={[{ id: EMP_1, name: 'Nguyen Van An' }]}
        allowancesOverride={[sampleRow]}
      />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="hr-allowance-calc-basis"');
    expect(htmlVi).toContain('data-testid="hr-allowance-prorate-cap-days"');
    expect(htmlVi).toContain('data-testid="hr-allowance-per-day-preview"');
    expect(htmlVi).toContain('data-testid="hr-allowance-per-day-pit-split"');
    expect(htmlVi).toContain('data-testid="hr-allowance-row-basis"');
    expect(htmlVi).toContain('1.200.000');
    expect(htmlVi).toContain('100.000');
  });

  it('renders HrAttendancePayPanel hiding branch picker when 0 branches exist, showing preview states, and enforcing #1210', () => {
    const noBranchHtml = wrap(
      <HrAttendancePayPanel
        runId={RUN_ID}
        legalEntityId={LE_ID}
        month="2026-12"
        draft={true}
        policiesOverride={SAMPLE_POLICIES}
        previewOverride={SAMPLE_PREVIEW}
        workLocationsOverride={[]}
        departmentsOverride={[]}
        lyBriefOverride={buildDeterministicAttendancePayPanelBrief(SAMPLE_PREVIEW, 'vi', (v) => `${v} d`)}
      />,
      'vi',
    );
    expect(noBranchHtml).not.toContain('data-testid="hr-attendance-policy-branch-field"');
    expect(noBranchHtml).toContain('data-testid="hr-attendance-pay-deterministic-checks"');
    expect(noBranchHtml).toContain('data-testid="hr-attendance-pay-ly-tainted-badge"');
    expect(noBranchHtml).toContain('data-testid="hr-attendance-pay-ly-fallback-badge"');
    expect(noBranchHtml).toContain('data-testid="hr-att-pay-status-qualified"');
    expect(noBranchHtml).toContain('data-testid="hr-att-pay-status-near_miss"');
    expect(noBranchHtml).toContain('data-testid="hr-att-pay-meal-cap-badge"');
    expect(noBranchHtml).toContain('data-testid="hr-attendance-pay-reset-override"');
    expect(noBranchHtml).toContain('data-testid="hr-attendance-pay-sync-btn"');
    // Strict #1210 guard: zero "Hỏi Ly" / "Ask Ly" in rendered HTML.
    expect(noBranchHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    // When branches exist, branch scope picker renders cleanly.
    const withBranchHtml = wrap(
      <HrAttendancePayPanel
        runId={RUN_ID}
        legalEntityId={LE_ID}
        month="2026-12"
        draft={false}
        policiesOverride={SAMPLE_POLICIES}
        previewOverride={{ ...SAMPLE_PREVIEW, runStatus: 'approved' }}
        workLocationsOverride={SAMPLE_LOCATIONS}
        departmentsOverride={[]}
      />,
      'en',
    );
    expect(withBranchHtml).toContain('data-testid="hr-attendance-policy-branch-field"');
    expect(withBranchHtml).toContain('data-testid="hr-attendance-pay-locked-notice"');
    expect(withBranchHtml).not.toContain('data-testid="hr-attendance-pay-sync-btn"');
    expect(withBranchHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
  });

  it('hides HrBranchPayrollCostPanel for non-owner/admin, 0 branches, and 403 errors; renders full table and XLSX export for owner/admin', () => {
    // Non-owner/admin -> completely hidden
    const memberHtml = wrap(
      <HrBranchPayrollCostPanel isOwnerOrAdmin={false} dataOverride={SAMPLE_BRANCH_COST} />,
      'vi',
    );
    expect(memberHtml).toBe('');

    // Zero configured branches in single-entity org -> completely hidden (zero-setup single-location cleanliness)
    const noBranchesHtml = wrap(
      <HrBranchPayrollCostPanel
        isOwnerOrAdmin={true}
        dataOverride={{ ...SAMPLE_BRANCH_COST, hasBranches: false, branches: [] }}
      />,
      'vi',
    );
    expect(noBranchesHtml).toBe('');

    // Multi-entity org where the currently selected entity has 0 branches keeps entity selector reachable
    const multiEntityNoBranchesHtml = wrap(
      <HrBranchPayrollCostPanel
        isOwnerOrAdmin={true}
        entitiesOverride={[
          { id: LE_ID, name: 'Cong ty A' },
          { id: '00000000-0000-4000-8000-000000000002', name: 'Cong ty B' },
        ]}
        dataOverride={{ ...SAMPLE_BRANCH_COST, hasBranches: false, branches: [] }}
      />,
      'vi',
    );
    expect(multiEntityNoBranchesHtml).toContain('data-testid="hr-branch-cost-entity-select"');
    expect(multiEntityNoBranchesHtml).toContain('Cong ty B');

    // 403 forbidden error -> fail closed
    const forbiddenHtml = wrap(
      <HrBranchPayrollCostPanel isOwnerOrAdmin={true} errorOverride={{ status: 403, code: 'FORBIDDEN' }} />,
      'vi',
    );
    expect(forbiddenHtml).toBe('');

    // Owner/admin with multi-branch data
    const ownerHtml = wrap(
      <HrBranchPayrollCostPanel isOwnerOrAdmin={true} runId={RUN_ID} dataOverride={SAMPLE_BRANCH_COST} />,
      'vi',
    );
    expect(ownerHtml).toContain('data-testid="hr-branch-payroll-cost-panel"');
    expect(ownerHtml).toContain('data-testid="hr-branch-cost-export-btn"');
    expect(ownerHtml).toContain('data-testid="hr-branch-cost-row"');
    expect(ownerHtml).toContain('data-testid="hr-branch-cost-mom-badge"');
    expect(ownerHtml).toContain('data-testid="hr-branch-floater-transfers"');
    expect(ownerHtml).toContain('data-testid="hr-branch-cost-check-branch_labor_cost_spike"');
    expect(ownerHtml).toContain('Chi nhanh Quan 1');
    expect(ownerHtml).toContain('Chi nhanh Quan 7');

    // Legacy approved run without snapshot displays clean notice
    const legacyHtml = wrap(
      <HrBranchPayrollCostPanel
        isOwnerOrAdmin={true}
        runId={RUN_ID}
        dataOverride={{ ...SAMPLE_BRANCH_COST, legacySnapshotMissing: true }}
      />,
      'en',
    );
    expect(legacyHtml).toContain('data-testid="hr-branch-cost-legacy-notice"');

    expect(formatMomPctBadge('20.49')).toBe('+20.49%');
    expect(formatMomPctBadge('-5.50')).toBe('-5.50%');
    expect(formatMomPctBadge('0')).toBe('0%');
    expect(formatSignedVndDelta((v) => `${v} VND`, '500000')).toBe('+500000 VND');
    expect(formatSignedVndDelta((v) => `${v} VND`, '-500000')).toBe('-500000 VND');
  });

  it('hides HrSelfAttendancePayCard when no policy or per-day allowance applies and renders progress when active', () => {
    const emptySelf: HrSelfAttendancePayResult = {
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
    };
    expect(wrap(<HrSelfAttendancePayCard dataOverride={emptySelf} />, 'vi')).toBe('');

    const activeHtml = wrap(<HrSelfAttendancePayCard dataOverride={SAMPLE_SELF_ATTENDANCE_PAY} />, 'vi');
    expect(activeHtml).toContain('data-testid="hr-self-attendance-pay-card"');
    expect(activeHtml).toContain('data-testid="hr-self-chuyen-can-status"');
    expect(activeHtml).toContain('data-testid="hr-self-chuyen-can-margins"');
    expect(activeHtml).toContain('data-testid="hr-self-meal-pit-cap-progress"');
    expect(activeHtml).toContain('data-testid="hr-self-per-day-allowance-row"');
    expect(computeMealCapProgressPct('900000', '1200000')).toBe(75);
    expect(computeMealCapProgressPct('1500000', '1200000')).toBe(100);

    // When meal cap is exceeded alongside another taxable per-day allowance, meal hint shows meal excess (100,000), not total taxable (600,000).
    const mealOverCapHtml = wrap(
      <HrSelfAttendancePayCard
        dataOverride={{
          ...SAMPLE_SELF_ATTENDANCE_PAY,
          perWorkedDayTotals: {
            accruedTotal: '1800000',
            taxExemptTotal: '1200000',
            taxableTotal: '600000',
            mealCapMonthlyLimit: '1200000',
            mealAccruedAmount: '1300000',
            mealTaxExemptUsed: '1200000',
            mealCapRemaining: '0',
            mealCapExceeded: true,
          },
        }}
      />,
      'vi',
    );
    expect(mealOverCapHtml).toContain('data-testid="hr-self-meal-cap-exceeded-badge"');
    expect(mealOverCapHtml).toContain('100.000');
    expect(mealOverCapHtml).not.toContain('600.000');
  });

  it('routes VyTasksRail S39A watches cleanly to /hr/payroll?tab=... and preserves S39A payroll line inputs', () => {
    const labels: HrWatchLabels = {
      ownerName: 'Ly',
      title: (id) => `title:${id}`,
      count: (count) => `${count} items`,
      due: (date) => `Due ${date}`,
      noDue: 'No due',
      sourceType: 'HR',
      openStep: 'Open',
    };
    const items: HrActionFeedItem[] = [
      {
        id: 'chuyen-can-near-miss',
        category: 'chuyen_can_near_miss',
        bucket: 'attention',
        count: 2,
        dueDate: null,
        daysRemaining: null,
        href: '/hr/payroll',
        tabHint: 'attendance_pay',
        severity: 'warn',
      },
      {
        id: 'branch-cost-spike',
        category: 'branch_cost_spike',
        bucket: 'attention',
        count: 1,
        dueDate: null,
        daysRemaining: null,
        href: '/hr/payroll',
        tabHint: 'branch_cost',
        severity: 'warn',
      },
    ];
    expect(hrWatchStatus(items[0]!)).toBe('readyForReview');
    expect(hrWatchStatus(items[1]!)).toBe('readyForReview');
    expect(hrWatchHref(items[0]!)).toBe('/hr/payroll?tab=attendance_pay');
    expect(hrWatchHref(items[1]!)).toBe('/hr/payroll?tab=branch_cost');

    const tasks = hrWatchesToTasks(items, labels);
    expect(tasks.map((t) => t.href)).toEqual([
      '/hr/payroll?tab=attendance_pay',
      '/hr/payroll?tab=branch_cost',
    ]);

    expect(resolvePayrollTabParam('?tab=attendance_pay')).toBe('attendance_pay');
    expect(resolvePayrollTabParam('?tab=branch_cost')).toBe('branch_cost');
    expect(resolvePayrollTabParam('?view=attendance_pay')).toBe('attendance_pay');
    expect(resolvePayrollTabParam('?tab=unknown')).toBe('payroll');

    const lineState = stateOf({
      attendanceBonus: '500000',
      attendanceBonusFromPolicy: true,
      attendanceWorkedDays: '26',
    });
    expect(lineState.rest.attendanceBonus).toBe('500000');
    expect(lineState.rest.attendanceBonusFromPolicy).toBe(true);
    expect(lineState.rest.attendanceWorkedDays).toBe('26');
  });

  it('maintains 100% VI/EN i18n parity for S39A keys with zero em/en dashes and zero #1210 violations', () => {
    const namespaces = [
      ['hrPayroll.tabs', viMessages.hrPayroll.tabs, en.hrPayroll.tabs],
      ['hrPayroll.attendancePay', viMessages.hrPayroll.attendancePay, en.hrPayroll.attendancePay],
      ['hrPayroll.branchCost', viMessages.hrPayroll.branchCost, en.hrPayroll.branchCost],
      ['hrMy.attendancePay', viMessages.hrMy.attendancePay, en.hrMy.attendancePay],
    ] as const;

    for (const [name, viNs, enNs] of namespaces) {
      const viLeaves = collectLeafStrings(viNs);
      const enLeaves = collectLeafStrings(enNs);
      expect(Object.keys(viLeaves).sort(), `${name} key parity`).toEqual(Object.keys(enLeaves).sort());

      for (const [key, val] of [...Object.entries(viLeaves), ...Object.entries(enLeaves)]) {
        expect(val.trim().length, `${name}.${key} non-empty`).toBeGreaterThan(0);
        expect(val, `${name}.${key} no em/en dash or angle brackets`).not.toMatch(/[\u2013\u2014<>]/);
        expect(val, `${name}.${key} no hardcoded Ly/Vy`).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly)(?![\p{L}\p{N}_])/u);
        expect(val.normalize('NFC'), `${name}.${key} no assistant/tro ly`).not.toMatch(/assistant|trợ lý/i);
        expect(val.normalize('NFC'), `${name}.${key} no Hoi/Ask finance button`).not.toMatch(/hỏi\s*\{finance\}|ask\s*\{finance\}/i);
      }
    }
  });
});
