// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for SME Costing & Profitability Hub (Wave 70b, Refs #8126):
// Computes per-SKU, per-Customer, and per-Channel revenue, COGS, gross profit, gross margin %,
// month-over-month margin delta, status classification, totals, and formula-safe CSV export.
// All monetary math uses decimal.js (@ludy/l10n-vn), never JS floating-point numbers.
import type { AccountingRegime } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { canonical } from './money.ts';

export const COSTING_PROFITABILITY_LIMIT_DEFAULT = 100;
export const COSTING_PROFITABILITY_LIMIT_MAX = 200;
export const COSTING_THIN_MARGIN_THRESHOLD_PCT = '15';

export type CostingMarginStatus = 'loss' | 'thin' | 'healthy' | 'no_revenue';
export type CostingDimension = 'sku' | 'customer' | 'channel';
export type CostingChannelCode = 'direct' | 'shopee' | 'tiktok' | 'lazada';

export interface CostingRawRow {
  readonly key: string;
  readonly code: string | null;
  readonly label: string;
  readonly revenue: string;
  readonly cogs: string;
}

export interface CostingProfitabilityRow {
  readonly key: string;
  readonly code: string | null;
  readonly label: string;
  readonly revenue: string;
  readonly cogs: string;
  readonly grossProfit: string;
  readonly grossMarginPct: string | null;
  readonly priorGrossMarginPct: string | null;
  readonly marginDeltaPct: string | null;
  readonly status: CostingMarginStatus;
}

export interface CostingProfitabilityTotals {
  readonly totalRevenue: string;
  readonly totalCogs: string;
  readonly totalGrossProfit: string;
  readonly overallMarginPct: string | null;
  readonly priorOverallMarginPct: string | null;
  readonly overallMarginDeltaPct: string | null;
  readonly lossItemCount: number;
  readonly thinItemCount: number;
}

export interface CostingAccountPrefixes {
  readonly revenue: string;
  readonly salesDeductions: string | null;
  readonly cogs: string;
  readonly closing: string;
}

/**
 * Resolves canonical revenue, sales-deductions, COGS, and P&L closing account prefixes for the
 * given accounting regime (4000/4100/5000/8900 for Global US GAAP, UK GAAP, and IFRS for SMEs;
 * 511/null/632/911 for VN TT133; 511/521/632/911 for VN TT99).
 */
export function costingAccountPrefixesFor(regime: AccountingRegime): CostingAccountPrefixes {
  const revenue = accountFor(regime, 'operating_revenue');
  const rawDeductions = accountFor(regime, 'sales_deductions');
  return {
    revenue,
    salesDeductions: rawDeductions === revenue ? null : rawDeductions,
    cogs: accountFor(regime, 'cost_of_goods_sold'),
    closing: accountFor(regime, 'pnl_summary'),
  };
}

export interface CostingProfitabilityReport {
  readonly month: string;
  readonly priorMonth: string;
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly stockClosePending: boolean;
  readonly totals: CostingProfitabilityTotals;
  readonly bySku: readonly CostingProfitabilityRow[];
  readonly byCustomer: readonly CostingProfitabilityRow[];
  readonly byChannel: readonly CostingProfitabilityRow[];
}

export interface BuildCostingProfitabilityInput {
  readonly month: string;
  readonly priorMonth: string;
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly stockClosePending: boolean;
  readonly limit?: number | undefined;
  readonly ledgerRevenue?: string | undefined;
  readonly ledgerCogs?: string | undefined;
  readonly priorLedgerRevenue?: string | undefined;
  readonly priorLedgerCogs?: string | undefined;
  readonly skus: readonly CostingRawRow[];
  readonly priorSkus?: readonly CostingRawRow[] | undefined;
  readonly customers: readonly CostingRawRow[];
  readonly priorCustomers?: readonly CostingRawRow[] | undefined;
  readonly channels: readonly CostingRawRow[];
  readonly priorChannels?: readonly CostingRawRow[] | undefined;
}

export interface CostingCsvHeaders {
  readonly dimension: string;
  readonly code: string;
  readonly name: string;
  readonly revenue: string;
  readonly cogs: string;
  readonly grossProfit: string;
  readonly grossMarginPct: string;
  readonly priorGrossMarginPct: string;
  readonly marginDeltaPct: string;
  readonly status: string;
}

type DecimalNum = InstanceType<typeof Decimal>;

