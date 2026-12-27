// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Working Capital (DSO/DPO), Live AR/AP Aging,
// Party Concentration Risk & Credit-Risk Watchlist (Wave 7C-2A, issue #10960).
// Zero DB/IO dependencies; all monetary, ratio, percentage, and share math uses
// decimal.js (@ludy/l10n-vn), never JS floating-point arithmetic.
import type { AccountingRegime } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { AGING_BUCKETS, agingBucketOf, type AgingBucket, type AgingInvoice } from './aging.ts';
import { COSTING_THIN_MARGIN_THRESHOLD_PCT, computeGrossMarginPct } from './costing.ts';
import { canonical } from './money.ts';

export const WORKING_CAPITAL_WATCHLIST_MAX = 25;
export const WORKING_CAPITAL_CONCENTRATION_TOP = 3;
export const WORKING_CAPITAL_TOP_ACTION_MAX = 5;
export const WORKING_CAPITAL_UPCOMING_DUE_WINDOW_DAYS = 30;
export const CONCENTRATION_SINGLE_PARTY_HIGH_PCT = '50';
export const CONCENTRATION_TOP3_HIGH_PCT = '75';
export const WATCHLIST_OVERDUE_DAYS_THRESHOLD = 30;
export const WATCHLIST_OVERDUE_RATIO_HIGH_PCT = '30';
export const WATCHLIST_CRITICAL_OVERDUE_DAYS = 90;
/** Book-money rounding scale (matches numeric(20, 4) and stays within zMoney's 8-decimal ceiling). */
export const WORKING_CAPITAL_MONEY_SCALE = 4;

export type DpoDenominatorSource = 'cogs' | 'purchases' | 'none';
export type ConcentrationFlagReason = 'none' | 'single_party_50pct' | 'top3_75pct' | 'both';
export type WatchlistMarginStatus = 'loss' | 'thin' | 'healthy' | 'unknown';
export type WatchlistRiskLevel = 'critical' | 'high' | 'elevated';
export type WatchlistReasonCode =
  | 'overdue_over_30d'
  | 'high_overdue_ratio'
  | 'negative_margin'
  | 'thin_margin';

export interface PartyAmountInput {
  readonly partyId: string;
  readonly partyName: string | null;
  readonly amount: string;
}

export interface CustomerCostingOverlayInput {
  readonly partyId: string;
  readonly revenue: string;
  /** Null when no costing data (closed stock period or attributed 632 COGS) exists for this customer. */
  readonly cogs: string | null;
}

export interface WorkingCapitalAgingSide {
  readonly buckets: Record<AgingBucket, string>;
  readonly bucketSharesPct: Record<AgingBucket, string>;
  readonly undated: string;
  readonly advances: string;
  readonly datedTotal: string;
  readonly totalOpen: string;
  readonly overdueTotal: string;
  readonly overdueOver30Total: string;
  readonly overdueSharePct: string;
  readonly overdueOver30SharePct: string;
  readonly openPartyCount: number;
  readonly overduePartyCount: number;
  readonly estimatedDueDates: boolean;
  readonly truncated: boolean;
}

export interface WorkingCapitalPayableInvoiceInput extends AgingInvoice {
  readonly dueDate?: string | null | undefined;
  readonly dueDateEstimated?: boolean | undefined;
}

export interface WorkingCapitalRatios {
  readonly periodDays: number;
  readonly closingAr: string;
  readonly closingAp: string;
  readonly closingInventory: string;
  readonly netArMinusAp: string;
  readonly periodRevenue: string;
  readonly periodCogs: string;
  readonly periodPurchases: string;
  readonly dpoDenominator: string;
  readonly dpoDenominatorSource: DpoDenominatorSource;
  /** Days Sales Outstanding: closingAr / periodRevenue * periodDays (null when periodRevenue <= 0). */
  readonly dsoDays: string | null;
  /** Days Payable Outstanding: closingAp / dpoDenominator * periodDays (null when dpoDenominator <= 0). */
  readonly dpoDays: string | null;
  /** Days Inventory Outstanding: closingInventory / periodCogs * periodDays (null when periodCogs <= 0 or closingInventory < 0). */
  readonly dioDays: string | null;
  /** DSO - DPO (positive = cash funding gap; negative = supplier-funded float; null if either is null). */
  readonly netWorkingCapitalGapDays: string | null;
  /** Cash Conversion Cycle: DIO + DSO - DPO (or DSO - DPO when DIO is unavailable; null if DSO or DPO is null). */
  readonly cashConversionCycleDays: string | null;
  /** True when cashConversionCycleDays includes DIO (inventory days); false for service/non-inventory cycle (DSO - DPO). */
  readonly cccIncludesInventory: boolean;
}

export interface SlowPayingCustomerRow {
  readonly partyId: string;
  readonly partyName: string | null;
  readonly totalOpenAr: string;
  readonly overdueTotal: string;
  readonly overdueSharePct: string;
  readonly maxDaysOverdue: number;
  readonly overdueInvoiceCount: number;
}

export interface UpcomingSupplierPayableRow {
  readonly partyId: string;
  readonly partyName: string | null;
  readonly totalOpenAp: string;
  readonly dueSoonAmount: string;
  readonly overdueAmount: string;
  readonly earliestDueDate: string | null;
  readonly daysUntilDue: number | null;
  readonly openInvoiceCount: number;
  readonly dueDateEstimated: boolean;
}

export interface ConcentrationParty {
  readonly partyId: string;
  readonly partyName: string | null;
  readonly amount: string;
  readonly sharePct: string;
  readonly highSingleParty: boolean;
}

export interface ConcentrationMetric {
  readonly totalAmount: string;
  readonly partyCount: number;
  readonly topParties: readonly ConcentrationParty[];
  readonly top1SharePct: string;
  readonly top3SharePct: string;
  readonly highSingleParty: boolean;
  readonly highTop3: boolean;
  readonly highConcentration: boolean;
  readonly flagReason: ConcentrationFlagReason;
}

export interface WorkingCapitalConcentration {
  readonly customerAr: ConcentrationMetric;
  readonly customerRevenue: ConcentrationMetric;
  readonly supplierAp: ConcentrationMetric;
  readonly anyHighConcentration: boolean;
}

export interface CreditRiskWatchlistRow {
  readonly partyId: string;
  readonly partyName: string | null;
  readonly totalOpenAr: string;
  readonly overdueTotal: string;
  readonly overdueOver30Total: string;
  readonly maxDaysOverdue: number;
  readonly overdueRatioPct: string;
  readonly periodRevenue: string | null;
  readonly periodCogs: string | null;
  readonly grossProfit: string | null;
  readonly grossMarginPct: string | null;
  readonly marginStatus: WatchlistMarginStatus;
  readonly hasMarginPressure: boolean;
  readonly riskLevel: WatchlistRiskLevel;
  readonly reasons: readonly WatchlistReasonCode[];
}

