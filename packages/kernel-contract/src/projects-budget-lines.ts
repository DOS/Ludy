// SPDX-License-Identifier: AGPL-3.0-only
// Projects Cost Budget Lines (BOQ) & Zero-Double-Counting Variance Engine contract (#11763, Wave 37A Slice 1).
// Leaf-safe primitives are defined first so projects-change-orders.ts can import them without circular TDZ.
import { z } from 'zod';
import { zProjectMarginSummary } from './projects.ts';
import { zId } from './schemas.ts';

export const PROJECT_BUDGET_LINE_CODE_MAX = 32;
export const PROJECT_BUDGET_LINE_NAME_MAX = 200;
export const PROJECT_BUDGET_LINE_UNIT_MAX = 40;
export const PROJECT_BUDGET_LINE_NOTE_MAX = 2000;
export const PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MIN = 1;
export const PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MAX = 200;
export const PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT = 80;
export const PROJECT_BUDGET_LINES_ACTIVE_MAX = 200;
export const PROJECT_BUDGET_LINE_BULK_UPSERT_MAX = 100;
export const PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX = 100;
export const PROJECT_BUDGET_LINE_AMOUNT_MAX = '99999999999999.9999';

export const PROJECT_BUDGET_LINE_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type ProjectBudgetLineCurrency = (typeof PROJECT_BUDGET_LINE_CURRENCIES)[number];
export const zProjectBudgetLineCurrency = z.enum(PROJECT_BUDGET_LINE_CURRENCIES);

export const PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT = [
  'materials',
  'subcontractor',
  'labor',
  'equipment',
  'travel',
  'software',
  'overhead',
  'other',
] as const;
export type ProjectBudgetLineCategoryContract =
  (typeof PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT)[number];
export const zProjectBudgetLineCategory = z.enum(PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT);

export const PROJECT_BUDGET_LINE_SOURCE_KINDS_CONTRACT = [
  'manual',
  'crm_quote',
  'change_order',
  'csv_import',
  'template',
] as const;
export type ProjectBudgetLineSourceKindContract =
  (typeof PROJECT_BUDGET_LINE_SOURCE_KINDS_CONTRACT)[number];
export const zProjectBudgetLineSourceKind = z.enum(PROJECT_BUDGET_LINE_SOURCE_KINDS_CONTRACT);

export const PROJECT_BUDGET_LINE_STATUSES_CONTRACT = ['active', 'locked', 'archived'] as const;
export type ProjectBudgetLineStatusContract = (typeof PROJECT_BUDGET_LINE_STATUSES_CONTRACT)[number];
export const zProjectBudgetLineStatus = z.enum(PROJECT_BUDGET_LINE_STATUSES_CONTRACT);

export const PROJECT_BUDGET_LINE_VARIANCE_STATUSES = [
  'healthy',
  'warning',
  'over_budget',
  'no_budget',
] as const;
export type ProjectBudgetLineVarianceStatus =
  (typeof PROJECT_BUDGET_LINE_VARIANCE_STATUSES)[number];
export const zProjectBudgetLineVarianceStatus = z.enum(PROJECT_BUDGET_LINE_VARIANCE_STATUSES);

export const PROJECT_BUDGET_LINE_ASSIGN_KINDS = [
  'expense',
  'material_issue',
  'work_order',
  'cash_advance',
] as const;
export type ProjectBudgetLineAssignKind = (typeof PROJECT_BUDGET_LINE_ASSIGN_KINDS)[number];
export const zProjectBudgetLineAssignKind = z.enum(PROJECT_BUDGET_LINE_ASSIGN_KINDS);

const noNul = (s: string) => !s.includes('\u0000');

const POSITIVE_QTY_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,13}(?:\.\d{1,6})?)$/;

const NON_NEGATIVE_MONEY_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;

export const zProjectBudgetLineCode = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_BUDGET_LINE_CODE_MAX)
  .refine(noNul, 'invalid control character');

export const zProjectBudgetLineName = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_BUDGET_LINE_NAME_MAX)
  .refine(noNul, 'invalid control character');

export const zProjectBudgetLineUnit = z
  .string()
  .trim()
  .max(PROJECT_BUDGET_LINE_UNIT_MAX)
  .refine(noNul, 'invalid control character');

export const zProjectBudgetLineNote = z
  .string()
  .trim()
  .max(PROJECT_BUDGET_LINE_NOTE_MAX)
  .refine(noNul, 'invalid control character');

export const zProjectBudgetLineAlertThresholdPct = z
  .number()
  .int()
  .min(PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MIN)
  .max(PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MAX);

