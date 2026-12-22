// SPDX-License-Identifier: AGPL-3.0-only
// Projects Material Consumption & Warehouse Stock Bridge contract (#11386, Wave 36C Slice 2).
import { z } from 'zod';
import {
  PROJECT_MATERIAL_ITEM_CODE_MAX,
  PROJECT_MATERIAL_ITEM_NAME_MAX,
  PROJECT_MATERIAL_NOTE_MAX,
  PROJECT_MATERIAL_RETURN_NOTE_MAX,
  PROJECT_MATERIAL_UNIT_MAX,
  zProjectCashAdvanceCurrency,
  zProjectCashAdvanceExchangeRate,
  zProjectCashAdvanceMoneyOut,
} from './projects-cash-advances.ts';
import { zProjectMarginSummary } from './projects.ts';
import { zBaseCurrency, zId, zLocalDate } from './schemas.ts';
import { zStockCostingMethod, zStockMonth, zStockMove } from './stock.ts';

export const PROJECT_MATERIAL_LIST_LIMIT = 50;
export const PROJECT_MATERIAL_LIST_MAX = 200;
export const PROJECT_MATERIAL_SYNC_MAX = 200;

export const PROJECT_MATERIAL_SOURCE_KINDS_CONTRACT = ['manual', 'finance_stock'] as const;
export type ProjectMaterialSourceKindContract =
  (typeof PROJECT_MATERIAL_SOURCE_KINDS_CONTRACT)[number];
export const zProjectMaterialSourceKind = z.enum(PROJECT_MATERIAL_SOURCE_KINDS_CONTRACT);

export const PROJECT_MATERIAL_STATUSES_CONTRACT = [
  'issued',
  'partially_returned',
  'fully_returned',
  'voided',
] as const;
export type ProjectMaterialStatusContract =
  (typeof PROJECT_MATERIAL_STATUSES_CONTRACT)[number];
export const zProjectMaterialStatus = z.enum(PROJECT_MATERIAL_STATUSES_CONTRACT);

export const PROJECT_MATERIAL_RETURN_KINDS_CONTRACT = [
  'partial_return',
  'full_return',
  'void',
] as const;
export type ProjectMaterialReturnKindContract =
  (typeof PROJECT_MATERIAL_RETURN_KINDS_CONTRACT)[number];
export const zProjectMaterialReturnKind = z.enum(PROJECT_MATERIAL_RETURN_KINDS_CONTRACT);

const noNul = (s: string) => !s.includes('\u0000');

const POSITIVE_QTY_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,13}(?:\.\d{1,6})?)$/;

const NON_NEGATIVE_COST_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;

export const zProjectMaterialQuantityInput = z
  .string()
  .trim()
  .refine((s) => POSITIVE_QTY_6_RE.test(s), {
    message: 'Quantity must be a positive decimal string with at most 6 decimal places',
  });

export const zProjectMaterialUnitCostInput = z
  .string()
  .trim()
  .refine((s) => NON_NEGATIVE_COST_4_RE.test(s), {
    message: 'Unit cost must be a non-negative decimal string with at most 4 decimal places',
  });

export const zProjectMaterialQtyOut = z
  .string()
  .regex(/^\d{1,20}(?:\.\d{1,6})?$/, 'non-negative decimal quantity string');

