// SPDX-License-Identifier: AGPL-3.0-only
// The yearly rule of the household tax as S2a, S2b and the 01/CNKD show it (#3710 slice 3, #6783, Decree 68 Art. 4.3, Form 01/CNKD item [14], plan docs/plan/stock-and-marketplaces.md section 8.5), shared so the three
// cannot disagree. The rule itself is `domain/household-annual.ts`; this file reads the dated rows it needs (the threshold, the VAT and PIT cuts) on the period's last day, runs the rule on the year-to-date revenue at
// that day and on the year-to-date revenue before the period, and builds the `yearToDate` block of the contract. Nothing here is a constant: the threshold and the cuts are rows with an effective date, a source and a status.
import type { HouseholdDeductionAllocation, HouseholdTrade, HouseholdVatCutAnswer, HouseholdYearToDate } from '@ludy/kernel-contract';
import { HOUSEHOLD_TRADES } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { money, sum, toMoney } from '@ludy/l10n-vn';
import { annualTax, clampDeductionAllocation, periodTax, validateDeductionAllocation } from './domain/household-annual.ts';
import { pickInForce } from './domain/household-rules.ts';
import { reductionInForce } from './household-vat-cut.ts';

type Ctx = Pick<QueryContext, 'trx'>;

// The code of the yearly revenue threshold in household_threshold.
export const THRESHOLD_CODE = 'no_tax_revenue';

// The revenue of the year by trade, from 1 January: `toDate` through the period's last day, `before` up to the day before the book's first day. `unassigned` is revenue with no trade; `unassignedHeld` says an unassigned
// part with an amount (gross, so two that cancel still count) is in either window, which holds the payable back.
// `unassigned` is the net amount of the parts with no trade in each window (a return is negative): the year's totals and the threshold test count it, though the tax waits for it to have a trade.
export interface YearRevenue {
  toDate: ReadonlyMap<string, string>;
  before: ReadonlyMap<string, string>;
  unassigned: { toDate: string; before: string };
  unassignedHeld: boolean;
}

export interface YearUnconfirmed {
  kind: 'reduction' | 'threshold';
  key: string;
  effectiveFrom: string;
}

