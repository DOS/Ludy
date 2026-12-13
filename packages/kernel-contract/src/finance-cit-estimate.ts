// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate worksheet on the Kế toán screen (#6710, slice 1): for one legal entity (a company, never a household) and one quarter, the profit before tax of the year to date read from the ledger,
// the corporate income tax that profit would owe at the rate in force, the part of it this quarter adds, and what the books already hold on 3334. It is an ESTIMATE and is labelled "ước tính": Ludy files nothing
// (no 03/TNDN), and the worksheet does not count non-deductible expenses, incentives, loss carry-forward or the related-party condition on the reduced rates (CIT_NOT_COUNTED). Code computes every figure and
// the rate; the finance coworker only explains the figure in at most two sentences. Amounts are decimal strings in the book currency. Read only.
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

// A quarter of this century, as the ledger writes it ('2026-Q4'). The rate table starts with the 2025 tax period (CIT_RATE_FIRST_YEAR).
export const zCitEstimateQuarter = z.string().regex(/^20\d{2}-Q[1-4]$/, 'YYYY-Qn quarter');
export type CitEstimateQuarter = z.infer<typeof zCitEstimateQuarter>;

export const zFinanceCitEstimateInput = z.object({ quarter: zCitEstimateQuarter, legalEntityId: zId.optional() });
export type FinanceCitEstimateInput = z.infer<typeof zFinanceCitEstimateInput>;

// Why this rate was used. standard_related_company: the person says the company is a subsidiary or related company of an enterprise that does not qualify, so it pays the standard rate whatever its revenue and gets no
// exemption (Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 điểm c; Điều 4 khoản 15.3 điểm d). exempt (from the 2026 period): the prior year's revenue is known and is up to 1 billion dong, so no CIT is estimated (Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3). reduced_15 and reduced_17: the prior year's revenue is known and falls in the band. standard_over_ceiling: it is known and above the top band. standard_unknown_revenue: Ludy does not know it (the books do not
// cover the whole prior year), so the standard rate is used and the worksheet says so.
export const CIT_RATE_BASES = ['exempt', 'standard_related_company', 'reduced_15', 'reduced_17', 'standard_over_ceiling', 'standard_unknown_revenue'] as const;
export const zCitRateBasis = z.enum(CIT_RATE_BASES);
export type CitRateBasis = z.infer<typeof zCitRateBasis>;

// What the estimate does not count, as fixed keys the screen gives their words. Always all of them: the worksheet never knows any of them. excluded_income: the income Nghị định 320/2025/NĐ-CP Điều 23 khoản 9 leaves out of
// the 15%, 17% and exempt rates (transfers of capital and real estate, work abroad, oil and gas, minerals, online games and excise goods).
export const CIT_NOT_COUNTED = ['non_deductible', 'incentives', 'loss_carry_forward', 'related_party', 'excluded_income'] as const;
export const zCitNotCounted = z.enum(CIT_NOT_COUNTED);
export type CitNotCounted = z.infer<typeof zCitNotCounted>;

// The first tax period the dated rate table covers (Luật 67/2025/QH15 applies from the 2025 period); an earlier quarter is refused.
export const CIT_RATE_FIRST_YEAR = 2025;

// Where the revenue that decides the rate came from: the books (accounts 511, 521, 515 and 711 of the prior year), the revenue of the filed return a person entered, or the revenue a person expects in the first period
// of a company set up in the year (Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 điểm b).
export const CIT_REVENUE_SOURCES = ['books', 'filed_return', 'expected'] as const;
export const zCitRevenueSource = z.enum(CIT_REVENUE_SOURCES);
export type CitRevenueSource = z.infer<typeof zCitRevenueSource>;

// Bounded Decree 132/2020/ND-CP Art. 16.3 prior-year disallowed net interest carry-forward entry (5-year FIFO window, #8644).
export const DECREE132_CARRYFORWARD_MAX_ITEMS = 10;
export const zCitInterestCarryforwardEntry = z.object({
  originYear: z.number().int().min(2000).max(2100),
  remainingAmount: zMoney.refine((v) => !v.startsWith('-'), 'non-negative decimal string'),
});
export type CitInterestCarryforwardEntry = z.infer<typeof zCitInterestCarryforwardEntry>;

