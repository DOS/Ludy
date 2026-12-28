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
  type CostingProjectTargetAlertCountsOut,
  type CostingProjectTargetFlag,
  type CostingProjectTargetStatus,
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
const HUNDRED: DecimalNum = money('100');
const TT99_OPEX_PREFIXES = ['641', '642'] as const;
const TT133_OPEX_PREFIXES = ['642'] as const;

function toFixedPct(value: DecimalNum): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

export interface CostObjectTargetThreshold {
  readonly costObjectKind: CostObjectKind;
  readonly costObjectCode: string;
  readonly targetBudget: string | null;
  readonly minGrossMarginPct: string | null;
}

export interface ProjectTargetEvaluation {
  readonly targetBudget: string | null;
  readonly minGrossMarginPct: string | null;
  readonly budgetVariance: string | null;
  readonly budgetUsedPct: string | null;
  readonly marginVariancePct: string | null;
  readonly overBudget: boolean;
  readonly lowMargin: boolean;
  readonly targetFlags: CostingProjectTargetFlag[];
  readonly targetStatus: CostingProjectTargetStatus;
}

/**
 * Evaluates optional per-project target budget and minimum gross-margin% thresholds
 * strictly with decimal.js (zero JS Number money math).
 * - over_budget: (directCost + opex) > targetBudget (equal to budget is ok)
 * - low_margin: exact unrounded grossProfit / revenue * 100 < minGrossMarginPct (checked via cross-multiplication)
 * - unconfigured: both targetBudget and minGrossMarginPct are null
 * - Dual breaches keep both flags in `targetFlags` and booleans; `targetStatus` prioritizes `over_budget`.
 */
