// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-2 (#13211): KPI/OKR performance-linked compensation engine contracts.
// Bridges finalized Appraisals & OKR progress into Stage 43 effective-dated job/pay changes,
// paired recurring_allowance revisions, optional 1-time kpi_commission_entry bonus drafts,
// eSign addendum tracking, and Ly's 4 deterministic checks + optional metered zero-PII brief.
import { z } from 'zod';
import {
  HR_JOB_PAY_CHANGE_KINDS,
  HR_JOB_PAY_CHANGE_PAY_BASES,
  HR_JOB_PAY_CHANGE_STATUSES,
  zHrJobPayChangeSnapshotFigure,
  zHrJobPayChangeView,
  zHrStage43Money,
  zHrStage43YearMonth,
} from './hr-stage43.ts';
import { HR_RECURRING_ALLOWANCE_CALC_BASES, zHrProrateCapDays } from './hr-stage39a.ts';
import { HR_KPI_COMMISSION_STATUSES, HR_RECURRING_ALLOWANCE_CODES } from './hr-stage8c.ts';
import { HR_REVIEW_FINAL_OUTCOMES, HR_REVIEW_RATING_BANDS } from './hr-stage13a.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const zHrStage47BonusAllowanceMoney = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,2})?$/, 'non-negative decimal string fitting numeric(14, 2)')
  .refine((v) => !/^0+(\.0+)?$/.test(v), 'amount must be greater than 0');

export const zHrStage47BonusAllowanceNonNegMoney = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,2})?$/, 'non-negative decimal string fitting numeric(14, 2)');

export const zHrPerformanceCompAllowanceUpsert = z
  .strictObject({
    op: z.literal('upsert'),
    allowanceId: zId.nullable().optional(),
    code: z.enum(HR_RECURRING_ALLOWANCE_CODES),
    label: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character'),
    amount: zHrStage47BonusAllowanceMoney,
    taxExemptAmount: zHrStage47BonusAllowanceNonNegMoney.nullable().optional(),
    namedInContract: z.boolean().default(true),
    calcBasis: z.enum(HR_RECURRING_ALLOWANCE_CALC_BASES).default('flat_monthly'),
    prorateCapDays: zHrProrateCapDays.nullable().optional(),
    effectiveFrom: zLocalDate.nullable().optional(),
    effectiveTo: zLocalDate.nullable().optional(),
  })
  .refine(
    (v) =>
      v.effectiveFrom === undefined ||
      v.effectiveFrom === null ||
      v.effectiveTo === undefined ||
      v.effectiveTo === null ||
      v.effectiveTo >= v.effectiveFrom,
    { message: 'effectiveTo must be on or after effectiveFrom', path: ['effectiveTo'] },
  )
  .refine(
    (v) => v.calcBasis === 'per_worked_day' || v.prorateCapDays === undefined || v.prorateCapDays === null,
    { message: 'prorateCapDays is only valid when calcBasis is per_worked_day', path: ['prorateCapDays'] },
  );

export const zHrPerformanceCompAllowanceDeactivate = z
  .strictObject({
    op: z.literal('deactivate'),
    allowanceId: zId.nullable().optional(),
    code: z.enum(HR_RECURRING_ALLOWANCE_CODES),
    effectiveTo: zLocalDate.nullable().optional(),
  })
  .refine((v) => v.code !== 'other' || (v.allowanceId !== undefined && v.allowanceId !== null), {
    message: 'allowanceId is required when deactivating an other allowance',
    path: ['allowanceId'],
  });

export const zHrPerformanceCompAllowanceChange = z.discriminatedUnion('op', [
  zHrPerformanceCompAllowanceUpsert,
  zHrPerformanceCompAllowanceDeactivate,
]);
export type HrPerformanceCompAllowanceChange = z.infer<typeof zHrPerformanceCompAllowanceChange>;

export const zHrPerformanceCompAllowanceChangeList = z
  .array(zHrPerformanceCompAllowanceChange)
  .min(1)
  .max(20);

