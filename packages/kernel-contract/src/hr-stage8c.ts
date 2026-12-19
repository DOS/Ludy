// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8C (#5424): recurring PIT-split monthly contract allowances, KPI bonus / sales commission entries,
// interactive decimal.js salary raise simulator, and AI Coworker Ly impact summary (`hr.raise_impact_summary`).
import { z } from 'zod';
import { zHrWage } from './hr.ts';
import { zHrDays, zHrMonth, zHrRuleRef } from './hr-payroll.ts';
import { HR_RECURRING_ALLOWANCE_CALC_BASES, zHrProrateCapDays } from './hr-stage39a.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_RECURRING_ALLOWANCE_CODES = [
  'lunch',
  'phone',
  'transport',
  'uniform',
  'housing',
  'responsibility',
  'other',
] as const;
export type HrRecurringAllowanceCode = (typeof HR_RECURRING_ALLOWANCE_CODES)[number];

export const HR_KPI_COMMISSION_KINDS = ['kpi_bonus', 'commission'] as const;
export type HrKpiCommissionKind = (typeof HR_KPI_COMMISSION_KINDS)[number];

export const HR_KPI_COMMISSION_STATUSES = ['draft', 'approved', 'rejected', 'cancelled'] as const;
export type HrKpiCommissionStatus = (typeof HR_KPI_COMMISSION_STATUSES)[number];

export const HR_RAISE_MODES = ['percent', 'amount'] as const;
export type HrRaiseMode = (typeof HR_RAISE_MODES)[number];

export const HR_RAISE_IMPACT_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
] as const;
export type HrRaiseImpactAiReason = (typeof HR_RAISE_IMPACT_AI_REASONS)[number];

const zPositiveAllowanceAmount = zHrWage.refine((v) => !/^0+(\.0+)?$/.test(v), 'amount must be greater than 0');
const zAllowanceLabel = z.string().trim().min(1).max(120).refine(noNul, 'no NUL character');
const zStage8cNote = z.string().trim().min(1).max(1000).refine(noNul, 'no NUL character');
const zKpiTitle = z.string().trim().min(1).max(200).refine(noNul, 'no NUL character');

// Raise percentage string: 0..200 with at most 2 decimals, never a JS number.
export const zHrRaisePercent = z
  .string()
  .trim()
  .regex(/^(?:200(?:\.0{1,2})?|1\d{2}(?:\.\d{1,2})?|[1-9]\d(?:\.\d{1,2})?|\d(?:\.\d{1,2})?)$/, 'raise percent 0..200');

// ---------------------------------------------------------------------------------------------------------------------
// 1. Recurring PIT-split allowances (`ludy_hr.recurring_allowance`)
// ---------------------------------------------------------------------------------------------------------------------