export const zProjectBudgetLinePlannedQuantityInput = z
  .string()
  .trim()
  .refine((s) => POSITIVE_QTY_6_RE.test(s), {
    message: 'Planned quantity must be a positive decimal string with at most 6 decimal places',
  });

export const zProjectBudgetLineMoneyInput = z
  .string()
  .trim()
  .refine((s) => NON_NEGATIVE_MONEY_4_RE.test(s), {
    message: 'Amount must be a non-negative decimal string with at most 4 decimal places',
  });

export const zProjectBudgetLineMoneyOut = z
  .string()
  .regex(/^\d{1,24}\.\d{4}$/, 'non-negative decimal string formatted to 4 decimals');

export const zProjectBudgetLineSignedMoneyOut = z
  .string()
  .regex(/^-?\d{1,24}\.\d{4}$/, 'signed decimal string formatted to 4 decimals');

export const zProjectBudgetLineQtyOut = z
  .string()
  .regex(/^\d{1,20}(?:\.\d{1,6})?$/, 'non-negative decimal quantity string');

export const zProjectBudgetLinePctOut = z
  .string()
  .regex(/^-?\d{1,24}\.\d{2}$/, 'percentage string formatted to 2 decimals');

export const zProjectBudgetLine = z.object({
  id: zId,
  projectId: zId,
  code: z.string(),
  name: z.string(),
  category: zProjectBudgetLineCategory,
  unit: z.string().nullable(),
  plannedQuantity: zProjectBudgetLineQtyOut.nullable(),
  plannedUnitRate: zProjectBudgetLineMoneyOut.nullable(),
  plannedAmount: zProjectBudgetLineMoneyOut,
  revisedAmount: zProjectBudgetLineMoneyOut,
  currency: zProjectBudgetLineCurrency,
  milestoneId: zId.nullable(),
  changeOrderId: zId.nullable(),
  sourceKind: zProjectBudgetLineSourceKind,
  sourceQuoteLineNo: z.number().int().positive().nullable(),
  alertThresholdPct: z.number().int().min(1).max(200),
  status: zProjectBudgetLineStatus,
  sortOrder: z.number().int(),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByDisplayName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectBudgetLine = z.infer<typeof zProjectBudgetLine>;

export const zProjectBudgetLineVarianceItem = zProjectBudgetLine.extend({
  actualExpenseAmount: zProjectBudgetLineMoneyOut,
  actualMaterialAmount: zProjectBudgetLineMoneyOut,
  actualAmount: zProjectBudgetLineMoneyOut,
  committedWorkOrderAmount: zProjectBudgetLineMoneyOut,
  committedAdvanceAmount: zProjectBudgetLineMoneyOut,
  committedAmount: zProjectBudgetLineMoneyOut,
  totalExposureAmount: zProjectBudgetLineMoneyOut,
  remainingAmount: zProjectBudgetLineSignedMoneyOut,
  varianceAmount: zProjectBudgetLineSignedMoneyOut,
  actualUtilizationPct: zProjectBudgetLinePctOut.nullable(),
  exposureUtilizationPct: zProjectBudgetLinePctOut.nullable(),
  varianceStatus: zProjectBudgetLineVarianceStatus,
  expenseCount: z.number().int().nonnegative(),
  materialIssueCount: z.number().int().nonnegative(),
  openWorkOrderCount: z.number().int().nonnegative(),
  openAdvanceCount: z.number().int().nonnegative(),
});
export type ProjectBudgetLineVarianceItem = z.infer<typeof zProjectBudgetLineVarianceItem>;

export const zProjectBudgetUnallocatedBucket = z.object({
  laborCostAmount: zProjectBudgetLineMoneyOut,
  actualExpenseAmount: zProjectBudgetLineMoneyOut,
  actualMaterialAmount: zProjectBudgetLineMoneyOut,
  actualAmount: zProjectBudgetLineMoneyOut,
  committedWorkOrderAmount: zProjectBudgetLineMoneyOut,
  committedAdvanceAmount: zProjectBudgetLineMoneyOut,
  committedAmount: zProjectBudgetLineMoneyOut,
  totalExposureAmount: zProjectBudgetLineMoneyOut,
  expenseCount: z.number().int().nonnegative(),
  materialIssueCount: z.number().int().nonnegative(),
  openWorkOrderCount: z.number().int().nonnegative(),
  openAdvanceCount: z.number().int().nonnegative(),
});
export type ProjectBudgetUnallocatedBucket = z.infer<typeof zProjectBudgetUnallocatedBucket>;

export const zProjectBudgetCategoryVarianceItem = z.object({
  category: zProjectBudgetLineCategory,
  lineCount: z.number().int().nonnegative(),
  plannedAmount: zProjectBudgetLineMoneyOut,
  revisedAmount: zProjectBudgetLineMoneyOut,
  actualAmount: zProjectBudgetLineMoneyOut,
  committedAmount: zProjectBudgetLineMoneyOut,
  totalExposureAmount: zProjectBudgetLineMoneyOut,
  remainingAmount: zProjectBudgetLineSignedMoneyOut,
  varianceAmount: zProjectBudgetLineSignedMoneyOut,
});
export type ProjectBudgetCategoryVarianceItem = z.infer<typeof zProjectBudgetCategoryVarianceItem>;

export const zProjectBudgetVarianceTotals = z.object({
  plannedTotal: zProjectBudgetLineMoneyOut,
  revisedTotal: zProjectBudgetLineMoneyOut,
  laborCostTotal: zProjectBudgetLineMoneyOut,
  actualExpenseTotal: zProjectBudgetLineMoneyOut,
  actualMaterialTotal: zProjectBudgetLineMoneyOut,
  actualTotal: zProjectBudgetLineMoneyOut,
  committedWorkOrderTotal: zProjectBudgetLineMoneyOut,
  committedAdvanceTotal: zProjectBudgetLineMoneyOut,
  committedTotal: zProjectBudgetLineMoneyOut,
  totalExposureTotal: zProjectBudgetLineMoneyOut,
  remainingTotal: zProjectBudgetLineSignedMoneyOut,
  varianceTotal: zProjectBudgetLineSignedMoneyOut,
  activeLineCount: z.number().int().nonnegative(),
  lockedLineCount: z.number().int().nonnegative(),
  overBudgetLineCount: z.number().int().nonnegative(),
  warningLineCount: z.number().int().nonnegative(),
  projectBudgetAmount: zProjectBudgetLineMoneyOut.nullable(),
  budgetAllocationDelta: zProjectBudgetLineSignedMoneyOut.nullable(),
});
export type ProjectBudgetVarianceTotals = z.infer<typeof zProjectBudgetVarianceTotals>;

export const zProjectBudgetLineListInput = z.strictObject({
  projectId: zId,
  category: zProjectBudgetLineCategory.optional(),
  status: zProjectBudgetLineStatus.optional(),
  milestoneId: zId.optional(),
  includeArchived: z.boolean().default(false),
});
export type ProjectBudgetLineListInput = z.input<typeof zProjectBudgetLineListInput>;

export const zProjectBudgetLineListResult = z.object({
  projectId: zId,
  projectCurrency: zProjectBudgetLineCurrency,
  lines: z.array(zProjectBudgetLine),
  activeCount: z.number().int().nonnegative(),
  canManageProject: z.boolean(),
  canWrite: z.boolean(),
});
export type ProjectBudgetLineListResult = z.infer<typeof zProjectBudgetLineListResult>;

export const zProjectBudgetLineVarianceSummaryInput = z.strictObject({
  projectId: zId,
  includeArchived: z.boolean().default(false),
});
export type ProjectBudgetLineVarianceSummaryInput = z.input<
  typeof zProjectBudgetLineVarianceSummaryInput
>;

export const zProjectBudgetLineVarianceSummaryResult = z.object({
  projectId: zId,
  projectCurrency: zProjectBudgetLineCurrency,
  lines: z.array(zProjectBudgetLineVarianceItem),
  unallocated: zProjectBudgetUnallocatedBucket,
  totals: zProjectBudgetVarianceTotals,
  byCategory: z.array(zProjectBudgetCategoryVarianceItem),
  marginSummary: zProjectMarginSummary,
});
export type ProjectBudgetLineVarianceSummaryResult = z.infer<
  typeof zProjectBudgetLineVarianceSummaryResult
>;

export const zProjectBudgetLineCreateFields = z.strictObject({
  projectId: zId,
  code: zProjectBudgetLineCode,
  name: zProjectBudgetLineName,
  category: zProjectBudgetLineCategory,
  unit: zProjectBudgetLineUnit.nullable().optional(),
  plannedQuantity: zProjectBudgetLinePlannedQuantityInput.nullable().optional(),
  plannedUnitRate: zProjectBudgetLineMoneyInput.nullable().optional(),
  plannedAmount: zProjectBudgetLineMoneyInput.optional(),
  revisedAmount: zProjectBudgetLineMoneyInput.optional(),
  milestoneId: zId.nullable().optional(),
  changeOrderId: zId.nullable().optional(),
  sourceKind: zProjectBudgetLineSourceKind.optional(),
  sourceQuoteLineNo: z.number().int().positive().nullable().optional(),
  alertThresholdPct: zProjectBudgetLineAlertThresholdPct.optional(),
  sortOrder: z.number().int().min(0).max(1_000_000).optional(),
  note: zProjectBudgetLineNote.nullable().optional(),
});

export const validProjectBudgetLineCreateAmount = (v: {
  plannedAmount?: string | undefined;
  plannedQuantity?: string | null | undefined;
  plannedUnitRate?: string | null | undefined;
}): boolean =>
  v.plannedAmount !== undefined ||
  (v.plannedQuantity !== undefined &&
    v.plannedQuantity !== null &&
    v.plannedUnitRate !== undefined &&
    v.plannedUnitRate !== null);

export const PROJECT_BUDGET_LINE_CREATE_AMOUNT_ISSUE = {
  message: 'Provide plannedAmount or both plannedQuantity and plannedUnitRate',
  path: ['plannedAmount'],
};

export const zProjectBudgetLineCreateInput = zProjectBudgetLineCreateFields.refine(
  validProjectBudgetLineCreateAmount,
  PROJECT_BUDGET_LINE_CREATE_AMOUNT_ISSUE,
);
export type ProjectBudgetLineCreateInput = z.input<typeof zProjectBudgetLineCreateInput>;

export const zProjectBudgetLineUpdateFields = z.strictObject({
  projectId: zId,
  budgetLineId: zId,
  code: zProjectBudgetLineCode.optional(),
  name: zProjectBudgetLineName.optional(),
  category: zProjectBudgetLineCategory.optional(),
  unit: zProjectBudgetLineUnit.nullable().optional(),
  plannedQuantity: zProjectBudgetLinePlannedQuantityInput.nullable().optional(),
  plannedUnitRate: zProjectBudgetLineMoneyInput.nullable().optional(),
  plannedAmount: zProjectBudgetLineMoneyInput.optional(),
  revisedAmount: zProjectBudgetLineMoneyInput.optional(),
  milestoneId: zId.nullable().optional(),
  changeOrderId: zId.nullable().optional(),
  alertThresholdPct: zProjectBudgetLineAlertThresholdPct.optional(),
  status: zProjectBudgetLineStatus.optional(),
  sortOrder: z.number().int().min(0).max(1_000_000).optional(),
  note: zProjectBudgetLineNote.nullable().optional(),
});

export const validProjectBudgetLineUpdateInput = (v: {
  code?: string | undefined;
  name?: string | undefined;
  category?: ProjectBudgetLineCategoryContract | undefined;
  unit?: string | null | undefined;
  plannedQuantity?: string | null | undefined;
  plannedUnitRate?: string | null | undefined;
  plannedAmount?: string | undefined;
  revisedAmount?: string | undefined;
  milestoneId?: string | null | undefined;
  changeOrderId?: string | null | undefined;
  alertThresholdPct?: number | undefined;
  status?: ProjectBudgetLineStatusContract | undefined;
  sortOrder?: number | undefined;
  note?: string | null | undefined;
}): boolean =>
  v.code !== undefined ||
  v.name !== undefined ||
  v.category !== undefined ||
  v.unit !== undefined ||
  v.plannedQuantity !== undefined ||
  v.plannedUnitRate !== undefined ||
  v.plannedAmount !== undefined ||
  v.revisedAmount !== undefined ||
  v.milestoneId !== undefined ||
  v.changeOrderId !== undefined ||
  v.alertThresholdPct !== undefined ||
  v.status !== undefined ||
  v.sortOrder !== undefined ||
  v.note !== undefined;

export const PROJECT_BUDGET_LINE_UPDATE_ISSUE = {
  message: 'Provide at least one field to update',
  path: ['name'],
};

export const zProjectBudgetLineUpdateInput = zProjectBudgetLineUpdateFields.refine(
  validProjectBudgetLineUpdateInput,
  PROJECT_BUDGET_LINE_UPDATE_ISSUE,
);
export type ProjectBudgetLineUpdateInput = z.infer<typeof zProjectBudgetLineUpdateInput>;

export const zProjectBudgetLineMutateResult = z.object({
  line: zProjectBudgetLine,
});
export type ProjectBudgetLineMutateResult = z.infer<typeof zProjectBudgetLineMutateResult>;

export const zProjectBudgetLineDeleteInput = z.strictObject({
  projectId: zId,
  budgetLineId: zId,
});
export type ProjectBudgetLineDeleteInput = z.infer<typeof zProjectBudgetLineDeleteInput>;

export const zProjectBudgetLineDeleteResult = z.object({
  deleted: z.literal(true),
  budgetLineId: zId,
  projectId: zId,
});
export type ProjectBudgetLineDeleteResult = z.infer<typeof zProjectBudgetLineDeleteResult>;

export const zProjectBudgetLineBulkUpsertItem = z
  .strictObject({
    code: zProjectBudgetLineCode,
    name: zProjectBudgetLineName,
    category: zProjectBudgetLineCategory,
    unit: zProjectBudgetLineUnit.nullable().optional(),
    plannedQuantity: zProjectBudgetLinePlannedQuantityInput.nullable().optional(),
    plannedUnitRate: zProjectBudgetLineMoneyInput.nullable().optional(),
    plannedAmount: zProjectBudgetLineMoneyInput.optional(),
    revisedAmount: zProjectBudgetLineMoneyInput.optional(),
    milestoneId: zId.nullable().optional(),
    sourceKind: zProjectBudgetLineSourceKind.optional(),
    alertThresholdPct: zProjectBudgetLineAlertThresholdPct.optional(),
    sortOrder: z.number().int().min(0).max(1_000_000).optional(),
    note: zProjectBudgetLineNote.nullable().optional(),
  })
  .refine(validProjectBudgetLineCreateAmount, PROJECT_BUDGET_LINE_CREATE_AMOUNT_ISSUE);
export type ProjectBudgetLineBulkUpsertItem = z.input<typeof zProjectBudgetLineBulkUpsertItem>;

export const zProjectBudgetLineBulkUpsertInput = z.strictObject({
  projectId: zId,
  expectedCurrency: zProjectBudgetLineCurrency.optional(),
  onConflict: z.enum(['update', 'skip', 'error']).optional(),
  items: z
    .array(zProjectBudgetLineBulkUpsertItem)
    .min(1)
    .max(PROJECT_BUDGET_LINE_BULK_UPSERT_MAX),
});
export type ProjectBudgetLineBulkUpsertInput = z.input<typeof zProjectBudgetLineBulkUpsertInput>;

export const zProjectBudgetLineBulkUpsertResult = z.object({
  projectId: zId,
  createdCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
  skippedCodes: z.array(zProjectBudgetLineCode).optional(),
  lines: z.array(zProjectBudgetLine),
});
export type ProjectBudgetLineBulkUpsertResult = z.infer<typeof zProjectBudgetLineBulkUpsertResult>;

export const zProjectBudgetLineReorderInput = z.strictObject({
  projectId: zId,
  orderedIds: z.array(zId).min(1).max(PROJECT_BUDGET_LINES_ACTIVE_MAX),
});
export type ProjectBudgetLineReorderInput = z.infer<typeof zProjectBudgetLineReorderInput>;

export const zProjectBudgetLineReorderResult = z.object({
  projectId: zId,
  reorderedCount: z.number().int().nonnegative(),
  lines: z.array(zProjectBudgetLine),
});
export type ProjectBudgetLineReorderResult = z.infer<typeof zProjectBudgetLineReorderResult>;

export const zProjectBudgetLineBatchAssignItem = z.strictObject({
  kind: zProjectBudgetLineAssignKind,
  id: zId,
});
export type ProjectBudgetLineBatchAssignItem = z.infer<typeof zProjectBudgetLineBatchAssignItem>;

export const zProjectBudgetLineBatchAssignInput = z.strictObject({
  projectId: zId,
  budgetLineId: zId.nullable(),
  onlyIfUnallocated: z.boolean().optional(),
  items: z
    .array(zProjectBudgetLineBatchAssignItem)
    .min(1)
    .max(PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX),
});
export type ProjectBudgetLineBatchAssignInput = z.infer<typeof zProjectBudgetLineBatchAssignInput>;

export const zProjectBudgetLineBatchAssignResult = z.object({
  projectId: zId,
  budgetLineId: zId.nullable(),
  updatedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative().optional(),
  updatedByKind: z.object({
    expense: z.number().int().nonnegative(),
    material_issue: z.number().int().nonnegative(),
    work_order: z.number().int().nonnegative(),
    cash_advance: z.number().int().nonnegative(),
  }),
});
export type ProjectBudgetLineBatchAssignResult = z.infer<
  typeof zProjectBudgetLineBatchAssignResult
>;
