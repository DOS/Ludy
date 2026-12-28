// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for SME Costing & Profitability Hub (Wave 70b, Refs #8126):
// Read-only query finance.costing.profitability computing per-SKU, per-Customer, and per-Channel
// revenue, COGS, gross profit, gross margin %, MoM margin delta, and loss/thin status flags.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zCloseMonth } from './finance-month-close.ts';
import { zCostObjectCode, zCostObjectKind, zCostObjectTag, zId, zLedgerPeriod, zLocalDate, zMoney } from './schemas.ts';

export const COSTING_MARGIN_STATUSES = ['loss', 'thin', 'healthy', 'no_revenue'] as const;
export const zCostingMarginStatus = z.enum(COSTING_MARGIN_STATUSES);
export type CostingMarginStatusOut = z.infer<typeof zCostingMarginStatus>;

export const zCostingProfitabilityInput = z.object({
  month: zCloseMonth,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type CostingProfitabilityInput = z.infer<typeof zCostingProfitabilityInput>;

export const zCostingProfitabilityRow = z.object({
  key: z.string(),
  code: z.string().nullable(),
  label: z.string(),
  revenue: zMoney,
  cogs: zMoney,
  grossProfit: zMoney,
  grossMarginPct: z.string().nullable(),
  priorGrossMarginPct: z.string().nullable(),
  marginDeltaPct: z.string().nullable(),
  status: zCostingMarginStatus,
});
export type CostingProfitabilityRowOut = z.infer<typeof zCostingProfitabilityRow>;

export const zCostingProfitabilityTotals = z.object({
  totalRevenue: zMoney,
  totalCogs: zMoney,
  totalGrossProfit: zMoney,
  overallMarginPct: z.string().nullable(),
  priorOverallMarginPct: z.string().nullable(),
  overallMarginDeltaPct: z.string().nullable(),
  lossItemCount: z.number().int().nonnegative(),
  thinItemCount: z.number().int().nonnegative(),
});
export type CostingProfitabilityTotalsOut = z.infer<typeof zCostingProfitabilityTotals>;

export const zCostingProfitabilityReport = z.object({
  month: zCloseMonth,
  priorMonth: zCloseMonth,
  legalEntityId: zId,
  regime: zAccountingRegime,
  stockClosePending: z.boolean(),
  totals: zCostingProfitabilityTotals,
  bySku: z.array(zCostingProfitabilityRow),
  byCustomer: z.array(zCostingProfitabilityRow),
  byChannel: z.array(zCostingProfitabilityRow),
});
export type CostingProfitabilityReportOut = z.infer<typeof zCostingProfitabilityReport>;

// Wave 29-2 (Refs #13187): Project/Contract/Department P&L engine (finance.costing.project_pnl).
export const COSTING_PROJECT_PNL_PERIOD_KINDS = ['month', 'quarter', 'ytd'] as const;
export const zCostingProjectPnlPeriodKind = z.enum(COSTING_PROJECT_PNL_PERIOD_KINDS);
export type CostingProjectPnlPeriodKind = z.infer<typeof zCostingProjectPnlPeriodKind>;

export const zCostingProjectPnlInput = z.object({
  periodKind: zCostingProjectPnlPeriodKind.optional(),
  period: zLedgerPeriod,
  legalEntityId: zId.optional(),
  kind: zCostObjectKind.optional(),
  code: zCostObjectCode.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type CostingProjectPnlInput = z.infer<typeof zCostingProjectPnlInput>;

export const zCostingProjectPnlBucket = z.object({
  costObjectKind: zCostObjectKind.nullable(),
  costObjectCode: z.string(),
  costObjectId: zId.nullable(),
  label: z.string(),
  revenue: zMoney,
  directCost: zMoney,
  grossProfit: zMoney,
  opex: zMoney,
  netProfit: zMoney,
  netMarginPct: z.string().nullable(),
  status: zCostingMarginStatus,
  entryCount: z.number().int().nonnegative(),
});
export type CostingProjectPnlBucketOut = z.infer<typeof zCostingProjectPnlBucket>;

export const zCostingProjectPnlTotals = z.object({
  revenue: zMoney,
  directCost: zMoney,
  grossProfit: zMoney,
  opex: zMoney,
  netProfit: zMoney,
  netMarginPct: z.string().nullable(),
});
export type CostingProjectPnlTotalsOut = z.infer<typeof zCostingProjectPnlTotals>;

export const zCostingProjectPnlTieOut = z.object({
  periodRevenue: zMoney,
  periodDirectCost: zMoney,
  periodOpex: zMoney,
  periodOperatingProfit: zMoney,
  reconciled: z.boolean(),
  revenueDiff: zMoney,
  directCostDiff: zMoney,
  opexDiff: zMoney,
  netProfitDiff: zMoney,
  b02NetRevenue: zMoney,
  b02Cogs: zMoney,
  b02Opex: zMoney,
  wipMovement: zMoney,
});
export type CostingProjectPnlTieOutOut = z.infer<typeof zCostingProjectPnlTieOut>;

export const zCostingProjectPnlReport = z.object({
  periodKind: zCostingProjectPnlPeriodKind,
  period: zLedgerPeriod,
  from: zLocalDate,
  to: zLocalDate,
  legalEntityId: zId,
  regime: zAccountingRegime,
  projectsLookupAvailable: z.boolean(),
  projects: z.array(zCostingProjectPnlBucket),
  otherAssigned: zCostingProjectPnlBucket.nullable(),
  unassigned: zCostingProjectPnlBucket,
  totals: zCostingProjectPnlTotals,
  tieOut: zCostingProjectPnlTieOut,
  totalAssignedCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type CostingProjectPnlReportOut = z.infer<typeof zCostingProjectPnlReport>;

// Wave 30-3 (Refs #13358): Overhead allocation engine (VN 641/642, Global 6100-6300 -> PKT proposal).
export const COSTING_OVERHEAD_METHODS = ['revenue_share', 'direct_cost_share', 'manual_pct'] as const;
export const zCostingOverheadMethod = z.enum(COSTING_OVERHEAD_METHODS);
export type CostingOverheadMethod = z.infer<typeof zCostingOverheadMethod>;

export const COSTING_OVERHEAD_TAG_PREFIX = '[OHA:';

export function costingOverheadPeriodPrefix(month: string): string {
  return `${COSTING_OVERHEAD_TAG_PREFIX}${month}:`;
}

export function costingOverheadKey(month: string, digest: string): string {
  return `${COSTING_OVERHEAD_TAG_PREFIX}${month}:${digest.toLowerCase()}]`;
}

export const zCostingOverheadTargetInput = z.strictObject({
  kind: zCostObjectKind,
  code: zCostObjectCode,
  id: zId.nullable().optional(),
  manualPct: z.string().regex(/^\d{1,3}(\.\d{1,4})?$/, 'percentage between 0 and 100').optional(),
});
export type CostingOverheadTargetInputContract = z.infer<typeof zCostingOverheadTargetInput>;

export const zCostingOverheadPreviewInput = z.strictObject({
  month: zCloseMonth,
  method: zCostingOverheadMethod,
  legalEntityId: zId.optional(),
  targets: z.array(zCostingOverheadTargetInput).min(1).max(40).optional(),
  note: z
    .string()
    .trim()
    .max(120)
    .refine((s) => !s.includes('[') && !s.includes(']'), 'brackets are reserved and not allowed in note')
    .optional(),
});
export type CostingOverheadPreviewInput = z.infer<typeof zCostingOverheadPreviewInput>;

export const zCostingOverheadProposeInput = zCostingOverheadPreviewInput;
export type CostingOverheadProposeInput = z.infer<typeof zCostingOverheadProposeInput>;

export const zCostingOverheadAccountPool = z.object({
  accountCode: z.string(),
  amount: zMoney,
});
export type CostingOverheadAccountPoolOut = z.infer<typeof zCostingOverheadAccountPool>;

export const zCostingOverheadAllocationLine = z.object({
  costObjectKind: zCostObjectKind,
  costObjectCode: z.string(),
  costObjectId: zId.nullable(),
  basisAmount: zMoney,
  weightPct: z.string(),
  totalAllocated: zMoney,
  byAccount: z.array(zCostingOverheadAccountPool),
});
export type CostingOverheadAllocationLineOut = z.infer<typeof zCostingOverheadAllocationLine>;

export const zCostingOverheadProposalLine = z.object({
  account: z.string(),
  debit: zMoney,
  credit: zMoney,
  memo: z.string(),
  costObject: zCostObjectTag.nullable(),
});
export type CostingOverheadProposalLineOut = z.infer<typeof zCostingOverheadProposalLine>;

export const zCostingOverheadPreviewOut = z.object({
  month: zCloseMonth,
  from: zLocalDate,
  to: zLocalDate,
  postingDate: zLocalDate,
  legalEntityId: zId,
  regime: zAccountingRegime,
  currency: z.string(),
  minorUnits: z.number().int().min(0).max(4),
  method: zCostingOverheadMethod,
  periodLocked: z.boolean(),
  lockedThrough: zLocalDate.nullable(),
  idempotencyTag: z.string(),
  digest: z.string(),
  existingProposalId: zId.nullable(),
  existingEntryId: zId.nullable(),
  sourceAccounts: z.array(zCostingOverheadAccountPool),
  totalOverhead: zMoney,
  totalAllocated: zMoney,
  tieOutDiff: zMoney,
  reconciled: z.boolean(),
  totalBasis: zMoney,
  allocations: z.array(zCostingOverheadAllocationLine),
  journalLines: z.array(zCostingOverheadProposalLine),
  voucherDescription: z.string(),
  lineCount: z.number().int().positive(),
});
export type CostingOverheadPreviewOut = z.infer<typeof zCostingOverheadPreviewOut>;

export const zCostingOverheadProposeOut = z.object({
  proposalId: zId,
  replayed: z.boolean(),
  idempotencyTag: z.string(),
  preview: zCostingOverheadPreviewOut,
});
export type CostingOverheadProposeOut = z.infer<typeof zCostingOverheadProposeOut>;

export const zCostingOverheadNoteAsk = zCostingOverheadPreviewInput.extend({
  lang: z.enum(['vi', 'en']).optional(),
});
export type CostingOverheadNoteAsk = z.infer<typeof zCostingOverheadNoteAsk>;

export const zCostingOverheadNoteOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  note: z.string(),
  fallback: z.boolean(),
  tainted: z.literal(true),
  disclaimer: z.string(),
});
export type CostingOverheadNoteOut = z.infer<typeof zCostingOverheadNoteOut>;
