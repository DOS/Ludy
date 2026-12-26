// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Wave 29-2 (Refs #13187): ledger project/contract/department costing
// dimension and GL-reconciled Project P&L engine (finance.costing.project_pnl).
// Supports Vietnam TT133/TT99 (511/521, 632/154, 641/642, closing 911) and Global regimes
// US GAAP, UK GAAP, IFRS for SMEs (4000/4100, 5000/1220, 6100/6200/6300, closing 8900).
// All monetary math uses decimal.js via @ludy/l10n-vn, never JS floats.
import {
  fiscalYearBounds,
  isInternationalRegime,
  type AccountingRegime,
  type CostObjectKind,
  type CostingProjectPnlBucketOut,
  type CostingProjectPnlPeriodKind,
  type CostingProjectPnlReportOut,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { classifyCostingMarginStatus, computeGrossMarginPct } from './costing.ts';
import { ledgerPeriod } from './ledger-reports.ts';
import { canonical } from './money.ts';

export const COSTING_PROJECT_PNL_LIMIT_DEFAULT = 100;
export const COSTING_PROJECT_PNL_LIMIT_MAX = 200;
export const UNASSIGNED_COST_OBJECT_CODE = 'UNASSIGNED';
export const OTHER_ASSIGNED_COST_OBJECT_CODE = 'OTHER_ASSIGNED';

type DecimalNum = InstanceType<typeof Decimal>;

const ZERO: DecimalNum = money('0');
const TT99_OPEX_PREFIXES = ['641', '642'] as const;
const TT133_OPEX_PREFIXES = ['642'] as const;

export interface ProjectPnlAccountPrefixes {
  readonly revenue: readonly string[];
  readonly salesDeductions: readonly string[];
  readonly cogs: readonly string[];
  readonly wip: readonly string[];
  readonly opex: readonly string[];
  readonly closing: string;
}

export function projectPnlPrefixesFor(regime: AccountingRegime): ProjectPnlAccountPrefixes {
  if (isInternationalRegime(regime)) {
    return {
      revenue: [accountFor(regime, 'operating_revenue')],
      salesDeductions: [accountFor(regime, 'sales_deductions')],
      cogs: [accountFor(regime, 'cost_of_goods_sold')],
      wip: [accountFor(regime, 'inventory_wip')],
      opex: [
        accountFor(regime, 'selling_expense'),
        accountFor(regime, 'admin_expense'),
        accountFor(regime, 'operating_expense'),
      ],
      closing: accountFor(regime, 'pnl_summary'),
    };
  }
  return {
    revenue: [accountFor(regime, 'operating_revenue')],
    salesDeductions: regime === 'tt99' ? [accountFor(regime, 'sales_deductions')] : [],
    cogs: [accountFor(regime, 'cost_of_goods_sold')],
    wip: [accountFor(regime, 'inventory_wip')],
    opex: regime === 'tt99' ? TT99_OPEX_PREFIXES : TT133_OPEX_PREFIXES,
    closing: accountFor(regime, 'pnl_summary'),
  };
}

export function resolveProjectPnlRange(
  requestedKind: CostingProjectPnlPeriodKind | undefined,
  period: string,
  fiscalYearEndMonth = 12,
): { periodKind: CostingProjectPnlPeriodKind; from: string; to: string } {
  const lp = ledgerPeriod(period, fiscalYearEndMonth);
  const periodKind: CostingProjectPnlPeriodKind =
    requestedKind ?? (lp.kind === 'year' ? 'ytd' : lp.kind);

  if (periodKind === 'month') {
    if (lp.kind !== 'month') {
      throw new Error(`month periodKind requires YYYY-MM period, got ${period}`);
    }
    return { periodKind: 'month', from: lp.from, to: lp.to };
  }

  if (periodKind === 'quarter') {
    if (lp.kind !== 'quarter') {
      throw new Error(`quarter periodKind requires YYYY-Qn period, got ${period}`);
    }
    return { periodKind: 'quarter', from: lp.from, to: lp.to };
  }

  // YTD: fiscal year start containing `lp.to` through `lp.to` (inclusive).
  if (lp.kind === 'year') {
    return { periodKind: 'ytd', from: lp.from, to: lp.to };
  }
  const endYear = Number(lp.to.slice(0, 4));
  const endMonth = Number(lp.to.slice(5, 7));
  const fiscalYear = endMonth <= fiscalYearEndMonth ? endYear : endYear + 1;
  const fy = fiscalYearBounds(fiscalYear, fiscalYearEndMonth);
  return { periodKind: 'ytd', from: fy.from, to: lp.to };
}

export interface RawProjectPnlRow {
  readonly costObjectKind: CostObjectKind | null;
  readonly costObjectCode: string | null;
  readonly costObjectId: string | null;
  readonly revenue: string;
  readonly cogs: string;
  readonly wip: string;
  readonly opex: string;
  readonly entryCount: number;
}

export interface ProjectPnlPeriodTotals {
  readonly b02NetRevenue: string;
  readonly b02Cogs: string;
  readonly b02Opex: string;
  readonly wipMovement: string;
}

export interface BuildProjectPnlInput {
  readonly periodKind: CostingProjectPnlPeriodKind;
  readonly period: string;
  readonly from: string;
  readonly to: string;
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly projectsLookupAvailable: boolean;
  readonly projectNamesById?: ReadonlyMap<string, string>;
  readonly limit?: number | undefined;
  readonly filterKind?: CostObjectKind | undefined;
  readonly filterCode?: string | undefined;
  readonly rows: readonly RawProjectPnlRow[];
  readonly periodTotals: ProjectPnlPeriodTotals;
}

interface MutableBucket {
  kind: CostObjectKind | null;
  code: string;
  id: string | null;
  revenue: DecimalNum;
  cogs: DecimalNum;
  wip: DecimalNum;
  opex: DecimalNum;
  entryCount: number;
}

function normalizeCode(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

function finalizeBucket(
  kind: CostObjectKind | null,
  code: string,
  id: string | null,
  label: string,
  revenue: DecimalNum,
  directCost: DecimalNum,
  opex: DecimalNum,
  entryCount: number,
): CostingProjectPnlBucketOut {
  const grossProfit = revenue.minus(directCost);
  const netProfit = grossProfit.minus(opex);
  const revStr = canonical(revenue);
  const directStr = canonical(directCost);
  const gpStr = canonical(grossProfit);
  const opexStr = canonical(opex);
  const netStr = canonical(netProfit);
  const netMarginPct = computeGrossMarginPct(revStr, netStr);
  const status = classifyCostingMarginStatus(revStr, netStr, netMarginPct);
  return {
    costObjectKind: kind,
    costObjectCode: code,
    costObjectId: id,
    label,
    revenue: revStr,
    directCost: directStr,
    grossProfit: gpStr,
    opex: opexStr,
    netProfit: netStr,
    netMarginPct,
    status,
    entryCount,
  };
}

export function buildProjectPnlReport(input: BuildProjectPnlInput): CostingProjectPnlReportOut {
  const rawLimit = input.limit ?? COSTING_PROJECT_PNL_LIMIT_DEFAULT;
  const limit = Math.max(1, Math.min(COSTING_PROJECT_PNL_LIMIT_MAX, Math.trunc(rawLimit)));
  const projectNames = input.projectNamesById;

  const assignedMap = new Map<string, MutableBucket>();
  const unassigned: MutableBucket = {
    kind: null,
    code: UNASSIGNED_COST_OBJECT_CODE,
    id: null,
    revenue: ZERO,
    cogs: ZERO,
    wip: ZERO,
    opex: ZERO,
    entryCount: 0,
  };

  for (const row of input.rows) {
    const code = normalizeCode(row.costObjectCode);
    const rev = money(row.revenue);
    const cogs = money(row.cogs);
    const wip = money(row.wip);
    const opex = money(row.opex);
    if (code === null) {
      unassigned.revenue = unassigned.revenue.plus(rev);
      unassigned.cogs = unassigned.cogs.plus(cogs);
      unassigned.wip = unassigned.wip.plus(wip);
      unassigned.opex = unassigned.opex.plus(opex);
      unassigned.entryCount += row.entryCount;
      continue;
    }

    const bucketKey = JSON.stringify([row.costObjectKind, code]);
    const existing = assignedMap.get(bucketKey);
    if (existing) {
      if (existing.id === null && row.costObjectId !== null) existing.id = row.costObjectId;
      existing.revenue = existing.revenue.plus(rev);
      existing.cogs = existing.cogs.plus(cogs);
      existing.wip = existing.wip.plus(wip);
      existing.opex = existing.opex.plus(opex);
      existing.entryCount += row.entryCount;
    } else {
      assignedMap.set(bucketKey, {
        kind: row.costObjectKind,
        code,
        id: row.costObjectId,
        revenue: rev,
        cogs,
        wip,
        opex,
        entryCount: row.entryCount,
      });
    }
  }

  const allAssigned = [...assignedMap.values()].map((b) => {
    const label =
      b.kind === 'project' && b.id !== null && projectNames?.has(b.id)
        ? (projectNames.get(b.id) as string)
        : b.code;
    return finalizeBucket(b.kind, b.code, b.id, label, b.revenue, b.cogs.plus(b.wip), b.opex, b.entryCount);
  });

  allAssigned.sort((a, b) => {
    const revCmp = money(b.revenue).comparedTo(money(a.revenue));
    if (revCmp !== 0) return revCmp;
    const netCmp = money(b.netProfit).comparedTo(money(a.netProfit));
    if (netCmp !== 0) return netCmp;
    return a.costObjectCode.localeCompare(b.costObjectCode);
  });

  const normalizedFilterCode = normalizeCode(input.filterCode);
  const filteredAssigned = allAssigned.filter((b) => {
    if (input.filterKind !== undefined && b.costObjectKind !== input.filterKind) return false;
    if (normalizedFilterCode !== null && b.costObjectCode !== normalizedFilterCode) return false;
    return true;
  });

  const totalAssignedCount = allAssigned.length;
  const visibleProjects = filteredAssigned.slice(0, limit);
  const overflowAll = allAssigned.slice(limit);
  const truncated = filteredAssigned.length > limit;

  let otherAssigned: CostingProjectPnlBucketOut | null = null;
  if (input.filterKind === undefined && normalizedFilterCode === null && overflowAll.length > 0) {
    let otherRev = ZERO;
    let otherDirect = ZERO;
    let otherOpex = ZERO;
    let otherEntries = 0;
    for (const item of overflowAll) {
      otherRev = otherRev.plus(money(item.revenue));
      otherDirect = otherDirect.plus(money(item.directCost));
      otherOpex = otherOpex.plus(money(item.opex));
      otherEntries += item.entryCount;
    }
    otherAssigned = finalizeBucket(
      null,
      OTHER_ASSIGNED_COST_OBJECT_CODE,
      null,
      'Other assigned cost objects',
      otherRev,
      otherDirect,
      otherOpex,
      otherEntries,
    );
  }

  const unassignedBucket = finalizeBucket(
    null,
    UNASSIGNED_COST_OBJECT_CODE,
    null,
    'Unassigned',
    unassigned.revenue,
    unassigned.cogs.plus(unassigned.wip),
    unassigned.opex,
    unassigned.entryCount,
  );

  let totalRevenue = unassigned.revenue;
  let totalDirectCost = unassigned.cogs.plus(unassigned.wip);
  let totalOpex = unassigned.opex;
  for (const b of assignedMap.values()) {
    totalRevenue = totalRevenue.plus(b.revenue);
    totalDirectCost = totalDirectCost.plus(b.cogs).plus(b.wip);
    totalOpex = totalOpex.plus(b.opex);
  }
  const totalGrossProfit = totalRevenue.minus(totalDirectCost);
  const totalNetProfit = totalGrossProfit.minus(totalOpex);
  const totalRevStr = canonical(totalRevenue);
  const totalNetStr = canonical(totalNetProfit);

  const periodRev = money(input.periodTotals.b02NetRevenue);
  const periodCogs = money(input.periodTotals.b02Cogs);
  const periodWip = money(input.periodTotals.wipMovement);
  const periodDirect = periodCogs.plus(periodWip);
  const periodOpex = money(input.periodTotals.b02Opex);
  const periodOperatingProfit = periodRev.minus(periodDirect).minus(periodOpex);

  const revenueDiff = totalRevenue.minus(periodRev);
  const directCostDiff = totalDirectCost.minus(periodDirect);
  const opexDiff = totalOpex.minus(periodOpex);
  const netProfitDiff = totalNetProfit.minus(periodOperatingProfit);
  const reconciled =
    revenueDiff.isZero() &&
    directCostDiff.isZero() &&
    opexDiff.isZero() &&
    netProfitDiff.isZero();

  return {
    periodKind: input.periodKind,
    period: input.period,
    from: input.from,
    to: input.to,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    projectsLookupAvailable: input.projectsLookupAvailable,
    projects: visibleProjects,
    otherAssigned,
    unassigned: unassignedBucket,
    totals: {
      revenue: totalRevStr,
      directCost: canonical(totalDirectCost),
      grossProfit: canonical(totalGrossProfit),
      opex: canonical(totalOpex),
      netProfit: totalNetStr,
      netMarginPct: computeGrossMarginPct(totalRevStr, totalNetStr),
    },
    tieOut: {
      periodRevenue: canonical(periodRev),
      periodDirectCost: canonical(periodDirect),
      periodOpex: canonical(periodOpex),
      periodOperatingProfit: canonical(periodOperatingProfit),
      reconciled,
      revenueDiff: canonical(revenueDiff),
      directCostDiff: canonical(directCostDiff),
      opexDiff: canonical(opexDiff),
      netProfitDiff: canonical(netProfitDiff),
      b02NetRevenue: canonical(periodRev),
      b02Cogs: canonical(periodCogs),
      b02Opex: canonical(periodOpex),
      wipMovement: canonical(periodWip),
    },
    totalAssignedCount,
    truncated,
  };
}