export interface CreditRiskWatchlistSummary {
  readonly totalCount: number;
  readonly returnedCount: number;
  readonly truncated: boolean;
  readonly totalOverdueVnd: string;
  readonly marginPressureCount: number;
  readonly criticalCount: number;
}

export interface WorkingCapitalWorkbench {
  readonly period: string;
  readonly from: string;
  readonly to: string;
  readonly flowTo: string;
  readonly asOf: string;
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly arAging: WorkingCapitalAgingSide;
  readonly apAging: WorkingCapitalAgingSide;
  readonly ratios: WorkingCapitalRatios;
  readonly concentration: WorkingCapitalConcentration;
  readonly watchlist: readonly CreditRiskWatchlistRow[];
  readonly watchlistSummary: CreditRiskWatchlistSummary;
  readonly topSlowPayingCustomers: readonly SlowPayingCustomerRow[];
  readonly topUpcomingSupplierPayables: readonly UpcomingSupplierPayableRow[];
  readonly truncated: boolean;
}

export interface BuildWorkingCapitalWorkbenchInput {
  readonly period: string;
  readonly from: string;
  readonly to: string;
  readonly flowTo?: string | undefined;
  readonly asOf: string;
  readonly periodDays?: number | undefined;
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly arInvoices: readonly AgingInvoice[];
  readonly arUndatedByParty?: readonly PartyAmountInput[] | undefined;
  readonly arPartylessUndated?: string | undefined;
  readonly arAdvances: string;
  readonly arExactTotalOpen?: string | undefined;
  readonly arExactOpenPartyCount?: number | undefined;
  readonly arTruncated?: boolean | undefined;
  readonly apInvoices: readonly WorkingCapitalPayableInvoiceInput[];
  readonly apUndatedByParty?: readonly PartyAmountInput[] | undefined;
  readonly apPartylessUndated?: string | undefined;
  readonly apAdvances: string;
  readonly apExactTotalOpen?: string | undefined;
  readonly apExactOpenPartyCount?: number | undefined;
  readonly apEstimatedDueDates?: boolean | undefined;
  readonly apTruncated?: boolean | undefined;
  readonly closingInventory?: string | undefined;
  readonly periodRevenue: string;
  readonly periodCogs: string;
  readonly periodPurchases: string;
  readonly customerRevenueParties: readonly PartyAmountInput[];
  readonly customerRevenueTotal?: string | undefined;
  readonly customerRevenuePartyCount?: number | undefined;
  readonly customerCosting?: readonly CustomerCostingOverlayInput[] | undefined;
  readonly watchlistLimit?: number | undefined;
}

type DecimalNum = InstanceType<typeof Decimal>;

const ZERO: DecimalNum = money('0');
const HUNDRED: DecimalNum = money('100');
const SINGLE_PARTY_HIGH: DecimalNum = money(CONCENTRATION_SINGLE_PARTY_HIGH_PCT);
const TOP3_HIGH: DecimalNum = money(CONCENTRATION_TOP3_HIGH_PCT);
const WATCHLIST_RATIO_HIGH: DecimalNum = money(WATCHLIST_OVERDUE_RATIO_HIGH_PCT);
const THIN_MARGIN_THRESHOLD: DecimalNum = money(COSTING_THIN_MARGIN_THRESHOLD_PCT);
const DAY_MS = 86_400_000;

const MARGIN_PRIORITY: Record<WatchlistMarginStatus, number> = {
  loss: 3,
  thin: 2,
  unknown: 1,
  healthy: 0,
};

function parseIsoDateUtcMs(iso: string): number {
  const parts = iso.split('-');
  const y = Number(parts[0] ?? 0);
  const m = Number(parts[1] ?? 1);
  const d = Number(parts[2] ?? 1);
  return Date.UTC(y, m - 1, d);
}

/** Inclusive calendar days between two YYYY-MM-DD dates (clamped to >= 1). */
export function daysInclusive(from: string, to: string): number {
  const diff = Math.round((parseIsoDateUtcMs(to) - parseIsoDateUtcMs(from)) / DAY_MS);
  return Math.max(1, diff + 1);
}

/** True when the requested asOf date is strictly before the period start (no period flow exists yet). */
export function isPeriodNotStarted(from: string, asOf: string): boolean {
  return asOf < from;
}

/**
 * Effective flow end date for a period read as of `asOf`:
 * - `asOf < from`: period has not started yet (returns `asOf`, ratios will be null)
 * - `from <= asOf < to`: elapsed days up to `asOf`
 * - `asOf >= to`: full period up to `to`
 */
export function effectiveFlowTo(from: string, to: string, asOf: string): string {
  if (asOf < from) return asOf;
  return asOf < to ? asOf : to;
}

function toFixedDecimal(value: DecimalNum, places: number): string {
  const rounded = value.toDecimalPlaces(places, Decimal.ROUND_HALF_UP);
  if (rounded.isZero()) return places > 0 ? `0.${'0'.repeat(places)}` : '0';
  return rounded.toFixed(places);
}

function sanitizePartyName(name: string | null | undefined): string | null {
  if (name === null || name === undefined) return null;
  const trimmed = name.trim().slice(0, 300);
  return trimmed.length > 0 ? trimmed : null;
}

interface PartyOpenDetail {
  partyId: string;
  partyName: string | null;
  totalOpen: DecimalNum;
  overdueTotal: DecimalNum;
  overdueOver30Total: DecimalNum;
  maxDaysOverdue: number;
}

interface BuiltAgingSide {
  side: WorkingCapitalAgingSide;
  partyDetails: Map<string, PartyOpenDetail>;
}

