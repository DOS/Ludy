// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for Working Capital (DSO/DPO), Live AR/AP Aging, Party Concentration
// & Credit-Risk Watchlist + metered PII-free Ly commentary (Wave 7C-2A, issue #10960).
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zId, zLedgerPeriod, zLocalDate, zMoney } from './schemas.ts';

export const WORKING_CAPITAL_AGING_BUCKET_KEYS = [
  'not_due',
  'overdue_1_30',
  'overdue_31_60',
  'overdue_61_90',
  'overdue_over_90',
] as const;

export const WORKING_CAPITAL_DPO_DENOMINATOR_SOURCES = ['cogs', 'purchases', 'none'] as const;
export const zWorkingCapitalDpoDenominatorSource = z.enum(WORKING_CAPITAL_DPO_DENOMINATOR_SOURCES);

export const WORKING_CAPITAL_CONCENTRATION_FLAG_REASONS = [
  'none',
  'single_party_50pct',
  'top3_75pct',
  'both',
] as const;
export const zWorkingCapitalConcentrationFlagReason = z.enum(
  WORKING_CAPITAL_CONCENTRATION_FLAG_REASONS,
);

export const WORKING_CAPITAL_WATCHLIST_MARGIN_STATUSES = [
  'loss',
  'thin',
  'healthy',
  'unknown',
] as const;
export const zWorkingCapitalWatchlistMarginStatus = z.enum(
  WORKING_CAPITAL_WATCHLIST_MARGIN_STATUSES,
);

export const WORKING_CAPITAL_WATCHLIST_RISK_LEVELS = ['critical', 'high', 'elevated'] as const;
export const zWorkingCapitalWatchlistRiskLevel = z.enum(WORKING_CAPITAL_WATCHLIST_RISK_LEVELS);

export const WORKING_CAPITAL_WATCHLIST_REASON_CODES = [
  'overdue_over_30d',
  'high_overdue_ratio',
  'negative_margin',
  'thin_margin',
] as const;
export const zWorkingCapitalWatchlistReasonCode = z.enum(WORKING_CAPITAL_WATCHLIST_REASON_CODES);