export const zHrRecurringAllowanceList = z.strictObject({
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  activeOnly: z.boolean().default(false),
  month: zHrMonth.optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export type HrRecurringAllowanceList = z.input<typeof zHrRecurringAllowanceList>;

export const zHrRecurringAllowanceCreate = z
  .strictObject({
    employeeId: zId,
    code: z.enum(HR_RECURRING_ALLOWANCE_CODES),
    label: zAllowanceLabel,
    amount: zPositiveAllowanceAmount,
    taxExemptAmount: zHrWage.optional(),
    namedInContract: z.boolean().default(true),
    calcBasis: z.enum(HR_RECURRING_ALLOWANCE_CALC_BASES).default('flat_monthly'),
    prorateCapDays: zHrProrateCapDays.nullable().optional(),
    effectiveFrom: zLocalDate.nullable().optional(),
    effectiveTo: zLocalDate.nullable().optional(),
    note: zStage8cNote.nullable().optional(),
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
export type HrRecurringAllowanceCreate = z.input<typeof zHrRecurringAllowanceCreate>;

export const zHrRecurringAllowanceUpdate = z
  .strictObject({
    allowanceId: zId,
    label: zAllowanceLabel.optional(),
    amount: zPositiveAllowanceAmount.optional(),
    taxExemptAmount: zHrWage.optional(),
    namedInContract: z.boolean().optional(),
    calcBasis: z.enum(HR_RECURRING_ALLOWANCE_CALC_BASES).optional(),
    prorateCapDays: zHrProrateCapDays.nullable().optional(),
    active: z.boolean().optional(),
    effectiveFrom: zLocalDate.nullable().optional(),
    effectiveTo: zLocalDate.nullable().optional(),
    note: zStage8cNote.nullable().optional(),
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
    (v) => v.calcBasis !== 'flat_monthly' || v.prorateCapDays === undefined || v.prorateCapDays === null,
    { message: 'prorateCapDays must be cleared when calcBasis is flat_monthly', path: ['prorateCapDays'] },
  );
export type HrRecurringAllowanceUpdate = z.input<typeof zHrRecurringAllowanceUpdate>;

export const zHrRecurringAllowanceRef = z.strictObject({ allowanceId: zId });
export type HrRecurringAllowanceRef = z.infer<typeof zHrRecurringAllowanceRef>;

export const zHrRecurringAllowanceView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  code: z.enum(HR_RECURRING_ALLOWANCE_CODES),
  label: z.string(),
  amount: z.string(),
  taxExemptAmount: z.string(),
  taxableAmount: z.string(),
  capLimit: z.string(),
  capExceeded: z.boolean(),
  capRuleId: z.string().nullable(),
  namedInContract: z.boolean(),
  calcBasis: z.enum(HR_RECURRING_ALLOWANCE_CALC_BASES),
  prorateCapDays: z.string().nullable(),
  active: z.boolean(),
  effectiveFrom: z.string().nullable(),
  effectiveTo: z.string().nullable(),
  note: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrRecurringAllowanceView = z.infer<typeof zHrRecurringAllowanceView>;

export const zHrRecurringAllowanceActionResult = z.object({
  allowanceId: zId,
  active: z.boolean(),
});
export type HrRecurringAllowanceActionResult = z.infer<typeof zHrRecurringAllowanceActionResult>;

// ---------------------------------------------------------------------------------------------------------------------
// 2. KPI bonuses & sales commissions (`ludy_hr.kpi_commission_entry`)
// ---------------------------------------------------------------------------------------------------------------------

export const zHrKpiCommissionList = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrMonth.optional(),
  employeeId: zId.optional(),
  status: z.enum(HR_KPI_COMMISSION_STATUSES).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export type HrKpiCommissionList = z.input<typeof zHrKpiCommissionList>;

export const zHrKpiCommissionCreate = z.strictObject({
  employeeId: zId,
  periodMonth: zHrMonth,
  kind: z.enum(HR_KPI_COMMISSION_KINDS),
  amount: zPositiveAllowanceAmount,
  title: zKpiTitle.nullable().optional(),
  note: zStage8cNote.nullable().optional(),
});
export type HrKpiCommissionCreate = z.input<typeof zHrKpiCommissionCreate>;

export const zHrKpiCommissionUpdate = z.strictObject({
  entryId: zId,
  amount: zPositiveAllowanceAmount.optional(),
  title: zKpiTitle.nullable().optional(),
  note: zStage8cNote.nullable().optional(),
});
export type HrKpiCommissionUpdate = z.input<typeof zHrKpiCommissionUpdate>;

export const zHrKpiCommissionDecide = z.strictObject({
  entryId: zId,
  note: zStage8cNote.optional(),
});
export type HrKpiCommissionDecide = z.input<typeof zHrKpiCommissionDecide>;

export const zHrKpiCommissionRef = z.strictObject({ entryId: zId });
export type HrKpiCommissionRef = z.infer<typeof zHrKpiCommissionRef>;

export const zHrKpiCommissionView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  periodMonth: z.string(),
  kind: z.enum(HR_KPI_COMMISSION_KINDS),
  amount: z.string(),
  title: z.string().nullable(),
  note: z.string().nullable(),
  status: z.enum(HR_KPI_COMMISSION_STATUSES),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  payrollRunId: zId.nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canApprove: z.boolean(),
  canEdit: z.boolean(),
  canCancel: z.boolean(),
});
export type HrKpiCommissionView = z.infer<typeof zHrKpiCommissionView>;

export const zHrKpiCommissionActionResult = z.object({
  entryId: zId,
  status: z.enum(HR_KPI_COMMISSION_STATUSES),
  payrollSynced: z.boolean().optional(),
  payrollSyncSkippedReason: z.literal('manual_override').optional(),
});
export type HrKpiCommissionActionResult = z.infer<typeof zHrKpiCommissionActionResult>;

export const zHrRunSyncStage8c = z.strictObject({
  runId: zId,
  resetManualOverridesForLineId: zId.optional(),
});
export type HrRunSyncStage8c = z.infer<typeof zHrRunSyncStage8c>;

// ---------------------------------------------------------------------------------------------------------------------
// 3. Interactive decimal.js Salary Raise Simulator & Human-Approved Apply + Ly Impact Summary
// ---------------------------------------------------------------------------------------------------------------------

export const zHrRaiseOverrideItem = z
  .strictObject({
    employeeId: zId,
    mode: z.enum(HR_RAISE_MODES),
    value: z.string().trim(),
  })
  .superRefine((val, ctx) => {
    const ok = val.mode === 'percent' ? zHrRaisePercent.safeParse(val.value).success : zHrWage.safeParse(val.value).success;
    if (!ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: val.mode === 'percent' ? 'percent must be 0..200' : 'amount must be non-negative decimal',
        path: ['value'],
      });
    }
  });
export type HrRaiseOverrideItem = z.infer<typeof zHrRaiseOverrideItem>;

export const zHrRaiseSimulateAsk = z
  .strictObject({
    legalEntityId: zId.optional(),
    departmentId: zId.optional(),
    month: zHrMonth.optional(),
    workingDays: zHrDays.optional(),
    defaultMode: z.enum(HR_RAISE_MODES).default('percent'),
    defaultValue: z.string().trim().default('10'),
    overrides: z
      .array(zHrRaiseOverrideItem)
      .max(200)
      .refine((rows) => new Set(rows.map((r) => r.employeeId)).size === rows.length, { message: 'duplicate employeeId' })
      .optional(),
  })
  .superRefine((val, ctx) => {
    const ok =
      val.defaultMode === 'percent'
        ? zHrRaisePercent.safeParse(val.defaultValue).success
        : zHrWage.safeParse(val.defaultValue).success;
    if (!ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: val.defaultMode === 'percent' ? 'defaultValue must be 0..200' : 'defaultValue must be decimal string',
        path: ['defaultValue'],
      });
    }
  });
