// SPDX-License-Identifier: AGPL-3.0-only
// The yearly rule of the percentage-method household tax (#3710 slice 3, #6783, Decree 68 Art. 4.3, Form 01/CNKD item [14]), pure and in decimal.js, never JS numbers:
// - Up to the yearly revenue threshold (1 billion VND from 2026, a dated row) no VAT and no PIT is owed.
// - Above it VAT is owed on ALL the revenue, trade by trade, and PIT only on the part above the threshold: the household can share the threshold deduction across its trades up to the threshold in total.
//   By default (zero setup) the deduction is allocated greedily to the most favourable trades first (highest PIT rate first, deterministic tie-breaker by trade code), so multi-trade households whose individual
//   trades are each below 1 billion VND (e.g. 700M + 600M) still receive the full 1 billion VND deduction. A custom per-trade allocation may also be supplied.
// - The VAT cut (Decree 174) applies only when the caller says so (the household's own answer): a percentage of each trade's VAT. The PIT cut (Decree 398) is a percentage of the PIT payable (the tax, not the
//   rate), only while the year's revenue is at most the cut's ceiling.
// - A period's tax is the year-to-date tax at its last day less the year-to-date tax the day before it starts, so the periods of a year add up to the year (the crossing period carries the catch-up).
import type { HouseholdTrade } from '@ludy/kernel-contract';
import { money, sum, toMoney } from '@ludy/l10n-vn';
import { taxOn } from './household-tax.ts';

export interface AnnualRates {
  vatPercent: string;
  pitPercent: string;
}

export interface DeductionAllocationEntry {
  trade: HouseholdTrade;
  amount: string;
}

export interface AnnualInput {
  // The year-to-date revenue by trade (signed: a return lowers it). A trade with no revenue may be absent.
  revenue: ReadonlyMap<HouseholdTrade, string>;
  rates: ReadonlyMap<HouseholdTrade, AnnualRates>;
  // The yearly revenue up to which nothing is owed; 0 when no row is in force.
  threshold: string;
  // The VAT cut percentage to apply; '0' when it does not apply (the answer is not yes, or no cut is in force).
  vatCutPercent: string;
  // The PIT cut: the percentage of the PIT payable and the yearly revenue up to which it holds (null: no ceiling); null when none is in force.
  pitCut: { percent: string; ceiling: string | null } | null;
  // Optional single preferred trade (backward compatible): allocated first up to its positive revenue, with any remaining threshold flowing to the highest-PIT-rate trades.
  deductionTrade: HouseholdTrade | null;
  // Optional custom per-trade allocation of the threshold deduction (Decree 68 Art. 4.3). Takes precedence over deductionTrade when provided; omitted/null uses the optimal default.
  deductionAllocation?: readonly DeductionAllocationEntry[] | null | undefined;
  // False for the books that carry no PIT by percentage (S2b, the income method): no PIT, no deduction, nothing to pick.
  pitApplies: boolean;
}

export interface AnnualTax {
  revenue: string;
  crossed: boolean;
  vatBefore: string;
  vatCut: string;
  vat: string;
  pitBefore: string;
  pitCut: string;
  pit: string;
  // The single trade that took the entire deduction, or null when below threshold, PIT does not apply, zero allocated, or split across multiple trades.
  deduction: HouseholdTrade | null;
  // The per-trade deduction allocation applied to PIT (non-zero entries; empty when below threshold or pitApplies is false).
  deductionAllocation: DeductionAllocationEntry[];
  // 'default' for the automatic optimal allocation, 'custom' for a household-supplied allocation or trade preference, or null when not applicable.
  deductionMode: 'default' | 'custom' | null;
  // Kept for contract compatibility: with shared deduction across trades (Decree 68 Art. 4.3), PIT is no longer held for missing pick or short single trade.
  held: 'deduction' | 'short' | null;
}

const ZERO = '0';

function sortPositiveByPitRate(
  positive: Array<[HouseholdTrade, string]>,
  rates: ReadonlyMap<HouseholdTrade, AnnualRates>,
  preferTrade: HouseholdTrade | null = null,
): Array<[HouseholdTrade, string]> {
  return [...positive].sort(([tradeA], [tradeB]) => {
    if (preferTrade !== null) {
      if (tradeA === preferTrade && tradeB !== preferTrade) return -1;
      if (tradeB === preferTrade && tradeA !== preferTrade) return 1;
    }
    const rateA = rates.get(tradeA);
    const rateB = rates.get(tradeB);
    if (!rateA) throw new Error(`no rate for ${tradeA}`);
    if (!rateB) throw new Error(`no rate for ${tradeB}`);
    const cmp = money(rateB.pitPercent).comparedTo(money(rateA.pitPercent));
    if (cmp !== 0) return cmp;
    return tradeA < tradeB ? -1 : tradeA > tradeB ? 1 : 0;
  });
}

