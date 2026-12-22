// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for HR Stage 39D (#11135, docs/plan/payroll.md section 41):
// Workforce headcount plans, monthly payroll budget caps, 1-click baseline seeding,
// and salary-isolated manager headcount slot visibility.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zId, zLocalizationPack } from './schemas.ts';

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
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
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
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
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

// ============================================================================
// Stage 39D S39D-2 (#11136): 3/6/12M Payroll Cash-Outflow Engine, Read-Only
// Finance Revenue Bridge, "+1 Hire" Simulator, Non-Blocking Advisory Checks,
// Formula-Safe 3-Sheet XLSX Export, Ly Deterministic Checks & Metered Brief.
// ============================================================================

export const HR_BUDGET_REVENUE_SOURCE_VALUES = [
  'finance_ledger',
  'manual_target',
  'unavailable',
] as const;
export type HrBudgetRevenueSourceValue = (typeof HR_BUDGET_REVENUE_SOURCE_VALUES)[number];

export const HR_BUDGET_CASH_RESERVE_SOURCE_VALUES = [
  'finance_ledger',
  'manual_override',
  'unavailable',
] as const;
export type HrBudgetCashReserveSourceValue = (typeof HR_BUDGET_CASH_RESERVE_SOURCE_VALUES)[number];

export const HR_BUDGET_VARIANCE_STATUS_VALUES = [
  'within_budget',
  'near_cap',
  'over_budget',
  'no_budget',
] as const;
export type HrBudgetVarianceStatusValue = (typeof HR_BUDGET_VARIANCE_STATUS_VALUES)[number];

export const HR_BUDGET_ADVISORY_STATUS_VALUES = [
  'within_budget',
  'near_cap',
  'over_budget',
] as const;
export type HrBudgetAdvisoryStatusValue = (typeof HR_BUDGET_ADVISORY_STATUS_VALUES)[number];

export const HR_BUDGET_ADVISORY_TARGET_VALUES = ['job_opening', 'payroll_run'] as const;
export type HrBudgetAdvisoryTargetValue = (typeof HR_BUDGET_ADVISORY_TARGET_VALUES)[number];

export const HR_BUDGET_ADVISORY_REASON_VALUES = [
  'payroll_cap_exceeded',
  'payroll_cap_near_limit',
  'headcount_slots_exceeded',
  'headcount_slots_full',
] as const;
export type HrBudgetAdvisoryReasonValue = (typeof HR_BUDGET_ADVISORY_REASON_VALUES)[number];

export const HR_BUDGET_CLIFF_REASON_VALUES = [
  'tet_payout',
  'committed_offers',
  'scheduled_raises',
  'planned_hires',
] as const;
export type HrBudgetCliffReasonValue = (typeof HR_BUDGET_CLIFF_REASON_VALUES)[number];

export const HR_BUDGET_PIPELINE_KIND_VALUES = [
  'committed_offer',
  'probation_step_up',
  'contract_addendum_raise',
  'scheduled_exit',
] as const;
export type HrBudgetPipelineKindValue = (typeof HR_BUDGET_PIPELINE_KIND_VALUES)[number];

export const HR_BUDGET_CHECK_CODES = [
  'budget_overrun',
  'payroll_revenue_ratio_spike',
  'cash_cliff_60d',
] as const;
export type HrBudgetCheckCode = (typeof HR_BUDGET_CHECK_CODES)[number];

export const HR_BUDGET_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
] as const;
export type HrBudgetBriefAiReason = (typeof HR_BUDGET_BRIEF_AI_REASONS)[number];

export const zHrBudgetHorizonMonths = z.union([z.literal(3), z.literal(6), z.literal(12)]);
export type HrBudgetHorizonMonths = z.infer<typeof zHrBudgetHorizonMonths>;

export const zHrBudgetRegion = z.enum(['I', 'II', 'III', 'IV']);
export type HrBudgetRegion = z.infer<typeof zHrBudgetRegion>;