function buildAgingSide(args: {
  invoices: readonly AgingInvoice[];
  undatedByParty: readonly PartyAmountInput[];
  partylessUndated: string;
  advances: string;
  exactTotalOpen?: string | undefined;
  exactOpenPartyCount?: number | undefined;
  estimatedDueDates: boolean;
  truncated: boolean;
}): BuiltAgingSide {
  const bucketTotals = new Map<AgingBucket, DecimalNum>(
    AGING_BUCKETS.map((b) => [b, ZERO]),
  );
  const partyDetails = new Map<string, PartyOpenDetail>();

  const ensureParty = (partyId: string, partyName: string | null): PartyOpenDetail => {
    const existing = partyDetails.get(partyId);
    if (existing) {
      if (existing.partyName === null && partyName !== null) {
        existing.partyName = sanitizePartyName(partyName);
      }
      return existing;
    }
    const created: PartyOpenDetail = {
      partyId,
      partyName: sanitizePartyName(partyName),
      totalOpen: ZERO,
      overdueTotal: ZERO,
      overdueOver30Total: ZERO,
      maxDaysOverdue: 0,
    };
    partyDetails.set(partyId, created);
    return created;
  };

  for (const invoice of args.invoices) {
    const amount = money(invoice.amountDue);
    if (amount.lte(ZERO)) continue;
    const bucket = agingBucketOf(invoice.daysOverdue);
    bucketTotals.set(bucket, (bucketTotals.get(bucket) ?? ZERO).plus(amount));
    const detail = ensureParty(invoice.partyId, invoice.partyName);
    detail.totalOpen = detail.totalOpen.plus(amount);
    if (invoice.daysOverdue > 0) {
      detail.overdueTotal = detail.overdueTotal.plus(amount);
      if (invoice.daysOverdue > detail.maxDaysOverdue) {
        detail.maxDaysOverdue = invoice.daysOverdue;
      }
      if (invoice.daysOverdue > WATCHLIST_OVERDUE_DAYS_THRESHOLD) {
        detail.overdueOver30Total = detail.overdueOver30Total.plus(amount);
      }
    }
  }

  let undatedSum: DecimalNum = ZERO;
  for (const row of args.undatedByParty) {
    const amount = money(row.amount);
    if (amount.lte(ZERO)) continue;
    undatedSum = undatedSum.plus(amount);
    const detail = ensureParty(row.partyId, row.partyName);
    detail.totalOpen = detail.totalOpen.plus(amount);
  }

  const partyless = money(args.partylessUndated);
  if (partyless.gt(ZERO)) {
    undatedSum = undatedSum.plus(partyless);
  }

  let datedTotal: DecimalNum = ZERO;
  for (const bucket of AGING_BUCKETS) {
    datedTotal = datedTotal.plus(bucketTotals.get(bucket) ?? ZERO);
  }

  const loadedTotalOpen = datedTotal.plus(undatedSum);
  const exactOpen = args.exactTotalOpen !== undefined ? money(args.exactTotalOpen) : null;
  const totalOpen =
    exactOpen !== null && exactOpen.gt(loadedTotalOpen) ? exactOpen : loadedTotalOpen;

  const overdueTotal = (bucketTotals.get('overdue_1_30') ?? ZERO)
    .plus(bucketTotals.get('overdue_31_60') ?? ZERO)
    .plus(bucketTotals.get('overdue_61_90') ?? ZERO)
    .plus(bucketTotals.get('overdue_over_90') ?? ZERO);

  const overdueOver30Total = (bucketTotals.get('overdue_31_60') ?? ZERO)
    .plus(bucketTotals.get('overdue_61_90') ?? ZERO)
    .plus(bucketTotals.get('overdue_over_90') ?? ZERO);

  const shareOf = (part: DecimalNum): string => {
    if (totalOpen.lte(ZERO) || part.lte(ZERO)) return '0.00';
    return toFixedDecimal(part.div(totalOpen).times(HUNDRED), 2);
  };

  const buckets = Object.fromEntries(
    AGING_BUCKETS.map((b) => [b, canonical(bucketTotals.get(b) ?? ZERO)]),
  ) as Record<AgingBucket, string>;

  const bucketSharesPct = Object.fromEntries(
    AGING_BUCKETS.map((b) => [b, shareOf(bucketTotals.get(b) ?? ZERO)]),
  ) as Record<AgingBucket, string>;

  let loadedOpenPartyCount = 0;
  let overduePartyCount = 0;
  for (const detail of partyDetails.values()) {
    if (detail.totalOpen.gt(ZERO)) loadedOpenPartyCount += 1;
    if (detail.overdueTotal.gt(ZERO)) overduePartyCount += 1;
  }

  const openPartyCount =
    args.exactOpenPartyCount !== undefined
      ? Math.max(loadedOpenPartyCount, Math.trunc(args.exactOpenPartyCount))
      : loadedOpenPartyCount;

  const advancesDec = money(args.advances);

  return {
    side: {
      buckets,
      bucketSharesPct,
      undated: canonical(undatedSum),
      advances: canonical(advancesDec.gt(ZERO) ? advancesDec : ZERO),
      datedTotal: canonical(datedTotal),
      totalOpen: canonical(totalOpen),
      overdueTotal: canonical(overdueTotal),
      overdueOver30Total: canonical(overdueOver30Total),
      overdueSharePct: shareOf(overdueTotal),
      overdueOver30SharePct: shareOf(overdueOver30Total),
      openPartyCount,
      overduePartyCount,
      estimatedDueDates: args.estimatedDueDates,
      truncated: args.truncated,
    },
    partyDetails,
  };
}

export function computeCashConversionCycleDays(
  dsoDays: string | null,
  dpoDays: string | null,
  dioDays: string | null = null,
): string | null {
  if (dsoDays === null || dpoDays === null) return null;
  const gap = money(dsoDays).minus(money(dpoDays));
  const ccc = dioDays !== null ? gap.plus(money(dioDays)) : gap;
  return toFixedDecimal(ccc, 1);
}