export const zHrPerformanceCompCycleWorkbenchInput = z.strictObject({
  cycleId: zId,
  legalEntityId: zId.optional(),
  onlyFinalized: z.boolean().default(true),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrPerformanceCompCycleWorkbenchInput = z.input<typeof zHrPerformanceCompCycleWorkbenchInput>;

export const zHrPerformanceCompWorkbenchAllowance = z.object({
  id: zId,
  code: z.enum(HR_RECURRING_ALLOWANCE_CODES),
  label: z.string(),
  amount: z.string(),
  taxExemptAmount: z.string(),
  calcBasis: z.enum(HR_RECURRING_ALLOWANCE_CALC_BASES),
  prorateCapDays: z.string().nullable(),
  namedInContract: z.boolean(),
  effectiveFrom: zLocalDate.nullable(),
  effectiveTo: zLocalDate.nullable(),
});

export const zHrPerformanceCompWorkbenchItem = z.object({
  reviewParticipantId: zId,
  employeeId: zId,
  employeeName: z.string(),
  legalEntityId: zId,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  stepStatus: z.enum(['pending_self', 'pending_manager', 'pending_final', 'finalized']),
  finalRatingBand: z.enum(HR_REVIEW_RATING_BANDS).nullable(),
  finalOutcome: z.enum(HR_REVIEW_FINAL_OUTCOMES).nullable(),
  finalizedAt: z.string().nullable(),
  okrCount: z.number().int().nonnegative(),
  okrAvgProgressPct: z.string().nullable(),
  currency: z.string(),
  payBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable(),
  currentBaseWage: z.string().nullable(),
  currentHourlyRate: z.string().nullable(),
  currentPieceRate: z.string().nullable(),
  activeAllowances: z.array(zHrPerformanceCompWorkbenchAllowance),
  activeAllowanceMonthlyTotal: z.string(),
  linkedChange: z
    .object({
      id: zId,
      changeKind: z.enum(HR_JOB_PAY_CHANGE_KINDS),
      effectiveOn: zLocalDate,
      status: z.enum(HR_JOB_PAY_CHANGE_STATUSES),
      contractAddendumId: zId.nullable(),
      addendumStatus: z.string().nullable(),
      addendumEsignStatus: z.string().nullable(),
      allowanceChangeCount: z.number().int().nonnegative(),
    })
    .nullable(),
  linkedBonus: z
    .object({
      id: zId,
      periodMonth: zHrStage43YearMonth,
      amount: z.string(),
      status: z.enum(HR_KPI_COMMISSION_STATUSES),
      payrollRunId: zId.nullable(),
    })
    .nullable(),
});
export type HrPerformanceCompWorkbenchItem = z.infer<typeof zHrPerformanceCompWorkbenchItem>;

export const zHrPerformanceCompCycleWorkbenchResult = z.object({
  cycleId: zId,
  cycleTitle: z.string(),
  periodLabel: z.string(),
  okrQuarter: z.string().nullable(),
  legalEntityId: zId,
  localizationPack: z.enum(['vn', 'global']),
  currency: z.string(),
  budgetSummary: z
    .object({
      periodMonth: zHrStage43YearMonth,
      scopeType: z.enum(['org', 'department', 'work_location']),
      capAmount: z.string(),
      currentCommittedMonthly: z.string(),
      headroomAmount: z.string(),
    })
    .nullable(),
  items: z.array(zHrPerformanceCompWorkbenchItem),
});
export type HrPerformanceCompCycleWorkbenchResult = z.infer<typeof zHrPerformanceCompCycleWorkbenchResult>;

export const zHrPerformanceCompSimulateInput = z.strictObject({
  reviewParticipantId: zId,
  changeKind: z.enum(HR_JOB_PAY_CHANGE_KINDS).default('raise'),
  effectiveOn: zLocalDate,
  newJobTitle: z.string().trim().min(1).max(160).nullable().optional(),
  newPayBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable().optional(),
  newBaseWage: zHrStage43Money.nullable().optional(),
  newHourlyRate: zHrStage43Money.nullable().optional(),
  newPieceRate: zHrStage43Money.nullable().optional(),
  allowanceChanges: zHrPerformanceCompAllowanceChangeList.nullable().optional(),
  kpiBonusAmount: zHrStage47BonusAllowanceMoney.nullable().optional(),
  bonusPeriodMonth: zHrStage43YearMonth.nullable().optional(),
});
export type HrPerformanceCompSimulateInput = z.input<typeof zHrPerformanceCompSimulateInput>;

export const zHrPerformanceCompBudgetImpact = z.object({
  planId: zId,
  scopeType: z.enum(['org', 'department', 'work_location']),
  fiscalYear: z.number().int(),
  periodMonth: zHrStage43YearMonth.nullable(),
  capAmount: z.string(),
  currentCommittedMonthly: z.string(),
  proposedMonthlyIncrease: z.string(),
  oneTimeBonusAmount: z.string(),
  projectedTotal: z.string(),
  headroomAfter: z.string(),
  exceedsCap: z.boolean(),
  employerBurdenIncluded: z.boolean(),
});
export type HrPerformanceCompBudgetImpact = z.infer<typeof zHrPerformanceCompBudgetImpact>;

export const zHrPerformanceCompSimulateResult = z.object({
  reviewParticipantId: zId,
  employeeId: zId,
  legalEntityId: zId,
  localizationPack: z.enum(['vn', 'global']),
  currency: z.string(),
  effectiveOn: zLocalDate,
  payrollEffectiveMonth: zHrStage43YearMonth,
  bonusPeriodMonth: zHrStage43YearMonth,
  isMidMonth: z.boolean(),
  midMonthProRataDelta: z.string(),
  hasPayChange: z.boolean(),
  hasAllowanceChange: z.boolean(),
  hasBonusProposal: z.boolean(),
  requiresStepUpMfa: z.boolean(),
  payDeltaPct: z.string().nullable(),
  oneTimeBonusAmount: z.string(),
  allowanceMonthlyBefore: z.string(),
  allowanceMonthlyAfter: z.string(),
  allowanceMonthlyDelta: z.string(),
  before: zHrJobPayChangeSnapshotFigure,
  after: zHrJobPayChangeSnapshotFigure,
  deltas: z.object({
    gross: z.string(),
    employeeDeductions: z.string(),
    taxWithholding: z.string(),
    net: z.string(),
    employerStatutoryCost: z.string(),
    totalEmployerCost: z.string(),
  }),
  budgetImpact: zHrPerformanceCompBudgetImpact.nullable(),
  hasActiveProposal: z.boolean(),
  hasActiveBonus: z.boolean(),
  lockedPayrollMonths: z.array(zHrStage43YearMonth),
});
export type HrPerformanceCompSimulateResult = z.infer<typeof zHrPerformanceCompSimulateResult>;

export const zHrPerformanceCompProposeInput = z.strictObject({
  reviewParticipantId: zId,
  changeKind: z.enum(HR_JOB_PAY_CHANGE_KINDS).default('raise'),
  effectiveOn: zLocalDate,
  newJobTitle: z.string().trim().min(1).max(160).nullable().optional(),
  newPayBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable().optional(),
  newBaseWage: zHrStage43Money.nullable().optional(),
  newHourlyRate: zHrStage43Money.nullable().optional(),
  newPieceRate: zHrStage43Money.nullable().optional(),
  allowanceChanges: zHrPerformanceCompAllowanceChangeList.nullable().optional(),
  kpiBonusAmount: zHrStage47BonusAllowanceMoney.nullable().optional(),
  bonusPeriodMonth: zHrStage43YearMonth.nullable().optional(),
  bonusTitle: z.string().trim().min(1).max(200).refine(noNul, 'no NUL character').nullable().optional(),
  reasonCode: z.string().trim().min(1).max(64).nullable().optional(),
  note: z.string().trim().min(1).max(1000).refine(noNul, 'no NUL character').nullable().optional(),
  createAddendumDraft: z.boolean().optional(),
  addendumNumber: z.string().trim().min(1).max(80).optional(),
  addendumSummary: z.string().trim().min(1).max(2000).optional(),
});
export type HrPerformanceCompProposeInput = z.input<typeof zHrPerformanceCompProposeInput>;

export const zHrPerformanceCompProposeResult = z.object({
  reviewParticipantId: zId,
  employeeId: zId,
  legalEntityId: zId,
  change: zHrJobPayChangeView.nullable(),
  bonusEntry: z
    .object({
      id: zId,
      periodMonth: zHrStage43YearMonth,
      amount: z.string(),
      status: z.enum(HR_KPI_COMMISSION_STATUSES),
      reviewParticipantId: zId,
    })
    .nullable(),
  budgetImpact: zHrPerformanceCompBudgetImpact.nullable(),
  allowanceChangeCount: z.number().int().nonnegative(),
  contractAddendumId: zId.nullable(),
});
export type HrPerformanceCompProposeResult = z.infer<typeof zHrPerformanceCompProposeResult>;

// ---------------------------------------------------------------------------
// Ly's 4 deterministic checks & optional metered zero-PII brief
// ---------------------------------------------------------------------------

export const HR_PERFORMANCE_COMP_CHECK_CODES = [
  'duplicate_or_active_proposal',
  'budget_cap_impact',
  'compensation_guardrail',
  'mid_month_or_payroll_lock',
] as const;
export type HrPerformanceCompCheckCode = (typeof HR_PERFORMANCE_COMP_CHECK_CODES)[number];

export const HR_PERFORMANCE_COMP_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;
export type HrPerformanceCompAiReason = (typeof HR_PERFORMANCE_COMP_AI_REASONS)[number];

export const zHrPerformanceCompBriefAsk = z.strictObject({
  reviewParticipantId: zId,
  changeKind: z.enum(HR_JOB_PAY_CHANGE_KINDS).default('raise'),
  effectiveOn: zLocalDate,
  newJobTitle: z.string().trim().min(1).max(160).nullable().optional(),
  newPayBasis: z.enum(HR_JOB_PAY_CHANGE_PAY_BASES).nullable().optional(),
  newBaseWage: zHrStage43Money.nullable().optional(),
  newHourlyRate: zHrStage43Money.nullable().optional(),
  newPieceRate: zHrStage43Money.nullable().optional(),
  allowanceChanges: zHrPerformanceCompAllowanceChangeList.nullable().optional(),
  kpiBonusAmount: zHrStage47BonusAllowanceMoney.nullable().optional(),
  bonusPeriodMonth: zHrStage43YearMonth.nullable().optional(),
  lang: z.enum(['vi', 'en']).optional(),
  checksOnly: z.boolean().optional(),
});
export type HrPerformanceCompBriefAsk = z.input<typeof zHrPerformanceCompBriefAsk>;

export const zHrPerformanceCompCheck = z.strictObject({
  code: z.enum(HR_PERFORMANCE_COMP_CHECK_CODES),
  severity: z.enum(['info', 'warn', 'block']),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  aliases: z.array(z.string()),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrPerformanceCompCheck = z.infer<typeof zHrPerformanceCompCheck>;

export const zHrPerformanceCompBriefResult = z.strictObject({
  reviewParticipantId: zId,
  localizationPack: z.enum(['vn', 'global']),
  currency: z.string(),
  effectiveOn: zLocalDate,
  payrollEffectiveMonth: zHrStage43YearMonth,
  checks: z.array(zHrPerformanceCompCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_PERFORMANCE_COMP_AI_REASONS),
  }),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrPerformanceCompBriefResult = z.infer<typeof zHrPerformanceCompBriefResult>;

export const zHrPerformanceCompBriefAuditInput = z.strictObject({
  reviewParticipantId: zId,
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiOutcome: z.enum(HR_PERFORMANCE_COMP_AI_REASONS),
  checkCount: z.number().int().nonnegative(),
  flaggedCheckCount: z.number().int().nonnegative(),
  blockingCheckCount: z.number().int().nonnegative(),
});
export type HrPerformanceCompBriefAuditInput = z.infer<typeof zHrPerformanceCompBriefAuditInput>;
