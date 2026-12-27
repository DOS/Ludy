// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for Inventory Capital Health (Wave 8C-1, issue #11094):
// 60/90/180d+ slow-moving & dead stock aging, negative-stock & unclosed COGS (TK 632) health,
// GL TK 152/153/155/156 vs sub-ledger tie-out, TT 48/2019/TT-BTC Art. 4 TK 2294 provision hint,
// and metered PII-free Ly commentary.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zId, zLedgerPeriod, zLocalDate, zMoney } from './schemas.ts';
import { zStockCostingMethod } from './stock.ts';

export const INVENTORY_PROVISION_EXPENSE_ACCOUNTS = ['632', '5000'] as const;
export type InventoryProvisionExpenseAccount = (typeof INVENTORY_PROVISION_EXPENSE_ACCOUNTS)[number];
export const zInventoryProvisionExpenseAccount = z.enum(INVENTORY_PROVISION_EXPENSE_ACCOUNTS);

export const INVENTORY_PROVISION_CONTRA_ACCOUNTS = ['2294', '1290'] as const;
export type InventoryProvisionContraAccount = (typeof INVENTORY_PROVISION_CONTRA_ACCOUNTS)[number];
export const zInventoryProvisionContraAccount = z.enum(INVENTORY_PROVISION_CONTRA_ACCOUNTS);

export const INVENTORY_HEALTH_ITEMS_MAX = 2000;
export const INVENTORY_HEALTH_SLOW_DEAD_MAX = 50;
export const INVENTORY_HEALTH_NEGATIVE_MAX = 50;
export const INVENTORY_HEALTH_UNPRICED_MAX = 50;

export const INVENTORY_PROVISION_TAG_PREFIX = '[DPHTK:';
export const INVENTORY_PROVISION_LEGAL_CITATION_ID = 'vn/tt/48-2019-btc/art-4' as const;

export function inventoryProvisionKey(asOf: string): string {
  return `${INVENTORY_PROVISION_TAG_PREFIX}${asOf}]`;
}

export const INVENTORY_AGING_BUCKET_KEYS = [
  'active_0_59',
  'slow_60_89',
  'stagnant_90_179',
  'dead_180_plus',
  'unknown_age',
] as const;
export type InventoryAgingBucketKey = (typeof INVENTORY_AGING_BUCKET_KEYS)[number];
export const zInventoryAgingBucketKey = z.enum(INVENTORY_AGING_BUCKET_KEYS);

export const INVENTORY_SLOW_DEAD_BUCKET_KEYS = [
  'slow_60_89',
  'stagnant_90_179',
  'dead_180_plus',
] as const;
export type InventorySlowDeadBucketKey = (typeof INVENTORY_SLOW_DEAD_BUCKET_KEYS)[number];
export const zInventorySlowDeadBucketKey = z.enum(INVENTORY_SLOW_DEAD_BUCKET_KEYS);

export const INVENTORY_COGS_HEALTH_STATUSES = ['healthy', 'warning', 'critical'] as const;
export type InventoryCogsHealthStatus = (typeof INVENTORY_COGS_HEALTH_STATUSES)[number];
export const zInventoryCogsHealthStatus = z.enum(INVENTORY_COGS_HEALTH_STATUSES);

const zStockMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');
const zDecimalQty = z.string().regex(/^-?\d{1,14}(\.\d{1,6})?$/, 'decimal quantity');

