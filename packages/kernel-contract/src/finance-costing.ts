// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for SME Costing & Profitability Hub (Wave 70b, Refs #8126):
// Read-only query finance.costing.profitability computing per-SKU, per-Customer, and per-Channel
// revenue, COGS, gross profit, gross margin %, MoM margin delta, and loss/thin status flags.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zCloseMonth } from './finance-month-close.ts';
import { zCostObjectCode, zCostObjectKind, zId, zLedgerPeriod, zLocalDate, zMoney } from './schemas.ts';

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