const ZERO: DecimalNum = money('0');
const HUNDRED: DecimalNum = money('100');
const THIN_THRESHOLD: DecimalNum = money(COSTING_THIN_MARGIN_THRESHOLD_PCT);
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

function toFixedPct(value: DecimalNum): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

export function computeGrossMarginPct(revenue: string, grossProfit: string): string | null {
  const rev = money(revenue);
  if (rev.lte(ZERO)) return null;
  const gp = money(grossProfit);
  return toFixedPct(gp.div(rev).times(HUNDRED));
}

export function classifyCostingMarginStatus(
  revenue: string,
  grossProfit: string,
  grossMarginPct: string | null,
): CostingMarginStatus {
  const rev = money(revenue);
  if (rev.isZero()) return 'no_revenue';
  if (grossMarginPct === null) {
    return money(grossProfit).isNegative() ? 'loss' : 'no_revenue';
  }
  const pct = money(grossMarginPct);
  if (pct.lt(ZERO)) return 'loss';
  if (pct.lt(THIN_THRESHOLD)) return 'thin';
  return 'healthy';
}

export function computeMarginDeltaPct(
  currentPct: string | null,
  priorPct: string | null,
): string | null {
  if (currentPct === null || priorPct === null) return null;
  return toFixedPct(money(currentPct).minus(money(priorPct)));
}

function mergeRawRows(rows: readonly CostingRawRow[]): Map<string, { code: string | null; label: string; revenue: DecimalNum; cogs: DecimalNum }> {
  const map = new Map<string, { code: string | null; label: string; revenue: DecimalNum; cogs: DecimalNum }>();
  for (const row of rows) {
    const rev = money(row.revenue);
    const cogs = money(row.cogs);
    const existing = map.get(row.key);
    if (existing) {
      existing.revenue = existing.revenue.plus(rev);
      existing.cogs = existing.cogs.plus(cogs);
      if (existing.code === null && row.code !== null) existing.code = row.code;
      if (!existing.label && row.label) existing.label = row.label;
    } else {
      map.set(row.key, {
        code: row.code,
        label: row.label,
        revenue: rev,
        cogs,
      });
    }
  }
  return map;
}

function buildDimensionRows(
  currentRows: readonly CostingRawRow[],
  priorRows: readonly CostingRawRow[],
  limit: number,
): CostingProfitabilityRow[] {
  const currentMap = mergeRawRows(currentRows);
  const priorMap = mergeRawRows(priorRows);

  const priorPctByKey = new Map<string, string | null>();
  for (const [key, entry] of priorMap.entries()) {
    const revStr = canonical(entry.revenue);
    const gpStr = canonical(entry.revenue.minus(entry.cogs));
    priorPctByKey.set(key, computeGrossMarginPct(revStr, gpStr));
  }

  const out: CostingProfitabilityRow[] = [];
  for (const [key, entry] of currentMap.entries()) {
    const revStr = canonical(entry.revenue);
    const cogsStr = canonical(entry.cogs);
    const gpStr = canonical(entry.revenue.minus(entry.cogs));
    const grossMarginPct = computeGrossMarginPct(revStr, gpStr);
    const priorGrossMarginPct = priorPctByKey.get(key) ?? null;
    const marginDeltaPct = computeMarginDeltaPct(grossMarginPct, priorGrossMarginPct);
    const status = classifyCostingMarginStatus(revStr, gpStr, grossMarginPct);

    out.push({
      key,
      code: entry.code,
      label: entry.label,
      revenue: revStr,
      cogs: cogsStr,
      grossProfit: gpStr,
      grossMarginPct,
      priorGrossMarginPct,
      marginDeltaPct,
      status,
    });
  }

  out.sort((a, b) => {
    const cmp = money(b.revenue).comparedTo(money(a.revenue));
    if (cmp !== 0) return cmp;
    return a.key.localeCompare(b.key);
  });

  return out.slice(0, limit);
}

function sumRawRows(rows: readonly CostingRawRow[]): { revenue: string; cogs: string } {
  let rev: DecimalNum = ZERO;
  let cogs: DecimalNum = ZERO;
  for (const row of rows) {
    rev = rev.plus(money(row.revenue));
    cogs = cogs.plus(money(row.cogs));
  }
  return {
    revenue: canonical(rev),
    cogs: canonical(cogs),
  };
}