export type HrRaiseSimulateAsk = z.input<typeof zHrRaiseSimulateAsk>;

export const zHrRaiseSimulateRow = z.object({
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  payBasis: z.enum(['monthly', 'hourly', 'piece_rate']),
  appliedMode: z.enum(HR_RAISE_MODES),
  appliedValue: z.string(),
  currentBaseWage: z.string(),
  proposedBaseWage: z.string(),
  deltaBaseWage: z.string(),
  deltaBasePercent: z.string(),
  recurringAllowanceTotal: z.string(),
  recurringAllowanceExempt: z.string(),
  recurringAllowanceTaxable: z.string(),
  currentGross: z.string(),
  proposedGross: z.string(),
  deltaGross: z.string(),
  currentEmployerInsurance: z.string(),
  proposedEmployerInsurance: z.string(),
  deltaEmployerInsurance: z.string(),
  currentPit: z.string(),
  proposedPit: z.string(),
  deltaPit: z.string(),
  currentNet: z.string(),
  proposedNet: z.string(),
  deltaNet: z.string(),
  currentEmployerCost: z.string(),
  proposedEmployerCost: z.string(),
  deltaEmployerCost: z.string(),
  annualizedDeltaEmployerCost: z.string(),
  latestEffectiveFrom: z.string(),
});
export type HrRaiseSimulateRow = z.infer<typeof zHrRaiseSimulateRow>;

export const zHrRaiseSimulateTotals = z.object({
  employeeCount: z.number().int().nonnegative(),
  raisedCount: z.number().int().nonnegative(),
  currentBaseWage: z.string(),
  proposedBaseWage: z.string(),
  deltaBaseWage: z.string(),
  recurringAllowanceTotal: z.string(),
  recurringAllowanceExempt: z.string(),
  recurringAllowanceTaxable: z.string(),
  currentGross: z.string(),
  proposedGross: z.string(),
  deltaGross: z.string(),
  currentEmployerInsurance: z.string(),
  proposedEmployerInsurance: z.string(),
  deltaEmployerInsurance: z.string(),
  currentPit: z.string(),
  proposedPit: z.string(),
  deltaPit: z.string(),
  currentNet: z.string(),
  proposedNet: z.string(),
  deltaNet: z.string(),
  currentEmployerCost: z.string(),
  proposedEmployerCost: z.string(),
  deltaEmployerCost: z.string(),
  annualizedDeltaEmployerCost: z.string(),
});
export type HrRaiseSimulateTotals = z.infer<typeof zHrRaiseSimulateTotals>;