export const zFinanceInventoryHealthAsk = z.object({
  period: zLedgerPeriod.optional(),
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type FinanceInventoryHealthAsk = z.infer<typeof zFinanceInventoryHealthAsk>;

export const zInventoryAgingBucketSummary = z.object({
  skuCount: z.number().int().nonnegative(),
  closingValue: zMoney,
  sharePct: z.string(),
});
export type InventoryAgingBucketSummaryOut = z.infer<typeof zInventoryAgingBucketSummary>;

export const zInventoryGlBreakdown = z.object({
  gl152: zMoney,
  gl153: zMoney,
  gl155: zMoney,
  gl156: zMoney,
  glInventoryGross: zMoney,
  existingProvision2294: zMoney,
  negative2294Anomaly: z.boolean(),
  glInventoryNet: zMoney,
  waitingShortage1381: zMoney,
  subledger156Value: zMoney,
  subledgerTotalValue: zMoney,
  reconciliationGap156: zMoney,
  glSubledgerMismatch: z.boolean(),
  periodCogs: zMoney,
  periodDays: z.number().int().positive(),
  dioDays: z.string().nullable(),
});
export type InventoryGlBreakdownOut = z.infer<typeof zInventoryGlBreakdown>;

// Aging rule (issue #11094): idle days measure time since `lastOutDate` (latest non-reversed outward move
// excluding transfer/reversal/count); when never sold (`lastOutDate === null`), aging falls back to
// `lastInDate` with `neverSold: true` (or `unknown_age` when neither exists).
export const zInventorySlowDeadSkuRow = z.object({
  itemId: zId,
  code: z.string().max(40),
  name: z.string().max(300),
  unit: z.string().max(30),
  stockAccount: z.string().max(32),
  closingQuantity: zDecimalQty,
  closingValue: zMoney,
  unitCost: zMoney.nullable(),
  lastOutDate: zLocalDate.nullable(),
  lastInDate: zLocalDate.nullable(),
  daysIdle: z.number().int().nonnegative(),
  neverSold: z.boolean(),
  bucket: zInventorySlowDeadBucketKey,
});
export type InventorySlowDeadSkuRowOut = z.infer<typeof zInventorySlowDeadSkuRow>;

export const zInventoryAgingSummary = z.object({
  buckets: z.object({
    active_0_59: zInventoryAgingBucketSummary,
    slow_60_89: zInventoryAgingBucketSummary,
    stagnant_90_179: zInventoryAgingBucketSummary,
    dead_180_plus: zInventoryAgingBucketSummary,
    unknown_age: zInventoryAgingBucketSummary,
  }),
  positiveSkuCount: z.number().int().nonnegative(),
  positiveStockValue: zMoney,
  slowDeadTotalCount: z.number().int().nonnegative(),
  slowDeadReturnedCount: z.number().int().nonnegative(),
  slowDeadTruncated: z.boolean(),
  slowDeadTotalValue: zMoney,
  stagnantAndDeadValue: zMoney,
  dead180PlusValue: zMoney,
  neverSoldCount: z.number().int().nonnegative(),
  neverSoldValue: zMoney,
});
export type InventoryAgingSummaryOut = z.infer<typeof zInventoryAgingSummary>;

export const zInventoryNegativeStockSkuRow = z.object({
  itemId: zId,
  code: z.string().max(40),
  name: z.string().max(300),
  unit: z.string().max(30),
  stockAccount: z.string().max(32),
  closingQuantity: zDecimalQty,
  shortfallQuantity: zDecimalQty,
  estimatedUnitCost: zMoney.nullable(),
  estimatedUnderstatedCogsVnd: zMoney,
  blocksStockClose: z.literal(true),
});
export type InventoryNegativeStockSkuRowOut = z.infer<typeof zInventoryNegativeStockSkuRow>;

export const zInventoryUnpricedSkuRow = z.object({
  itemId: zId,
  code: z.string().max(40),
  name: z.string().max(300),
  unit: z.string().max(30),
  stockAccount: z.string().max(32),
  outQuantity: zDecimalQty,
  closingQuantity: zDecimalQty,
  blocksStockClose: z.literal(true),
});
export type InventoryUnpricedSkuRowOut = z.infer<typeof zInventoryUnpricedSkuRow>;

export const zInventoryCogsHealth = z.object({
  status: zInventoryCogsHealthStatus,
  negativeStockCount: z.number().int().nonnegative(),
  negativeStockReturnedCount: z.number().int().nonnegative(),
  negativeStockTruncated: z.boolean(),
  totalEstimatedUnderstatedCogsVnd: zMoney,
  unpricedCount: z.number().int().nonnegative(),
  unpricedReturnedCount: z.number().int().nonnegative(),
  unpricedTruncated: z.boolean(),
  lastClosedMonth: zStockMonth.nullable(),
  unclosedMonths: z.array(zStockMonth),
  unpostedProvisionalCogsVnd: zMoney,
});
export type InventoryCogsHealthOut = z.infer<typeof zInventoryCogsHealth>;

export const zInventoryProvisionPrerequisites = z.object({
  hasNegativeStock: z.boolean(),
  hasUnpricedMoves: z.boolean(),
  hasUnclosedPriorPeriods: z.boolean(),
  waitingShortage1381: zMoney,
  hasWaitingShortage1381: z.boolean(),
  periodLockedForAsOf: z.boolean(),
  negative2294Anomaly: z.boolean(),
  readyForProposal: z.boolean(),
});
export type InventoryProvisionPrerequisitesOut = z.infer<typeof zInventoryProvisionPrerequisites>;

export const zInventoryProvisionHint = z.object({
  legalCitationId: z.literal(INVENTORY_PROVISION_LEGAL_CITATION_ID),
  existing2294Balance: zMoney,
  stagnantAndDeadValue: zMoney,
  dead180PlusValue: zMoney,
  prerequisites: zInventoryProvisionPrerequisites,
  proposalTag: z.string().min(1).max(40),
  pendingProposalId: zId.nullable(),
  accounts: z.object({
    expense: zInventoryProvisionExpenseAccount,
    provision: zInventoryProvisionContraAccount,
  }),
  requiresHumanApproval: z.literal(true),
});
export type InventoryProvisionHintOut = z.infer<typeof zInventoryProvisionHint>;

export const zFinanceInventoryHealthOut = z.object({
  period: zLedgerPeriod,
  from: zLocalDate,
  to: zLocalDate,
  flowTo: zLocalDate,
  asOf: zLocalDate,
  legalEntityId: zId,
  regime: zAccountingRegime,
  costingMethod: zStockCostingMethod,
  gl: zInventoryGlBreakdown,
  aging: zInventoryAgingSummary,
  slowDeadSkus: z.array(zInventorySlowDeadSkuRow).max(INVENTORY_HEALTH_SLOW_DEAD_MAX),
  negativeStockSkus: z.array(zInventoryNegativeStockSkuRow).max(INVENTORY_HEALTH_NEGATIVE_MAX),
  unpricedSkus: z.array(zInventoryUnpricedSkuRow).max(INVENTORY_HEALTH_UNPRICED_MAX),
  cogsHealth: zInventoryCogsHealth,
  provisionHint: zInventoryProvisionHint,
  itemsScanned: z.number().int().nonnegative(),
  itemsTruncated: z.boolean(),
});
export type FinanceInventoryHealthOut = z.infer<typeof zFinanceInventoryHealthOut>;

export const zFinanceInventoryHealthCommentaryAsk = z.object({
  period: zLedgerPeriod.optional(),
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type FinanceInventoryHealthCommentaryAsk = z.infer<
  typeof zFinanceInventoryHealthCommentaryAsk
>;

export const zFinanceInventoryHealthCommentaryOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  summary: z.string().min(1).max(600),
  fallback: z.boolean(),
});
export type FinanceInventoryHealthCommentaryOut = z.infer<
  typeof zFinanceInventoryHealthCommentaryOut
>;