export function computeWorkingCapitalRatios(args: {
  closingAr: string;
  closingAp: string;
  closingInventory?: string | undefined;
  periodRevenue: string;
  periodCogs: string;
  periodPurchases: string;
  periodDays: number;
}): WorkingCapitalRatios {
  const days = Math.max(1, Math.trunc(args.periodDays));
  const daysDec = money(String(days));
  const ar = money(args.closingAr);
  const ap = money(args.closingAp);
  const inv = money(args.closingInventory ?? '0');
  const rev = money(args.periodRevenue);
  const cogs = money(args.periodCogs);
  const purchases = money(args.periodPurchases);

  let dpoDenom: DecimalNum = ZERO;
  let dpoSource: DpoDenominatorSource = 'none';
  if (cogs.gt(ZERO)) {
    dpoDenom = cogs;
    dpoSource = 'cogs';
  } else if (purchases.gt(ZERO)) {
    dpoDenom = purchases;
    dpoSource = 'purchases';
  }

  const dsoDays = rev.gt(ZERO)
    ? toFixedDecimal(Decimal.max(ar, ZERO).div(rev).times(daysDec), 1)
    : null;
  const dpoDays = dpoDenom.gt(ZERO)
    ? toFixedDecimal(Decimal.max(ap, ZERO).div(dpoDenom).times(daysDec), 1)
    : null;
  const dioDays =
    cogs.gt(ZERO) && inv.gte(ZERO)
      ? toFixedDecimal(inv.div(cogs).times(daysDec), 1)
      : null;
  const netWorkingCapitalGapDays =
    dsoDays !== null && dpoDays !== null
      ? toFixedDecimal(money(dsoDays).minus(money(dpoDays)), 1)
      : null;
  const cashConversionCycleDays = computeCashConversionCycleDays(dsoDays, dpoDays, dioDays);
  const cccIncludesInventory = cashConversionCycleDays !== null && dioDays !== null;

  return {
    periodDays: days,
    closingAr: canonical(ar),
    closingAp: canonical(ap),
    closingInventory: canonical(inv),
    netArMinusAp: canonical(ar.minus(ap)),
    periodRevenue: canonical(rev),
    periodCogs: canonical(cogs),
    periodPurchases: canonical(purchases),
    dpoDenominator: canonical(dpoDenom),
    dpoDenominatorSource: dpoSource,
    dsoDays,
    dpoDays,
    dioDays,
    netWorkingCapitalGapDays,
    cashConversionCycleDays,
    cccIncludesInventory,
  };
}

export function buildTopSlowPayingCustomers(
  arInvoices: readonly AgingInvoice[],
  arUndatedByParty: readonly PartyAmountInput[] = [],
  limit = WORKING_CAPITAL_TOP_ACTION_MAX,
): SlowPayingCustomerRow[] {
  const cappedLimit = Math.max(1, Math.min(WORKING_CAPITAL_TOP_ACTION_MAX, Math.trunc(limit)));
  const byParty = new Map<
    string,
    {
      partyId: string;
      partyName: string | null;
      totalOpenAr: DecimalNum;
      overdueTotal: DecimalNum;
      maxDaysOverdue: number;
      overdueInvoiceCount: number;
    }
  >();

  const ensure = (partyId: string, partyName: string | null) => {
    const existing = byParty.get(partyId);
    if (existing) {
      if (existing.partyName === null && partyName !== null) {
        existing.partyName = sanitizePartyName(partyName);
      }
      return existing;
    }
    const created = {
      partyId,
      partyName: sanitizePartyName(partyName),
      totalOpenAr: ZERO,
      overdueTotal: ZERO,
      maxDaysOverdue: 0,
      overdueInvoiceCount: 0,
    };
    byParty.set(partyId, created);
    return created;
  };

  for (const inv of arInvoices) {
    const amount = money(inv.amountDue);
    if (amount.lte(ZERO)) continue;
    const entry = ensure(inv.partyId, inv.partyName);
    entry.totalOpenAr = entry.totalOpenAr.plus(amount);
    if (inv.daysOverdue > 0) {
      entry.overdueTotal = entry.overdueTotal.plus(amount);
      entry.overdueInvoiceCount += 1;
      if (inv.daysOverdue > entry.maxDaysOverdue) {
        entry.maxDaysOverdue = inv.daysOverdue;
      }
    }
  }

  for (const undated of arUndatedByParty) {
    const amount = money(undated.amount);
    if (amount.lte(ZERO)) continue;
    const entry = ensure(undated.partyId, undated.partyName);
    entry.totalOpenAr = entry.totalOpenAr.plus(amount);
  }

  return [...byParty.values()]
    .filter((entry) => entry.overdueTotal.gt(ZERO))
    .sort(
      (a, b) =>
        b.overdueTotal.comparedTo(a.overdueTotal) ||
        b.maxDaysOverdue - a.maxDaysOverdue ||
        (a.partyName ?? '').localeCompare(b.partyName ?? '') ||
        a.partyId.localeCompare(b.partyId),
    )
    .slice(0, cappedLimit)
    .map((entry) => {
      const sharePct = entry.totalOpenAr.gt(ZERO)
        ? toFixedDecimal(entry.overdueTotal.div(entry.totalOpenAr).times(HUNDRED), 2)
        : '0.00';
      return {
        partyId: entry.partyId,
        partyName: entry.partyName,
        totalOpenAr: canonical(entry.totalOpenAr),
        overdueTotal: canonical(entry.overdueTotal),
        overdueSharePct: sharePct,
        maxDaysOverdue: entry.maxDaysOverdue,
        overdueInvoiceCount: entry.overdueInvoiceCount,
      };
    });
}