// Optimal default allocation: highest PIT rate first (deterministic tie-breaker by trade code), greedy up to each trade's positive revenue and total threshold.
// When `preferTrade` is given (legacy single-trade pick), that trade is allocated first and any remaining threshold flows to the remaining trades by highest PIT rate.
export function defaultDeductionAllocation(
  revenue: ReadonlyMap<HouseholdTrade, string>,
  rates: ReadonlyMap<HouseholdTrade, AnnualRates>,
  threshold: string,
  preferTrade: HouseholdTrade | null = null,
): DeductionAllocationEntry[] {
  let remaining = money(threshold);
  if (remaining.lte(0)) return [];
  const positive = [...revenue.entries()].filter(([, rev]) => money(rev).gt(0));
  const ordered = sortPositiveByPitRate(positive, rates, preferTrade);
  const out: DeductionAllocationEntry[] = [];
  for (const [trade, rev] of ordered) {
    if (remaining.lte(0)) break;
    const revMoney = money(rev);
    const take = remaining.lte(revMoney) ? remaining : revMoney;
    if (take.gt(0)) {
      out.push({ trade, amount: toMoney(take) });
      remaining = remaining.minus(take);
    }
  }
  return out;
}

export type DeductionValidationError =
  | { code: 'duplicate_trade'; trade: HouseholdTrade }
  | { code: 'negative_amount'; trade: HouseholdTrade }
  | { code: 'exceeds_trade_revenue'; trade: HouseholdTrade }
  | { code: 'exceeds_threshold' };

// Validates a custom per-trade deduction allocation against positive trade revenues and the yearly threshold.
// Set `checkTradeRevenue: false` when YTD per-trade revenue is not yet known (e.g. unassigned revenue or below threshold).
export function validateDeductionAllocation(
  allocation: readonly DeductionAllocationEntry[],
  revenue: ReadonlyMap<HouseholdTrade, string>,
  threshold: string,
  checkTradeRevenue = true,
): DeductionValidationError | null {
  const seen = new Set<HouseholdTrade>();
  let allocatedTotal = money(0);
  for (const entry of allocation) {
    if (seen.has(entry.trade)) return { code: 'duplicate_trade', trade: entry.trade };
    seen.add(entry.trade);
    const amt = money(entry.amount);
    if (amt.lt(0)) return { code: 'negative_amount', trade: entry.trade };
    if (checkTradeRevenue && amt.gt(0)) {
      const rawRev = money(revenue.get(entry.trade) ?? ZERO);
      const posRev = rawRev.gt(0) ? rawRev : money(0);
      if (amt.gt(posRev)) return { code: 'exceeds_trade_revenue', trade: entry.trade };
    }
    allocatedTotal = allocatedTotal.plus(amt);
  }
  if (allocatedTotal.gt(money(threshold))) return { code: 'exceeds_threshold' };
  return null;
}

// Clamps a custom year-to-date allocation for an earlier YTD snapshot (`before`), where a trade may have had less revenue than at period end.
// Preserves the requested total deduction (capped at threshold and total positive revenue), clamping each trade to its positive revenue in `revenue` and redistributing any excess to other positive trades by highest PIT rate first.
export function clampDeductionAllocation(
  allocation: readonly DeductionAllocationEntry[],
  revenue: ReadonlyMap<HouseholdTrade, string>,
  rates: ReadonlyMap<HouseholdTrade, AnnualRates>,
  threshold: string,
): DeductionAllocationEntry[] {
  const rawTarget = sum(allocation.map((a) => (money(a.amount).gt(0) ? a.amount : ZERO)));
  const cap = money(threshold);
  const target = rawTarget.lte(cap) ? rawTarget : cap;
  if (target.lte(0)) return [];

  const taken = new Map<HouseholdTrade, ReturnType<typeof money>>();
  let allocated = money(0);
  for (const entry of allocation) {
    const want = money(entry.amount);
    if (want.lte(0)) continue;
    const rawRev = money(revenue.get(entry.trade) ?? ZERO);
    const posRev = rawRev.gt(0) ? rawRev : money(0);
    const leftBudget = target.minus(allocated);
    if (leftBudget.lte(0)) break;
    const take = want.lte(posRev) ? (want.lte(leftBudget) ? want : leftBudget) : posRev.lte(leftBudget) ? posRev : leftBudget;
    if (take.gt(0)) {
      taken.set(entry.trade, (taken.get(entry.trade) ?? money(0)).plus(take));
      allocated = allocated.plus(take);
    }
  }

  let remainder = target.minus(allocated);
  if (remainder.gt(0)) {
    const positive = [...revenue.entries()].filter(([, rev]) => money(rev).gt(0));
    const ordered = sortPositiveByPitRate(positive, rates, null);
    for (const [trade, rev] of ordered) {
      if (remainder.lte(0)) break;
      const already = taken.get(trade) ?? money(0);
      const room = money(rev).minus(already);
      if (room.lte(0)) continue;
      const add = remainder.lte(room) ? remainder : room;
      taken.set(trade, already.plus(add));
      remainder = remainder.minus(add);
    }
  }

  const out: DeductionAllocationEntry[] = [];
  for (const [trade, amt] of taken.entries()) {
    if (amt.gt(0)) out.push({ trade, amount: toMoney(amt) });
  }
  return out;
}

