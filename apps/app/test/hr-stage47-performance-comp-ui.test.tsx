// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-4 (#13213): UI SSR, decimal.js helpers, budget/no-budget envelope bar,
// AI-off deterministic 4-check strip + rule-based brief, VN & Global parity, proposed result
// R3 MFA + eSign addendum handoff + Payroll links, Vy deep-links, HrRaiseSimulatorPanel
// non-blocking Stage 47/43 banner, zero em dashes, and zero coworker chat buttons.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrEmployee,
  HrJobPayChangeView,
  HrPerformanceCompBriefResult,
  HrPerformanceCompCycleWorkbenchResult,
  HrPerformanceCompProposeResult,
  HrPerformanceCompSimulateResult,
  LegalEntity,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  HR_PERF_COMP_WATCH_HREFS,
  hrPerfCompWatchHref,
  hrTodayWatchHref,
} from '../src/lib/vy-hr-watches.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'sign'] }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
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
        performanceComp: {
          cycleWorkbench: vi.fn(),
          simulate: vi.fn(),
          propose: vi.fn(),
          brief: vi.fn(),
        },
        jobPayChange: {
          approve: vi.fn(),
          reject: vi.fn(),
          cancel: vi.fn(),
          applyDue: vi.fn(),
        },
        addendum: {
          issue: vi.fn(),
          esign: { link: vi.fn() },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) => (e as { code?: unknown } | null)?.code === 'STEP_UP_REQUIRED',
    getCurrentOrg: () => 'acme',
  };
});

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: () => null,
}));

vi.mock('../src/components/hr-contract-sign-handoff.tsx', () => ({
  HrContractSignHandoff: () => null,
}));