export function evaluateProjectTargetThresholds(input: {
  readonly revenue: string;
  readonly directCost: string;
  readonly opex: string;
  readonly target?: Pick<CostObjectTargetThreshold, 'targetBudget' | 'minGrossMarginPct'> | null | undefined;
}): ProjectTargetEvaluation {
  const rawBudget = input.target?.targetBudget ?? null;
  const rawMinMargin = input.target?.minGrossMarginPct ?? null;
  if (rawBudget === null && rawMinMargin === null) {
    return {
      targetBudget: null,
      minGrossMarginPct: null,
      budgetVariance: null,
      budgetUsedPct: null,
      marginVariancePct: null,
      overBudget: false,
      lowMargin: false,
      targetFlags: [],
      targetStatus: 'unconfigured',
    };
  }

  const rev = money(input.revenue);
  const direct = money(input.directCost);
  const opex = money(input.opex);
  const grossProfit = rev.minus(direct);
  const totalCost = direct.plus(opex);

  let targetBudget: string | null = null;
  let budgetVariance: string | null = null;
  let budgetUsedPct: string | null = null;
  let overBudget = false;
  if (rawBudget !== null) {
    const budgetDec = money(rawBudget);
    targetBudget = canonical(budgetDec);
    budgetVariance = canonical(totalCost.minus(budgetDec));
    overBudget = totalCost.gt(budgetDec);
    budgetUsedPct = budgetDec.gt(ZERO) ? toFixedPct(totalCost.div(budgetDec).times(HUNDRED)) : null;
  }

  let minGrossMarginPct: string | null = null;
  let marginVariancePct: string | null = null;
  let lowMargin = false;
  if (rawMinMargin !== null) {
    const minMarginDec = money(rawMinMargin);
    minGrossMarginPct = toFixedPct(minMarginDec);
    if (rev.gt(ZERO)) {
      const actualMarginDec = grossProfit.div(rev).times(HUNDRED);
      marginVariancePct = toFixedPct(actualMarginDec.minus(minMarginDec));
      // Exact cross-multiplication avoids rounding borderline values like 19.999% up to 20.00%.
      lowMargin = grossProfit.times(HUNDRED).lt(minMarginDec.times(rev));
    }
  }

  const targetFlags: CostingProjectTargetFlag[] = [];
  if (overBudget) targetFlags.push('over_budget');
  if (lowMargin) targetFlags.push('low_margin');

  const targetStatus: CostingProjectTargetStatus = overBudget
    ? 'over_budget'
    : lowMargin
      ? 'low_margin'
      : 'ok';

  return {
    targetBudget,
    minGrossMarginPct,
    budgetVariance,
    budgetUsedPct,
    marginVariancePct,
    overBudget,
    lowMargin,
    targetFlags,
    targetStatus,
  };
}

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
  readonly currency?: string | undefined;
  readonly projectsLookupAvailable: boolean;
  readonly projectNamesById?: ReadonlyMap<string, string>;
  readonly limit?: number | undefined;
  readonly filterKind?: CostObjectKind | undefined;
  readonly filterCode?: string | undefined;
  readonly rows: readonly RawProjectPnlRow[];
  readonly targets?: readonly CostObjectTargetThreshold[] | undefined;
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
  target?: CostObjectTargetThreshold | null,
): CostingProjectPnlBucketOut {
  const grossProfit = revenue.minus(directCost);
  const netProfit = grossProfit.minus(opex);
  const revStr = canonical(revenue);
  const directStr = canonical(directCost);
  const gpStr = canonical(grossProfit);
  const opexStr = canonical(opex);
  const netStr = canonical(netProfit);
  const grossMarginPct = computeGrossMarginPct(revStr, gpStr);
  const netMarginPct = computeGrossMarginPct(revStr, netStr);
  const status = classifyCostingMarginStatus(revStr, netStr, netMarginPct);
  const evalResult = evaluateProjectTargetThresholds({
    revenue: revStr,
    directCost: directStr,
    opex: opexStr,
    target,
  });
  return {
    costObjectKind: kind,
    costObjectCode: code,
    costObjectId: id,
    label,
    revenue: revStr,
    directCost: directStr,
    grossProfit: gpStr,
    grossMarginPct,
    opex: opexStr,
    netProfit: netStr,
    netMarginPct,
    status,
    entryCount,
    targetBudget: evalResult.targetBudget,
    minGrossMarginPct: evalResult.minGrossMarginPct,
    budgetVariance: evalResult.budgetVariance,
    budgetUsedPct: evalResult.budgetUsedPct,
    marginVariancePct: evalResult.marginVariancePct,
    overBudget: evalResult.overBudget,
    lowMargin: evalResult.lowMargin,
    targetFlags: evalResult.targetFlags,
    targetStatus: evalResult.targetStatus,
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

  const targetsByKey = new Map<string, CostObjectTargetThreshold>();
  for (const t of input.targets ?? []) {
    const code = normalizeCode(t.costObjectCode);
    if (code === null) continue;
    targetsByKey.set(JSON.stringify([t.costObjectKind, code]), {
      costObjectKind: t.costObjectKind,
      costObjectCode: code,
      targetBudget: t.targetBudget,
      minGrossMarginPct: t.minGrossMarginPct,
    });
  }

  const allAssigned = [...assignedMap.values()].map((b) => {
    const label =
      b.kind === 'project' && b.id !== null && projectNames?.has(b.id)
        ? (projectNames.get(b.id) as string)
        : b.code;
    const target = b.kind !== null ? (targetsByKey.get(JSON.stringify([b.kind, b.code])) ?? null) : null;
    return finalizeBucket(b.kind, b.code, b.id, label, b.revenue, b.cogs.plus(b.wip), b.opex, b.entryCount, target);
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

  const targetAlertCounts: CostingProjectTargetAlertCountsOut = {
    overBudgetCount: 0,
    lowMarginCount: 0,
    okCount: 0,
    unconfiguredCount: 0,
  };
  for (const item of filteredAssigned) {
    if (item.overBudget) targetAlertCounts.overBudgetCount += 1;
    if (item.lowMargin) targetAlertCounts.lowMarginCount += 1;
    if (item.targetStatus === 'ok') targetAlertCounts.okCount += 1;
    else if (item.targetStatus === 'unconfigured') targetAlertCounts.unconfiguredCount += 1;
  }

  const totalAssignedCount = allAssigned.length;
  const visibleProjects = filteredAssigned.slice(0, limit);
  const overflowAll = filteredAssigned.slice(limit);
  const truncated = overflowAll.length > 0;

  let otherAssigned: CostingProjectPnlBucketOut | null = null;
  if (overflowAll.length > 0) {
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
      input.filterKind ?? null,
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
    ...(input.currency !== undefined ? { currency: input.currency } : {}),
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
    targetAlertCounts,
    totalAssignedCount,
    truncated,
  };
}