export function buildTopUpcomingSupplierPayables(
  apInvoices: readonly WorkingCapitalPayableInvoiceInput[],
  apUndatedByParty: readonly PartyAmountInput[] = [],
  limit = WORKING_CAPITAL_TOP_ACTION_MAX,
  dueSoonWindowDays = WORKING_CAPITAL_UPCOMING_DUE_WINDOW_DAYS,
): UpcomingSupplierPayableRow[] {
  const cappedLimit = Math.max(1, Math.min(WORKING_CAPITAL_TOP_ACTION_MAX, Math.trunc(limit)));
  const windowDays = Math.max(0, Math.trunc(dueSoonWindowDays));
  const byParty = new Map<
    string,
    {
      partyId: string;
      partyName: string | null;
      totalOpenAp: DecimalNum;
      dueSoonAmount: DecimalNum;
      overdueAmount: DecimalNum;
      earliestDueDate: string | null;
      minDaysUntilDue: number | null;
      openInvoiceCount: number;
      dueDateEstimated: boolean;
    }
  >();

  const ensure = (partyId: string, partyName: string | null) => {
    const existing = byParty.get(partyId);
    if (existing) {
      if (existing.partyName === null && partyName !== null) {
        existing.partyName = sanitizePartyName(partyName);
      }
      return existing;
    }
    const created = {
      partyId,
      partyName: sanitizePartyName(partyName),
      totalOpenAp: ZERO,
      dueSoonAmount: ZERO,
      overdueAmount: ZERO,
      earliestDueDate: null as string | null,
      minDaysUntilDue: null as number | null,
      openInvoiceCount: 0,
      dueDateEstimated: false,
    };
    byParty.set(partyId, created);
    return created;
  };

  for (const inv of apInvoices) {
    const amount = money(inv.amountDue);
    if (amount.lte(ZERO)) continue;
    const entry = ensure(inv.partyId, inv.partyName);
    entry.totalOpenAp = entry.totalOpenAp.plus(amount);
    entry.openInvoiceCount += 1;
    if (inv.dueDate === null) continue;
    const daysUntilDue = 0 - Math.trunc(inv.daysOverdue);
    if (daysUntilDue < 0) {
      entry.overdueAmount = entry.overdueAmount.plus(amount);
    } else if (daysUntilDue <= windowDays) {
      entry.dueSoonAmount = entry.dueSoonAmount.plus(amount);
    }
    if (entry.minDaysUntilDue === null || daysUntilDue < entry.minDaysUntilDue) {
      entry.minDaysUntilDue = daysUntilDue;
    }
    if (inv.dueDate && (entry.earliestDueDate === null || inv.dueDate < entry.earliestDueDate)) {
      entry.earliestDueDate = inv.dueDate;
    }
    if (inv.dueDateEstimated) {
      entry.dueDateEstimated = true;
    }
  }

  for (const undated of apUndatedByParty) {
    const amount = money(undated.amount);
    if (amount.lte(ZERO)) continue;
    const entry = ensure(undated.partyId, undated.partyName);
    entry.totalOpenAp = entry.totalOpenAp.plus(amount);
  }

  return [...byParty.values()]
    .filter((entry) => entry.totalOpenAp.gt(ZERO))
    .sort((a, b) => {
      const aHasDue = a.minDaysUntilDue !== null ? 1 : 0;
      const bHasDue = b.minDaysUntilDue !== null ? 1 : 0;
      if (aHasDue !== bHasDue) return bHasDue - aHasDue;
      if (a.minDaysUntilDue !== null && b.minDaysUntilDue !== null && a.minDaysUntilDue !== b.minDaysUntilDue) {
        return a.minDaysUntilDue - b.minDaysUntilDue;
      }
      const byTotal = b.totalOpenAp.comparedTo(a.totalOpenAp);
      if (byTotal !== 0) return byTotal;
      return (
        (a.partyName ?? '').localeCompare(b.partyName ?? '') ||
        a.partyId.localeCompare(b.partyId)
      );
    })
    .slice(0, cappedLimit)
    .map((entry) => ({
      partyId: entry.partyId,
      partyName: entry.partyName,
      totalOpenAp: canonical(entry.totalOpenAp),
      dueSoonAmount: canonical(entry.dueSoonAmount),
      overdueAmount: canonical(entry.overdueAmount),
      earliestDueDate: entry.earliestDueDate,
      daysUntilDue: entry.minDaysUntilDue,
      openInvoiceCount: entry.openInvoiceCount,
      dueDateEstimated: entry.dueDateEstimated,
    }));
}

export function buildConcentrationMetric(
  parties: readonly PartyAmountInput[],
  exactTotalAmount?: string,
  exactPartyCount?: number,
): ConcentrationMetric {
  const merged = new Map<string, { partyId: string; partyName: string | null; amount: DecimalNum }>();
  for (const row of parties) {
    const amt = money(row.amount);
    if (amt.lte(ZERO)) continue;
    const existing = merged.get(row.partyId);
    if (existing) {
      existing.amount = existing.amount.plus(amt);
      if (existing.partyName === null && row.partyName !== null) {
        existing.partyName = sanitizePartyName(row.partyName);
      }
    } else {
      merged.set(row.partyId, {
        partyId: row.partyId,
        partyName: sanitizePartyName(row.partyName),
        amount: amt,
      });
    }
  }

  const sorted = [...merged.values()].sort(
    (a, b) =>
      b.amount.comparedTo(a.amount) ||
      (a.partyName ?? '').localeCompare(b.partyName ?? '') ||
      a.partyId.localeCompare(b.partyId),
  );

  let sumParties: DecimalNum = ZERO;
  for (const entry of sorted) sumParties = sumParties.plus(entry.amount);

  const exactTotal = exactTotalAmount !== undefined ? money(exactTotalAmount) : null;
  const totalAmount =
    exactTotal !== null && exactTotal.gt(sumParties) ? exactTotal : sumParties;
  const partyCount =
    exactPartyCount !== undefined
      ? Math.max(sorted.length, Math.trunc(exactPartyCount))
      : sorted.length;

  if (totalAmount.lte(ZERO) || sorted.length === 0) {
    return {
      totalAmount: canonical(totalAmount.gt(ZERO) ? totalAmount : ZERO),
      partyCount,
      topParties: [],
      top1SharePct: '0.00',
      top3SharePct: '0.00',
      highSingleParty: false,
      highTop3: false,
      highConcentration: false,
      flagReason: 'none',
    };
  }

  const topSlice = sorted.slice(0, WORKING_CAPITAL_CONCENTRATION_TOP);
  let top3Amount: DecimalNum = ZERO;
  const topParties: ConcentrationParty[] = topSlice.map((entry) => {
    top3Amount = top3Amount.plus(entry.amount);
    const rawShare = entry.amount.div(totalAmount).times(HUNDRED);
    return {
      partyId: entry.partyId,
      partyName: entry.partyName,
      amount: canonical(entry.amount),
      sharePct: toFixedDecimal(rawShare, 2),
      highSingleParty: rawShare.gte(SINGLE_PARTY_HIGH),
    };
  });

  const top1Raw = topSlice[0]!.amount.div(totalAmount).times(HUNDRED);
  const top3Raw = top3Amount.div(totalAmount).times(HUNDRED);
  const highSingleParty = top1Raw.gte(SINGLE_PARTY_HIGH);
  const highTop3 = top3Raw.gte(TOP3_HIGH);
  const highConcentration = highSingleParty || highTop3;
  const flagReason: ConcentrationFlagReason =
    highSingleParty && highTop3
      ? 'both'
      : highSingleParty
        ? 'single_party_50pct'
        : highTop3
          ? 'top3_75pct'
          : 'none';

  return {
    totalAmount: canonical(totalAmount),
    partyCount,
    topParties,
    top1SharePct: toFixedDecimal(top1Raw, 2),
    top3SharePct: toFixedDecimal(top3Raw, 2),
    highSingleParty,
    highTop3,
    highConcentration,
    flagReason,
  };
}