export const zHrBudgetDeterministicCheck = z.object({
  code: z.enum(HR_BUDGET_CHECK_CODES),
  severity: z.enum(['info', 'warn']),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrBudgetDeterministicCheck = z.infer<typeof zHrBudgetDeterministicCheck>;

export const zHrBudgetRevenueBridge = z.object({
  revenueSource: z.enum(HR_BUDGET_REVENUE_SOURCE_VALUES),
  financeAppEnabled: z.boolean(),
  monthlyRevenueVnd: z.string().nullable(),
  ytdRevenueVnd: z.string().nullable(),
  prior3MonthAvgRevenueVnd: z.string().nullable(),
  cashBalanceVnd: z.string().nullable(),
  payrollPctOfRevenue: z.string().nullable(),
  targetPayrollPctOfRevenue: z.string().nullable(),
  variancePctPoints: z.string().nullable(),
  exceedsTargetRatio: z.boolean(),
  prior3MonthAvgPayrollPct: z.string().nullable(),
  ratioSpikePp: z.string().nullable(),
});
export type HrBudgetRevenueBridge = z.infer<typeof zHrBudgetRevenueBridge>;

export const zHrBudgetScopeVariance = z.object({
  month: zHrMonth,
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES),
  scopeId: zId.nullable(),
  scopeName: z.string(),
  budgetCapVnd: z.string().nullable(),
  actualPayrollVnd: z.string(),
  actualSource: z.enum(['locked_run', 'draft_run', 'active_run_rate']),
  committedOffersVnd: z.string(),
  plannedHiresVnd: z.string(),
  actualPlusCommittedVnd: z.string(),
  totalForecastVnd: z.string(),
  varianceVsActualVnd: z.string().nullable(),
  varianceVsCommittedVnd: z.string().nullable(),
  varianceVsForecastVnd: z.string().nullable(),
  utilizationActualPct: z.string().nullable(),
  utilizationCommittedPct: z.string().nullable(),
  utilizationForecastPct: z.string().nullable(),
  status: z.enum(HR_BUDGET_VARIANCE_STATUS_VALUES),
  activeHeadcount: z.number().int().nonnegative(),
  committedOfferHeadcount: z.number().int().nonnegative(),
  approvedHeadcount: z.number().int().nonnegative(),
});
export type HrBudgetScopeVariance = z.infer<typeof zHrBudgetScopeVariance>;

export const zHrBudgetForecastMonth = z.object({
  month: zHrMonth,
  activeHeadcount: z.number().int().nonnegative(),
  committedOfferHeadcount: z.number().int().nonnegative(),
  plannedHireHeadcount: z.number().int().nonnegative(),
  totalHeadcount: z.number().int().nonnegative(),
  activeGrossVnd: z.string(),
  activeEmployerBurdenVnd: z.string(),
  committedOfferGrossVnd: z.string(),
  committedOfferEmployerBurdenVnd: z.string(),
  plannedHireGrossVnd: z.string(),
  plannedHireEmployerBurdenVnd: z.string(),
  totalGrossVnd: z.string(),
  totalEmployerBurdenVnd: z.string(),
  tetAccrualVnd: z.string(),
  tetPayoutCliffVnd: z.string(),
  totalCashOutflowVnd: z.string(),
  totalAccruedCostVnd: z.string(),
  budgetCapVnd: z.string().nullable(),
  budgetVarianceVnd: z.string().nullable(),
  actualPayrollVnd: z.string().nullable(),
  actualRunStatus: z.enum(['locked', 'draft', 'none']),
  revenueVnd: z.string().nullable(),
  payrollPctOfRevenue: z.string().nullable(),
  isTetPayoutMonth: z.boolean(),
  isCashCliff60d: z.boolean(),
  cliffReasons: z.array(z.enum(HR_BUDGET_CLIFF_REASON_VALUES)),
});
export type HrBudgetForecastMonth = z.infer<typeof zHrBudgetForecastMonth>;

export const zHrBudgetCashCliffMarker = z.object({
  month: zHrMonth,
  projectedOutflowVnd: z.string(),
  baselineMonthlyOutflowVnd: z.string(),
  spikeVnd: z.string(),
  spikePct: z.string().nullable(),
  reasons: z.array(z.enum(HR_BUDGET_CLIFF_REASON_VALUES)),
});
export type HrBudgetCashCliffMarker = z.infer<typeof zHrBudgetCashCliffMarker>;

export const zHrBudgetPipelineItem = z.object({
  itemKind: z.enum(HR_BUDGET_PIPELINE_KIND_VALUES),
  id: zId,
  label: z.string(),
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  effectiveOn: z.string(),
  monthlyGrossDeltaVnd: z.string(),
  monthlyEmployerCostDeltaVnd: z.string(),
  status: z.string(),
});
export type HrBudgetPipelineItem = z.infer<typeof zHrBudgetPipelineItem>;

export const zHrBudgetForecastGet = z.strictObject({
  legalEntityId: zId.optional(),
  startMonth: zHrMonth.optional(),
  horizonMonths: zHrBudgetHorizonMonths.default(6),
  includeTetAccrual: z.boolean().default(true),
  tetPayoutMonth: zHrMonth.nullable().optional(),
  tetBonusMonths: zHrBudgetNonNegativeMoney.optional(),
  includeUnionFee: z.boolean().default(true),
  includePendingOffers: z.boolean().default(true),
  includePlannedHeadcount: z.boolean().default(true),
});
export type HrBudgetForecastGet = z.input<typeof zHrBudgetForecastGet>;

export const zHrBudgetForecastResult = z.object({
  legalEntityId: zId,
  fiscalYear: zHrFiscalYear,
  startMonth: zHrMonth,
  horizonMonths: zHrBudgetHorizonMonths,
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  revenueBridge: zHrBudgetRevenueBridge,
  currentMonthVariance: zHrBudgetScopeVariance,
  departmentSplits: z.array(zHrBudgetScopeVariance),
  branchSplits: z.array(zHrBudgetScopeVariance),
  hasDepartments: z.boolean(),
  hasBranches: z.boolean(),
  months: z.array(zHrBudgetForecastMonth),
  totals: z.object({
    totalGrossVnd: z.string(),
    totalEmployerBurdenVnd: z.string(),
    totalTetAccrualVnd: z.string(),
    totalTetPayoutCliffVnd: z.string(),
    totalCashOutflowVnd: z.string(),
    totalAccruedCostVnd: z.string(),
    peakMonth: zHrMonth,
    peakCashOutflowVnd: z.string(),
  }),
  cashCliffs60d: z.array(zHrBudgetCashCliffMarker),
  committedPipeline: z.array(zHrBudgetPipelineItem),
  checks: z.array(zHrBudgetDeterministicCheck),
  hasCommentaryRules: z.boolean(),
});
export type HrBudgetForecastResult = z.infer<typeof zHrBudgetForecastResult>;

export const zHrBudgetSimulateHire = z.strictObject({
  legalEntityId: zId.optional(),
  month: zHrMonth.optional(),
  monthlyGrossVnd: zHrBudgetNonNegativeMoney,
  count: z.number().int().min(1).max(1000).default(1),
  region: zHrBudgetRegion.default('I'),
  insured: z.boolean().default(true),
  isForeign: z.boolean().default(false),
  includeUnionFee: z.boolean().default(true),
  includeTetAccrual: z.boolean().default(true),
  departmentId: zId.nullable().optional(),
  workLocationId: zId.nullable().optional(),
  currentMonthlyOtherBurnVnd: zHrBudgetNonNegativeMoney.optional(),
  manualCashReserveVnd: zHrBudgetNonNegativeMoney.nullable().optional(),
});
export type HrBudgetSimulateHire = z.input<typeof zHrBudgetSimulateHire>;

export const zHrBudgetSimulateHireResult = z.object({
  legalEntityId: zId,
  month: zHrMonth,
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  scopeType: z.enum(HR_BUDGET_SCOPE_TYPE_VALUES),
  cashReserveSource: z.enum(HR_BUDGET_CASH_RESERVE_SOURCE_VALUES),
  cashReserveVnd: z.string().nullable(),
  currentMonthlyPayrollCostVnd: z.string(),
  simulation: z.object({
    count: z.number().int().min(1),
    perHireMonthlyGrossVnd: z.string(),
    perHireEmployerBurdenVnd: z.string(),
    perHireTetAccrualVnd: z.string(),
    perHireMonthlyCashCostVnd: z.string(),
    perHireMonthlyAccruedCostVnd: z.string(),
    incrementalMonthlyCashCostVnd: z.string(),
    incrementalMonthlyAccruedCostVnd: z.string(),
    incrementalAnnualCashCostVnd: z.string(),
    projectedMonthlyPayrollCostVnd: z.string(),
    monthlyBudgetCapVnd: z.string().nullable(),
    budgetVarianceBeforeVnd: z.string().nullable(),
    budgetVarianceAfterVnd: z.string().nullable(),
    exceedsBudget: z.boolean(),
    runwayMonthsBefore: z.string().nullable(),
    runwayMonthsAfter: z.string().nullable(),
    runwayDeltaMonths: z.string().nullable(),
    employerInsuranceTotalVnd: z.string(),
    unionFeeEmployerVnd: z.string(),
    effectiveBurdenRatePct: z.string(),
  }),
});
export type HrBudgetSimulateHireResult = z.infer<typeof zHrBudgetSimulateHireResult>;

export const zHrBudgetAdvisoryCheck = z.strictObject({
  legalEntityId: zId.optional(),
  targetKind: z.enum(HR_BUDGET_ADVISORY_TARGET_VALUES),
  month: zHrMonth.optional(),
  jobOpeningId: zId.optional(),
  payrollRunId: zId.optional(),
  departmentId: zId.nullable().optional(),
  workLocationId: zId.nullable().optional(),
  proposedMonthlyGrossVnd: zHrBudgetNonNegativeMoney.nullable().optional(),
  proposedHeadcount: z.number().int().min(1).max(1000).default(1),
  region: zHrBudgetRegion.default('I'),
});
export type HrBudgetAdvisoryCheck = z.input<typeof zHrBudgetAdvisoryCheck>;

export const zHrBudgetAdvisoryCheckResult = z.object({
  legalEntityId: zId,
  targetKind: z.enum(HR_BUDGET_ADVISORY_TARGET_VALUES),
  month: zHrMonth,
  advisoryOnly: z.literal(true),
  blocked: z.literal(false),
  advisoryStatus: z.enum(HR_BUDGET_ADVISORY_STATUS_VALUES),
  hasConfiguredBudget: z.boolean(),
  hasConfiguredHeadcount: z.boolean(),
  budgetCapVnd: z.string().nullable(),
  currentCommittedPayrollVnd: z.string(),
  proposedIncrementalCostVnd: z.string(),
  projectedTotalPayrollVnd: z.string(),
  varianceVnd: z.string().nullable(),
  utilizationPct: z.string().nullable(),
  approvedHeadcount: z.number().int().nonnegative(),
  activeHeadcount: z.number().int().nonnegative(),
  openJobOpeningCount: z.number().int().nonnegative(),
  proposedHeadcountDelta: z.number().int().nonnegative(),
  remainingSlotsBefore: z.number().int(),
  remainingSlotsAfter: z.number().int(),
  exceedsHeadcountPlan: z.boolean(),
  exceedsPayrollCap: z.boolean(),
  reasons: z.array(z.enum(HR_BUDGET_ADVISORY_REASON_VALUES)),
});
export type HrBudgetAdvisoryCheckResult = z.infer<typeof zHrBudgetAdvisoryCheckResult>;

export const zHrBudgetExportXlsxAsk = z.strictObject({
  legalEntityId: zId.optional(),
  startMonth: zHrMonth.optional(),
  horizonMonths: zHrBudgetHorizonMonths.default(6),
  includeTetAccrual: z.boolean().default(true),
  tetPayoutMonth: zHrMonth.nullable().optional(),
  tetBonusMonths: zHrBudgetNonNegativeMoney.optional(),
  includeUnionFee: z.boolean().default(true),
  includePendingOffers: z.boolean().default(true),
  includePlannedHeadcount: z.boolean().default(true),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrBudgetExportXlsxAsk = z.input<typeof zHrBudgetExportXlsxAsk>;

export const zHrBudgetExportXlsxResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  base64: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sheetNames: z.array(z.string()).length(3),
  monthCount: z.number().int().positive(),
  pipelineCount: z.number().int().nonnegative(),
});
export type HrBudgetExportXlsxResult = z.infer<typeof zHrBudgetExportXlsxResult>;

export const zHrBudgetBriefAsk = z.strictObject({
  legalEntityId: zId.optional(),
  startMonth: zHrMonth.optional(),
  horizonMonths: zHrBudgetHorizonMonths.default(6),
  includeTetAccrual: z.boolean().default(true),
  tetPayoutMonth: zHrMonth.nullable().optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrBudgetBriefAsk = z.input<typeof zHrBudgetBriefAsk>;

export const zHrBudgetBriefResult = z.object({
  legalEntityId: zId,
  startMonth: zHrMonth,
  horizonMonths: zHrBudgetHorizonMonths,
  revenueSource: z.enum(HR_BUDGET_REVENUE_SOURCE_VALUES),
  checks: z.array(zHrBudgetDeterministicCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(HR_BUDGET_BRIEF_AI_REASONS),
  }),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrBudgetBriefResult = z.infer<typeof zHrBudgetBriefResult>;

export const zHrBudgetAiStatusAsk = z.strictObject({});
export type HrBudgetAiStatusAsk = z.input<typeof zHrBudgetAiStatusAsk>;

export const zHrBudgetAiStatusResult = z.object({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrBudgetAiStatusResult = z.infer<typeof zHrBudgetAiStatusResult>;

export const zHrBudgetBriefAuditInput = z.strictObject({
  legalEntityId: zId,
  startMonth: zHrMonth,
  horizonMonths: zHrBudgetHorizonMonths,
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiOutcome: z.enum(HR_BUDGET_BRIEF_AI_REASONS),
  checkCount: z.number().int().min(0),
  flaggedCheckCount: z.number().int().min(0),
});
export type HrBudgetBriefAuditInput = z.input<typeof zHrBudgetBriefAuditInput>;
