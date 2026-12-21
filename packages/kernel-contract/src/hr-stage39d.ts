// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for HR Stage 39D (#11135, docs/plan/payroll.md section 41):
// Workforce headcount plans, monthly payroll budget caps, 1-click baseline seeding,
// and salary-isolated manager headcount slot visibility.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_BUDGET_SCOPE_TYPE_VALUES = ['org', 'department', 'work_location'] as const;
export type HrBudgetScopeTypeValue = (typeof HR_BUDGET_SCOPE_TYPE_VALUES)[number];

export const HR_BUDGET_STATUS_VALUES = ['active', 'archived'] as const;
export type HrBudgetStatusValue = (typeof HR_BUDGET_STATUS_VALUES)[number];

export const HR_BUDGET_BASELINE_SOURCE_VALUES = [
  'locked_payroll_run',
  'target_revenue_pct',
  'manual_cap',
] as const;
export type HrBudgetBaselineSourceValue = (typeof HR_BUDGET_BASELINE_SOURCE_VALUES)[number];

export const HR_BUDGET_SEED_MODE_VALUES = ['annual_org', 'monthly_org'] as const;
export type HrBudgetSeedModeValue = (typeof HR_BUDGET_SEED_MODE_VALUES)[number];

export const zHrFiscalYear = z.number().int().min(2020).max(2100);

export const zHrBudgetNonNegativeMoney = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'non-negative decimal amount');

export const zHrBudgetPct = z
  .string()
  .trim()
  .regex(/^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/, 'percentage between 0 and 100');

