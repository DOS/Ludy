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
// Wave 30-2 (Refs #13357): optional per-project target budget (NUMERIC(18,2)) and minimum
// gross-margin% (NUMERIC(5,2)) thresholds with deterministic over_budget / low_margin / ok / unconfigured alerts.
export const COSTING_PROJECT_PNL_PERIOD_KINDS = ['month', 'quarter', 'ytd'] as const;
export const zCostingProjectPnlPeriodKind = z.enum(COSTING_PROJECT_PNL_PERIOD_KINDS);
export type CostingProjectPnlPeriodKind = z.infer<typeof zCostingProjectPnlPeriodKind>;

export const COSTING_PROJECT_TARGET_STATUSES = ['over_budget', 'low_margin', 'ok', 'unconfigured'] as const;
export const zCostingProjectTargetStatus = z.enum(COSTING_PROJECT_TARGET_STATUSES);
export type CostingProjectTargetStatus = z.infer<typeof zCostingProjectTargetStatus>;

export const COSTING_PROJECT_TARGET_FLAGS = ['over_budget', 'low_margin'] as const;
export const zCostingProjectTargetFlag = z.enum(COSTING_PROJECT_TARGET_FLAGS);
export type CostingProjectTargetFlag = z.infer<typeof zCostingProjectTargetFlag>;

const MAX_TARGET_BUDGET_INT = '1000000000000000';

function isWithinMaxBudget(raw: string): boolean {
  const [intPart = '', fracPart = ''] = raw.split('.');
  const normInt = intPart.replace(/^0+/, '') || '0';
  if (normInt.length < MAX_TARGET_BUDGET_INT.length) return true;
  if (normInt.length > MAX_TARGET_BUDGET_INT.length) return false;
  if (normInt < MAX_TARGET_BUDGET_INT) return true;
  if (normInt > MAX_TARGET_BUDGET_INT) return false;
  return !/[1-9]/.test(fracPart);
}

function isWithinPctRange100(raw: string): boolean {
  const unsigned = raw.startsWith('-') ? raw.slice(1) : raw;
  const [intPart = '', fracPart = ''] = unsigned.split('.');
  const normInt = intPart.replace(/^0+/, '') || '0';
  if (normInt.length < 3) return true;
  if (normInt.length > 3) return false;
  if (normInt === '100') return !/[1-9]/.test(fracPart);
  return false;
}

export const zCostingTargetBudget = z
  .string()
  .trim()
  .regex(/^\d{1,16}(?:\.\d{1,2})?$/, 'Target budget must be a non-negative decimal with at most 2 decimal places')
  .refine(isWithinMaxBudget, 'Target budget exceeds maximum allowed amount');

export const zCostingMinGrossMarginPct = z
  .string()
  .trim()
  .regex(/^-?\d{1,3}(?:\.\d{1,2})?$/, 'Minimum gross margin% must be a decimal with at most 2 decimal places')
  .refine(isWithinPctRange100, 'Minimum gross margin% must be between -100 and 100');

export const zCostingTargetItem = z.object({
  id: zId,
  legalEntityId: zId,
  kind: zCostObjectKind,
  code: zCostObjectCode,
  targetBudget: zMoney.nullable(),
  minGrossMarginPct: z.string().nullable(),
  updatedAt: z.string(),
});
export type CostingTargetItemOut = z.infer<typeof zCostingTargetItem>;

export const zCostingTargetListInput = z.object({
  legalEntityId: zId.optional(),
  kind: zCostObjectKind.optional(),
  code: zCostObjectCode.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type CostingTargetListInput = z.infer<typeof zCostingTargetListInput>;

export const zCostingTargetListOutput = z.object({
  legalEntityId: zId,
  items: z.array(zCostingTargetItem),
  truncated: z.boolean(),
});
export type CostingTargetListOutput = z.infer<typeof zCostingTargetListOutput>;

export const zCostingTargetSetInput = z.strictObject({
  legalEntityId: zId.optional(),
  kind: zCostObjectKind,
  code: zCostObjectCode,
  targetBudget: zCostingTargetBudget.nullable(),
  minGrossMarginPct: zCostingMinGrossMarginPct.nullable(),
});
export type CostingTargetSetInput = z.infer<typeof zCostingTargetSetInput>;

export const zCostingTargetSetOutput = z.object({
  id: zId.nullable(),
  legalEntityId: zId,
  kind: zCostObjectKind,
  code: zCostObjectCode,
  targetBudget: zMoney.nullable(),
  minGrossMarginPct: z.string().nullable(),
  deleted: z.boolean(),
});
export type CostingTargetSetOutput = z.infer<typeof zCostingTargetSetOutput>;

export const zCostingProjectTargetAlertCounts = z.object({
  overBudgetCount: z.number().int().nonnegative(),
  lowMarginCount: z.number().int().nonnegative(),
  okCount: z.number().int().nonnegative(),
  unconfiguredCount: z.number().int().nonnegative(),
});
export type CostingProjectTargetAlertCountsOut = z.infer<typeof zCostingProjectTargetAlertCounts>;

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
  grossMarginPct: z.string().nullable().optional(),
  opex: zMoney,
  netProfit: zMoney,
  netMarginPct: z.string().nullable(),
  status: zCostingMarginStatus,
  entryCount: z.number().int().nonnegative(),
  targetBudget: zMoney.nullable().optional(),
  minGrossMarginPct: z.string().nullable().optional(),
  budgetVariance: zMoney.nullable().optional(),
  budgetUsedPct: z.string().nullable().optional(),
  marginVariancePct: z.string().nullable().optional(),
  overBudget: z.boolean().optional(),
  lowMargin: z.boolean().optional(),
  targetFlags: z.array(zCostingProjectTargetFlag).optional(),
  targetStatus: zCostingProjectTargetStatus.optional(),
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
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  projectsLookupAvailable: z.boolean(),
  projects: z.array(zCostingProjectPnlBucket),
  otherAssigned: zCostingProjectPnlBucket.nullable(),
  unassigned: zCostingProjectPnlBucket,
  totals: zCostingProjectPnlTotals,
  tieOut: zCostingProjectPnlTieOut,
  targetAlertCounts: zCostingProjectTargetAlertCounts.optional(),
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