export const zFinanceWorkingCapitalAsk = z.object({
  period: zLedgerPeriod.optional(),
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type FinanceWorkingCapitalAsk = z.infer<typeof zFinanceWorkingCapitalAsk>;

const zAgingBucketAmounts = z.object({
  not_due: zMoney,
  overdue_1_30: zMoney,
  overdue_31_60: zMoney,
  overdue_61_90: zMoney,
  overdue_over_90: zMoney,
});

const zAgingBucketShares = z.object({
  not_due: z.string(),
  overdue_1_30: z.string(),
  overdue_31_60: z.string(),
  overdue_61_90: z.string(),
  overdue_over_90: z.string(),
});

export const zWorkingCapitalAgingSide = z.object({
  buckets: zAgingBucketAmounts,
  bucketSharesPct: zAgingBucketShares,
  undated: zMoney,
  advances: zMoney,
  datedTotal: zMoney,
  totalOpen: zMoney,
  overdueTotal: zMoney,
  overdueOver30Total: zMoney,
  overdueSharePct: z.string(),
  overdueOver30SharePct: z.string(),
  openPartyCount: z.number().int().nonnegative(),
  overduePartyCount: z.number().int().nonnegative(),
  estimatedDueDates: z.boolean(),
  truncated: z.boolean(),
});
export type WorkingCapitalAgingSideOut = z.infer<typeof zWorkingCapitalAgingSide>;

export const zWorkingCapitalRatios = z.object({
  periodDays: z.number().int().positive(),
  closingAr: zMoney,
  closingAp: zMoney,
  closingInventory: zMoney,
  netArMinusAp: zMoney,
  periodRevenue: zMoney,
  periodCogs: zMoney,
  periodPurchases: zMoney,
  dpoDenominator: zMoney,
  dpoDenominatorSource: zWorkingCapitalDpoDenominatorSource,
  dsoDays: z.string().nullable(),
  dpoDays: z.string().nullable(),
  dioDays: z.string().nullable(),
  netWorkingCapitalGapDays: z.string().nullable(),
  cashConversionCycleDays: z.string().nullable(),
  cccIncludesInventory: z.boolean(),
});
export type WorkingCapitalRatiosOut = z.infer<typeof zWorkingCapitalRatios>;

export const zWorkingCapitalSlowPayerRow = z.object({
  partyId: zId,
  partyName: z.string().max(300).nullable(),
  totalOpenAr: zMoney,
  overdueTotal: zMoney,
  overdueSharePct: z.string(),
  maxDaysOverdue: z.number().int().nonnegative(),
  overdueInvoiceCount: z.number().int().nonnegative(),
});
export type WorkingCapitalSlowPayerRowOut = z.infer<typeof zWorkingCapitalSlowPayerRow>;

export const zWorkingCapitalUpcomingPayableRow = z.object({
  partyId: zId,
  partyName: z.string().max(300).nullable(),
  totalOpenAp: zMoney,
  dueSoonAmount: zMoney,
  overdueAmount: zMoney,
  earliestDueDate: zLocalDate.nullable(),
  daysUntilDue: z.number().int().nullable(),
  openInvoiceCount: z.number().int().nonnegative(),
  dueDateEstimated: z.boolean(),
});
export type WorkingCapitalUpcomingPayableRowOut = z.infer<
  typeof zWorkingCapitalUpcomingPayableRow
>;

export const zWorkingCapitalConcentrationParty = z.object({
  partyId: zId,
  partyName: z.string().max(300).nullable(),
  amount: zMoney,
  sharePct: z.string(),
  highSingleParty: z.boolean(),
});
export type WorkingCapitalConcentrationPartyOut = z.infer<typeof zWorkingCapitalConcentrationParty>;

export const zWorkingCapitalConcentrationMetric = z.object({
  totalAmount: zMoney,
  partyCount: z.number().int().nonnegative(),
  topParties: z.array(zWorkingCapitalConcentrationParty).max(3),
  top1SharePct: z.string(),
  top3SharePct: z.string(),
  highSingleParty: z.boolean(),
  highTop3: z.boolean(),
  highConcentration: z.boolean(),
  flagReason: zWorkingCapitalConcentrationFlagReason,
});
export type WorkingCapitalConcentrationMetricOut = z.infer<
  typeof zWorkingCapitalConcentrationMetric
>;

export const zWorkingCapitalConcentration = z.object({
  customerAr: zWorkingCapitalConcentrationMetric,
  customerRevenue: zWorkingCapitalConcentrationMetric,
  supplierAp: zWorkingCapitalConcentrationMetric,
  anyHighConcentration: z.boolean(),
});
export type WorkingCapitalConcentrationOut = z.infer<typeof zWorkingCapitalConcentration>;

export const zCreditRiskWatchlistRow = z.object({
  partyId: zId,
  partyName: z.string().max(300).nullable(),
  totalOpenAr: zMoney,
  overdueTotal: zMoney,
  overdueOver30Total: zMoney,
  maxDaysOverdue: z.number().int().nonnegative(),
  overdueRatioPct: z.string(),
  periodRevenue: zMoney.nullable(),
  periodCogs: zMoney.nullable(),
  grossProfit: zMoney.nullable(),
  grossMarginPct: z.string().nullable(),
  marginStatus: zWorkingCapitalWatchlistMarginStatus,
  hasMarginPressure: z.boolean(),
  riskLevel: zWorkingCapitalWatchlistRiskLevel,
  reasons: z.array(zWorkingCapitalWatchlistReasonCode),
});
export type CreditRiskWatchlistRowOut = z.infer<typeof zCreditRiskWatchlistRow>;

export const zCreditRiskWatchlistSummary = z.object({
  totalCount: z.number().int().nonnegative(),
  returnedCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  totalOverdueVnd: zMoney,
  marginPressureCount: z.number().int().nonnegative(),
  criticalCount: z.number().int().nonnegative(),
});
export type CreditRiskWatchlistSummaryOut = z.infer<typeof zCreditRiskWatchlistSummary>;

export const zFinanceWorkingCapitalOut = z.object({
  period: zLedgerPeriod,
  from: zLocalDate,
  to: zLocalDate,
  flowTo: zLocalDate,
  asOf: zLocalDate,
  legalEntityId: zId,
  regime: zAccountingRegime,
  arAging: zWorkingCapitalAgingSide,
  apAging: zWorkingCapitalAgingSide,
  ratios: zWorkingCapitalRatios,
  concentration: zWorkingCapitalConcentration,
  watchlist: z.array(zCreditRiskWatchlistRow).max(25),
  watchlistSummary: zCreditRiskWatchlistSummary,
  topSlowPayingCustomers: z.array(zWorkingCapitalSlowPayerRow).max(5),
  topUpcomingSupplierPayables: z.array(zWorkingCapitalUpcomingPayableRow).max(5),
  truncated: z.boolean(),
});
export type FinanceWorkingCapitalOut = z.infer<typeof zFinanceWorkingCapitalOut>;

export const zFinanceWorkingCapitalCommentaryAsk = z.object({
  period: zLedgerPeriod.optional(),
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type FinanceWorkingCapitalCommentaryAsk = z.infer<
  typeof zFinanceWorkingCapitalCommentaryAsk
>;

export const zFinanceWorkingCapitalCommentaryOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  summary: z.string().min(1).max(600),
  fallback: z.boolean(),
});
export type FinanceWorkingCapitalCommentaryOut = z.infer<
  typeof zFinanceWorkingCapitalCommentaryOut
>;