export const zHrBudgetPlanView = z.object({
  id: zId,
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  periodMonth: zHrMonth.nullable(),
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  payrollCapVnd: z.string(),
  targetRevenueVnd: z.string().nullable(),
  targetPayrollPctOfRevenue: z.string().nullable(),
  employerBurdenIncluded: z.boolean(),
  status: z.enum(HR_BUDGET_STATUS_VALUES),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrBudgetPlanView = z.infer<typeof zHrBudgetPlanView>;

export const zHrBudgetPlanList = z.strictObject({
  legalEntityId: zId.optional(),
  fiscalYear: zHrFiscalYear.optional(),
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES).optional(),
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  includeArchived: z.boolean().optional(),
});
export type HrBudgetPlanList = z.infer<typeof zHrBudgetPlanList>;

export const zHrBudgetPlanListResult = z.object({
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  plans: z.array(zHrBudgetPlanView),
});
export type HrBudgetPlanListResult = z.infer<typeof zHrBudgetPlanListResult>;

export const zHrBudgetPlanUpsert = z.strictObject({
  id: zId.optional(),
  legalEntityId: zId.optional(),
  fiscalYear: zHrFiscalYear,
  periodMonth: zHrMonth.nullable().optional(),
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES).default('org'),
  departmentId: zId.nullable().optional(),
  workLocationId: zId.nullable().optional(),
  payrollCapVnd: zHrBudgetNonNegativeMoney,
  targetRevenueVnd: zHrBudgetNonNegativeMoney.nullable().optional(),
  targetPayrollPctOfRevenue: zHrBudgetPct.nullable().optional(),
  employerBurdenIncluded: z.boolean().optional(),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrBudgetPlanUpsert = z.infer<typeof zHrBudgetPlanUpsert>;

export const zHrBudgetPlanRef = z.strictObject({
  id: zId,
});
export type HrBudgetPlanRef = z.infer<typeof zHrBudgetPlanRef>;

export const zHrBudgetPlanActionResult = z.object({
  plan: zHrBudgetPlanView,
});
export type HrBudgetPlanActionResult = z.infer<typeof zHrBudgetPlanActionResult>;

export const zHrBudgetPlanSeedBaseline = z.strictObject({
  legalEntityId: zId.optional(),
  fiscalYear: zHrFiscalYear,
  mode: z.enum(HR_BUDGET_SEED_MODE_VALUES).default('annual_org'),
  growthBufferPct: zHrBudgetPct.optional(),
  targetRevenueVnd: zHrBudgetNonNegativeMoney.nullable().optional(),
  targetPayrollPctOfRevenue: zHrBudgetPct.nullable().optional(),
  fallbackMonthlyCapVnd: zHrBudgetNonNegativeMoney.nullable().optional(),
  employerBurdenIncluded: z.boolean().optional(),
  overwriteExisting: z.boolean().optional(),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrBudgetPlanSeedBaseline = z.infer<typeof zHrBudgetPlanSeedBaseline>;

export const zHrBudgetPlanSeedBaselineResult = z.object({
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  sourceKind: z.enum(HR_BUDGET_BASELINE_SOURCE_VALUES),
  sourcePayrollRunMonth: zHrMonth.nullable(),
  baselineMonthlyCapVnd: z.string(),
  createdCount: z.number().int().min(0),
  updatedCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
  plans: z.array(zHrBudgetPlanView),
});
export type HrBudgetPlanSeedBaselineResult = z.infer<typeof zHrBudgetPlanSeedBaselineResult>;

export const zHrHeadcountLineView = z.object({
  id: zId,
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  roleTitle: z.string(),
  approvedHeadcount: z.number().int().min(0),
  plannedMonthlyGrossVnd: z.string().nullable(),
  plannedStartMonth: zHrMonth.nullable(),
  status: z.enum(HR_BUDGET_STATUS_VALUES),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrHeadcountLineView = z.infer<typeof zHrHeadcountLineView>;

export const zHrHeadcountLineList = z.strictObject({
  legalEntityId: zId.optional(),
  fiscalYear: zHrFiscalYear.optional(),
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES).optional(),
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  includeArchived: z.boolean().optional(),
});
export type HrHeadcountLineList = z.infer<typeof zHrHeadcountLineList>;

export const zHrHeadcountLineListResult = z.object({
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  lines: z.array(zHrHeadcountLineView),
  totalApprovedHeadcount: z.number().int().min(0),
});
export type HrHeadcountLineListResult = z.infer<typeof zHrHeadcountLineListResult>;

export const zHrHeadcountLineUpsert = z.strictObject({
  id: zId.optional(),
  legalEntityId: zId.optional(),
  fiscalYear: zHrFiscalYear,
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES).default('org'),
  departmentId: zId.nullable().optional(),
  workLocationId: zId.nullable().optional(),
  roleTitle: z.string().trim().min(1).max(120),
  approvedHeadcount: z.number().int().min(0).max(10000),
  plannedMonthlyGrossVnd: zHrBudgetNonNegativeMoney.nullable().optional(),
  plannedStartMonth: zHrMonth.nullable().optional(),
  note: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type HrHeadcountLineUpsert = z.infer<typeof zHrHeadcountLineUpsert>;

export const zHrHeadcountLineRef = z.strictObject({
  id: zId,
});
export type HrHeadcountLineRef = z.infer<typeof zHrHeadcountLineRef>;

export const zHrHeadcountLineActionResult = z.object({
  line: zHrHeadcountLineView,
});
export type HrHeadcountLineActionResult = z.infer<typeof zHrHeadcountLineActionResult>;

// Strictly non-monetary manager view: zero VND / salary fields allowed.
export const zHrHeadcountSlotView = z.strictObject({
  id: zId,
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  roleTitle: z.string(),
  approvedHeadcount: z.number().int().min(0),
  activeHeadcount: z.number().int().min(0),
  openJobOpeningCount: z.number().int().min(0),
  remainingSlots: z.number().int(),
  plannedStartMonth: zHrMonth.nullable(),
  status: z.enum(HR_BUDGET_STATUS_VALUES),
});
export type HrHeadcountSlotView = z.infer<typeof zHrHeadcountSlotView>;

export const zHrHeadcountSlotList = z.strictObject({
  legalEntityId: zId.optional(),
  fiscalYear: zHrFiscalYear.optional(),
});
export type HrHeadcountSlotList = z.infer<typeof zHrHeadcountSlotList>;

export const zHrHeadcountSlotListResult = z.strictObject({
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  scopeRole: z.enum(['admin', 'manager']),
  slots: z.array(zHrHeadcountSlotView),
  totalApprovedHeadcount: z.number().int().min(0),
});
export type HrHeadcountSlotListResult = z.infer<typeof zHrHeadcountSlotListResult>;