function classifyWatchlistMargin(
  overlay: CustomerCostingOverlayInput | undefined,
): {
  periodRevenue: string | null;
  periodCogs: string | null;
  grossProfit: string | null;
  grossMarginPct: string | null;
  marginStatus: WatchlistMarginStatus;
} {
  if (!overlay) {
    return {
      periodRevenue: null,
      periodCogs: null,
      grossProfit: null,
      grossMarginPct: null,
      marginStatus: 'unknown',
    };
  }
  const rev = money(overlay.revenue);
  if (rev.lte(ZERO)) {
    return {
      periodRevenue: null,
      periodCogs: null,
      grossProfit: null,
      grossMarginPct: null,
      marginStatus: 'unknown',
    };
  }
  const revStr = canonical(rev);
  if (overlay.cogs === null) {
    return {
      periodRevenue: revStr,
      periodCogs: null,
      grossProfit: null,
      grossMarginPct: null,
      marginStatus: 'unknown',
    };
  }
  const cogs = money(overlay.cogs).toDecimalPlaces(WORKING_CAPITAL_MONEY_SCALE, Decimal.ROUND_HALF_UP);
  const cogsStr = canonical(cogs);
  const gpStr = canonical(rev.minus(cogs).toDecimalPlaces(WORKING_CAPITAL_MONEY_SCALE, Decimal.ROUND_HALF_UP));
  const marginPct = computeGrossMarginPct(revStr, gpStr);
  if (marginPct === null) {
    return {
      periodRevenue: revStr,
      periodCogs: cogsStr,
      grossProfit: gpStr,
      grossMarginPct: null,
      marginStatus: 'unknown',
    };
  }
  const marginDec = money(marginPct);
  const marginStatus: WatchlistMarginStatus = marginDec.lt(ZERO)
    ? 'loss'
    : marginDec.lt(THIN_MARGIN_THRESHOLD)
      ? 'thin'
      : 'healthy';

  return {
    periodRevenue: revStr,
    periodCogs: cogsStr,
    grossProfit: gpStr,
    grossMarginPct: marginPct,
    marginStatus,
  };
}

export function buildCreditRiskWatchlist(
  arPartyDetails: ReadonlyMap<string, PartyOpenDetail>,
  customerCosting: readonly CustomerCostingOverlayInput[],
  limit = WORKING_CAPITAL_WATCHLIST_MAX,
): { rows: CreditRiskWatchlistRow[]; summary: CreditRiskWatchlistSummary } {
  const cappedLimit = Math.max(1, Math.min(WORKING_CAPITAL_WATCHLIST_MAX, Math.trunc(limit)));
  const costingByParty = new Map<string, CustomerCostingOverlayInput>();
  for (const row of customerCosting) {
    costingByParty.set(row.partyId, row);
  }

  const candidates: Array<{ row: CreditRiskWatchlistRow; overdueDec: DecimalNum; overdue30Dec: DecimalNum }> = [];
  let totalOverdueVnd: DecimalNum = ZERO;
  let marginPressureCount = 0;
  let criticalCount = 0;

  for (const detail of arPartyDetails.values()) {
    if (detail.totalOpen.lte(ZERO) || detail.overdueTotal.lte(ZERO)) continue;
    const overdueRatioRaw = detail.overdueTotal.div(detail.totalOpen).times(HUNDRED);
    const hasOverdueOver30 = detail.overdueOver30Total.gt(ZERO);
    const hasHighOverdueRatio = overdueRatioRaw.gte(WATCHLIST_RATIO_HIGH);
    if (!hasOverdueOver30 && !hasHighOverdueRatio) continue;

    const margin = classifyWatchlistMargin(costingByParty.get(detail.partyId));
    const hasMarginPressure = margin.marginStatus === 'loss' || margin.marginStatus === 'thin';

    const reasons: WatchlistReasonCode[] = [];
    if (hasOverdueOver30) reasons.push('overdue_over_30d');
    if (hasHighOverdueRatio) reasons.push('high_overdue_ratio');
    if (margin.marginStatus === 'loss') reasons.push('negative_margin');
    else if (margin.marginStatus === 'thin') reasons.push('thin_margin');

    const riskLevel: WatchlistRiskLevel =
      (hasOverdueOver30 && hasMarginPressure) ||
      detail.maxDaysOverdue > WATCHLIST_CRITICAL_OVERDUE_DAYS ||
      (margin.marginStatus === 'loss' && hasHighOverdueRatio)
        ? 'critical'
        : hasOverdueOver30 || margin.marginStatus === 'loss' || (margin.marginStatus === 'thin' && hasHighOverdueRatio)
          ? 'high'
          : 'elevated';

    totalOverdueVnd = totalOverdueVnd.plus(detail.overdueTotal);
    if (hasMarginPressure) marginPressureCount += 1;
    if (riskLevel === 'critical') criticalCount += 1;

    candidates.push({
      overdueDec: detail.overdueTotal,
      overdue30Dec: detail.overdueOver30Total,
      row: {
        partyId: detail.partyId,
        partyName: detail.partyName,
        totalOpenAr: canonical(detail.totalOpen),
        overdueTotal: canonical(detail.overdueTotal),
        overdueOver30Total: canonical(detail.overdueOver30Total),
        maxDaysOverdue: detail.maxDaysOverdue,
        overdueRatioPct: toFixedDecimal(overdueRatioRaw, 2),
        periodRevenue: margin.periodRevenue,
        periodCogs: margin.periodCogs,
        grossProfit: margin.grossProfit,
        grossMarginPct: margin.grossMarginPct,
        marginStatus: margin.marginStatus,
        hasMarginPressure,
        riskLevel,
        reasons,
      },
    });
  }

  candidates.sort((a, b) => {
    const byOverdue = b.overdueDec.comparedTo(a.overdueDec);
    if (byOverdue !== 0) return byOverdue;
    const byMargin = MARGIN_PRIORITY[b.row.marginStatus] - MARGIN_PRIORITY[a.row.marginStatus];
    if (byMargin !== 0) return byMargin;
    const byOverdue30 = b.overdue30Dec.comparedTo(a.overdue30Dec);
    if (byOverdue30 !== 0) return byOverdue30;
    const byDays = b.row.maxDaysOverdue - a.row.maxDaysOverdue;
    if (byDays !== 0) return byDays;
    return (
      (a.row.partyName ?? '').localeCompare(b.row.partyName ?? '') ||
      a.row.partyId.localeCompare(b.row.partyId)
    );
  });

  const sliced = candidates.slice(0, cappedLimit).map((c) => c.row);
  return {
    rows: sliced,
    summary: {
      totalCount: candidates.length,
      returnedCount: sliced.length,
      truncated: candidates.length > cappedLimit,
      totalOverdueVnd: canonical(totalOverdueVnd),
      marginPressureCount,
      criticalCount,
    },
  };
}