export async function yearToDateBlock(
  ctx: Ctx,
  args: {
    to: string;
    trades: readonly HouseholdTrade[];
    rates: ReadonlyMap<HouseholdTrade, { vat_percent: string; pit_percent: string }>;
    answer: HouseholdVatCutAnswer | null;
    // False for S2b (the income method): no PIT by percentage, nothing to pick.
    pitApplies: boolean;
    deductionTrade: HouseholdTrade | undefined;
    deductionAllocation?: readonly HouseholdDeductionAllocation[] | undefined;
    revenue: YearRevenue;
  },
): Promise<{ block: HouseholdYearToDate; unconfirmed: YearUnconfirmed[] }> {
  const thresholdRows = await ctx.trx
    .selectFrom('ludy_finance.household_threshold')
    .select(['code', 'effective_from', 'amount', 'status'])
    .where('code', '=', THRESHOLD_CODE)
    .where('effective_from', '<=', args.to)
    .execute();
  const thresholdRow = pickInForce(thresholdRows, (r) => r.code, args.to)[0];
  const threshold = thresholdRow ? toMoney(money(thresholdRow.amount)) : '0';
  const vatCut = await reductionInForce(ctx, 'vat', args.to);
  const pitCut = await reductionInForce(ctx, 'pit', args.to);
  const vatCutPercent = args.answer === 'yes' && vatCut && money(vatCut.percent).gt(0) ? vatCut.percent : '0';

  const rates = new Map(args.trades.map((t) => [t, { vatPercent: args.rates.get(t)!.vat_percent, pitPercent: args.rates.get(t)!.pit_percent }]));
  const byTrade = (revenue: ReadonlyMap<string, string>) => new Map(HOUSEHOLD_TRADES.filter((t) => args.trades.includes(t)).map((t) => [t, revenue.get(t) ?? '0'] as [HouseholdTrade, string]));
  const toDateByTrade = byTrade(args.revenue.toDate);
  const beforeByTrade = byTrade(args.revenue.before);

  const total = (revenue: ReadonlyMap<string, string>, unassigned: string) => toMoney(sum([...revenue.values()]).plus(money(unassigned)));
  const totalToDate = total(args.revenue.toDate, args.revenue.unassigned.toDate);
  const totalBefore = total(args.revenue.before, args.revenue.unassigned.before);
  const toDateCrossed = money(totalToDate).gt(money(threshold));

  // Validate any custom per-trade deduction allocation before computing tax (#6783, Decree 68 Art. 4.3).
  if (args.pitApplies && args.deductionAllocation !== undefined) {
    for (const part of args.deductionAllocation) {
      if (!args.trades.includes(part.trade)) {
        throw new DomainError('HOUSEHOLD_DEDUCTION_INVALID', 422, 'Ngành nghề phân bổ mức trừ không có trong hồ sơ hộ kinh doanh');
      }
    }
    const err = validateDeductionAllocation(args.deductionAllocation, toDateByTrade, threshold, !args.revenue.unassignedHeld && toDateCrossed);
    if (err !== null) {
      const msg =
        err.code === 'duplicate_trade'
          ? 'Mỗi ngành nghề chỉ nhập mức trừ một lần'
          : err.code === 'negative_amount'
            ? 'Mức trừ của một ngành nghề không được âm'
            : err.code === 'exceeds_trade_revenue'
              ? 'Mức trừ của một ngành nghề vượt doanh thu dương lũy kế của ngành đó'
              : 'Tổng mức trừ đã phân bổ vượt ngưỡng doanh thu miễn thuế của năm';
      throw new DomainError('HOUSEHOLD_DEDUCTION_INVALID', 422, msg);
    }
  }

  const pitCutInput = args.pitApplies && pitCut ? { percent: pitCut.percent, ceiling: pitCut.ceiling } : null;
  const endAllocation = args.pitApplies && !args.revenue.unassignedHeld ? args.deductionAllocation : undefined;
  const beforeAllocation =
    args.pitApplies && !args.revenue.unassignedHeld && args.deductionAllocation !== undefined
      ? clampDeductionAllocation(args.deductionAllocation, beforeByTrade, rates, threshold)
      : undefined;

  const end = annualTax({
    revenue: toDateByTrade,
    rates,
    threshold,
    vatCutPercent,
    pitCut: pitCutInput,
    deductionTrade: args.deductionTrade ?? null,
    ...(endAllocation !== undefined ? { deductionAllocation: endAllocation } : {}),
    pitApplies: args.pitApplies,
  });
  const before = annualTax({
    revenue: beforeByTrade,
    rates,
    threshold,
    vatCutPercent,
    pitCut: pitCutInput,
    deductionTrade: args.deductionTrade ?? null,
    ...(beforeAllocation !== undefined ? { deductionAllocation: beforeAllocation } : {}),
    pitApplies: args.pitApplies,
  });

  const payable = args.revenue.unassignedHeld ? null : periodTax(end, before);
  // The PIT cut counts as used when either side of the period used it: a year that goes above the ceiling reverses it, and the signed difference is in the payable.
  const cutUsed = (r: typeof end) => !!pitCut && args.pitApplies && r.crossed && r.held === null && money(pitCut.percent).gt(0) && (pitCut.ceiling === null || money(r.revenue).lte(money(pitCut.ceiling)));
  const pitCutApplied = !args.revenue.unassignedHeld && (cutUsed(end) || cutUsed(before));

  const unconfirmed: YearUnconfirmed[] = [];
  if (thresholdRow && thresholdRow.status !== 'confirmed') unconfirmed.push({ kind: 'threshold', key: THRESHOLD_CODE, effectiveFrom: thresholdRow.effective_from });
  if (pitCut && pitCut.status !== 'confirmed' && pitCutApplied) unconfirmed.push({ kind: 'reduction', key: 'pit', effectiveFrom: pitCut.effectiveFrom });

  return {
    block: {
      year: Number(args.to.slice(0, 4)),
      revenueToDate: totalToDate,
      revenueBefore: totalBefore,
      threshold: thresholdRow ? { amount: threshold, effectiveFrom: thresholdRow.effective_from, status: thresholdRow.status } : null,
      // With revenue that has no trade yet the rule cannot run per trade, but the year's total still tells whether the threshold is crossed.
      crossed: args.revenue.unassignedHeld ? toDateCrossed : end.crossed,
      deductionTrade: args.revenue.unassignedHeld ? null : end.deduction,
      deductionAllocation: args.revenue.unassignedHeld ? [] : end.deductionAllocation,
      deductionMode: args.revenue.unassignedHeld ? null : end.deductionMode,
      deductionNeeded: false,
      deductionShort: false,
      payable,
      pitCut: pitCut && args.pitApplies ? { percent: pitCut.percent, ceiling: pitCut.ceiling, applied: pitCutApplied } : null,
    },
    unconfirmed,
  };
}
