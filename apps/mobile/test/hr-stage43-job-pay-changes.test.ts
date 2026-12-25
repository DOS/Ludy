// SPDX-License-Identifier: AGPL-3.0-only
// Unit, contract-sync, security, salary-free staff projection, 5-trigger cache purge,
// Ops Pulse watch mapping, minHeight: 48 primitives, #1210 Vy-only compliance, and vi/en i18n
// tests for Stage 43 S43-4 (issue #12521): Mobile Job & Pay Changes & Lifecycle Timeline.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  clearChildHrQueries,
  HR_JOB_PAY_CHANGE_GC_TIME_MS,
  HR_JOB_PAY_CHANGE_QUERY_PREFIX,
  hrJobPayChangeBriefQueryKey,
  hrJobPayChangeDepartmentsQueryKey,
  hrJobPayChangeEmployeesQueryKey,
  hrJobPayChangeListQueryKey,
  hrJobPayChangeLocationsQueryKey,
  hrJobPayChangePreviewQueryKey,
  hrJobPayChangeQueueLocationsQueryKey,
  hrJobPayChangeScopeKey,
  hrJobPayChangeTimelineQueryKey,
  JOB_PAY_CHANGE_CACHE_PURGE_TRIGGERS,
  purgeJobPayChangeQueries,
  purgeJobPayChangeQueriesForTrigger,
} from '../src/screens/hr/hr-query-cache.ts';
import { HR_JOB_PAY_CHANGE_MESSAGES } from '../src/screens/hr/i18n-job-pay-change.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import {
  applyDueJobPayChanges,
  approveJobPayChange,
  cancelJobPayChange,
  createJobPayChange,
  loadEmployeeLifecycleTimeline,
  loadJobPayChangeDepartments,
  loadJobPayChangeEmployees,
  loadJobPayChangeLocations,
  loadJobPayChanges,
  previewJobPayChange,
  rejectJobPayChange,
  requestJobPayChangeBrief,
} from '../src/screens/hr/job-pay-change-actions.ts';
import {
  buildBeforeAfterComparisonRows,
  buildDeterministicJobPayChangeBrief,
  buildEmployeeTimelineInput,
  buildJobPayChangeApplyDueInput,
  buildJobPayChangeApproveInput,
  buildJobPayChangeBriefInput,
  buildJobPayChangeCancelInput,
  buildJobPayChangeCreateInput,
  buildJobPayChangeListInput,
  buildJobPayChangePreviewInput,
  buildJobPayChangeRejectInput,
  canManageJobPayChanges,
  canSubmitApproveForRole,
  classifyJobPayChangeError,
  collectJobPayChangeRateLines,
  countJobPayChangesByStatus,
  createEmptyJobPayChangeDraft,
  filterDepartmentsForEntity,
  filterJobPayChanges,
  filterManagerCandidates,
  filterTimelineEvents,
  firstOfNextMonthIso,
  formatJobPayDeltaPct,
  formatJobPaySignedDelta,
  HR_JOB_PAY_CHANGE_CHECK_CODES,
  HR_JOB_PAY_CHANGE_KINDS,
  HR_JOB_PAY_CHANGE_PAY_BASES,
  HR_JOB_PAY_CHANGE_QUEUE_FILTERS,
  HR_JOB_PAY_CHANGE_RISK_CODES,
  HR_JOB_PAY_CHANGE_STATUSES,
  HR_JOB_PAY_LIST_DEFAULT_LIMIT,
  HR_TIMELINE_FILTER_CATEGORIES,
  isClosedJobPayTimelineEvent,
  isHrJobPayChangeStatus,
  isSelfApprovalBlockedForChange,
  isValidLocalIsoDate,
  jobPayBasisMessageKey,
  jobPayBriefAiReasonMessageKey,
  jobPayBriefAiReasonTone,
  jobPayChangeFailureMessageKey,
  jobPayChangeKindMessageKey,
  jobPayChangeStatusMessageKey,
  jobPayChangeStatusTone,
  jobPayCheckCodeMessageKey,
  jobPayCheckSeverityMessageKey,
  jobPayCheckSeverityTone,
  jobPayQueueFilterMessageKey,
  jobPayQueueFilterTabLabelKey,
  jobPayRiskFindingMessageKey,
  normalizeStage43MoneyInput,
  projectSalaryFreeStaffMilestones,
  projectSalaryFreeTimelineEvents,
  resetJobPayChangeDraftAfterCreate,
  resolvePayRateForBasis,
  resolvePayrollEffectiveMonth,
  resolveTimelineEventTitleKey,
  resolveTimelinePayDisplay,
  shouldBumpMutationEpochForPurgeTrigger,
  shouldFallbackToDeterministicJobPayBrief,
  timelineFilterCategoryMessageKey,
  type HrJobPayChangeApplyDueResult,
  type HrJobPayChangeBriefResult,
  type HrJobPayChangePreviewResult,
  type HrJobPayChangeView,
  type HrTimelineEvent,
  type HrTimelineResult,
} from '../src/screens/hr/job-pay-change-model.ts';
import { loadHrTodayJobPayWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  actionFeedItemTitleKey,
  HR_JOB_PAY_CHANGE_WATCH_IDS,
  HR_OPS_PILLS,
  mergeActionFeedWithJobPayWatches,
  projectJobPayChangeTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage43ContractExports {
  HR_CONTRACT_TYPES: readonly string[];
  HR_PROBATION_DECISIONS: readonly string[];
  TODAY_SEVERITIES: readonly string[];
  zHrJobPayChangePreviewInput: ContractSchema;
  zHrJobPayChangeCreateInput: ContractSchema;
  zHrJobPayChangeApproveInput: ContractSchema;
  zHrJobPayChangeRejectInput: ContractSchema;
  zHrJobPayChangeCancelInput: ContractSchema;
  zHrJobPayChangeApplyDueInput: ContractSchema;
  zHrJobPayChangeListInput: ContractSchema;
  zHrJobPayChangeBriefAsk: ContractSchema;
  zHrJobPayChangeBriefResult: ContractSchema;
  zHrTimelineAsk: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const EMP_ID_1 = '00000000-0000-4000-8000-000000043001';
const EMP_ID_2 = '00000000-0000-4000-8000-000000043002';
const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-000000043003';
const DEPT_ID_1 = '00000000-0000-4000-8000-000000043004';
const DEPT_ID_2 = '00000000-0000-4000-8000-000000043012';
const LOC_ID_1 = '00000000-0000-4000-8000-000000043005';
const CHANGE_ID_1 = '00000000-0000-4000-8000-000000043006';
const CHANGE_ID_2 = '00000000-0000-4000-8000-000000043007';
const USER_CREATOR_ID = '00000000-0000-4000-8000-000000043008';
const USER_APPROVER_ID = '00000000-0000-4000-8000-000000043009';
const ADDENDUM_ID_1 = '00000000-0000-4000-8000-000000043010';
const EMPLOYMENT_ID_1 = '00000000-0000-4000-8000-000000043011';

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

function makeVnPreview(overrides?: Partial<HrJobPayChangePreviewResult>): HrJobPayChangePreviewResult {
  return {
    employeeId: EMP_ID_1,
    legalEntityId: LEGAL_ENTITY_ID,
    localizationPack: 'vn',
    currency: 'VND',
    effectiveOn: '2027-02-01',
    payrollEffectiveMonth: '2027-02',
    isMidMonth: false,
    midMonthProRataDelta: '0',
    hasPayChange: true,
    requiresStepUpMfa: true,
    payDeltaPct: '20.00',
    before: {
      payBasis: 'monthly',
      baseWage: '20000000',
      hourlyRate: null,
      pieceRate: null,
      gross: '20000000',
      employeeDeductions: '2100000',
      taxWithholding: '690000',
      net: '17210000',
      employerStatutoryCost: '4300000',
      totalEmployerCost: '24300000',
    },
    after: {
      payBasis: 'monthly',
      baseWage: '24000000',
      hourlyRate: null,
      pieceRate: null,
      gross: '24000000',
      employeeDeductions: '2520000',
      taxWithholding: '1150000',
      net: '20330000',
      employerStatutoryCost: '5160000',
      totalEmployerCost: '29160000',
    },
    deltas: {
      gross: '4000000',
      employeeDeductions: '420000',
      taxWithholding: '460000',
      net: '3120000',
      employerStatutoryCost: '860000',
      totalEmployerCost: '4860000',
    },
    riskFindings: [],
    ...overrides,
  };
}

function makeGlobalPreview(
  overrides?: Partial<HrJobPayChangePreviewResult>,
): HrJobPayChangePreviewResult {
  return {
    employeeId: EMP_ID_1,
    legalEntityId: LEGAL_ENTITY_ID,
    localizationPack: 'global',
    currency: 'USD',
    effectiveOn: '2027-02-15',
    payrollEffectiveMonth: '2027-03',
    isMidMonth: true,
    midMonthProRataDelta: '12345.67',
    hasPayChange: true,
    requiresStepUpMfa: true,
    payDeltaPct: '15.25',
    before: {
      payBasis: 'monthly',
      baseWage: '123456789000000.00',
      hourlyRate: null,
      pieceRate: null,
      gross: '123456789000000.00',
      employeeDeductions: '500.00',
      taxWithholding: '1200.00',
      net: '123456788998300.00',
      employerStatutoryCost: '400.00',
      totalEmployerCost: '123456789000400.00',
    },
    after: {
      payBasis: 'monthly',
      baseWage: '123456789012345.67',
      hourlyRate: null,
      pieceRate: null,
      gross: '123456789012345.67',
      employeeDeductions: '550.00',
      taxWithholding: '1300.00',
      net: '123456789010495.67',
      employerStatutoryCost: '450.00',
      totalEmployerCost: '123456789012795.67',
    },
    deltas: {
      gross: '12345.67',
      employeeDeductions: '50.00',
      taxWithholding: '100.00',
      net: '12195.67',
      employerStatutoryCost: '50.00',
      totalEmployerCost: '12395.67',
    },
    riskFindings: [
      {
        code: 'mid_month_effective_proration',
        severity: 'info',
        detail: 'Mid-month effective date activates in 2027-03 with pro-rata estimate.',
      },
    ],
    ...overrides,
  };
}

function makeChangeView(overrides?: Partial<HrJobPayChangeView>): HrJobPayChangeView {
  return {
    id: CHANGE_ID_1,
    employeeId: EMP_ID_1,
    legalEntityId: LEGAL_ENTITY_ID,
    changeKind: 'promotion',
    effectiveOn: '2027-02-01',
    status: 'pending_approval',
    currency: 'VND',
    previousJobTitle: 'Sales Executive',
    newJobTitle: 'Sales Team Lead',
    previousDepartmentId: DEPT_ID_1,
    newDepartmentId: DEPT_ID_1,
    previousHomeLocationId: LOC_ID_1,
    newHomeLocationId: LOC_ID_1,
    previousManagerEmployeeId: null,
    newManagerEmployeeId: EMP_ID_2,
    previousPayBasis: 'monthly',
    newPayBasis: 'monthly',
    previousBaseWage: '20000000',
    newBaseWage: '24000000',
    previousHourlyRate: null,
    newHourlyRate: null,
    previousPieceRate: null,
    newPieceRate: null,
    reasonCode: 'promotion',
    note: 'Promoted to lead team',
    decisionNote: null,
    contractAddendumId: null,
    appliedEmploymentId: null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    appliedBy: null,
    appliedAt: null,
    cancelledBy: null,
    cancelledAt: null,
    createdBy: USER_CREATOR_ID,
    createdAt: '2027-01-15T08:00:00Z',
    updatedAt: '2027-01-15T08:00:00Z',
    ...overrides,
  };
}

function makeTimelineEvents(): HrTimelineEvent[] {
  return [
    {
      id: 'ev-hire',
      kind: 'employment_started',
      occurredOn: '2025-03-01',
      title: 'indefinite',
      subtitle: 'Base wage: 20,000,000 VND',
      status: 'recorded',
      refId: EMPLOYMENT_ID_1,
      metadata: {
        contractType: 'indefinite',
        baseWage: '20000000',
        currency: 'VND',
      },
    },
    {
      id: 'ev-raise-only',
      kind: 'job_pay_change',
      occurredOn: '2026-01-01',
      title: 'raise',
      subtitle: '20,000,000 VND -> 22,000,000 VND',
      status: 'applied',
      refId: CHANGE_ID_1,
      metadata: {
        changeKind: 'raise',
        previousPayRate: '20000000',
        newPayRate: '22000000',
        currency: 'VND',
        reasonCode: 'annual_review',
      },
    },
    {
      id: 'ev-promotion',
      kind: 'job_pay_change',
      occurredOn: '2026-07-01',
      title: 'promotion',
      subtitle: 'Sales Executive -> Sales Team Lead',
      status: 'applied',
      refId: CHANGE_ID_2,
      metadata: {
        changeKind: 'promotion',
        previousTitle: 'Sales Executive',
        newTitle: 'Sales Team Lead',
        previousPayRate: '22000000',
        newPayRate: '26000000',
        currency: 'VND',
      },
    },
    {
      id: 'ev-rejected',
      kind: 'job_pay_change',
      occurredOn: '2026-08-01',
      title: 'title_change',
      subtitle: 'Sales Team Lead -> Regional Manager',
      status: 'rejected',
      refId: CHANGE_ID_2,
      metadata: {
        changeKind: 'title_change',
        previousTitle: 'Sales Team Lead',
        newTitle: 'Regional Manager',
        previousPayRate: '15000000',
        newPayRate: null,
        currency: 'VND',
      },
    },
    {
      id: 'ev-addendum',
      kind: 'addendum_issued',
      occurredOn: '2026-07-02',
      title: 'ADD-2026-02',
      subtitle: 'Lương cơ bản tăng lên 26,000,000 ₫',
      status: 'issued',
      refId: ADDENDUM_ID_1,
      metadata: {
        addendumNumber: 'ADD-2026-02',
        esignStatus: 'completed',
        previousPayRate: '22000000',
        newPayRate: '26000000',
        newTitle: 'Sales Team Lead',
      },
    },
  ];
}

describe('Stage 43 S43-4: Contract Zod Schema Sync (@ludy/kernel-contract)', () => {
  it('validates all Mobile Job & Pay Change builders and deterministic brief against live Zod schemas', async () => {
    const contract = (await import(
      resolvePackageEntry('packages/kernel-contract')
    )) as HrStage43ContractExports;

    const draft = createEmptyJobPayChangeDraft(EMP_ID_1, '2027-02-01');
    draft.changeKind = 'promotion';
    draft.newJobTitle = 'Sales Team Lead';
    draft.newDepartmentId = DEPT_ID_1;
    draft.newHomeLocationId = LOC_ID_1;
    draft.newManagerEmployeeId = EMP_ID_2;
    draft.newPayBasis = 'monthly';
    draft.newBaseWage = '24000000';
    draft.reasonCode = 'promotion';
    draft.note = 'Annual promotion';
    draft.createAddendumDraft = true;
    draft.addendumNumber = 'ADD-2027-01';
    draft.addendumSummary = 'Promote to Sales Team Lead effective 2027-02-01.';

    const previewBuilt = buildJobPayChangePreviewInput(draft);
    expect(previewBuilt.ok).toBe(true);
    if (previewBuilt.ok) {
      expect(contract.zHrJobPayChangePreviewInput.safeParse(previewBuilt.payload).success).toBe(
        true,
      );
    }

    const createBuilt = buildJobPayChangeCreateInput(draft);
    expect(createBuilt.ok).toBe(true);
    if (createBuilt.ok) {
      expect(contract.zHrJobPayChangeCreateInput.safeParse(createBuilt.payload).success).toBe(true);
    }

    // Switching pay basis strips stale rates from inactive basis fields and respects locale parsing
    const hourlyDraft = createEmptyJobPayChangeDraft(EMP_ID_1, '2027-02-01');
    hourlyDraft.newPayBasis = 'hourly';
    hourlyDraft.newBaseWage = '24000000';
    hourlyDraft.newHourlyRate = '35.000';
    hourlyDraft.newPieceRate = '99999';
    const hourlyBuilt = buildJobPayChangePreviewInput(hourlyDraft, 'vi');
    expect(hourlyBuilt.ok).toBe(true);
    if (hourlyBuilt.ok) {
      expect(hourlyBuilt.payload.newPayBasis).toBe('hourly');
      expect(hourlyBuilt.payload.newHourlyRate).toBe('35000');
      expect(hourlyBuilt.payload.newBaseWage).toBeUndefined();
      expect(hourlyBuilt.payload.newPieceRate).toBeUndefined();
      expect(contract.zHrJobPayChangePreviewInput.safeParse(hourlyBuilt.payload).success).toBe(
        true,
      );
    }

    // Selecting an explicit pay basis without its rate returns rate-required (never silent fallback)
    const blankBasisDraft = createEmptyJobPayChangeDraft(EMP_ID_1, '2027-02-01');
    blankBasisDraft.newPayBasis = 'monthly';
    expect(buildJobPayChangePreviewInput(blankBasisDraft, 'vi', 'VND')).toEqual({
      ok: false,
      reason: 'rate-required',
    });
    expect(buildJobPayChangeCreateInput(blankBasisDraft, 'vi', 'VND')).toEqual({
      ok: false,
      reason: 'rate-required',
    });

    // Empty delta is refused before RPC
    const emptyDraft = createEmptyJobPayChangeDraft(EMP_ID_1, '2027-02-01');
    expect(buildJobPayChangePreviewInput(emptyDraft)).toEqual({ ok: false, reason: 'no-delta' });
    expect(buildJobPayChangeCreateInput(emptyDraft)).toEqual({ ok: false, reason: 'no-delta' });

    const approveBuilt = buildJobPayChangeApproveInput({
      changeId: CHANGE_ID_1,
      decisionNote: 'Approved for Feb cycle',
    });
    expect(approveBuilt.ok).toBe(true);
    if (approveBuilt.ok) {
      expect(contract.zHrJobPayChangeApproveInput.safeParse(approveBuilt.payload).success).toBe(
        true,
      );
    }

    const rejectBuilt = buildJobPayChangeRejectInput({
      changeId: CHANGE_ID_1,
      decisionNote: 'Budget deferred to Q2',
    });
    expect(rejectBuilt.ok).toBe(true);
    if (rejectBuilt.ok) {
      expect(contract.zHrJobPayChangeRejectInput.safeParse(rejectBuilt.payload).success).toBe(true);
    }
    expect(buildJobPayChangeRejectInput({ changeId: CHANGE_ID_1, decisionNote: '   ' })).toEqual({
      ok: false,
      reason: 'reject-note-required',
    });

    const cancelBuilt = buildJobPayChangeCancelInput({
      changeId: CHANGE_ID_1,
      decisionNote: 'Superseded',
    });
    expect(cancelBuilt.ok).toBe(true);
    if (cancelBuilt.ok) {
      expect(contract.zHrJobPayChangeCancelInput.safeParse(cancelBuilt.payload).success).toBe(true);
    }

    const applyDueBuilt = buildJobPayChangeApplyDueInput({
      asOfDate: '2027-02-01',
      employeeId: EMP_ID_1,
      changeId: CHANGE_ID_1,
    });
    expect(contract.zHrJobPayChangeApplyDueInput.safeParse(applyDueBuilt).success).toBe(true);

    const listBuilt = buildJobPayChangeListInput({
      employeeId: EMP_ID_1,
      status: 'pending_approval',
      limit: 100,
    });
    expect(contract.zHrJobPayChangeListInput.safeParse(listBuilt).success).toBe(true);

    const briefByChange = buildJobPayChangeBriefInput({
      changeId: CHANGE_ID_1,
      lang: 'vi',
      checksOnly: true,
    });
    expect(briefByChange.ok).toBe(true);
    if (briefByChange.ok) {
      expect(contract.zHrJobPayChangeBriefAsk.safeParse(briefByChange.payload).success).toBe(true);
    }

    if (previewBuilt.ok) {
      const briefByDraft = buildJobPayChangeBriefInput({
        draft: previewBuilt.payload,
        lang: 'en',
        checksOnly: false,
      });
      expect(briefByDraft.ok).toBe(true);
      if (briefByDraft.ok) {
        expect(contract.zHrJobPayChangeBriefAsk.safeParse(briefByDraft.payload).success).toBe(true);
      }
    }

    // Both changeId and draft simultaneously must fail strict refinement
    if (previewBuilt.ok) {
      expect(
        buildJobPayChangeBriefInput({
          changeId: CHANGE_ID_1,
          draft: previewBuilt.payload,
          lang: 'vi',
        }),
      ).toEqual({ ok: false, reason: 'validation' });
    }

    const timelineAsk = buildEmployeeTimelineInput({ employeeId: EMP_ID_1, includeSalary: true });
    expect(timelineAsk.ok).toBe(true);
    if (timelineAsk.ok) {
      expect(contract.zHrTimelineAsk.safeParse(timelineAsk.payload).success).toBe(true);
    }

    const vnDetBrief = buildDeterministicJobPayChangeBrief(makeVnPreview(), 'vi', 'off');
    expect(contract.zHrJobPayChangeBriefResult.safeParse(vnDetBrief).success).toBe(true);

    const globalDetBrief = buildDeterministicJobPayChangeBrief(makeGlobalPreview(), 'en', 'budget');
    expect(contract.zHrJobPayChangeBriefResult.safeParse(globalDetBrief).success).toBe(true);

    // Every contract contract-type and probation-decision code maps to a localized timeline title key
    for (const contractType of contract.HR_CONTRACT_TYPES) {
      expect(
        resolveTimelineEventTitleKey({ kind: 'employment_started', title: contractType }),
        `contractType:${contractType}`,
      ).toBe(`hr.jobPay.timeline.contractType.${contractType}`);
    }
    for (const decision of contract.HR_PROBATION_DECISIONS) {
      expect(
        resolveTimelineEventTitleKey({ kind: 'probation_reviewed', title: decision }),
        `probationDecision:${decision}`,
      ).toBe(`hr.jobPay.timeline.probationDecision.${decision}`);
    }
    expect(contract.TODAY_SEVERITIES).toEqual(['info', 'warn', 'block']);
  });
});

describe('Stage 43 S43-4: VN + Global Adaptive Preview, BigInt Money Formatting, Date Presets & AI-Off Fallback', () => {
  it('formats VN and Global Before/After rows accurately without JS float rounding or VN leakage on Global', () => {
    const vnPreview = makeVnPreview();
    const vnRows = buildBeforeAfterComparisonRows(vnPreview, 'vi');
    expect(vnRows).toHaveLength(6);
    expect(vnRows.find((r) => r.id === 'employeeDeductions')?.labelKey).toBe(
      'hr.jobPay.preview.row.employeeDeductionsVn',
    );
    expect(vnRows.find((r) => r.id === 'taxWithholding')?.labelKey).toBe(
      'hr.jobPay.preview.row.taxVn',
    );
    expect(vnRows.find((r) => r.id === 'employerStatutoryCost')?.labelKey).toBe(
      'hr.jobPay.preview.row.employerStatutoryVn',
    );
    expect(vnRows.find((r) => r.id === 'gross')?.after).toContain('24.000.000');

    const globalPreview = makeGlobalPreview();
    const globalRows = buildBeforeAfterComparisonRows(globalPreview, 'en');
    expect(globalRows).toHaveLength(6);
    expect(globalRows.find((r) => r.id === 'employeeDeductions')?.labelKey).toBe(
      'hr.jobPay.preview.row.employeeDeductionsGlobal',
    );
    expect(globalRows.find((r) => r.id === 'taxWithholding')?.labelKey).toBe(
      'hr.jobPay.preview.row.taxGlobal',
    );
    expect(globalRows.find((r) => r.id === 'employerStatutoryCost')?.labelKey).toBe(
      'hr.jobPay.preview.row.employerStatutoryGlobal',
    );
    const globalGrossRow = globalRows.find((r) => r.id === 'gross')!;
    expect(globalGrossRow.after).toContain('123,456,789,012,345.67');
    expect(globalGrossRow.after).not.toMatch(/VND|₫|BHXH|BHYT|BHTN/i);

    const kwdPreview = makeGlobalPreview({
      currency: 'KWD',
      after: { ...makeGlobalPreview().after, gross: '1250.500' },
      deltas: { ...makeGlobalPreview().deltas, gross: '125.500' },
    });
    const kwdRows = buildBeforeAfterComparisonRows(kwdPreview, 'en');
    expect(kwdRows.find((r) => r.id === 'gross')?.after).toContain('KWD');
    expect(kwdRows.find((r) => r.id === 'gross')?.after).toContain('1,250.500');

    expect(formatJobPaySignedDelta('12345.67', 'USD', 'en')).toContain('+');
    expect(formatJobPaySignedDelta('-500.25', 'USD', 'en')).toContain('-');
    expect(formatJobPayDeltaPct('20.00', 'en')).toBe('+20%');
    expect(formatJobPayDeltaPct('-12.50', 'vi')).toBe('-12,5%');

    // Basis-aware pay rate selector avoids showing baseWage on hourly/piece rows
    expect(
      resolvePayRateForBasis('hourly', {
        baseWage: '20000000',
        hourlyRate: '120000',
        pieceRate: null,
      }),
    ).toBe('120000');
    expect(
      resolvePayRateForBasis('piece_rate', {
        baseWage: '20000000',
        hourlyRate: null,
        pieceRate: '45000',
      }),
    ).toBe('45000');
    expect(
      resolvePayRateForBasis('monthly', {
        baseWage: '20000000',
        hourlyRate: '120000',
        pieceRate: '45000',
      }),
    ).toBe('20000000');

    // collectJobPayChangeRateLines always pairs active previousPayBasis rate with beforeBasis
    // and never displays a stale unused previousBaseWage on an hourly employee
    const hourlyToMonthly = makeChangeView({
      previousPayBasis: 'hourly',
      newPayBasis: 'monthly',
      previousBaseWage: '15000000',
      previousHourlyRate: '80000',
      newBaseWage: '22000000',
      newHourlyRate: null,
      newPieceRate: null,
    });
    expect(collectJobPayChangeRateLines(hourlyToMonthly)).toEqual([
      {
        beforeBasis: 'hourly',
        afterBasis: 'monthly',
        beforeRaw: '80000',
        afterRaw: '22000000',
      },
    ]);

    const monthlyToHourly = makeChangeView({
      previousPayBasis: 'monthly',
      newPayBasis: 'hourly',
      previousBaseWage: '15000000',
      previousHourlyRate: null,
      newBaseWage: null,
      newHourlyRate: '95000',
      newPieceRate: null,
    });
    expect(collectJobPayChangeRateLines(monthlyToHourly)).toEqual([
      {
        beforeBasis: 'monthly',
        afterBasis: 'hourly',
        beforeRaw: '15000000',
        afterRaw: '95000',
      },
    ]);

    // Pay-basis switches with blank new rate surface the inherited stored rate explicitly
    const blankHourlyToMonthly = makeChangeView({
      previousPayBasis: 'hourly',
      newPayBasis: 'monthly',
      previousBaseWage: '18000000',
      previousHourlyRate: '80000',
      newBaseWage: null,
      newHourlyRate: null,
      newPieceRate: null,
    });
    expect(collectJobPayChangeRateLines(blankHourlyToMonthly)).toEqual([
      {
        beforeBasis: 'hourly',
        afterBasis: 'monthly',
        beforeRaw: '80000',
        afterRaw: '18000000',
        inheritedAfter: true,
      },
    ]);

    const blankMonthlyToHourly = makeChangeView({
      previousPayBasis: 'monthly',
      newPayBasis: 'hourly',
      previousBaseWage: '18000000',
      previousHourlyRate: null,
      newBaseWage: null,
      newHourlyRate: null,
      newPieceRate: null,
    });
    expect(collectJobPayChangeRateLines(blankMonthlyToHourly)).toEqual([
      {
        beforeBasis: 'monthly',
        afterBasis: 'hourly',
        beforeRaw: '18000000',
        afterRaw: null,
        inheritedAfter: true,
      },
    ]);
  });

  it('computes 1st of next month preset (including year rollover), validates ISO dates, payroll effective month, and money inputs', () => {
    expect(firstOfNextMonthIso('2026-12-25')).toBe('2027-01-01');
    expect(firstOfNextMonthIso('2026-01-31')).toBe('2026-02-01');
    expect(firstOfNextMonthIso('2026-05-01')).toBe('2026-06-01');
    expect(firstOfNextMonthIso('not-a-date')).toMatch(/^\d{4}-\d{2}-01$/);

    expect(isValidLocalIsoDate('2027-02-28')).toBe(true);
    expect(isValidLocalIsoDate('2027-02-29')).toBe(false);
    expect(isValidLocalIsoDate('2028-02-29')).toBe(true);

    // Day 01 activates in same month; mid-month (day > 01) activates in next calendar month
    expect(resolvePayrollEffectiveMonth('2027-02-01')).toEqual({
      payrollEffectiveMonth: '2027-02',
      isMidMonth: false,
    });
    expect(resolvePayrollEffectiveMonth('2027-02-15')).toEqual({
      payrollEffectiveMonth: '2027-03',
      isMidMonth: true,
    });
    expect(resolvePayrollEffectiveMonth('2027-12-15')).toEqual({
      payrollEffectiveMonth: '2028-01',
      isMidMonth: true,
    });
    expect(resolvePayrollEffectiveMonth('bad')).toEqual({
      payrollEffectiveMonth: '',
      isMidMonth: false,
    });

    // Locale + currency minor-unit money parsing prevents 1000x shrink across locales
    expect(normalizeStage43MoneyInput(' 24000000 ', 'vi', 'VND')).toBe('24000000');
    expect(normalizeStage43MoneyInput('35.000', 'vi', 'VND')).toBe('35000');
    expect(normalizeStage43MoneyInput('25.000.000', 'vi', 'VND')).toBe('25000000');
    expect(normalizeStage43MoneyInput('0', 'vi', 'VND')).toBe('0');
    // VND (0 minor units) rejects decimal separators in both en and vi so 50.000 in en never becomes 50
    expect(normalizeStage43MoneyInput('50.000', 'en', 'VND')).toBeNull();
    expect(normalizeStage43MoneyInput('500.000', 'en', 'VND')).toBeNull();
    expect(normalizeStage43MoneyInput('35,5', 'vi', 'VND')).toBeNull();
    expect(normalizeStage43MoneyInput('35.00', 'vi', 'VND')).toBeNull();
    expect(normalizeStage43MoneyInput('50,000', 'en', 'VND')).toBe('50000');

    // USD (2 minor units) rejects 3 raw fraction digits BEFORE trimming zeros so 1,500 in vi never becomes 1.5
    expect(normalizeStage43MoneyInput('1,500', 'vi', 'USD')).toBeNull();
    expect(normalizeStage43MoneyInput('1.500,50', 'vi', 'USD')).toBe('1500.5');
    expect(normalizeStage43MoneyInput('150,5', 'vi', 'USD')).toBe('150.5');
    expect(normalizeStage43MoneyInput('1,250.50', 'en', 'USD')).toBe('1250.5');
    expect(normalizeStage43MoneyInput('1250.500', 'en', 'USD')).toBeNull();

    // KWD (3 minor units) and CLF (4 minor units) allow up to their minor units
    expect(normalizeStage43MoneyInput('1,250.500', 'en', 'KWD')).toBe('1250.5');
    expect(normalizeStage43MoneyInput('1.250,5000', 'vi', 'CLF')).toBe('1250.5');
    expect(normalizeStage43MoneyInput('1250.50001', 'en', 'CLF')).toBeNull();
    expect(normalizeStage43MoneyInput('-100', 'en', 'USD')).toBeNull();
    expect(normalizeStage43MoneyInput('abc', 'vi', 'VND')).toBeNull();
    expect(normalizeStage43MoneyInput('  ', 'vi', 'VND')).toBeNull();

    // Transient app-background and mounted tab-leave purge sensitive caches without dropping
    // in-flight mutation completion or duplicate-submission locks, whereas scope/session
    // invalidations (lock, org-switch, session-inactive) bump the mutation epoch and wipe drafts.
    expect(shouldBumpMutationEpochForPurgeTrigger('app-background')).toBe(false);
    expect(shouldBumpMutationEpochForPurgeTrigger('tab-leave')).toBe(false);
    expect(shouldBumpMutationEpochForPurgeTrigger('lock')).toBe(true);
    expect(shouldBumpMutationEpochForPurgeTrigger('org-switch')).toBe(true);
    expect(shouldBumpMutationEpochForPurgeTrigger('session-inactive')).toBe(true);

    // Post-create draft reset preserves prev.employeeId rather than a stale closure capture
    const resetDraft = resetJobPayChangeDraftAfterCreate(
      {
        ...createEmptyJobPayChangeDraft(EMP_ID_2, '2027-02-01'),
        newJobTitle: 'Senior Lead',
        newPayBasis: 'monthly',
        newBaseWage: '30000000',
        createAddendumDraft: true,
      },
      '2027-03-01',
    );
    expect(resetDraft.employeeId).toBe(EMP_ID_2);
    expect(resetDraft.effectiveOn).toBe('2027-03-01');
    expect(resetDraft.newJobTitle).toBe('');
    expect(resetDraft.newBaseWage).toBe('');
    expect(resetDraft.createAddendumDraft).toBe(false);

    // Manager candidate picker excludes self, inactive employees, and cross-entity employees
    const managerList = filterManagerCandidates(
      [
        { id: EMP_ID_1, displayName: 'Target A', status: 'active', legalEntityId: 'entity-1' },
        { id: EMP_ID_2, displayName: 'Manager Same Entity', status: 'active', legalEntityId: 'entity-1' },
        { id: 'emp-other-entity', displayName: 'Manager Other Entity', status: 'active', legalEntityId: 'entity-2' },
        { id: 'emp-ended', displayName: 'Former Manager', status: 'ended', legalEntityId: 'entity-1' },
      ],
      EMP_ID_1,
      '',
      '',
    );
    expect(managerList.map((e) => e.id)).toEqual([EMP_ID_2]);

    // Department picker filters by target legalEntityId and queue default limit is max 200
    expect(HR_JOB_PAY_LIST_DEFAULT_LIMIT).toBe(200);
    expect(buildJobPayChangeListInput().limit).toBe(200);
    const entityDepts = filterDepartmentsForEntity(
      [
        { id: DEPT_ID_1, name: 'Sales VN', legalEntityId: 'entity-1' },
        { id: DEPT_ID_2, name: 'Ops SG', legalEntityId: 'entity-2' },
      ],
      'entity-1',
    );
    expect(entityDepts.map((d) => d.id)).toEqual([DEPT_ID_1]);

    // Deterministic Ly fallback runs only on transient brief failures (rate-limited, offline/5xx, refused)
    expect(shouldFallbackToDeterministicJobPayBrief('rate-limited')).toBe(true);
    expect(shouldFallbackToDeterministicJobPayBrief('offline')).toBe(true);
    expect(shouldFallbackToDeterministicJobPayBrief('refused')).toBe(true);
    expect(shouldFallbackToDeterministicJobPayBrief('validation')).toBe(false);
    expect(shouldFallbackToDeterministicJobPayBrief('forbidden')).toBe(false);
    expect(shouldFallbackToDeterministicJobPayBrief('not-found')).toBe(false);
    expect(shouldFallbackToDeterministicJobPayBrief('kernel-step-up')).toBe(false);
  });

  it('covers all 5 deterministic Ly checks (llmCost: 0) and AI-off / budget fallback brief with zero VN leakage on Global', () => {
    expect(HR_JOB_PAY_CHANGE_CHECK_CODES).toHaveLength(5);
    for (const code of HR_JOB_PAY_CHANGE_CHECK_CODES) {
      expect(jobPayCheckCodeMessageKey(code)).toBe(`hr.jobPay.ly.check.${code}`);
    }
    for (const riskCode of HR_JOB_PAY_CHANGE_RISK_CODES) {
      expect(jobPayRiskFindingMessageKey(riskCode)).toBe(`hr.jobPay.preview.risk.${riskCode}`);
    }
    expect(jobPayCheckSeverityTone('block')).toBe('danger');
    expect(jobPayCheckSeverityTone('warn')).toBe('warn');
    expect(jobPayCheckSeverityTone('info')).toBe('info');
    expect(jobPayCheckSeverityMessageKey('block')).toBe('hr.jobPay.ly.severity.block');

    for (const reason of [
      'ok',
      'not_requested',
      'off',
      'budget',
      'rate_limited',
      'refused',
      'unavailable',
    ] as const) {
      expect(jobPayBriefAiReasonMessageKey(reason)).toBe(`hr.jobPay.ly.aiState.${reason}`);
      expect(['info', 'warn']).toContain(jobPayBriefAiReasonTone(reason));
    }

    const vnBrief = buildDeterministicJobPayChangeBrief(makeVnPreview(), 'vi', 'off');
    expect(vnBrief.checks.map((c) => c.code)).toEqual([...HR_JOB_PAY_CHANGE_CHECK_CODES]);
    // Local fallback clearly discloses checks that were not evaluated offline
    expect(vnBrief.checks.find((c) => c.code === 'reporting_hierarchy_risk')?.summaryEn).toContain(
      'not evaluated',
    );
    expect(
      vnBrief.checks.find((c) => c.code === 'probation_or_contract_conflict')?.summaryEn,
    ).toContain('not evaluated');

    const globalBrief = buildDeterministicJobPayChangeBrief(makeGlobalPreview(), 'en', 'off');
    expect(globalBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(globalBrief.tainted).toBe(true);
    expect(globalBrief.humanApprovalRequired).toBe(true);
    expect(globalBrief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(globalBrief.checks.some((c) => c.code === 'vn_bhxh_ceiling_or_min_wage')).toBe(false);
    expect(globalBrief.checks).toHaveLength(4);
    expect(globalBrief.summary).toContain('123,456,789,012,345.67');
    expect(globalBrief.summary).not.toMatch(/BHXH|BHYT|BHTN|VND|₫/i);
    for (const check of globalBrief.checks) {
      expect(check.summaryVi).not.toMatch(/BHXH|BHYT|BHTN|VND|₫/i);
      expect(check.summaryEn).not.toMatch(/BHXH|BHYT|BHTN|VND|₫/i);
    }
    for (const line of [...globalBrief.highlights, ...globalBrief.nextActions]) {
      expect(line).not.toMatch(/BHXH|BHYT|BHTN|VND|₫/i);
    }
  });

  it('covers queue filtering, status counts, sole-owner OPC vs admin self-approval policy, and label helpers', () => {
    const items = [
      makeChangeView({ id: CHANGE_ID_1, status: 'pending_approval', createdBy: USER_CREATOR_ID }),
      makeChangeView({ id: CHANGE_ID_2, status: 'scheduled', createdBy: USER_APPROVER_ID }),
    ];
    const counts = countJobPayChangesByStatus(items);
    expect(counts.all).toBe(2);
    expect(counts.pending_approval).toBe(1);
    expect(counts.scheduled).toBe(1);
    expect(counts.applied).toBe(0);
    expect(filterJobPayChanges(items, 'pending_approval')).toHaveLength(1);

    // Creator or subject is flagged; admin is blocked while owner keeps advisory-enabled for OPCs
    expect(isSelfApprovalBlockedForChange(items[0]!, USER_CREATOR_ID, null)).toBe(true);
    expect(isSelfApprovalBlockedForChange(items[0]!, USER_APPROVER_ID, EMP_ID_1)).toBe(true);
    expect(isSelfApprovalBlockedForChange(items[0]!, USER_APPROVER_ID, EMP_ID_2)).toBe(false);

    expect(canSubmitApproveForRole(items[0]!, 'admin', USER_CREATOR_ID, null)).toEqual({
      allowed: false,
      showSelfApprovalNotice: true,
      isOwnerAdvisory: false,
    });
    expect(canSubmitApproveForRole(items[0]!, 'owner', USER_CREATOR_ID, null)).toEqual({
      allowed: true,
      showSelfApprovalNotice: true,
      isOwnerAdvisory: true,
    });
    expect(canSubmitApproveForRole(items[0]!, 'admin', USER_APPROVER_ID, EMP_ID_2)).toEqual({
      allowed: true,
      showSelfApprovalNotice: false,
      isOwnerAdvisory: false,
    });
    expect(canSubmitApproveForRole(items[0]!, 'member', USER_APPROVER_ID, EMP_ID_2)).toEqual({
      allowed: false,
      showSelfApprovalNotice: false,
      isOwnerAdvisory: false,
    });

    for (const kind of HR_JOB_PAY_CHANGE_KINDS) {
      expect(jobPayChangeKindMessageKey(kind)).toBe(`hr.jobPay.kind.${kind}`);
    }
    for (const status of HR_JOB_PAY_CHANGE_STATUSES) {
      expect(isHrJobPayChangeStatus(status)).toBe(true);
      expect(jobPayChangeStatusMessageKey(status)).toBe(`hr.jobPay.status.${status}`);
      expect(['info', 'warn', 'danger', 'success']).toContain(jobPayChangeStatusTone(status));
    }
    expect(isHrJobPayChangeStatus('unknown_status')).toBe(false);
    for (const filter of HR_JOB_PAY_CHANGE_QUEUE_FILTERS) {
      expect(jobPayQueueFilterMessageKey(filter)).toBe(`hr.jobPay.queue.${filter}`);
      expect(jobPayQueueFilterTabLabelKey(filter)).toBe(`hr.jobPay.queue.tab.${filter}`);
    }
    for (const basis of HR_JOB_PAY_CHANGE_PAY_BASES) {
      expect(jobPayBasisMessageKey(basis)).toBe(`hr.jobPay.payBasis.${basis}`);
    }
    for (const cat of HR_TIMELINE_FILTER_CATEGORIES) {
      expect(timelineFilterCategoryMessageKey(cat)).toBe(`hr.jobPay.timeline.filter.${cat}`);
    }
  });
});

describe('Stage 43 S43-4: RBAC, Offline 0-RPC Guard, MFA Step-Up Approve, Reject/Cancel/ApplyDue & Error Classification', () => {
  function makeMockClient() {
    const employeesList = vi.fn(async () => []);
    const departmentsList = vi.fn(async () => []);
    const locationsList = vi.fn(async () => ({ locations: [] }));
    const list = vi.fn(async () => ({ items: [makeChangeView()] }));
    const preview = vi.fn(async () => makeVnPreview());
    const create = vi.fn(async () => makeChangeView());
    const approve = vi.fn(async () => makeChangeView({ status: 'scheduled' }));
    const reject = vi.fn(async () => makeChangeView({ status: 'rejected' }));
    const cancel = vi.fn(async () => makeChangeView({ status: 'cancelled' }));
    const applyDue = vi.fn(
      async (): Promise<HrJobPayChangeApplyDueResult> => ({
        asOfDate: '2027-02-01',
        checkedCount: 1,
        appliedCount: 1,
        skippedConflictCount: 0,
        items: [
          {
            changeId: CHANGE_ID_1,
            employeeId: EMP_ID_1,
            effectiveOn: '2027-02-01',
            outcome: 'applied',
            appliedEmploymentId: EMPLOYMENT_ID_1,
            errorCode: null,
            errorMessage: null,
          },
        ],
      }),
    );
    const brief = vi.fn(
      async (): Promise<HrJobPayChangeBriefResult> =>
        buildDeterministicJobPayChangeBrief(makeVnPreview(), 'vi', 'not_requested'),
    );
    const timelineGet = vi.fn(
      async (): Promise<HrTimelineResult> => ({
        employeeId: EMP_ID_1,
        currency: 'VND',
        salaryVisible: true,
        events: makeTimelineEvents(),
      }),
    );

    const client = {
      hr: {
        payroll: { employees: { list: employeesList } },
        departments: { list: departmentsList },
        workLocations: { list: locationsList },
        jobPayChange: { list, preview, create, approve, reject, cancel, applyDue, brief },
        timeline: { get: timelineGet },
      },
    } as unknown as LudyClient;

    return {
      client,
      employeesList,
      departmentsList,
      locationsList,
      list,
      preview,
      create,
      approve,
      reject,
      cancel,
      applyDue,
      brief,
      timelineGet,
    };
  }

  it('blocks member/viewer and offline mode with 0 RPC calls across all Stage 43 actions', async () => {
    const mocks = makeMockClient();
    const draft = createEmptyJobPayChangeDraft(EMP_ID_1, '2027-02-01');
    draft.newJobTitle = 'Lead';

    expect(canManageJobPayChanges('owner')).toBe(true);
    expect(canManageJobPayChanges('admin')).toBe(true);
    expect(canManageJobPayChanges('member')).toBe(false);
    expect(canManageJobPayChanges('viewer')).toBe(false);

    for (const role of ['member', 'viewer'] as const) {
      const deps = { client: mocks.client, isOffline: false };
      expect((await loadJobPayChangeEmployees(deps, role)).ok).toBe(false);
      expect((await loadJobPayChangeDepartments(deps, role)).ok).toBe(false);
      expect((await loadJobPayChangeLocations(deps, role)).ok).toBe(false);
      expect((await loadJobPayChanges(deps, role)).ok).toBe(false);
      expect((await previewJobPayChange(deps, draft, role)).ok).toBe(false);
      expect((await createJobPayChange(deps, draft, role)).ok).toBe(false);
      expect((await approveJobPayChange(deps, { changeId: CHANGE_ID_1 }, role)).ok).toBe(false);
      expect(
        (await rejectJobPayChange(deps, { changeId: CHANGE_ID_1, decisionNote: 'No' }, role)).ok,
      ).toBe(false);
      expect((await cancelJobPayChange(deps, { changeId: CHANGE_ID_1 }, role)).ok).toBe(false);
      expect((await applyDueJobPayChanges(deps, role)).ok).toBe(false);
      expect(
        (await requestJobPayChangeBrief(deps, { changeId: CHANGE_ID_1, lang: 'vi' }, role)).ok,
      ).toBe(false);
      expect(
        (
          await loadEmployeeLifecycleTimeline(
            deps,
            { employeeId: EMP_ID_1, includeSalary: false },
            role,
          )
        ).ok,
      ).toBe(false);
    }

    const offlineDeps = { client: mocks.client, isOffline: true };
    expect(await loadJobPayChanges(offlineDeps, 'owner')).toEqual({ ok: false, reason: 'offline' });
    expect(await previewJobPayChange(offlineDeps, draft, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await createJobPayChange(offlineDeps, draft, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await approveJobPayChange(offlineDeps, { changeId: CHANGE_ID_1 }, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(
      await rejectJobPayChange(
        offlineDeps,
        { changeId: CHANGE_ID_1, decisionNote: 'Reason' },
        'owner',
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(await cancelJobPayChange(offlineDeps, { changeId: CHANGE_ID_1 }, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await applyDueJobPayChanges(offlineDeps, 'owner')).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(
      await requestJobPayChangeBrief(offlineDeps, { changeId: CHANGE_ID_1, lang: 'vi' }, 'owner'),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadEmployeeLifecycleTimeline(
        offlineDeps,
        { employeeId: EMP_ID_1, includeSalary: true },
        'owner',
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(mocks.employeesList).not.toHaveBeenCalled();
    expect(mocks.departmentsList).not.toHaveBeenCalled();
    expect(mocks.locationsList).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.applyDue).not.toHaveBeenCalled();
    expect(mocks.brief).not.toHaveBeenCalled();
    expect(mocks.timelineGet).not.toHaveBeenCalled();
  });

  it('handles STEP_UP_REQUIRED (MFA) on approve and classifies all real Stage 43 kernel error codes', async () => {
    const mocks = makeMockClient();
    const onKernelError = vi.fn();
    mocks.approve.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403, message: 'MFA' });

    const stepUpRes = await approveJobPayChange(
      { client: mocks.client, isOffline: false, onKernelError },
      { changeId: CHANGE_ID_1 },
      'owner',
    );
    expect(stepUpRes.ok).toBe(false);
    if (!stepUpRes.ok) {
      expect(stepUpRes.reason).toBe('kernel-step-up');
    }
    expect(onKernelError).toHaveBeenCalledTimes(1);

    // Succeeds after MFA step-up
    const okRes = await approveJobPayChange(
      { client: mocks.client, isOffline: false },
      { changeId: CHANGE_ID_1 },
      'owner',
    );
    expect(okRes.ok).toBe(true);

    // Work location query forwards target legalEntityId and includeArchived flag cleanly
    const locRes = await loadJobPayChangeLocations(
      { client: mocks.client, isOffline: false },
      'owner',
      LEGAL_ENTITY_ID,
    );
    expect(locRes.ok).toBe(true);
    expect(mocks.locationsList).toHaveBeenCalledWith({
      includeArchived: false,
      legalEntityId: LEGAL_ENTITY_ID,
    });

    const queueLocRes = await loadJobPayChangeLocations(
      { client: mocks.client, isOffline: false },
      'owner',
      LEGAL_ENTITY_ID,
      true,
    );
    expect(queueLocRes.ok).toBe(true);
    expect(mocks.locationsList).toHaveBeenCalledWith({
      includeArchived: true,
      legalEntityId: LEGAL_ENTITY_ID,
    });

    const codeExpectations = [
      ['HR_SELF_APPROVAL_BLOCKED', 'self-approval'],
      ['HR_MANAGER_CYCLE_DETECTED', 'manager-cycle'],
      ['HR_MANAGER_CROSS_ENTITY', 'manager-cross-entity'],
      ['HR_MANAGER_NOT_ACTIVE', 'manager-not-active'],
      ['HR_DEPARTMENT_WRONG_ENTITY', 'department-invalid'],
      ['HR_DEPARTMENT_ARCHIVED', 'department-invalid'],
      ['HR_WORK_LOCATION_WRONG_ENTITY', 'location-invalid'],
      ['HR_WORK_LOCATION_ARCHIVED', 'location-invalid'],
      ['HR_RUN_NOT_DRAFT', 'locked-payroll'],
      ['HR_PAYROLL_MONTH_LOCKED', 'locked-payroll'],
      ['HR_LIFECYCLE_CHANGE_NOT_PENDING', 'not-pending'],
      ['HR_LIFECYCLE_CHANGE_TERMINAL', 'terminal-status'],
      ['HR_LIFECYCLE_CHANGE_CLOSED', 'terminal-status'],
      ['HR_LIFECYCLE_CHANGE_NO_DELTA', 'no-delta'],
      ['HR_LIFECYCLE_CHANGE_AMOUNT_PRECISION', 'amount-precision'],
      ['HR_LIFECYCLE_CHANGE_RATE_REQUIRED', 'rate-required'],
      ['HR_LIFECYCLE_CHANGE_EMPLOYMENT_CONFLICT', 'employment-conflict'],
      ['HR_LIFECYCLE_CHANGE_ADDENDUM_SYNCED', 'addendum-synced'],
      ['HR_LIFECYCLE_CHANGE_NOT_FOUND', 'not-found'],
      ['HR_EMPLOYEE_NOT_FOUND', 'not-found'],
      ['NOT_FOUND', 'not-found'],
      ['RATE_LIMITED', 'rate-limited'],
    ] as const;

    for (const [code, expectedReason] of codeExpectations) {
      const classified = classifyJobPayChangeError({ code, status: 400, message: code });
      expect(classified.reason, code).toBe(expectedReason);
      expect(jobPayChangeFailureMessageKey(classified.reason)).toMatch(/^hr\./);
    }
  });
});

describe('Stage 43 S43-4: Strictly Salary-Free Staff Projection, Closed-Event Filtering & Localized Timeline Titles', () => {
  it('strips all pay rates, baseWage, currency, pay-only events, and pay subtitles in salary-free mode', () => {
    const rawEvents = makeTimelineEvents();
    const safeEvents = projectSalaryFreeTimelineEvents(rawEvents);

    // Pay-only raise event ('ev-raise-only') must be excluded completely
    expect(safeEvents.map((e) => e.id)).toEqual([
      'ev-hire',
      'ev-promotion',
      'ev-rejected',
      'ev-addendum',
    ]);

    for (const ev of safeEvents) {
      expect('baseWage' in ev.metadata).toBe(false);
      expect('previousPayRate' in ev.metadata).toBe(false);
      expect('newPayRate' in ev.metadata).toBe(false);
      expect('currency' in ev.metadata).toBe(false);
      if (ev.subtitle) {
        expect(ev.subtitle).not.toMatch(/VND|USD|₫|\$|lương|salary|wage/i);
      }
    }

    // Promotion keeps non-salary title transition subtitle
    const promo = safeEvents.find((e) => e.id === 'ev-promotion')!;
    expect(promo.subtitle).toBe('Sales Executive -> Sales Team Lead');
    expect(promo.metadata.newTitle).toBe('Sales Team Lead');

    // Hire and addendum pay subtitles are redacted to null
    expect(safeEvents.find((e) => e.id === 'ev-hire')?.subtitle).toBeNull();
    expect(safeEvents.find((e) => e.id === 'ev-addendum')?.subtitle).toBeNull();

    // Closed job-pay events (rejected/cancelled) are identified for default-hidden toggle
    expect(isClosedJobPayTimelineEvent(rawEvents[3]!)).toBe(true);
    expect(isClosedJobPayTimelineEvent(rawEvents[2]!)).toBe(false);

    // Localized timeline titles resolve server code titles cleanly and preserve free text
    expect(resolveTimelineEventTitleKey(rawEvents[0]!)).toBe(
      'hr.jobPay.timeline.contractType.indefinite',
    );
    expect(resolveTimelineEventTitleKey(rawEvents[1]!)).toBe('hr.jobPay.kind.raise');
    expect(resolveTimelineEventTitleKey(rawEvents[2]!)).toBe('hr.jobPay.kind.promotion');
    expect(resolveTimelineEventTitleKey(rawEvents[4]!)).toBeNull();

    // Category filter works cleanly
    expect(filterTimelineEvents(rawEvents, 'all')).toHaveLength(5);
    expect(filterTimelineEvents(rawEvents, 'job_pay_change')).toHaveLength(3);
    expect(filterTimelineEvents(rawEvents, 'addendum_issued')).toHaveLength(1);

    // Job-only change carrying server snapshot previousPayRate with newPayRate: null
    // must NOT render a false pay line (neither unmatched nor with a job-only matchedChange)
    const jobOnlyEvent = rawEvents[3]!;
    expect(resolveTimelinePayDisplay(jobOnlyEvent, null, true)).toEqual({ kind: 'none' });
    expect(
      resolveTimelinePayDisplay(
        jobOnlyEvent,
        makeChangeView({
          changeKind: 'title_change',
          newPayBasis: null,
          newBaseWage: null,
          newHourlyRate: null,
          newPieceRate: null,
          newJobTitle: 'Regional Manager',
        }),
        true,
      ),
    ).toEqual({ kind: 'none' });

    // Cross-basis monthly -> hourly matched change preserves explicit before/after pay bases
    const crossBasisDisplay = resolveTimelinePayDisplay(
      rawEvents[1]!,
      makeChangeView({
        previousPayBasis: 'monthly',
        previousBaseWage: '15000000',
        newPayBasis: 'hourly',
        newBaseWage: null,
        newHourlyRate: '80000',
      }),
      true,
    );
    expect(crossBasisDisplay).toEqual({
      kind: 'rate-lines',
      lines: [
        {
          beforeBasis: 'monthly',
          afterBasis: 'hourly',
          beforeRaw: '15000000',
          afterRaw: '80000',
        },
      ],
    });

    // Unmatched pay raise with newPayRate renders summary; salaryShown: false always hides pay
    expect(resolveTimelinePayDisplay(rawEvents[1]!, null, true)).toEqual({
      kind: 'summary',
      beforeRaw: '20000000',
      afterRaw: '22000000',
    });
    expect(resolveTimelinePayDisplay(rawEvents[1]!, null, false)).toEqual({ kind: 'none' });
  });

  it('projects strictly salary-free job & org milestones for staff views from HrSelfProfile', () => {
    expect(
      projectSalaryFreeStaffMilestones({
        linked: false,
        status: null,
        hireDate: '2025-03-01',
        endedOn: null,
        jobTitle: 'Sales Lead',
        departmentName: 'Sales',
        departmentManagerName: 'Tran Manager',
        legalEntityName: 'Ludy VN',
      }),
    ).toEqual([]);

    const milestones = projectSalaryFreeStaffMilestones({
      linked: true,
      status: 'active',
      hireDate: '2025-03-01',
      endedOn: null,
      jobTitle: 'Sales Team Lead',
      departmentName: 'Sales',
      departmentManagerName: 'Tran Manager',
      legalEntityName: 'Ludy VN',
    });
    expect(milestones).toHaveLength(2);
    expect(milestones[0]?.kind).toBe('hire');
    expect(milestones[0]?.date).toBe('2025-03-01');
    expect(milestones[1]?.kind).toBe('current_role');
    expect(milestones[1]?.detail).toBe('Sales Team Lead · Sales');
    expect(milestones[1]?.secondaryDetail).toBe('Tran Manager');

    // HrPeopleDocsView must NEVER call hr.timeline.get or hr.jobPayChange RPCs
    const peopleDocsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrPeopleDocsView.tsx'),
      'utf8',
    );
    expect(peopleDocsSrc).toContain('projectSalaryFreeStaffMilestones');
    expect(peopleDocsSrc).not.toMatch(/hr\.timeline\.get|hr\.jobPayChange/);
  });
});

describe('Stage 43 S43-4: 5-Trigger Sensitive Cache Purge & gcTime: 0', () => {
  it('purges all HR_JOB_PAY_CHANGE_QUERY_PREFIX queries on all 5 triggers while keeping unrelated keys intact', () => {
    expect(HR_JOB_PAY_CHANGE_QUERY_PREFIX).toEqual(['hr', 'job-pay-change']);
    expect(HR_JOB_PAY_CHANGE_GC_TIME_MS).toBe(0);
    expect(JOB_PAY_CHANGE_CACHE_PURGE_TRIGGERS).toEqual([
      'lock',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-inactive',
    ]);

    const qc = new QueryClient();
    const unrelatedKey = ['hr', 'directory', 'https://app.ludy.vn', 'acme'] as const;
    const keys = [
      hrJobPayChangeScopeKey('https://app.ludy.vn', 'acme'),
      hrJobPayChangeListQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID, 'pending_approval'),
      hrJobPayChangeEmployeesQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID),
      hrJobPayChangeDepartmentsQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID),
      hrJobPayChangeLocationsQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID, LEGAL_ENTITY_ID),
      hrJobPayChangeQueueLocationsQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID, LEGAL_ENTITY_ID),
      hrJobPayChangeTimelineQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID, EMP_ID_1, true),
      hrJobPayChangePreviewQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID, EMP_ID_1, 'h1'),
      hrJobPayChangeBriefQueryKey('https://app.ludy.vn', 'acme', USER_APPROVER_ID, CHANGE_ID_1, 'vi', true),
    ];

    for (const trigger of JOB_PAY_CHANGE_CACHE_PURGE_TRIGGERS) {
      qc.setQueryData(unrelatedKey, { safe: true });
      for (const key of keys) {
        qc.setQueryData(key, { sensitive: true });
      }
      purgeJobPayChangeQueriesForTrigger(qc, trigger);
      for (const key of keys) {
        expect(qc.getQueryData(key), `trigger ${trigger}`).toBeUndefined();
      }
      expect(qc.getQueryData(unrelatedKey)).toEqual({ safe: true });
    }

    // Verify clearChildHrQueries & purgeJobPayChangeQueries also remove all job-pay-change keys
    qc.setQueryData(keys[1]!, { sensitive: true });
    clearChildHrQueries(qc, 'https://app.ludy.vn', 'acme');
    expect(qc.getQueryData(keys[1]!)).toBeUndefined();

    qc.setQueryData(keys[2]!, { sensitive: true });
    purgeJobPayChangeQueries(qc);
    expect(qc.getQueryData(keys[2]!)).toBeUndefined();
  });

  it('wires 5-trigger cache purge, gcTime: 0, stable refresh guards, and MFA-safe AppState handling across HR screens', () => {
    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('HR_JOB_PAY_CHANGE_QUERY_PREFIX');
    expect(workspaceSrc).toContain("purgeJobPayChangeQueriesForTrigger(qc, 'org-switch')");
    expect(workspaceSrc).toContain("purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave')");
    expect(workspaceSrc).toContain("purgeJobPayChangeQueriesForTrigger(qc, 'app-background')");
    expect(workspaceSrc).toContain("purgeJobPayChangeQueriesForTrigger(qc, 'session-inactive')");
    expect(workspaceSrc).toContain('purgeJobPayChangeQueries(qc)');

    const opsCmdSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsCmdSrc).toContain("purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave')");
    expect(opsCmdSrc).toContain('<HrJobPayChangeSection');
    expect(opsCmdSrc).toContain('onFocusJobPayChange: handleFocusJobPayChange');
    expect(opsCmdSrc).toContain('hrOpsTodayWatchesScopeKey(serverUrl, orgSlug)');

    const sectionSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrJobPayChangeSection.tsx'),
      'utf8',
    );
    expect(sectionSrc).toContain('gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS');
    expect(sectionSrc).toContain('session.stepUpMfa()');
    expect(sectionSrc).toContain('purgeJobPayChangeQueriesForTrigger(qc, trigger)');
    expect(sectionSrc).toContain("wipeVolatileStateAndPurge('org-switch')");
    expect(sectionSrc).toContain("wipeVolatileStateAndPurge('tab-leave')");
    expect(sectionSrc).toContain("wipeVolatileStateAndPurge('app-background')");
    expect(sectionSrc).toContain("wipeVolatileStateAndPurge('lock')");
    expect(sectionSrc).toContain("wipeVolatileStateAndPurge('session-inactive')");
    expect(sectionSrc).toContain('lastRefreshSignalRef');
    expect(sectionSrc).toContain('draftVersionRef');
    expect(sectionSrc).toContain('mutationEpochRef');
    expect(sectionSrc).toContain('shouldBumpMutationEpochForPurgeTrigger');
    expect(sectionSrc).toContain('shouldFallbackToDeterministicJobPayBrief');
    expect(sectionSrc).toContain('isMutationFresh');
    expect(sectionSrc).toContain('collectJobPayChangeRateLines');
    expect(sectionSrc).toContain('filteredManagers');
    expect(sectionSrc).toContain('filterManagerCandidates');
    expect(sectionSrc).toContain('filterDepartmentsForEntity');
    expect(sectionSrc).toContain('resetJobPayChangeDraftAfterCreate');
    expect(sectionSrc).toContain('disabled={submittingCreate}');
    expect(sectionSrc).toContain('editable={!submittingCreate}');
    expect(sectionSrc).toContain("t('hr.jobPay.form.forEmployee'");
    expect(sectionSrc).toContain("t('hr.jobPay.form.endedEmployeeNotice')");
    expect(sectionSrc).toContain("t('hr.jobPay.employeePicker.endedLabel'");
    expect(sectionSrc).toContain('hrJobPayChangeQueueLocationsQueryKey');
    expect(sectionSrc).toContain("t('hr.jobPay.queue.truncatedHint')");
    expect(sectionSrc).toContain("'employee-all'");
    expect(sectionSrc).toContain('else if (outcome.value.skippedConflictCount > 0)');
    expect(sectionSrc).toContain("setActionError(t('hr.jobPay.error.terminalStatus'))");
    expect(sectionSrc).toContain('isReadOnly ? null : changesQuery.isPending && changesQuery.isFetching');
    expect(sectionSrc).toContain('isAppActive');

    const opsPulseSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsPulseSection.tsx'),
      'utf8',
    );
    expect(opsPulseSrc).toContain('loadHrTodayJobPayWatches');
    expect(opsPulseSrc).toContain('mergeActionFeedWithJobPayWatches');

    const timelineSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrEmployeeTimelineSheet.tsx'),
      'utf8',
    );
    expect(timelineSrc).toContain('gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS');
    expect(timelineSrc).toContain('projectSalaryFreeTimelineEvents');
    expect(timelineSrc).toContain('isClosedJobPayTimelineEvent');
    expect(timelineSrc).toContain('resolveTimelineEventTitleKey');
    expect(timelineSrc).toContain('resolveTimelinePayDisplay');
    expect(timelineSrc).toContain("t('hr.jobPay.timeline.payDetail'");
  });
});