export function buildWorkingCapitalWorkbench(
  input: BuildWorkingCapitalWorkbenchInput,
): WorkingCapitalWorkbench {
  const notStarted = isPeriodNotStarted(input.from, input.asOf);
  const flowTo = input.flowTo ?? effectiveFlowTo(input.from, input.to, input.asOf);
  const periodDays = input.periodDays ?? (notStarted ? daysInclusive(input.from, input.to) : daysInclusive(input.from, flowTo));

  const arBuilt = buildAgingSide({
    invoices: input.arInvoices,
    undatedByParty: input.arUndatedByParty ?? [],
    partylessUndated: input.arPartylessUndated ?? '0',
    advances: input.arAdvances,
    exactTotalOpen: input.arExactTotalOpen,
    exactOpenPartyCount: input.arExactOpenPartyCount,
    estimatedDueDates: false,
    truncated: input.arTruncated === true,
  });

  const apBuilt = buildAgingSide({
    invoices: input.apInvoices,
    undatedByParty: input.apUndatedByParty ?? [],
    partylessUndated: input.apPartylessUndated ?? '0',
    advances: input.apAdvances,
    exactTotalOpen: input.apExactTotalOpen,
    exactOpenPartyCount: input.apExactOpenPartyCount,
    estimatedDueDates: input.apEstimatedDueDates === true,
    truncated: input.apTruncated === true,
  });

  const ratios = computeWorkingCapitalRatios({
    closingAr: arBuilt.side.totalOpen,
    closingAp: apBuilt.side.totalOpen,
    closingInventory: input.closingInventory ?? '0',
    periodRevenue: notStarted ? '0' : input.periodRevenue,
    periodCogs: notStarted ? '0' : input.periodCogs,
    periodPurchases: notStarted ? '0' : input.periodPurchases,
    periodDays,
  });

  const arParties: PartyAmountInput[] = [...arBuilt.partyDetails.values()].map((p) => ({
    partyId: p.partyId,
    partyName: p.partyName,
    amount: canonical(p.totalOpen),
  }));
  const apParties: PartyAmountInput[] = [...apBuilt.partyDetails.values()].map((p) => ({
    partyId: p.partyId,
    partyName: p.partyName,
    amount: canonical(p.totalOpen),
  }));

  const customerAr = buildConcentrationMetric(
    arParties,
    arBuilt.side.totalOpen,
    arBuilt.side.openPartyCount,
  );
  const customerRevenue = buildConcentrationMetric(
    input.customerRevenueParties,
    input.customerRevenueTotal,
    input.customerRevenuePartyCount,
  );
  const supplierAp = buildConcentrationMetric(
    apParties,
    apBuilt.side.totalOpen,
    apBuilt.side.openPartyCount,
  );

  const watchlistBuilt = buildCreditRiskWatchlist(
    arBuilt.partyDetails,
    input.customerCosting ?? [],
    input.watchlistLimit ?? WORKING_CAPITAL_WATCHLIST_MAX,
  );
  const topSlowPayingCustomers = buildTopSlowPayingCustomers(
    input.arInvoices,
    input.arUndatedByParty ?? [],
    WORKING_CAPITAL_TOP_ACTION_MAX,
  );
  const topUpcomingSupplierPayables = buildTopUpcomingSupplierPayables(
    input.apInvoices,
    input.apUndatedByParty ?? [],
    WORKING_CAPITAL_TOP_ACTION_MAX,
  );

  return {
    period: input.period,
    from: input.from,
    to: input.to,
    flowTo,
    asOf: input.asOf,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    arAging: arBuilt.side,
    apAging: apBuilt.side,
    ratios,
    concentration: {
      customerAr,
      customerRevenue,
      supplierAp,
      anyHighConcentration:
        customerAr.highConcentration ||
        customerRevenue.highConcentration ||
        supplierAp.highConcentration,
    },
    watchlist: watchlistBuilt.rows,
    watchlistSummary: watchlistBuilt.summary,
    topSlowPayingCustomers,
    topUpcomingSupplierPayables,
    truncated: arBuilt.side.truncated || apBuilt.side.truncated || watchlistBuilt.summary.truncated,
  };
}

const EXECUTIVE_CSV_BOM = '\uFEFF';
const EXECUTIVE_CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;
const EXECUTIVE_CSV_SAFE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const EXECUTIVE_CSV_NEG_ZERO_RE = /^-0+(?:\.0+)?$/;
const EXECUTIVE_CSV_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkingCapitalExecutiveCsvLabels {
  headers: {
    section: string;
    item: string;
    amount: string;
    daysOrShare: string;
    statusOrDue: string;
    currency: string;
  };
  sections: {
    kpi: string;
    slowPayers: string;
    upcomingPayables: string;
    metadata: string;
  };
  kpis: {
    period: string;
    asOf: string;
    openAr: string;
    openAp: string;
    netArMinusAp: string;
    closingInventory: string;
    dsoDays: string;
    dpoDays: string;
    dioDays: string;
    cccDays: string;
    arOverdue: string;
    apOverdue: string;
  };
  unnamedCustomer: string;
  unnamedSupplier: string;
  notAvailable: string;
  cccWithInventoryNote: string;
  cccServiceNote: string;
  truncatedNote: string;
  estimatedDueDatesNote: string;
}