export const zHrRaiseSimulateResult = z.object({
  legalEntityId: zId,
  month: z.string(),
  workingDays: z.string(),
  rows: z.array(zHrRaiseSimulateRow),
  totals: zHrRaiseSimulateTotals,
  rulesUsed: z.array(zHrRuleRef),
});
export type HrRaiseSimulateResult = z.infer<typeof zHrRaiseSimulateResult>;

export const zHrRaiseImpactAsk = z
  .strictObject({
    legalEntityId: zId.optional(),
    departmentId: zId.optional(),
    month: zHrMonth.optional(),
    workingDays: zHrDays.optional(),
    defaultMode: z.enum(HR_RAISE_MODES).default('percent'),
    defaultValue: z.string().trim().default('10'),
    overrides: z
      .array(zHrRaiseOverrideItem)
      .max(200)
      .refine((rows) => new Set(rows.map((r) => r.employeeId)).size === rows.length, { message: 'duplicate employeeId' })
      .optional(),
    lang: z.enum(['vi', 'en']).default('vi'),
  })
  .superRefine((val, ctx) => {
    const ok =
      val.defaultMode === 'percent'
        ? zHrRaisePercent.safeParse(val.defaultValue).success
        : zHrWage.safeParse(val.defaultValue).success;
    if (!ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: val.defaultMode === 'percent' ? 'defaultValue must be 0..200' : 'defaultValue must be decimal string',
        path: ['defaultValue'],
      });
    }
  });
export type HrRaiseImpactAsk = z.input<typeof zHrRaiseImpactAsk>;

export const zHrRaiseImpactResult = z.object({
  legalEntityId: zId,
  month: z.string(),
  tainted: z.literal(true),
  summary: z.string(),
  highlights: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(HR_RAISE_IMPACT_AI_REASONS),
  }),
});
export type HrRaiseImpactResult = z.infer<typeof zHrRaiseImpactResult>;

export const zHrRaiseImpactAudit = z.strictObject({
  legalEntityId: zId,
  month: zHrMonth,
  aiReason: z.enum(HR_RAISE_IMPACT_AI_REASONS),
});
export type HrRaiseImpactAudit = z.infer<typeof zHrRaiseImpactAudit>;

export const zHrRaiseAiStatusAsk = z.strictObject({});
export type HrRaiseAiStatusAsk = z.infer<typeof zHrRaiseAiStatusAsk>;

export const zHrRaiseApplyInput = z.strictObject({
  employeeId: zId,
  newBaseWage: zPositiveAllowanceAmount,
  effectiveFrom: zLocalDate,
});
export type HrRaiseApplyInput = z.infer<typeof zHrRaiseApplyInput>;

// ---------------------------------------------------------------------------------------------------------------------
// 4. Self-service read-only compensation view (`/hr/my`)
// ---------------------------------------------------------------------------------------------------------------------

export const zHrSelfCompensationAsk = z.strictObject({
  periodMonth: zHrMonth.optional(),
});
export type HrSelfCompensationAsk = z.input<typeof zHrSelfCompensationAsk>;

export const zHrSelfRecurringAllowanceView = z.object({
  id: zId,
  code: z.enum(HR_RECURRING_ALLOWANCE_CODES),
  label: z.string(),
  amount: z.string(),
  taxExemptAmount: z.string(),
  taxableAmount: z.string(),
  namedInContract: z.boolean(),
  calcBasis: z.enum(HR_RECURRING_ALLOWANCE_CALC_BASES),
  prorateCapDays: z.string().nullable(),
  active: z.boolean(),
  effectiveFrom: z.string().nullable(),
  effectiveTo: z.string().nullable(),
});
export type HrSelfRecurringAllowanceView = z.infer<typeof zHrSelfRecurringAllowanceView>;

export const zHrSelfKpiCommissionView = z.object({
  id: zId,
  periodMonth: z.string(),
  kind: z.enum(HR_KPI_COMMISSION_KINDS),
  amount: z.string(),
  title: z.string().nullable(),
  reviewedAt: z.string().nullable(),
});
export type HrSelfKpiCommissionView = z.infer<typeof zHrSelfKpiCommissionView>;

export const zHrSelfCompensationResult = z.object({
  linked: z.boolean(),
  allowances: z.array(zHrSelfRecurringAllowanceView),
  approvedCommissions: z.array(zHrSelfKpiCommissionView),
});
export type HrSelfCompensationResult = z.infer<typeof zHrSelfCompensationResult>;
