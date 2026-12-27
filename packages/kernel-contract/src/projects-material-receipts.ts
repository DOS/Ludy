// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 1 (#12551): Project Site Material Delivery Receipts,
// BOQ Consumption Variance, and Human-Approved Expense Handoff contracts.
import { z } from 'zod';
import {
  zProjectBudgetCurrency,
  zProjectMarginSummary,
  type ProjectBudgetCurrency,
  type ProjectMarginSummary,
} from './projects.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_MATERIAL_RECEIPT_NUMBER_MAX = 64;
export const PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX = 200;
export const PROJECT_MATERIAL_RECEIPT_UNIT_MAX = 40;
export const PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX = 200;
export const PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX = 300;
export const PROJECT_MATERIAL_RECEIPT_NOTES_MAX = 4000;
export const PROJECT_MATERIAL_RECEIPT_LIST_LIMIT_MAX = 100;
export const PROJECT_MATERIAL_RECEIPT_SEARCH_MAX = 120;
export const PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX = '9999999999.9999';
export const PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX = '99999999999999.99';

export const PROJECT_MATERIAL_RECEIPT_CURRENCIES_CONTRACT = ['VND', 'USD'] as const;
export type ProjectMaterialReceiptCurrencyContract =
  (typeof PROJECT_MATERIAL_RECEIPT_CURRENCIES_CONTRACT)[number];
export const zProjectMaterialReceiptCurrency = z.enum(PROJECT_MATERIAL_RECEIPT_CURRENCIES_CONTRACT);

export const PROJECT_MATERIAL_RECEIPT_STATUSES_CONTRACT = [
  'draft',
  'submitted',
  'approved',
  'rejected',
] as const;
export type ProjectMaterialReceiptStatusContract =
  (typeof PROJECT_MATERIAL_RECEIPT_STATUSES_CONTRACT)[number];
export const zProjectMaterialReceiptStatus = z.enum(PROJECT_MATERIAL_RECEIPT_STATUSES_CONTRACT);

export const PROJECT_MATERIAL_RECEIPT_EDITABLE_STATUSES = ['draft', 'submitted'] as const;
export type ProjectMaterialReceiptEditableStatus =
  (typeof PROJECT_MATERIAL_RECEIPT_EDITABLE_STATUSES)[number];
export const zProjectMaterialReceiptEditableStatus = z.enum(
  PROJECT_MATERIAL_RECEIPT_EDITABLE_STATUSES,
);

export const PROJECT_MATERIAL_RECEIPT_DECISIONS = ['approve', 'reject'] as const;
export type ProjectMaterialReceiptDecision =
  (typeof PROJECT_MATERIAL_RECEIPT_DECISIONS)[number];
export const zProjectMaterialReceiptDecision = z.enum(PROJECT_MATERIAL_RECEIPT_DECISIONS);

const DECIMAL_POSITIVE_QTY_INPUT_RE = /^\d{1,10}(?:\.\d{1,4})?$/;
const DECIMAL_NON_NEGATIVE_MONEY_INPUT_RE = /^\d{1,16}(?:\.\d{1,4})?$/;
const DECIMAL_OUTPUT_2DP_RE = /^-?\d+\.\d{2}$/;
const DECIMAL_OUTPUT_4DP_RE = /^-?\d+\.\d{4}$/;

const zQuantityInput = z
  .string()
  .trim()
  .regex(DECIMAL_POSITIVE_QTY_INPUT_RE, 'Quantity must be a positive decimal string');

const zUnitCostInput = z
  .string()
  .trim()
  .regex(DECIMAL_NON_NEGATIVE_MONEY_INPUT_RE, 'Unit cost must be a non-negative decimal string');

const zExpectedUpdatedAt = z
  .string()
  .min(1)
  .max(64)
  .refine(noNul, 'NUL is not allowed');

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface ProjectMaterialReceiptBudgetLineBrief {
  id: string;
  code: string;
  name: string;
  category: string;
  revisedAmount: string;
  currency: string;
  status: string;
}

export const zProjectMaterialReceiptBudgetLineBrief: z.ZodType<
  ProjectMaterialReceiptBudgetLineBrief,
  ProjectMaterialReceiptBudgetLineBrief