const {
  HrPerfCompBudgetBar,
  HrPerfCompChecksAndBrief,
  HrPerformanceCompWorkbench,
  buildHrScopedHref,
  buildStagedAllowanceUpsert,
  computeBudgetEnvelopePct,
  computeMeritTargetAmount,
  filterActiveAllowancesForBoundary,
  formatAllowanceAmountForEdit,
  hasEffectiveTermMismatch,
  mergeStagedAllowanceChange,
  parseAllowanceCapDays,
  perfCompAddendumCanState,
  resolvePerfCompPayrollBoundary,
  stagedHasBoundaryConflict,
} = await import('../src/components/hr/hr-performance-comp-workbench.tsx');
const { HrRaiseSimulatorPanel } = await import('../src/components/hr-stage8c-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const CYCLE_ID = '00000000-0000-7000-8000-000000004710';
const LE_ID = '00000000-0000-7000-8000-000000004711';
const RP_1 = '00000000-0000-7000-8000-000000004712';
const EMP_1 = '00000000-0000-7000-8000-000000004713';
const DEPT_1 = '00000000-0000-7000-8000-000000004714';
const CHANGE_1 = '00000000-0000-7000-8000-000000004715';
const ADDENDUM_1 = '00000000-0000-7000-8000-000000004716';
const BONUS_1 = '00000000-0000-7000-8000-000000004717';
const PLAN_1 = '00000000-0000-7000-8000-000000004718';
const ALLOW_1 = '00000000-0000-7000-8000-000000004719';

const ENTITIES: LegalEntity[] = [
  {
    id: LE_ID,
    name: 'Ludy Vietnam Co., Ltd.',
    kind: 'company',
    taxCode: '0312345678',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const EMPLOYEE_OVERRIDE = {
  id: EMP_1,
  legalEntityId: LE_ID,
  displayName: 'Nguyễn Minh Anh',
  departmentId: DEPT_1,
  departmentName: 'Engineering',
  homeLocationId: null,
  jobTitle: 'Senior Engineer',
  status: 'active',
  endedOn: null,
  address: null,
  birthDate: null,
  erased: false,
  current: {
    id: '00000000-0000-7000-8000-000000004720',
    effectiveFrom: '2026-01-01',
    contractType: 'indefinite',
    payBasis: 'monthly',
    baseWage: '20000000',
    hourlyRate: null,
    pieceRate: null,
  },
  employments: [],
} as unknown as HrEmployee;

function makeWorkbench(
  pack: 'vn' | 'global',
  withBudget: boolean,
): HrPerformanceCompCycleWorkbenchResult {
  const currency = pack === 'vn' ? 'VND' : 'USD';
  return {
    cycleId: CYCLE_ID,
    cycleTitle: 'Q4 2026 Review',
    periodLabel: '2026-Q4',
    okrQuarter: '2026-Q4',
    legalEntityId: LE_ID,
    localizationPack: pack,
    currency,
    budgetSummary: withBudget
      ? {
          periodMonth: '2027-01',
          scopeType: 'org',
          capAmount: pack === 'vn' ? '100000000' : '25000.00',
          currentCommittedMonthly: pack === 'vn' ? '82000000' : '19500.00',
          headroomAmount: pack === 'vn' ? '18000000' : '5500.00',
        }
      : null,
    items: [
      {
        reviewParticipantId: RP_1,
        employeeId: EMP_1,
        employeeName: 'Nguyễn Minh Anh',
        legalEntityId: LE_ID,
        departmentId: DEPT_1,
        departmentName: 'Engineering',
        jobTitle: 'Senior Engineer',
        stepStatus: 'finalized',
        finalRatingBand: 'exceeds',
        finalOutcome: 'commend',
        finalizedAt: '2026-12-20T09:00:00.000Z',
        okrCount: 3,
        okrAvgProgressPct: '92.5',
        currency,
        payBasis: 'monthly',
        currentBaseWage: pack === 'vn' ? '20000000' : '4000.00',
        currentHourlyRate: null,
        currentPieceRate: null,
        activeAllowances: [
          {
            id: ALLOW_1,
            code: 'lunch',
            label: pack === 'vn' ? 'Phụ cấp ăn trưa' : 'Meal stipend',
            amount: pack === 'vn' ? '730000' : '150.00',
            taxExemptAmount: pack === 'vn' ? '730000' : '0.00',
            calcBasis: 'flat_monthly',
            prorateCapDays: null,
            namedInContract: true,
            effectiveFrom: '2026-01-01',
            effectiveTo: null,
          },
        ],
        activeAllowanceMonthlyTotal: pack === 'vn' ? '730000' : '150.00',
        linkedChange: null,
        linkedBonus: null,
      },
    ],
  };
}

function makeSimulation(
  pack: 'vn' | 'global',
  exceedsCap = false,
): HrPerformanceCompSimulateResult {
  const currency = pack === 'vn' ? 'VND' : 'USD';
  const beforeBase = pack === 'vn' ? '20000000' : '4000.00';
  const afterBase = pack === 'vn' ? '22000000' : '4400.00';
  return {
    reviewParticipantId: RP_1,
    employeeId: EMP_1,
    legalEntityId: LE_ID,
    localizationPack: pack,
    currency,
    effectiveOn: '2027-01-01',
    payrollEffectiveMonth: '2027-01',
    bonusPeriodMonth: '2027-01',
    isMidMonth: false,
    midMonthProRataDelta: '0',
    hasPayChange: true,
    hasAllowanceChange: true,
    hasBonusProposal: true,
    requiresStepUpMfa: true,
    payDeltaPct: '10.00',
    oneTimeBonusAmount: pack === 'vn' ? '5000000' : '500.00',
    allowanceMonthlyBefore: pack === 'vn' ? '730000' : '150.00',
    allowanceMonthlyAfter: pack === 'vn' ? '1000000' : '200.00',
    allowanceMonthlyDelta: pack === 'vn' ? '270000' : '50.00',
    before: {
      payBasis: 'monthly',
      baseWage: beforeBase,
      hourlyRate: null,
      pieceRate: null,
      gross: pack === 'vn' ? '20730000' : '4150.00',
      employeeDeductions: pack === 'vn' ? '2100000' : '200.00',
      taxWithholding: pack === 'vn' ? '500000' : '450.00',
      net: pack === 'vn' ? '18130000' : '3500.00',
      employerStatutoryCost: pack === 'vn' ? '4700000' : '0.00',
      totalEmployerCost: pack === 'vn' ? '25430000' : '4150.00',
    },
    after: {
      payBasis: 'monthly',
      baseWage: afterBase,
      hourlyRate: null,
      pieceRate: null,
      gross: pack === 'vn' ? '23000000' : '4600.00',
      employeeDeductions: pack === 'vn' ? '2310000' : '220.00',
      taxWithholding: pack === 'vn' ? '690000' : '510.00',
      net: pack === 'vn' ? '20000000' : '3870.00',
      employerStatutoryCost: pack === 'vn' ? '5170000' : '0.00',
      totalEmployerCost: pack === 'vn' ? '28170000' : '4600.00',
    },
    deltas: {
      gross: pack === 'vn' ? '2270000' : '450.00',
      employeeDeductions: pack === 'vn' ? '210000' : '20.00',
      taxWithholding: pack === 'vn' ? '190000' : '60.00',
      net: pack === 'vn' ? '1870000' : '370.00',
      employerStatutoryCost: pack === 'vn' ? '470000' : '0.00',
      totalEmployerCost: pack === 'vn' ? '2740000' : '450.00',
    },
    budgetImpact: {
      planId: PLAN_1,
      scopeType: 'org',
      fiscalYear: 2027,
      periodMonth: '2027-01',
      capAmount: pack === 'vn' ? '100000000' : '25000.00',
      currentCommittedMonthly: pack === 'vn' ? '82000000' : '19500.00',
      proposedMonthlyIncrease: pack === 'vn' ? '2740000' : '450.00',
      oneTimeBonusAmount: pack === 'vn' ? '5000000' : '500.00',
      projectedTotal: exceedsCap ? '105000000' : pack === 'vn' ? '89740000' : '20450.00',
      headroomAfter: exceedsCap ? '-5000000' : pack === 'vn' ? '10260000' : '4550.00',
      exceedsCap,
      employerBurdenIncluded: true,
    },
    hasActiveProposal: false,
    hasActiveBonus: false,
    lockedPayrollMonths: [],
  };
}

function makeBriefAiOff(pack: 'vn' | 'global'): HrPerformanceCompBriefResult {
  return {
    reviewParticipantId: RP_1,
    localizationPack: pack,
    currency: pack === 'vn' ? 'VND' : 'USD',
    effectiveOn: '2027-01-01',
    payrollEffectiveMonth: '2027-01',
    checks: [
      {
        code: 'duplicate_or_active_proposal',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Chưa có đề xuất trùng.',
        summaryEn: 'No duplicate active proposal.',
      },
      {
        code: 'budget_cap_impact',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: ['D1'],
        summaryVi: 'Nằm trong hạn mức ngân sách.',
        summaryEn: 'Within configured budget cap.',
      },
      {
        code: 'compensation_guardrail',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: ['E1'],
        summaryVi: 'Đạt ngưỡng lương an toàn.',
        summaryEn: 'Passes compensation guardrails.',
      },
      {
        code: 'mid_month_or_payroll_lock',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Hiệu lực đầu tháng, kỳ lương chưa khóa.',
        summaryEn: 'Starts on the 1st; payroll month is unlocked.',
      },
    ],
    summary: 'Rule-based summary with zero PII.',
    highlights: ['Proposed pay increase is 10.00%.'],
    nextActions: ['Submit for R3 MFA approval.'],
    ai: { ok: false, reason: 'off' },
    tainted: true,
    humanApprovalRequired: true,
  };
}

function makeProposedChange(): HrJobPayChangeView {
  return {
    id: CHANGE_1,
    employeeId: EMP_1,
    legalEntityId: LE_ID,
    changeKind: 'raise',
    effectiveOn: '2027-01-01',
    status: 'pending_approval',
    currency: 'VND',
    previousJobTitle: 'Senior Engineer',
    newJobTitle: null,
    previousDepartmentId: DEPT_1,
    newDepartmentId: null,
    previousHomeLocationId: null,
    newHomeLocationId: null,
    previousManagerEmployeeId: null,
    newManagerEmployeeId: null,
    previousPayBasis: 'monthly',
    newPayBasis: 'monthly',
    previousBaseWage: '20000000',
    newBaseWage: '22000000',
    previousHourlyRate: null,
    newHourlyRate: null,
    previousPieceRate: null,
    newPieceRate: null,
    reasonCode: null,
    note: 'Q4 merit review',
    decisionNote: null,
    contractAddendumId: ADDENDUM_1,
    reviewParticipantId: RP_1,
    allowanceChanges: null,
    appliedEmploymentId: null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    appliedBy: null,
    appliedAt: null,
    cancelledBy: null,
    cancelledAt: null,
    createdBy: null,
    createdAt: '2026-12-27T05:00:00.000Z',
    updatedAt: '2026-12-27T05:00:00.000Z',
  };
}

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (typeof obj !== 'object' || obj === null) return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    out.push(...collectKeys(v, next));
  }
  return out.sort();
}

describe('Stage 47 S47-4 performance compensation workbench UI (#13213)', () => {
  beforeEach(() => cache.current.clear());

  it('computes merit target amounts and budget utilization using decimal.js without float drift', () => {
    expect(computeMeritTargetAmount('20000000', '10', 0)).toBe('22000000');
    expect(computeMeritTargetAmount('28846', '7.5', 0)).toBe('31009');
    expect(computeMeritTargetAmount('15.25', '10', 2)).toBe('16.78');
    expect(computeMeritTargetAmount('1000.005', '10', 3)).toBe('1100.006');
    expect(computeMeritTargetAmount('0.10', '20', 2)).toBe('0.12');
    expect(computeMeritTargetAmount('4000.00', '7.5', 2)).toBe('4300.00');
    expect(computeMeritTargetAmount('1000', '-100', 0)).toBeNull();
    expect(computeMeritTargetAmount('1000', '250', 0)).toBeNull();
    expect(computeMeritTargetAmount('1000', 'abc', 0)).toBeNull();
    expect(computeMeritTargetAmount(null, '10', 0)).toBeNull();

    expect(computeBudgetEnvelopePct('82000000', '100000000')).toEqual({
      pct: 82,
      clampedPct: 82,
      exceeds: false,
    });
    expect(computeBudgetEnvelopePct('105000000', '100000000')).toEqual({
      pct: 105,
      clampedPct: 100,
      exceeds: true,
    });
    expect(computeBudgetEnvelopePct('500', '0')).toEqual({
      pct: 100,
      clampedPct: 100,
      exceeds: true,
    });
  });

  it('builds safe org-prefixed HR hrefs and rejects unsafe inputs', () => {
    expect(buildHrScopedHref('acme', '/hr/payroll')).toBe('/acme/hr/payroll');
    expect(buildHrScopedHref(undefined, '/hr/employees?tab=records&section=appraisals')).toBe(
      '/hr/employees?tab=records&section=appraisals',
    );
    expect(buildHrScopedHref('acme', 'https://evil.example/hr')).toBe('/hr');
    expect(buildHrScopedHref('acme/bad', '/hr/payroll')).toBe('/hr/payroll');
  });

  it('keeps addendum PDF gating restricted to monthly VND pay changes', () => {
    expect(perfCompAddendumCanState(makeSimulation('vn'))).toBe(true);
    expect(perfCompAddendumCanState(makeSimulation('global'))).toBe(false);
  });

  it('maps hr-perf-comp-* Vy watches to canonical Stage 43 queues and guards prototypes', () => {
    expect(HR_PERF_COMP_WATCH_HREFS['hr-perf-comp-pending-proposal']).toBe(
      '/hr/employees?tab=approvals&section=job_pay_changes',
    );
    expect(HR_PERF_COMP_WATCH_HREFS['hr-perf-comp-unsigned-addendum']).toBe(
      '/hr/employees?tab=directory&filter=scheduled_changes',
    );
    expect(hrPerfCompWatchHref('hr-perf-comp-pending-proposal')).toBe(
      '/hr/employees?tab=approvals&section=job_pay_changes',
    );
    expect(hrTodayWatchHref('hr-perf-comp-unsigned-addendum')).toBe(
      '/hr/employees?tab=directory&filter=scheduled_changes',
    );
    expect(hrPerfCompWatchHref('toString')).toBeNull();
    expect(hrPerfCompWatchHref('constructor')).toBeNull();
    expect(hrPerfCompWatchHref('__proto__')).toBeNull();
  });

  it('renders VN workbench with budget envelope, over-cap state, AI-off 4-check strip, and zero coworker chat buttons', () => {
    const html = wrap(
      <HrPerformanceCompWorkbench
        cycleId={CYCLE_ID}
        cycleTitle="Q4 2026 Review"
        entities={ENTITIES}
        orgSlug="acme"
        signEnabled={true}
        workbenchOverride={makeWorkbench('vn', true)}
        simulationOverride={makeSimulation('vn', true)}
        briefOverride={makeBriefAiOff('vn')}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="hr-perf-comp-workbench"');
    expect(html).toContain('data-testid="hr-perf-comp-entity-badge"');
    expect(html).not.toContain('data-testid="hr-perf-comp-entity-filter"');
    expect(html).toContain('data-testid="hr-perf-comp-budget-bar"');
    expect(html).toContain('data-exceeds="true"');
    expect(html).toContain('92.5% (3)');
    expect(html).toContain('data-pack="vn"');
    expect(html).toContain('data-testid="hr-perf-comp-impact-employerStatutoryCost"');
    expect(html).toContain('data-testid="hr-perf-comp-mfa-badge"');
    expect(html).toContain('data-testid="hr-perf-comp-check-duplicate_or_active_proposal"');
    expect(html).toContain('data-testid="hr-perf-comp-check-budget_cap_impact"');
    expect(html).toContain('data-testid="hr-perf-comp-check-compensation_guardrail"');
    expect(html).toContain('data-testid="hr-perf-comp-check-mid_month_or_payroll_lock"');
    expect(html).toContain('data-testid="hr-perf-comp-brief-ai-off"');
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly|Chat với Ly|Chat with Ly/i);
    expect(html).not.toContain('\u2014');
  });

  it('renders Global USD workbench gracefully with no budget configured', () => {
    const html = wrap(
      <HrPerformanceCompWorkbench
        cycleId={CYCLE_ID}
        workbenchOverride={makeWorkbench('global', false)}
        simulationOverride={{ ...makeSimulation('global', false), budgetImpact: null }}
        briefOverride={makeBriefAiOff('global')}
      />,
      'en',
    );
    expect(html).toContain('data-testid="hr-perf-comp-budget-none"');
    expect(html).toContain('data-pack="global"');
    expect(html).not.toContain('data-testid="hr-perf-comp-impact-employerStatutoryCost"');
    expect(html).toContain('data-testid="hr-perf-comp-impact-totalEmployerCost"');
    expect(html).toContain('data-testid="hr-perf-comp-brief-result"');
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly|Chat với Ly|Chat with Ly/i);
  });

  it('renders budget bar and checks strip standalone helpers', () => {
    const noBudgetHtml = wrap(
      <HrPerfCompBudgetBar budgetSummary={null} budgetImpact={null} currency="USD" />,
      'en',
    );
    expect(noBudgetHtml).toContain('hr-perf-comp-budget-none');

    const checksHtml = wrap(
      <HrPerfCompChecksAndBrief
        checks={makeBriefAiOff('global').checks}
        briefResult={makeBriefAiOff('global')}
        briefPending={false}
        locale="en"
      />,
      'en',
    );
    expect(checksHtml).toContain('0 LLM cost');
  });

  it('preserves namedInContract, effectiveTo, and locale capDays when staging allowance edits and rejects invalid inputs', () => {
    expect(parseAllowanceCapDays('26,5')).toBe('26.5');
    expect(parseAllowanceCapDays('31')).toBe('31');
    expect(parseAllowanceCapDays('0')).toBeNull();
    expect(parseAllowanceCapDays('32')).toBeNull();
    expect(parseAllowanceCapDays('abc')).toBeNull();

    const edited = buildStagedAllowanceUpsert({
      allowanceId: ALLOW_1,
      code: 'transport',
      label: 'Fuel stipend',
      amountRaw: '50000',
      exemptRaw: '20000',
      namedInContract: false,
      calcBasis: 'per_worked_day',
      capDaysRaw: '26,5',
      payrollBoundary: '2027-01-01',
      effectiveTo: '2027-06-30',
      currency: 'VND',
      localizationPack: 'vn',
      locale: 'vi',
      defaultLabel: 'Transport',
    });
    expect(edited).toEqual({
      ok: true,
      item: {
        op: 'upsert',
        allowanceId: ALLOW_1,
        code: 'transport',
        label: 'Fuel stipend',
        amount: '50000',
        taxExemptAmount: '20000',
        namedInContract: false,
        calcBasis: 'per_worked_day',
        prorateCapDays: '26.5',
        effectiveTo: '2027-06-30',
      },
    });
    expect('effectiveFrom' in (edited.ok ? edited.item : {})).toBe(false);

    // Replacing an existing allowance edit with a deactivate for the same allowanceId avoids duplicates.
    const replaced = mergeStagedAllowanceChange(
      edited.ok ? [edited.item] : [],
      { op: 'deactivate', allowanceId: ALLOW_1, code: 'transport' },
    );
    expect(replaced).toEqual([{ op: 'deactivate', allowanceId: ALLOW_1, code: 'transport' }]);

    // Different allowanceIds of the same non-other code are kept for deactivates (e.g. end two rows).
    const ALLOW_2 = '00000000-0000-7000-8000-000000004729';
    const keptBoth = mergeStagedAllowanceChange(
      [{ op: 'deactivate', allowanceId: ALLOW_1, code: 'lunch' }],
      { op: 'deactivate', allowanceId: ALLOW_2, code: 'lunch' },
    );
    expect(keptBoth).toHaveLength(2);

    // Staging two upserts with distinct allowanceIds for the same non-other code (e.g. current and future
    // rows) keeps only the latest entry to prevent HR_ALLOWANCE_DUPLICATE_ACTIVE, while leaving unrelated rows intact.
    const ALLOW_3 = '00000000-0000-7000-8000-000000004730';
    const mergedSameCode = mergeStagedAllowanceChange(
      [
        { op: 'upsert', allowanceId: ALLOW_3, code: 'lunch', label: 'Meal', amount: '50', namedInContract: true, calcBasis: 'flat_monthly' },
        { op: 'upsert', allowanceId: ALLOW_2, code: 'phone', label: 'Future phone', amount: '20', namedInContract: true, calcBasis: 'flat_monthly' },
      ],
      { op: 'upsert', allowanceId: ALLOW_1, code: 'phone', label: 'Current phone', amount: '30', namedInContract: true, calcBasis: 'flat_monthly' },
    );
    expect(mergedSameCode).toEqual([
      { op: 'upsert', allowanceId: ALLOW_3, code: 'lunch', label: 'Meal', amount: '50', namedInContract: true, calcBasis: 'flat_monthly' },
      { op: 'upsert', allowanceId: ALLOW_1, code: 'phone', label: 'Current phone', amount: '30', namedInContract: true, calcBasis: 'flat_monthly' },
    ]);

    // Multiple 'other' upsert entries targeting distinct allowanceIds remain allowed.
    const keptOthers = mergeStagedAllowanceChange(
      [{ op: 'upsert', allowanceId: ALLOW_1, code: 'other', label: 'Other A', amount: '10', namedInContract: false, calcBasis: 'flat_monthly' }],
      { op: 'upsert', allowanceId: ALLOW_2, code: 'other', label: 'Other B', amount: '15', namedInContract: false, calcBasis: 'flat_monthly' },
    );
    expect(keptOthers).toHaveLength(2);

    // 3dp/4dp ISO currency (KWD/BHD/CLF) trailing zeros beyond 2 decimals are trimmed on edit load,
    // while non-zero 3rd/4th digits remain preserved so inline validation rejects them explicitly.
    expect(formatAllowanceAmountForEdit('50.000', 'en', 'KWD')).toBe('50');
    expect(formatAllowanceAmountForEdit('50.250', 'en', 'KWD')).toBe('50.25');
    expect(formatAllowanceAmountForEdit('50.200', 'vi', 'KWD')).toBe('50,2');
    expect(formatAllowanceAmountForEdit('0.000', 'en', 'BHD')).toBe('0');
    expect(formatAllowanceAmountForEdit('12.5000', 'en', 'CLF')).toBe('12.5');
    expect(formatAllowanceAmountForEdit('50.125', 'en', 'KWD')).toBe('50.125');
    expect(formatAllowanceAmountForEdit('50.125', 'vi', 'KWD')).toBe('50,125');
    expect(formatAllowanceAmountForEdit('730000.00', 'vi', 'VND')).toBe('730000');
    expect(formatAllowanceAmountForEdit('150.00', 'en', 'USD')).toBe('150.00');

    expect(
      buildStagedAllowanceUpsert({
        allowanceId: ALLOW_1,
        code: 'lunch',
        label: 'Meal',
        amountRaw: formatAllowanceAmountForEdit('50.000', 'en', 'KWD'),
        exemptRaw: '',
        namedInContract: true,
        calcBasis: 'flat_monthly',
        capDaysRaw: '',
        payrollBoundary: '2027-01-01',
        effectiveTo: '',
        currency: 'KWD',
        localizationPack: 'global',
        locale: 'en',
        defaultLabel: 'Meal',
      }),
    ).toMatchObject({ ok: true, item: { amount: '50' } });

    expect(
      buildStagedAllowanceUpsert({
        allowanceId: ALLOW_1,
        code: 'lunch',
        label: 'Meal',
        amountRaw: formatAllowanceAmountForEdit('50.125', 'en', 'KWD'),
        exemptRaw: '',
        namedInContract: true,
        calcBasis: 'flat_monthly',
        capDaysRaw: '',
        payrollBoundary: '2027-01-01',
        effectiveTo: '',
        currency: 'KWD',
        localizationPack: 'global',
        locale: 'en',
        defaultLabel: 'Meal',
      }),
    ).toEqual({ ok: false, error: 'amount' });

    expect(
      buildStagedAllowanceUpsert({
        allowanceId: ALLOW_1,
        code: 'lunch',
        label: 'Meal',
        amountRaw: '700000',
        exemptRaw: '900000',
        namedInContract: true,
        calcBasis: 'flat_monthly',
        capDaysRaw: '',
        payrollBoundary: '2027-01-01',
        effectiveTo: '',
        currency: 'VND',
        localizationPack: 'vn',
        locale: 'vi',
        defaultLabel: 'Meal',
      }),
    ).toEqual({ ok: false, error: 'exempt' });

    expect(
      buildStagedAllowanceUpsert({
        allowanceId: null,
        code: 'lunch',
        label: 'Meal',
        amountRaw: '50000',
        exemptRaw: '',
        namedInContract: true,
        calcBasis: 'per_worked_day',
        capDaysRaw: '35',
        payrollBoundary: '2027-01-01',
        effectiveTo: '',
        currency: 'VND',
        localizationPack: 'vn',
        locale: 'vi',
        defaultLabel: 'Meal',
      }),
    ).toEqual({ ok: false, error: 'capDays' });

    expect(
      buildStagedAllowanceUpsert({
        allowanceId: null,
        code: 'lunch',
        label: 'Meal',
        amountRaw: '500000',
        exemptRaw: '',
        namedInContract: true,
        calcBasis: 'flat_monthly',
        capDaysRaw: '',
        payrollBoundary: '2027-01-01',
        effectiveTo: '2026-12-31',
        currency: 'VND',
        localizationPack: 'vn',
        locale: 'vi',
        defaultLabel: 'Meal',
      }),
    ).toEqual({ ok: false, error: 'dateRange' });
  });

  it('resolves payroll boundaries, excludes ended allowance rows, and flags future-dated term or boundary conflicts', () => {
    expect(resolvePerfCompPayrollBoundary('2027-01-01')).toBe('2027-01-01');
    expect(resolvePerfCompPayrollBoundary('2027-01-15')).toBe('2027-02-01');
    expect(resolvePerfCompPayrollBoundary('2026-12-15')).toBe('2027-01-01');

    const visible = filterActiveAllowancesForBoundary(
      [
        { id: 'old', effectiveTo: '2026-12-31' },
        { id: 'ending-exact', effectiveTo: '2027-01-01' },
        { id: 'open', effectiveTo: null },
      ],
      '2027-01-01',
    );
    expect(visible.map((r) => r.id)).toEqual(['ending-exact', 'open']);

    const simBefore = makeSimulation('vn').before;
    expect(hasEffectiveTermMismatch('monthly', '20000000', simBefore)).toBe(false);
    expect(hasEffectiveTermMismatch('monthly', '20000000.00', simBefore)).toBe(false);
    expect(hasEffectiveTermMismatch('monthly', '25000000', simBefore)).toBe(true);
    expect(hasEffectiveTermMismatch('hourly', '20000000', simBefore)).toBe(true);

    expect(
      stagedHasBoundaryConflict(
        [{ op: 'upsert', code: 'lunch', label: 'Meal', amount: '700000', namedInContract: true, calcBasis: 'flat_monthly', effectiveTo: '2027-01-31' }],
        '2027-02-01',
      ),
    ).toBe(true);
    expect(
      stagedHasBoundaryConflict(
        [{ op: 'upsert', code: 'lunch', label: 'Meal', amount: '700000', namedInContract: true, calcBasis: 'flat_monthly', effectiveTo: '2027-02-01' }],
        '2027-02-01',
      ),
    ).toBe(false);
  });

  it('hides ended allowance rows from the active list and shows lifecycle note on bonus-only monthly VND sims', () => {
    const wb = makeWorkbench('vn', true);
    wb.items[0]!.activeAllowances.push({
      id: '00000000-0000-7000-8000-000000004799',
      code: 'lunch',
      label: 'Ended lunch',
      amount: '500000',
      taxExemptAmount: '500000',
      calcBasis: 'flat_monthly',
      prorateCapDays: null,
      namedInContract: true,
      effectiveFrom: '2020-01-01',
      effectiveTo: '2020-12-31',
    });
    const bonusOnlySim: HrPerformanceCompSimulateResult = {
      ...makeSimulation('vn', false),
      hasPayChange: false,
      hasAllowanceChange: false,
      hasBonusProposal: true,
    };
    const html = wrap(
      <HrPerformanceCompWorkbench
        cycleId={CYCLE_ID}
        workbenchOverride={wb}
        simulationOverride={bonusOnlySim}
      />,
      'vi',
    );
    expect(html).not.toContain('Ended lunch');
    expect(html).toContain('Phụ cấp ăn trưa');
    expect(html).toContain('data-testid="hr-perf-comp-addendum-lifecycle-note"');
    expect(html).not.toContain('data-testid="hr-perf-comp-addendum-vnd-note"');
  });

  it('does not fall back to cycle budget summary once a simulation has no budget plan for its effective month', () => {
    const html = wrap(
      <HrPerformanceCompWorkbench
        cycleId={CYCLE_ID}
        workbenchOverride={makeWorkbench('vn', true)}
        simulationOverride={{ ...makeSimulation('vn', false), budgetImpact: null }}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="hr-perf-comp-budget-none"');
    expect(html).not.toContain('data-testid="hr-perf-comp-budget-bar"');
  });

  it('shows an explicit alert when selected participant is missing from the loaded list', () => {
    const html = wrap(
      <HrPerformanceCompWorkbench
        cycleId={CYCLE_ID}
        workbenchOverride={makeWorkbench('vn', true)}
        initialSelectedParticipantId="00000000-0000-7000-8000-000000009999"
      />,
      'vi',
    );
    expect(html).toContain('data-testid="hr-perf-comp-participant-not-found"');
    expect(html).not.toContain('data-testid="hr-perf-comp-simulator"');
  });

  it('renders proposed result with inline R3 MFA actions, eSign handoff waiting, bonus draft, and Payroll/queue links', () => {
    const proposed: HrPerformanceCompProposeResult = {
      reviewParticipantId: RP_1,
      employeeId: EMP_1,
      legalEntityId: LE_ID,
      change: makeProposedChange(),
      bonusEntry: {
        id: BONUS_1,
        periodMonth: '2027-01',
        amount: '5000000',
        status: 'draft',
        reviewParticipantId: RP_1,
      },
      budgetImpact: makeSimulation('vn', false).budgetImpact,
      allowanceChangeCount: 1,
      contractAddendumId: ADDENDUM_1,
    };
    const html = wrap(
      <HrPerformanceCompWorkbench
        cycleId={CYCLE_ID}
        entities={ENTITIES}
        orgSlug="acme"
        signEnabled={true}
        workbenchOverride={makeWorkbench('vn', true)}
        createdOverride={proposed}
        employeeOverride={EMPLOYEE_OVERRIDE}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="hr-perf-comp-proposed-result"');
    expect(html).toContain('data-testid="hr-perf-comp-result-employee"');
    expect(html).toContain('Nguyễn Minh Anh');
    expect(html).toContain('data-testid="hr-job-pay-change-approve"');
    expect(html).toContain('data-testid="hr-job-pay-change-addendum-waiting"');
    expect(html).toContain('data-testid="hr-perf-comp-bonus-result"');
    expect(html).toContain('href="/acme/hr/payroll"');
    expect(html).toContain('href="/acme/hr/employees?tab=approvals&amp;section=job_pay_changes"');
    expect(html).toContain('href="/acme/hr/employees?tab=directory&amp;filter=scheduled_changes"');
  });

  it('renders non-blocking Stage 47/43 link banner in HrRaiseSimulatorPanel (VI and EN)', () => {
    const viHtml = wrap(<HrRaiseSimulatorPanel orgSlug="acme" />, 'vi');
    expect(viHtml).toContain('data-testid="hr-raise-sim-stage47-banner"');
    expect(viHtml).toContain('href="/acme/hr/employees?tab=records&amp;section=appraisals"');

    const enHtml = wrap(<HrRaiseSimulatorPanel />, 'en');
    expect(enHtml).toContain('data-testid="hr-raise-sim-stage47-link"');
    expect(enHtml).toContain('href="/hr/employees?tab=records&amp;section=appraisals"');
  });

  it('keeps vi/en parity, zero em dashes, and zero coworker chat copy in all new i18n keys', () => {
    const enPerf = enMessages.hrEmployees.appraisal.perfComp;
    const viPerf = viMessages.hrEmployees.appraisal.perfComp;
    expect(collectKeys(viPerf)).toEqual(collectKeys(enPerf));

    const combined = JSON.stringify({
      enPerf,
      viPerf,
      enBanner: {
        a: enMessages.hrPayroll.stage8c.simStage47BannerTitle,
        b: enMessages.hrPayroll.stage8c.simStage47BannerBody,
        c: enMessages.hrPayroll.stage8c.simStage47BannerCta,
      },
      viBanner: {
        a: viMessages.hrPayroll.stage8c.simStage47BannerTitle,
        b: viMessages.hrPayroll.stage8c.simStage47BannerBody,
        c: viMessages.hrPayroll.stage8c.simStage47BannerCta,
      },
    });
    expect(combined).not.toContain('\u2014');
    expect(combined).not.toMatch(/Hỏi Ly|Ask Ly|Chat với Ly|Chat with Ly/i);
  });
});