// What a person told Ludy about one tax year of one entity (the table ludy_finance.cit_year_input): all of it optional, so an entity with no row reads as nothing known and no related-company flag.
export const zCitYearInputView = z.object({
  // The day the company was set up, only in the year it names.
  foundedOn: zLocalDate.nullable(),
  // The revenue of THIS year as its filed return shows it (it decides the next year's rate).
  filedRevenue: zMoney.nullable(),
  // The revenue the company expects in THIS year, for one set up in it.
  expectedRevenue: zMoney.nullable(),
  relatedCompany: z.boolean(),
  // Decree 132/2020/ND-CP Art. 16.3: whether the enterprise has related-party transactions in the tax year (#8644).
  hasRelatedPartyTransactions: z.boolean().default(false),
  // Prior disallowed net interest carry-forward buckets ({ originYear, remainingAmount }) for the 5-year FIFO window (#8644).
  priorDisallowedInterestCarryforward: z.array(zCitInterestCarryforwardEntry).max(DECREE132_CARRYFORWARD_MAX_ITEMS).default([]),
  // Registered charter capital on the Enterprise Registration Certificate for Circular 96/2015 Art. 4 unpaid capital interest check (#8644).
  registeredCharterCapital: zMoney.nullable().default(null),
});
export type CitYearInputView = z.infer<typeof zCitYearInputView>;

// Sets the facts of one tax year of one entity (finance.cit.year_input.set): every field is written as sent (null clears). The founding date must fall in `year`, not in the future; the revenues are whole dong.
// Pair 7 fields (#8644) are optional so existing callers preserve previously saved values when omitted.
export const zCitYearInputRevenue = z.string().regex(/^\d{1,15}$/, 'whole amount in dong');
export const zCitYearInputSet = z
  .object({
    // From the year before the first estimate year: the 2025 estimate reads the facts of 2024 (the filed return, a founding date).
    year: z.number().int().min(CIT_RATE_FIRST_YEAR - 1).max(2100),
    legalEntityId: zId.optional(),
    foundedOn: zLocalDate.nullable(),
    filedRevenue: zCitYearInputRevenue.nullable(),
    expectedRevenue: zCitYearInputRevenue.nullable(),
    relatedCompany: z.boolean(),
    hasRelatedPartyTransactions: z.boolean().optional(),
    priorDisallowedInterestCarryforward: z.array(zCitInterestCarryforwardEntry).max(DECREE132_CARRYFORWARD_MAX_ITEMS).optional(),
    registeredCharterCapital: zCitYearInputRevenue.nullable().optional(),
  })
  .superRefine((input, ctx) => {
    if (input.foundedOn !== null && Number(input.foundedOn.slice(0, 4)) !== input.year) {
      ctx.addIssue({ code: 'custom', path: ['foundedOn'], message: 'the founding date is in the year it is entered for' });
    }
    if (input.priorDisallowedInterestCarryforward !== undefined) {
      for (let i = 0; i < input.priorDisallowedInterestCarryforward.length; i += 1) {
        const entry = input.priorDisallowedInterestCarryforward[i];
        if (entry !== undefined && entry.originYear >= input.year) {
          ctx.addIssue({
            code: 'custom',
            path: ['priorDisallowedInterestCarryforward', i, 'originYear'],
            message: 'carry-forward originYear must be earlier than tax year',
          });
        }
      }
    }
  });
export type CitYearInputSet = z.infer<typeof zCitYearInputSet>;
export const zCitYearInputSaved = z.object({ year: z.number().int(), legalEntityId: zId });
export type CitYearInputSaved = z.infer<typeof zCitYearInputSaved>;