export function annualTax(input: AnnualInput): AnnualTax {
  const entries = [...input.revenue.entries()].filter(([, rev]) => !money(rev).isZero());
  const total = sum(entries.map(([, rev]) => rev));
  const empty: AnnualTax = {
    revenue: toMoney(total),
    crossed: false,
    vatBefore: ZERO,
    vatCut: ZERO,
    vat: ZERO,
    pitBefore: ZERO,
    pitCut: ZERO,
    pit: ZERO,
    deduction: null,
    deductionAllocation: [],
    deductionMode: null,
    held: null,
  };
  if (total.lte(money(input.threshold))) return empty;

  const rateOf = (trade: HouseholdTrade) => {
    const r = input.rates.get(trade);
    if (!r) throw new Error(`no rate for ${trade}`);
    return r;
  };
  const vatLines = entries.map(([trade, rev]) => taxOn(rev, rateOf(trade).vatPercent));
  const vatBefore = sum(vatLines);
  const vatCut = money(input.vatCutPercent).gt(0) ? sum(vatLines.map((v) => taxOn(v, input.vatCutPercent))) : money(0);

  if (!input.pitApplies) {
    return {
      revenue: toMoney(total),
      crossed: true,
      vatBefore: toMoney(vatBefore),
      vatCut: toMoney(vatCut),
      vat: toMoney(vatBefore.minus(vatCut)),
      pitBefore: ZERO,
      pitCut: ZERO,
      pit: ZERO,
      deduction: null,
      deductionAllocation: [],
      deductionMode: null,
      held: null,
    };
  }

  // Decree 68 Art. 4.3 & Form 01/CNKD item [14]: allocate the yearly threshold deduction across trades up to the threshold in total.
  let allocation: DeductionAllocationEntry[];
  let deductionMode: 'default' | 'custom';
  if (input.deductionAllocation !== undefined && input.deductionAllocation !== null) {
    const err = validateDeductionAllocation(input.deductionAllocation, input.revenue, input.threshold, true);
    if (err !== null) throw new Error(`invalid deduction allocation: ${err.code}`);
    allocation = input.deductionAllocation.filter((a) => money(a.amount).gt(0)).map((a) => ({ trade: a.trade, amount: toMoney(money(a.amount)) }));
    deductionMode = 'custom';
  } else if (input.deductionTrade !== null) {
    allocation = defaultDeductionAllocation(input.revenue, input.rates, input.threshold, input.deductionTrade);
    const positiveCount = entries.filter(([, rev]) => money(rev).gt(0)).length;
    deductionMode = positiveCount > 1 ? 'custom' : 'default';
  } else {
    allocation = defaultDeductionAllocation(input.revenue, input.rates, input.threshold, null);
    deductionMode = 'default';
  }

  const allocMap = new Map<HouseholdTrade, ReturnType<typeof money>>(allocation.map((a) => [a.trade, money(a.amount)]));
  const pitBefore = sum(
    entries.map(([trade, rev]) => {
      const deducted = allocMap.get(trade) ?? money(0);
      const taxable = deducted.gt(0) ? toMoney(money(rev).minus(deducted)) : rev;
      return taxOn(taxable, rateOf(trade).pitPercent);
    }),
  );
  const cut = input.pitCut;
  const pitCut = cut && money(cut.percent).gt(0) && (cut.ceiling === null || total.lte(money(cut.ceiling))) ? money(taxOn(toMoney(pitBefore), cut.percent)) : money(0);
  const deduction = allocation.length === 1 ? allocation[0]!.trade : null;

  return {
    revenue: toMoney(total),
    crossed: true,
    vatBefore: toMoney(vatBefore),
    vatCut: toMoney(vatCut),
    vat: toMoney(vatBefore.minus(vatCut)),
    pitBefore: toMoney(pitBefore),
    pitCut: toMoney(pitCut),
    pit: toMoney(pitBefore.minus(pitCut)),
    deduction,
    deductionAllocation: allocation,
    deductionMode,
    held: null,
  };
}

export interface PeriodTax {
  vatBefore: string;
  vatCut: string;
  vat: string;
  pitBefore: string;
  pitCut: string;
  pit: string;
}

// The tax of a period: the year-to-date tax at its end less the year-to-date tax before it; null while either side holds the PIT back.
export function periodTax(end: AnnualTax, before: AnnualTax): PeriodTax | null {
  if (end.held !== null || before.held !== null) return null;
  const diff = (a: string, b: string) => toMoney(money(a).minus(b));
  return {
    vatBefore: diff(end.vatBefore, before.vatBefore),
    vatCut: diff(end.vatCut, before.vatCut),
    vat: diff(end.vat, before.vat),
    pitBefore: diff(end.pitBefore, before.pitBefore),
    pitCut: diff(end.pitCut, before.pitCut),
    pit: diff(end.pit, before.pit),
  };
}