const DEFAULT_EXECUTIVE_CSV_LABELS: WorkingCapitalExecutiveCsvLabels = {
  headers: {
    section: 'Section',
    item: 'Metric / Party',
    amount: 'Amount',
    daysOrShare: 'Days / Share (%)',
    statusOrDue: 'Due date / Notes',
    currency: 'Currency',
  },
  sections: {
    kpi: 'Executive KPIs',
    slowPayers: 'Top-5 Slow-Paying Customers',
    upcomingPayables: 'Top-5 Upcoming Supplier Payables',
    metadata: 'Data Integrity',
  },
  kpis: {
    period: 'Analysis period',
    asOf: 'As-of date',
    openAr: 'Open AR',
    openAp: 'Open AP',
    netArMinusAp: 'Net AR - AP',
    closingInventory: 'Closing inventory',
    dsoDays: 'DSO (days)',
    dpoDays: 'DPO (days)',
    dioDays: 'DIO (days)',
    cccDays: 'Cash Conversion Cycle (CCC, days)',
    arOverdue: 'AR overdue total',
    apOverdue: 'AP overdue total',
  },
  unnamedCustomer: 'Unnamed customer',
  unnamedSupplier: 'Unnamed supplier',
  notAvailable: 'N/A',
  cccWithInventoryNote: 'DIO + DSO - DPO',
  cccServiceNote: 'DSO - DPO (service cycle)',
  truncatedNote: 'Scan cap reached; totals may be partial.',
  estimatedDueDatesNote: 'Some open payables use estimated due dates.',
};

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r` raw or after leading spaces)
 * and quotes RFC 4180 cells containing commas, quotes, or newlines.
 */
export function sanitizeExecutiveCsvCell(raw: string): string {
  const needsEscape =
    EXECUTIVE_CSV_FORMULA_PREFIX.test(raw) || EXECUTIVE_CSV_FORMULA_PREFIX.test(raw.trimStart());
  const safe = needsEscape ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function formatExecutiveCsvDecimal(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (EXECUTIVE_CSV_SAFE_DECIMAL_RE.test(trimmed)) {
    return EXECUTIVE_CSV_NEG_ZERO_RE.test(trimmed) ? trimmed.slice(1) : trimmed;
  }
  return sanitizeExecutiveCsvCell(raw);
}

function resolveExecutivePartyName(name: string | null | undefined, fallback: string): string {
  const raw = name ?? '';
  const trimmed = raw.trim();
  if (!trimmed || EXECUTIVE_CSV_UUID_RE.test(trimmed)) return fallback;
  if (EXECUTIVE_CSV_FORMULA_PREFIX.test(raw) || EXECUTIVE_CSV_FORMULA_PREFIX.test(trimmed)) {
    return raw;
  }
  return trimmed;
}

/**
 * Pure formula-safe UTF-8 BOM RFC 4180 executive/banker Working Capital CSV builder:
 * includes KPI summary (Open AR/AP, Inventory, DSO, DPO, DIO, CCC), Top-5 Slow-Paying Customers,
 * Top-5 Upcoming Supplier Payables, and explicit truncation / estimated-due-date disclosures.
 */
export function buildWorkingCapitalExecutiveCsv(
  data: Pick<
    WorkingCapitalWorkbench,
    | 'period'
    | 'from'
    | 'flowTo'
    | 'asOf'
    | 'arAging'
    | 'apAging'
    | 'ratios'
    | 'topSlowPayingCustomers'
    | 'topUpcomingSupplierPayables'
    | 'truncated'
  >,
  bookCurrency: string = 'VND',
  labels: WorkingCapitalExecutiveCsvLabels = DEFAULT_EXECUTIVE_CSV_LABELS,
): string {
  const currency = bookCurrency.trim() || 'VND';
  const lines: string[] = [
    [
      labels.headers.section,
      labels.headers.item,
      labels.headers.amount,
      labels.headers.daysOrShare,
      labels.headers.statusOrDue,
      labels.headers.currency,
    ]
      .map(sanitizeExecutiveCsvCell)
      .join(','),
  ];

  const pushRow = (
    section: string,
    item: string,
    amount: string,
    daysOrShare: string,
    statusOrDue: string,
    rowCurrency: string = currency,
  ): void => {
    lines.push(
      [
        sanitizeExecutiveCsvCell(section),
        sanitizeExecutiveCsvCell(item),
        formatExecutiveCsvDecimal(amount),
        formatExecutiveCsvDecimal(daysOrShare),
        sanitizeExecutiveCsvCell(statusOrDue),
        sanitizeExecutiveCsvCell(rowCurrency),
      ].join(','),
    );
  };

  pushRow(labels.sections.kpi, labels.kpis.period, '', String(data.ratios.periodDays), `${data.period} (${data.from}..${data.flowTo})`, '');
  pushRow(labels.sections.kpi, labels.kpis.asOf, '', '', data.asOf, '');
  pushRow(labels.sections.kpi, labels.kpis.openAr, data.ratios.closingAr, '', `${data.arAging.openPartyCount}`, currency);
  pushRow(labels.sections.kpi, labels.kpis.openAp, data.ratios.closingAp, '', `${data.apAging.openPartyCount}`, currency);
  pushRow(labels.sections.kpi, labels.kpis.netArMinusAp, data.ratios.netArMinusAp, '', '', currency);
  pushRow(labels.sections.kpi, labels.kpis.closingInventory, data.ratios.closingInventory, '', '', currency);
  pushRow(
    labels.sections.kpi,
    labels.kpis.dsoDays,
    data.ratios.periodRevenue,
    data.ratios.dsoDays ?? '',
    data.ratios.dsoDays === null ? labels.notAvailable : '',
    currency,
  );
  pushRow(
    labels.sections.kpi,
    labels.kpis.dpoDays,
    data.ratios.dpoDenominator,
    data.ratios.dpoDays ?? '',
    data.ratios.dpoDays === null ? labels.notAvailable : data.ratios.dpoDenominatorSource,
    currency,
  );
  pushRow(
    labels.sections.kpi,
    labels.kpis.dioDays,
    data.ratios.periodCogs,
    data.ratios.dioDays ?? '',
    data.ratios.dioDays === null ? labels.notAvailable : '',
    currency,
  );
  pushRow(
    labels.sections.kpi,
    labels.kpis.cccDays,
    '',
    data.ratios.cashConversionCycleDays ?? '',
    data.ratios.cashConversionCycleDays === null
      ? labels.notAvailable
      : data.ratios.cccIncludesInventory
        ? labels.cccWithInventoryNote
        : labels.cccServiceNote,
    '',
  );
  pushRow(labels.sections.kpi, labels.kpis.arOverdue, data.arAging.overdueTotal, data.arAging.overdueSharePct, '', currency);
  pushRow(labels.sections.kpi, labels.kpis.apOverdue, data.apAging.overdueTotal, data.apAging.overdueSharePct, '', currency);

  for (const row of data.topSlowPayingCustomers) {
    pushRow(
      labels.sections.slowPayers,
      resolveExecutivePartyName(row.partyName, labels.unnamedCustomer),
      row.overdueTotal,
      row.overdueSharePct,
      `${row.maxDaysOverdue}d (${row.overdueInvoiceCount})`,
      currency,
    );
  }

  for (const row of data.topUpcomingSupplierPayables) {
    const dueNote =
      row.earliestDueDate !== null
        ? `${row.earliestDueDate} (${row.daysUntilDue ?? 0}d)`
        : labels.notAvailable;
    pushRow(
      labels.sections.upcomingPayables,
      resolveExecutivePartyName(row.partyName, labels.unnamedSupplier),
      row.totalOpenAp,
      row.daysUntilDue !== null ? String(row.daysUntilDue) : '',
      dueNote,
      currency,
    );
  }

  if (data.truncated || data.arAging.truncated || data.apAging.truncated) {
    pushRow(labels.sections.metadata, labels.sections.metadata, '', '', labels.truncatedNote, '');
  }
  if (data.arAging.estimatedDueDates || data.apAging.estimatedDueDates) {
    pushRow(labels.sections.metadata, labels.sections.metadata, '', '', labels.estimatedDueDatesNote, '');
  }

  return `${EXECUTIVE_CSV_BOM}${lines.join('\r\n')}`;
}