> = z.strictObject({
  id: zId,
  code: z.string(),
  name: z.string(),
  category: z.string(),
  revisedAmount: z.string(),
  currency: z.string(),
  status: z.string(),
});

export interface ProjectMaterialReceiptSiteLogBrief {
  id: string;
  logDate: string;
  title: string;
  status: string;
  photoCount: number;
}

export const zProjectMaterialReceiptSiteLogBrief: z.ZodType<
  ProjectMaterialReceiptSiteLogBrief,
  ProjectMaterialReceiptSiteLogBrief
> = z.strictObject({
  id: zId,
  logDate: zLocalDate,
  title: z.string(),
  status: z.string(),
  photoCount: z.number().int().nonnegative(),
});

export interface ProjectMaterialReceiptItem {
  id: string;
  projectId: string;
  budgetLineId: string | null;
  budgetLineCode: string | null;
  budgetLineName: string | null;
  budgetLineStatus: string | null;
  siteLogId: string | null;
  siteLogDate: string | null;
  siteLogTitle: string | null;
  siteLogPhotoCount: number;
  expenseId: string | null;
  receiptNumber: string;
  materialName: string;
  unit: string;
  quantity: string;
  unitCost: string;
  totalAmount: string;
  currency: ProjectMaterialReceiptCurrencyContract;
  supplierName: string;
  supplierContact: string;
  deliveryDate: string;
  status: ProjectMaterialReceiptStatusContract;
  notes: string;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectMaterialReceiptItem: z.ZodType<
  ProjectMaterialReceiptItem,
  ProjectMaterialReceiptItem
> = z.strictObject({
  id: zId,
  projectId: zId,
  budgetLineId: zId.nullable(),
  budgetLineCode: z.string().nullable(),
  budgetLineName: z.string().nullable(),
  budgetLineStatus: z.string().nullable(),
  siteLogId: zId.nullable(),
  siteLogDate: zLocalDate.nullable(),
  siteLogTitle: z.string().nullable(),
  siteLogPhotoCount: z.number().int().nonnegative(),
  expenseId: zId.nullable(),
  receiptNumber: z.string().max(PROJECT_MATERIAL_RECEIPT_NUMBER_MAX),
  materialName: z.string().min(1).max(PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX),
  unit: z.string().min(1).max(PROJECT_MATERIAL_RECEIPT_UNIT_MAX),
  quantity: z.string().regex(DECIMAL_OUTPUT_4DP_RE),
  unitCost: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  currency: zProjectMaterialReceiptCurrency,
  supplierName: z.string().max(PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX),
  supplierContact: z.string().max(PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX),
  deliveryDate: zLocalDate,
  status: zProjectMaterialReceiptStatus,
  notes: z.string().max(PROJECT_MATERIAL_RECEIPT_NOTES_MAX),
  decidedBy: zId.nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectMaterialReceiptBoqVarianceItem {
  budgetLineId: string;
  code: string;
  name: string;
  category: string;
  status: string;
  revisedAmount: string;
  approvedSpend: string;
  pendingSpend: string;
  rejectedSpend: string;
  varianceAmount: string;
  utilizationPercent: string;
  overrun: boolean;
  receiptCount: number;
  approvedCount: number;
  pendingCount: number;
}

export const zProjectMaterialReceiptBoqVarianceItem: z.ZodType<
  ProjectMaterialReceiptBoqVarianceItem,
  ProjectMaterialReceiptBoqVarianceItem
> = z.strictObject({
  budgetLineId: zId,
  code: z.string(),
  name: z.string(),
  category: z.string(),
  status: z.string(),
  revisedAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  approvedSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  pendingSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  rejectedSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  varianceAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  utilizationPercent: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  overrun: z.boolean(),
  receiptCount: z.number().int().nonnegative(),
  approvedCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
});

export interface ProjectMaterialReceiptSummary {
  projectId: string;
  currency: ProjectBudgetCurrency;
  receiptCount: number;
  draftCount: number;
  submittedCount: number;
  approvedCount: number;
  rejectedCount: number;
  approvedSpend: string;
  pendingSpend: string;
  rejectedSpend: string;
  unallocatedApprovedSpend: string;
  unallocatedPendingSpend: string;
  overrunBoqLineCount: number;
  boqBreakdown: ProjectMaterialReceiptBoqVarianceItem[];
}

export const zProjectMaterialReceiptSummary: z.ZodType<
  ProjectMaterialReceiptSummary,
  ProjectMaterialReceiptSummary
> = z.strictObject({
  projectId: zId,
  currency: zProjectBudgetCurrency,
  receiptCount: z.number().int().nonnegative(),
  draftCount: z.number().int().nonnegative(),
  submittedCount: z.number().int().nonnegative(),
  approvedCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  approvedSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  pendingSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  rejectedSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  unallocatedApprovedSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  unallocatedPendingSpend: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  overrunBoqLineCount: z.number().int().nonnegative(),
  boqBreakdown: z.array(zProjectMaterialReceiptBoqVarianceItem),
});

// ---------------------------------------------------------------------------
// Query Inputs & Outputs
// ---------------------------------------------------------------------------

export interface ProjectMaterialReceiptListCursor {
  deliveryDate: string;
  id: string;
}

export const zProjectMaterialReceiptListCursor: z.ZodType<
  ProjectMaterialReceiptListCursor,
  ProjectMaterialReceiptListCursor
> = z.strictObject({
  deliveryDate: zLocalDate,
  id: zId,
});

export const zProjectMaterialReceiptListInput = z.strictObject({
  projectId: zId,
  status: zProjectMaterialReceiptStatus.optional(),
  budgetLineId: zId.optional(),
  fromDate: zLocalDate.optional(),
  toDate: zLocalDate.optional(),
  search: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_SEARCH_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  limit: z.number().int().min(1).max(PROJECT_MATERIAL_RECEIPT_LIST_LIMIT_MAX).default(50),
  cursor: zProjectMaterialReceiptListCursor.optional(),
});
export type ProjectMaterialReceiptListInput = z.input<typeof zProjectMaterialReceiptListInput>;

export interface ProjectMaterialReceiptListResult {
  projectId: string;
  items: ProjectMaterialReceiptItem[];
  nextCursor: ProjectMaterialReceiptListCursor | null;
  summary: ProjectMaterialReceiptSummary;
  canManage: boolean;
}

export const zProjectMaterialReceiptListResult: z.ZodType<
  ProjectMaterialReceiptListResult,
  ProjectMaterialReceiptListResult
> = z.strictObject({
  projectId: zId,
  items: z.array(zProjectMaterialReceiptItem).max(PROJECT_MATERIAL_RECEIPT_LIST_LIMIT_MAX),
  nextCursor: zProjectMaterialReceiptListCursor.nullable(),
  summary: zProjectMaterialReceiptSummary,
  canManage: z.boolean(),
});

export const zProjectMaterialReceiptGetInput = z.strictObject({
  projectId: zId,
  receiptId: zId,
});
export type ProjectMaterialReceiptGetInput = z.input<typeof zProjectMaterialReceiptGetInput>;

export interface ProjectMaterialReceiptDetail {
  receipt: ProjectMaterialReceiptItem;
  budgetLine: ProjectMaterialReceiptBudgetLineBrief | null;
  siteLog: ProjectMaterialReceiptSiteLogBrief | null;
  canManage: boolean;
}

export const zProjectMaterialReceiptDetail: z.ZodType<
  ProjectMaterialReceiptDetail,
  ProjectMaterialReceiptDetail
> = z.strictObject({
  receipt: zProjectMaterialReceiptItem,
  budgetLine: zProjectMaterialReceiptBudgetLineBrief.nullable(),
  siteLog: zProjectMaterialReceiptSiteLogBrief.nullable(),
  canManage: z.boolean(),
});

export const zProjectMaterialReceiptSummaryInput = z.strictObject({
  projectId: zId,
});
export type ProjectMaterialReceiptSummaryInput = z.input<
  typeof zProjectMaterialReceiptSummaryInput
>;

export interface ProjectMaterialReceiptSummaryResult {
  summary: ProjectMaterialReceiptSummary;
  canManage: boolean;
}

export const zProjectMaterialReceiptSummaryResult: z.ZodType<
  ProjectMaterialReceiptSummaryResult,
  ProjectMaterialReceiptSummaryResult
> = z.strictObject({
  summary: zProjectMaterialReceiptSummary,
  canManage: z.boolean(),
});

// ---------------------------------------------------------------------------
// Command Inputs & Outputs
// ---------------------------------------------------------------------------

export const zProjectMaterialReceiptCreateInput = z.strictObject({
  projectId: zId,
  budgetLineId: zId.nullable().optional(),
  siteLogId: zId.nullable().optional(),
  receiptNumber: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_NUMBER_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  materialName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
  unit: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_RECEIPT_UNIT_MAX)
    .refine(noNul, 'NUL is not allowed'),
  quantity: zQuantityInput,
  unitCost: zUnitCostInput,
  currency: zProjectMaterialReceiptCurrency.optional(),
  supplierName: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  supplierContact: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  deliveryDate: zLocalDate,
  status: zProjectMaterialReceiptEditableStatus.default('draft'),
  notes: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
});
export type ProjectMaterialReceiptCreateInput = z.input<
  typeof zProjectMaterialReceiptCreateInput
>;

export const zProjectMaterialReceiptUpdateInput = z.strictObject({
  projectId: zId,
  receiptId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt,
  budgetLineId: zId.nullable().optional(),
  siteLogId: zId.nullable().optional(),
  receiptNumber: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_NUMBER_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  materialName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  unit: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_RECEIPT_UNIT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  quantity: zQuantityInput.optional(),
  unitCost: zUnitCostInput.optional(),
  supplierName: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  supplierContact: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  deliveryDate: zLocalDate.optional(),
  status: zProjectMaterialReceiptEditableStatus.optional(),
  notes: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectMaterialReceiptUpdateInput = z.input<
  typeof zProjectMaterialReceiptUpdateInput
>;

export const zProjectMaterialReceiptDeleteInput = z.strictObject({
  projectId: zId,
  receiptId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt,
});
export type ProjectMaterialReceiptDeleteInput = z.input<
  typeof zProjectMaterialReceiptDeleteInput
>;

export const zProjectMaterialReceiptDecideInput = z.strictObject({
  projectId: zId,
  receiptId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt,
  decision: zProjectMaterialReceiptDecision,
  recordExpense: z.boolean().default(true),
  billable: z.boolean().default(false),
  incurredOn: zLocalDate.optional(),
  notes: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RECEIPT_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectMaterialReceiptDecideInput = z.input<
  typeof zProjectMaterialReceiptDecideInput
>;

export interface ProjectMaterialReceiptMutateResult {
  receipt: ProjectMaterialReceiptItem;
  summary: ProjectMaterialReceiptSummary;
}

export const zProjectMaterialReceiptMutateResult: z.ZodType<
  ProjectMaterialReceiptMutateResult,
  ProjectMaterialReceiptMutateResult
> = z.strictObject({
  receipt: zProjectMaterialReceiptItem,
  summary: zProjectMaterialReceiptSummary,
});

export interface ProjectMaterialReceiptDeleteResult {
  projectId: string;
  receiptId: string;
  deleted: boolean;
  summary: ProjectMaterialReceiptSummary;
}

export const zProjectMaterialReceiptDeleteResult: z.ZodType<
  ProjectMaterialReceiptDeleteResult,
  ProjectMaterialReceiptDeleteResult
> = z.strictObject({
  projectId: zId,
  receiptId: zId,
  deleted: z.boolean(),
  summary: zProjectMaterialReceiptSummary,
});

export interface ProjectMaterialReceiptDecideResult {
  receipt: ProjectMaterialReceiptItem;
  expenseId: string | null;
  summary: ProjectMaterialReceiptSummary;
  marginSummary: ProjectMarginSummary | null;
}

export const zProjectMaterialReceiptDecideResult: z.ZodType<
  ProjectMaterialReceiptDecideResult,
  ProjectMaterialReceiptDecideResult
> = z.strictObject({
  receipt: zProjectMaterialReceiptItem,
  expenseId: zId.nullable(),
  summary: zProjectMaterialReceiptSummary,
  marginSummary: zProjectMarginSummary.nullable(),
});