export const zFinanceCitEstimate = z.object({
  quarter: zCitEstimateQuarter,
  legalEntityId: zId,
  // The tax period (the calendar year) the figures are of.
  year: z.number().int(),
  // The first day of the year and the last day the figures run to: the quarter's last day, or today while the quarter is running.
  from: zLocalDate,
  to: zLocalDate,
  quarterEnded: z.boolean(),
  // True when the entity's fiscal year is the calendar year (it ends 31 December). The worksheet reads calendar years only, as the tax period; for a fiscal year that ends in another month it still reads, with a warning,
  // and the year-end entry is not offered (CIT_FISCAL_YEAR): its tax period is not read here.
  calendarYear: z.boolean(),
  // True while the entity's books hold no entry at all up to `to`.
  empty: z.boolean(),
  // Profit before tax (revenue and income of classes 5 and 7 against the costs and expenses of classes 6 and 8, without the CIT expense 821, as the year closing reads them): positive for a profit, negative for a loss.
  profitYtd: zMoney,
  // Of the quarter alone: profitYtd minus the year to date at the end of the previous quarter (the same as profitYtd for the first quarter).
  profitQuarter: zMoney,
  rate: z.object({
    // The rate in percent as a decimal string ('20', '17', '15').
    percent: z.string(),
    basis: zCitRateBasis,
    // The prior year's revenue that decides the rate when the basis needs it, null when Ludy does not know it: the sales revenue net of its deductions plus the financial and other income (accounts 511 less 521, 515 and 711 of
    // the year before, closing entries left out; Nghị định 320/2025/NĐ-CP Điều 11 khoản 4).
    priorYearRevenue: zMoney.nullable(),
    // Where it came from (null with it) and, for a prior year of fewer than 12 months, the months the company actually operated (the start month counted in full) and the revenue before it was scaled to 12 months;
    // for a first period the revenue is the one a person expects for the year, not the prior year's.
    revenueSource: zCitRevenueSource.nullable(),
    scaledMonths: z.number().int().min(1).max(11).nullable(),
    unscaledRevenue: zMoney.nullable(),
    // The parts of that revenue when the books gave it (null otherwise): 511 sales, 521 deductions as a positive amount subtracted, 515 financial income and 711 other income.
    priorYearParts: z.object({ sales: zMoney, deductions: zMoney, financial: zMoney, other: zMoney }).nullable(),
    // The legal source of the row that gave the rate, as printed in the rate table.
    source: z.string(),
  }),
  // The estimated CIT on the profit of the year to date (0 when the profit is not above 0), and the part of it this quarter adds: the year-to-date estimate minus the one at the end of the previous quarter.
  // Below 0 when the quarter's loss lowers an estimate the earlier quarters raised.
  estimateYtd: zMoney,
  estimateQuarter: zMoney,
  // What the books hold on 3334 (Thuế thu nhập doanh nghiệp): the year's debits and credits up to `to` and the balance at `to` (credit positive: owed).
  // priorYearTrueUps: the part of the year's credits that stands on entries tagged `[cit-prior:<year>]` (a true-up of a prior year's tax): it is left out of what the year has accrued.
  booked: z.object({ debit: zMoney, credit: zMoney, balance: zMoney, priorYearTrueUps: zMoney }),
  // The part of the year-to-date estimate not yet credited to 3334 in the year (0 when the credits cover it): what the year-end entry would book (slice 2, journal-voucher request {cit: {year}}). The credits counted are those of
  // entries that still stand: an entry a reversal undid (whatever the reversal's date) is not an accrual. The card offers that entry for the fourth quarter of a year that has ended, when this is above 0; for any other quarter it is only this arithmetic.
  toBook: zMoney,
  notCounted: z.array(zCitNotCounted),
  // What a person entered for this year and for the year before (nothing known when there is no row): the card's form shows and edits them (slice 3 of #6774).
  inputs: z.object({ thisYear: zCitYearInputView, priorYear: zCitYearInputView }),
});
export type FinanceCitEstimate = z.infer<typeof zFinanceCitEstimate>;

// The coworker's explanation, at most two sentences (packages/agent cit-estimate.ts holds the same limits and the checks). ai: used (a text stands), off (no model), busy (too many calls), budget (the AI budget is spent), failed (the call failed or the text was refused). The text holds only
// figures, a rate and dates the worksheet shows; the worksheet works identically without it.
export const CIT_ESTIMATE_NOTE_MAX = 500;
export const zFinanceCitEstimateExplainAsk = zFinanceCitEstimateInput.extend({ lang: z.enum(['vi', 'en']).optional() });
export type FinanceCitEstimateExplainAsk = z.infer<typeof zFinanceCitEstimateExplainAsk>;
export const zCitEstimateExplanation = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  text: z.string().max(CIT_ESTIMATE_NOTE_MAX).nullable(),
});
export type CitEstimateExplanation = z.infer<typeof zCitEstimateExplanation>;