export function buildCostingProfitability(input: BuildCostingProfitabilityInput): CostingProfitabilityReport {
  const rawLimit = input.limit ?? COSTING_PROFITABILITY_LIMIT_DEFAULT;
  const limit = Math.max(1, Math.min(COSTING_PROFITABILITY_LIMIT_MAX, Math.trunc(rawLimit)));

  const bySku = buildDimensionRows(input.skus, input.priorSkus ?? [], limit);
  const byCustomer = buildDimensionRows(input.customers, input.priorCustomers ?? [], limit);
  const byChannel = buildDimensionRows(input.channels, input.priorChannels ?? [], limit);

  const fallbackCurrent = input.skus.length > 0
    ? sumRawRows(input.skus)
    : input.channels.length > 0
      ? sumRawRows(input.channels)
      : sumRawRows(input.customers);
  const totalRevenueDec = money(input.ledgerRevenue ?? fallbackCurrent.revenue);
  const totalCogsDec = money(input.ledgerCogs ?? fallbackCurrent.cogs);
  const totalGrossProfitDec = totalRevenueDec.minus(totalCogsDec);

  const totalRevenue = canonical(totalRevenueDec);
  const totalCogs = canonical(totalCogsDec);
  const totalGrossProfit = canonical(totalGrossProfitDec);
  const overallMarginPct = computeGrossMarginPct(totalRevenue, totalGrossProfit);

  const priorSkus = input.priorSkus ?? [];
  const priorChannels = input.priorChannels ?? [];
  const priorCustomers = input.priorCustomers ?? [];
  const hasPriorExplicit = input.priorLedgerRevenue !== undefined || input.priorLedgerCogs !== undefined;
  const hasPriorFallback = priorSkus.length > 0 || priorChannels.length > 0 || priorCustomers.length > 0;

  let priorOverallMarginPct: string | null = null;
  if (hasPriorExplicit || hasPriorFallback) {
    const fallbackPrior = priorSkus.length > 0
      ? sumRawRows(priorSkus)
      : priorChannels.length > 0
        ? sumRawRows(priorChannels)
        : sumRawRows(priorCustomers);
    const priorRev = money(input.priorLedgerRevenue ?? fallbackPrior.revenue);
    const priorCogs = money(input.priorLedgerCogs ?? fallbackPrior.cogs);
    const priorGp = priorRev.minus(priorCogs);
    priorOverallMarginPct = computeGrossMarginPct(canonical(priorRev), canonical(priorGp));
  }

  const overallMarginDeltaPct = computeMarginDeltaPct(overallMarginPct, priorOverallMarginPct);

  let lossItemCount = 0;
  let thinItemCount = 0;
  for (const row of bySku) {
    if (row.status === 'loss') lossItemCount += 1;
    else if (row.status === 'thin') thinItemCount += 1;
  }

  return {
    month: input.month,
    priorMonth: input.priorMonth,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    stockClosePending: input.stockClosePending,
    totals: {
      totalRevenue,
      totalCogs,
      totalGrossProfit,
      overallMarginPct,
      priorOverallMarginPct,
      overallMarginDeltaPct,
      lossItemCount,
      thinItemCount,
    },
    bySku,
    byCustomer,
    byChannel,
  };
}

// Formula-injection-safe CSV cell serializer: prefixes leading =, +, -, @, \t, \r with '
// and applies RFC 4180 quoting when needed.
export function escapeCostingCsvCell(value: string | null | undefined): string {
  const raw = value ?? '';
  const safe = FORMULA_PREFIX.test(raw) ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function buildCostingProfitabilityCsv(
  dimensionLabel: string,
  rows: readonly CostingProfitabilityRow[],
  headers: CostingCsvHeaders,
  statusLabel: (status: CostingMarginStatus) => string,
  rowLabel?: (row: CostingProfitabilityRow) => string,
): string {
  const headerLine = [
    headers.dimension,
    headers.code,
    headers.name,
    headers.revenue,
    headers.cogs,
    headers.grossProfit,
    headers.grossMarginPct,
    headers.priorGrossMarginPct,
    headers.marginDeltaPct,
    headers.status,
  ]
    .map(escapeCostingCsvCell)
    .join(',');

  const lines: string[] = [headerLine];
  for (const row of rows) {
    const label = rowLabel ? rowLabel(row) : row.label;
    lines.push(
      [
        dimensionLabel,
        row.code ?? '',
        label,
        row.revenue,
        row.cogs,
        row.grossProfit,
        row.grossMarginPct ?? '',
        row.priorGrossMarginPct ?? '',
        row.marginDeltaPct ?? '',
        statusLabel(row.status),
      ]
        .map(escapeCostingCsvCell)
        .join(','),
    );
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