describe('Stage 43 S43-4: Ops Pulse Watch Mapping Without Altering HR_OPS_PILLS', () => {
  it('keeps HR_OPS_PILLS unchanged and maps both Stage 43 watches into Job & Pay Change queue filters', () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_JOB_PAY_CHANGE_WATCH_IDS).toEqual([
      'hr-job-pay-change-pending-approval',
      'hr-job-pay-change-scheduled-due',
    ]);

    expect(actionFeedItemTitleKey('hr-job-pay-change-pending-approval')).toBe(
      'hr.ops.feed.items.hr-job-pay-change-pending-approval',
    );
    expect(actionFeedItemTitleKey('hr-job-pay-change-scheduled-due')).toBe(
      'hr.ops.feed.items.hr-job-pay-change-scheduled-due',
    );

    expect(
      resolveActionFeedNavigation(
        { id: 'hr-job-pay-change-pending-approval', href: '/hr/job-changes?status=pending_approval' },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'job-pay-change',
      changeFilter: 'pending_approval',
      buttonLabelKey: 'hr.ops.feed.actions.openJobPayChangePending',
    });

    expect(
      resolveActionFeedNavigation(
        { id: 'hr-job-pay-change-scheduled-due', href: '/hr/job-changes?status=scheduled' },
        { canOpenTeam: false },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'job-pay-change',
      changeFilter: 'scheduled',
      buttonLabelKey: 'hr.ops.feed.actions.openJobPayChangeScheduled',
    });

    // Bridge Stage 43 watches emitted by hr.today (today.list) into Action Feed items + bucket counts
    const projected = projectJobPayChangeTodayWatches(
      [
        {
          id: 'unrelated-watch',
          app: 'hr',
          count: 5,
          severity: 'info',
          href: '/hr/employees',
        },
        {
          id: 'hr-job-pay-change-pending-approval',
          app: 'hr',
          count: 2,
          severity: 'warn',
          dueAt: '2027-02-01T00:00:00Z',
          href: '/hr/employees?tab=approvals&section=job_pay_changes',
        },
      {
        id: 'hr-job-pay-change-scheduled-due',
        app: 'hr',
        count: 1,
        severity: 'block',
        dueAt: '2027-01-31T00:00:00Z',
        href: '/hr/employees?tab=directory&filter=scheduled_changes',
      },
      ],
      '2027-02-01',
    );
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      id: 'hr-job-pay-change-pending-approval',
      bucket: 'attention',
      severity: 'warn',
      count: 2,
      dueDate: '2027-02-01',
    });
    expect(projected[1]).toMatchObject({
      id: 'hr-job-pay-change-scheduled-due',
      bucket: 'overdue',
      severity: 'critical',
      count: 1,
      dueDate: '2027-01-31',
    });

    // A scheduled-due watch effective today (dueDate === todayIso) is within_7d, not overdue
    const dueToday = projectJobPayChangeTodayWatches(
      [
        {
          id: 'hr-job-pay-change-scheduled-due',
          app: 'hr',
          count: 1,
          severity: 'warn',
          dueAt: '2027-02-01T00:00:00Z',
          href: '/hr/employees?tab=directory&filter=scheduled_changes',
        },
      ],
      '2027-02-01',
    );
    expect(dueToday[0]).toMatchObject({
      id: 'hr-job-pay-change-scheduled-due',
      bucket: 'within_7d',
      dueDate: '2027-02-01',
    });

    const merged = mergeActionFeedWithJobPayWatches(
      [],
      { total: 0, overdue: 0, within_7d: 0, days_8_15: 0, days_16_30: 0, attention: 0 },
      projected,
    );
    expect(merged.items.map((it) => it.id)).toEqual([
      'hr-job-pay-change-pending-approval',
      'hr-job-pay-change-scheduled-due',
    ]);
    expect(merged.bucketCounts).toEqual({
      total: 3,
      overdue: 1,
      within_7d: 0,
      days_8_15: 0,
      days_16_30: 0,
      attention: 2,
    });
  });

  it('loads Stage 43 watches via loadHrTodayJobPayWatches and blocks offline with 0 RPCs', async () => {
    const todayList = vi.fn(async () => ({
      items: [
        {
          id: 'hr-job-pay-change-pending-approval',
          app: 'hr',
          count: 3,
          severity: 'warn' as const,
          dueAt: '2027-02-01T00:00:00Z',
          href: '/hr/employees?tab=approvals&section=job_pay_changes',
        },
      ],
    }));
    const client = { today: { list: todayList } } as unknown as LudyClient;

    expect(await loadHrTodayJobPayWatches({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(todayList).not.toHaveBeenCalled();

    const online = await loadHrTodayJobPayWatches({ client, isOffline: false });
    expect(online.ok).toBe(true);
    if (online.ok) {
      expect(online.value).toHaveLength(1);
      expect(online.value[0]?.id).toBe('hr-job-pay-change-pending-approval');
      expect(online.value[0]?.count).toBe(3);
    }
    expect(todayList).toHaveBeenCalledTimes(1);
  });
});

describe('Stage 43 S43-4: Hygiene, Zero Workspace Imports, minHeight: 48 Primitives, #1210 & vi/en i18n Parity', () => {
  const stage43SrcFiles = [
    'src/screens/hr/hr-query-cache.ts',
    'src/screens/hr/i18n-job-pay-change.ts',
    'src/screens/hr/job-pay-change-model.ts',
    'src/screens/hr/job-pay-change-actions.ts',
    'src/screens/hr/HrEmployeeTimelineSheet.tsx',
    'src/screens/hr/HrJobPayChangeSection.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
    'src/screens/hr/HrPeopleDocsView.tsx',
    'src/screens/hr/ops-pulse-actions.ts',
    'src/screens/hr/ops-pulse-model.ts',
    'src/screens/hr/i18n-ops-pulse.ts',
  ] as const;

  const uiScreens = [
    'src/screens/hr/HrEmployeeTimelineSheet.tsx',
    'src/screens/hr/HrJobPayChangeSection.tsx',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
    'src/screens/hr/HrPeopleDocsView.tsx',
  ] as const;

  it('enforces SPDX headers, zero @ludy/kernel-contract/@ludy/l10n-vn imports, zero dashes/console/storage APIs, and #1210 Vy-only rule', () => {
    for (const rel of stage43SrcFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(src, rel).not.toMatch(/[\u2014\u2013]/);
      expect(src, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, rel).not.toMatch(/\bBuffer\b/);
      expect(src, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(src, rel).not.toMatch(
        /AsyncStorage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      expect(src, rel).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
    }

    for (const rel of [
      'src/screens/hr/HrJobPayChangeSection.tsx',
      'src/screens/hr/HrEmployeeTimelineSheet.tsx',
    ] as const) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must not hardcode VND in money formatting`).not.toMatch(
        /format(?:Hr)?Money\([^)]*['"]VND['"]/,
      );
    }
  });

  it('uses shared minHeight: 48 primitives exclusively (zero raw Pressable/Touchable*)', () => {
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');

    for (const rel of uiScreens) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must use shared minHeight: 48 primitives`).not.toMatch(
        /<Pressable\b|<TouchableOpacity\b|<TouchableHighlight\b|<TouchableWithoutFeedback\b/,
      );
    }
  });

  it('maintains exact vi/en key and placeholder parity across Stage 43 i18n dictionaries', () => {
    for (const [name, dict] of [
      ['HR_JOB_PAY_CHANGE_MESSAGES', HR_JOB_PAY_CHANGE_MESSAGES],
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

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    expect(tVi('hr.jobPay.actions.approveMfa')).toBe('Duyệt (MFA)');
    expect(tEn('hr.jobPay.actions.approveMfa')).toBe('Approve (MFA)');
    expect(tVi('hr.jobPay.actions.approvedScheduledSuccess')).toContain('Áp dụng thay đổi đến hạn');
    expect(tVi('hr.jobPay.actions.approvedScheduledSuccess')).toContain('bảng lương');
    expect(tEn('hr.jobPay.actions.approvedScheduledSuccess')).toMatch(/Apply due changes/i);
    expect(tEn('hr.jobPay.actions.approvedScheduledSuccess')).toMatch(/payroll/i);
    expect(tVi('hr.ops.feed.items.hr-job-pay-change-pending-approval')).toContain('chờ duyệt');
    expect(tEn('hr.ops.feed.items.hr-job-pay-change-pending-approval')).toContain('awaiting approval');
  });
});