export const zProjectMaterialIssue = z.object({
  id: zId,
  projectId: zId,
  taskId: zId.nullable(),
  milestoneId: zId.nullable(),
  budgetLineId: zId.nullable(),
  sourceKind: zProjectMaterialSourceKind,
  financeStockItemId: zId.nullable(),
  financeWarehouseId: zId.nullable(),
  financeStockMoveId: zId.nullable(),
  financeProposalId: zId.nullable(),
  itemCode: z.string().nullable(),
  itemName: z.string(),
  unit: z.string(),
  issuedOn: zLocalDate,
  quantity: zProjectMaterialQtyOut,
  returnedQuantity: zProjectMaterialQtyOut,
  netQuantity: zProjectMaterialQtyOut,
  unitCost: zProjectCashAdvanceMoneyOut,
  unitCostProvisional: z.boolean(),
  netCostAmount: zProjectCashAdvanceMoneyOut,
  currency: zProjectCashAdvanceCurrency,
  status: zProjectMaterialStatus,
  note: z.string().nullable(),
  returnCount: z.number().int().nonnegative(),
  createdBy: zId.nullable(),
  createdByDisplayName: z.string().nullable(),
  canManage: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectMaterialIssue = z.infer<typeof zProjectMaterialIssue>;

export const zProjectMaterialReturn = z.object({
  id: zId,
  projectId: zId,
  issueId: zId,
  returnedOn: zLocalDate,
  quantity: zProjectMaterialQtyOut,
  returnKind: zProjectMaterialReturnKind,
  returnNote: z.string().nullable(),
  financeReturnMoveId: zId.nullable(),
  financeReturnProposalId: zId.nullable(),
  createdBy: zId.nullable(),
  createdByDisplayName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectMaterialReturn = z.infer<typeof zProjectMaterialReturn>;

export const zProjectMaterialSummary = z.object({
  totalIssuedCount: z.number().int().nonnegative(),
  activeIssueCount: z.number().int().nonnegative(),
  totalNetCostAmount: zProjectCashAdvanceMoneyOut,
  provisionalCount: z.number().int().nonnegative(),
  hasProvisionalCost: z.boolean(),
  manualCount: z.number().int().nonnegative(),
  financeStockCount: z.number().int().nonnegative(),
});
export type ProjectMaterialSummary = z.infer<typeof zProjectMaterialSummary>;

export const zProjectMaterialListInput = z.object({
  projectId: zId,
  budgetLineId: zId.optional(),
  status: zProjectMaterialStatus.optional(),
  sourceKind: zProjectMaterialSourceKind.optional(),
  limit: z.number().int().min(1).max(PROJECT_MATERIAL_LIST_MAX).optional(),
  offset: z.number().int().min(0).optional(),
});
export type ProjectMaterialListInput = z.infer<typeof zProjectMaterialListInput>;

export const zProjectMaterialListResult = z.object({
  projectId: zId,
  projectCurrency: zProjectCashAdvanceCurrency,
  items: z.array(zProjectMaterialIssue),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  summary: zProjectMaterialSummary,
  canManageProject: z.boolean(),
  canWrite: z.boolean(),
  canDirectStockWrite: z.boolean(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectMaterialListResult = z.infer<typeof zProjectMaterialListResult>;

export const zProjectMaterialGetInput = z.object({
  projectId: zId,
  issueId: zId,
});
export type ProjectMaterialGetInput = z.infer<typeof zProjectMaterialGetInput>;

export const zProjectMaterialGetResult = z.object({
  issue: zProjectMaterialIssue,
  returns: z.array(zProjectMaterialReturn),
  marginSummary: zProjectMarginSummary,
});
export type ProjectMaterialGetResult = z.infer<typeof zProjectMaterialGetResult>;

export const zProjectMaterialFinanceCatalogInput = z.object({
  projectId: zId,
  search: z.string().trim().max(120).optional(),
  warehouseId: zId.optional(),
  month: zStockMonth.optional(),
  itemId: zId.optional(),
  legalEntityId: zId.optional(),
});
export type ProjectMaterialFinanceCatalogInput = z.infer<
  typeof zProjectMaterialFinanceCatalogInput
>;

export const zProjectMaterialFinanceCatalogItem = z.object({
  id: zId,
  legalEntityId: zId,
  code: z.string(),
  name: z.string(),
  unit: z.string(),
  stockAccount: z.string(),
  onHand: z.string(),
  unitCost: z.string().nullable(),
  provisional: z.boolean(),
  costingMethod: zStockCostingMethod.nullable(),
  trackLots: z.boolean(),
});
export type ProjectMaterialFinanceCatalogItem = z.infer<
  typeof zProjectMaterialFinanceCatalogItem
>;

export const zProjectMaterialFinanceCatalogWarehouse = z.object({
  id: zId.nullable(),
  legalEntityId: zId,
  code: z.string(),
  name: z.string(),
  isDefault: z.boolean(),
  active: z.boolean(),
  persisted: z.boolean(),
});
export type ProjectMaterialFinanceCatalogWarehouse = z.infer<
  typeof zProjectMaterialFinanceCatalogWarehouse
>;

export const zProjectMaterialFinanceOutboundMove = z.object({
  moveId: zId,
  itemId: zId,
  warehouseId: zId.nullable(),
  date: zLocalDate,
  quantity: zProjectMaterialQtyOut,
  source: zStockMove.shape.source,
});
export type ProjectMaterialFinanceOutboundMove = z.infer<
  typeof zProjectMaterialFinanceOutboundMove
>;

export const zProjectMaterialFinanceCatalogResult = z.object({
  projectId: zId,
  projectCurrency: zProjectCashAdvanceCurrency,
  financeEnabled: z.boolean(),
  bookCurrency: zBaseCurrency,
  canDirectStockWrite: z.boolean(),
  month: zStockMonth,
  items: z.array(zProjectMaterialFinanceCatalogItem),
  warehouses: z.array(zProjectMaterialFinanceCatalogWarehouse),
  outboundMoves: z.array(zProjectMaterialFinanceOutboundMove),
});
export type ProjectMaterialFinanceCatalogResult = z.infer<
  typeof zProjectMaterialFinanceCatalogResult
>;

export const zProjectMaterialIssueInput = z.object({
  projectId: zId,
  sourceKind: zProjectMaterialSourceKind.default('manual'),
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  issuedOn: zLocalDate,
  quantity: zProjectMaterialQuantityInput,
  currency: zProjectCashAdvanceCurrency.optional(),
  itemCode: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_ITEM_CODE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
  itemName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_ITEM_NAME_MAX)
    .refine(noNul, 'invalid control character')
    .optional(),
  unit: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_UNIT_MAX)
    .refine(noNul, 'invalid control character')
    .optional(),
  unitCost: zProjectMaterialUnitCostInput.optional(),
  financeStockItemId: zId.optional(),
  financeWarehouseId: zId.nullable().optional(),
  financeLotId: zId.nullable().optional(),
  exchangeRate: zProjectCashAdvanceExchangeRate.nullable().optional(),
  note: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectMaterialIssueInput = z.infer<typeof zProjectMaterialIssueInput>;

export const zProjectMaterialLinkFinanceMoveInput = z.object({
  projectId: zId,
  financeStockItemId: zId,
  financeStockMoveId: zId,
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  exchangeRate: zProjectCashAdvanceExchangeRate.nullable().optional(),
  note: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectMaterialLinkFinanceMoveInput = z.infer<
  typeof zProjectMaterialLinkFinanceMoveInput
>;

export const zProjectMaterialUpdateManualInput = z.object({
  projectId: zId,
  issueId: zId,
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  itemCode: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_ITEM_CODE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
  itemName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_ITEM_NAME_MAX)
    .refine(noNul, 'invalid control character')
    .optional(),
  unit: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_MATERIAL_UNIT_MAX)
    .refine(noNul, 'invalid control character')
    .optional(),
  issuedOn: zLocalDate.optional(),
  quantity: zProjectMaterialQuantityInput.optional(),
  unitCost: zProjectMaterialUnitCostInput.optional(),
  note: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectMaterialUpdateManualInput = z.infer<typeof zProjectMaterialUpdateManualInput>;

export const zProjectMaterialReturnInput = z.object({
  projectId: zId,
  issueId: zId,
  returnKind: zProjectMaterialReturnKind.default('partial_return'),
  returnedOn: zLocalDate,
  quantity: zProjectMaterialQuantityInput.optional(),
  returnNote: z
    .string()
    .trim()
    .max(PROJECT_MATERIAL_RETURN_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
  financeLotId: zId.nullable().optional(),
  syncFinanceStock: z.boolean().optional(),
});
export type ProjectMaterialReturnInput = z.infer<typeof zProjectMaterialReturnInput>;

export const zProjectMaterialSyncCursor = z.strictObject({
  issuedOn: zLocalDate,
  id: zId,
});
export type ProjectMaterialSyncCursor = z.infer<typeof zProjectMaterialSyncCursor>;

export const zProjectMaterialSyncFinanceCostsFields = z.object({
  projectId: zId,
  issueIds: z.array(zId).min(1).max(PROJECT_MATERIAL_SYNC_MAX).optional(),
  cursor: zProjectMaterialSyncCursor.optional(),
  exchangeRate: zProjectCashAdvanceExchangeRate.nullable().optional(),
});

export const validProjectMaterialSyncFinanceCostsInput = (v: {
  issueIds?: readonly string[] | undefined;
  cursor?: ProjectMaterialSyncCursor | undefined;
}): boolean => !(v.issueIds !== undefined && v.cursor !== undefined);

export const PROJECT_MATERIAL_SYNC_MUTUALLY_EXCLUSIVE_ISSUE = {
  message: 'Cannot provide both issueIds and cursor',
  path: ['cursor'],
};

export const zProjectMaterialSyncFinanceCostsInput = zProjectMaterialSyncFinanceCostsFields.refine(
  validProjectMaterialSyncFinanceCostsInput,
  PROJECT_MATERIAL_SYNC_MUTUALLY_EXCLUSIVE_ISSUE,
);
export type ProjectMaterialSyncFinanceCostsInput = z.infer<
  typeof zProjectMaterialSyncFinanceCostsInput
>;

export const zProjectMaterialIssueMutateResult = z.object({
  issue: zProjectMaterialIssue,
  marginSummary: zProjectMarginSummary,
});
export type ProjectMaterialIssueMutateResult = z.infer<typeof zProjectMaterialIssueMutateResult>;

export const zProjectMaterialReturnResult = z.object({
  issue: zProjectMaterialIssue,
  materialReturn: zProjectMaterialReturn,
  financeSynced: z.boolean(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectMaterialReturnResult = z.infer<typeof zProjectMaterialReturnResult>;

export const zProjectMaterialSyncFinanceCostsResult = z.object({
  projectId: zId,
  checkedCount: z.number().int().nonnegative(),
  processedCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
  finalizedCount: z.number().int().nonnegative(),
  stillProvisionalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: zProjectMaterialSyncCursor.nullable(),
  remainingProvisionalCount: z.number().int().nonnegative(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectMaterialSyncFinanceCostsResult = z.infer<
  typeof zProjectMaterialSyncFinanceCostsResult
>;
