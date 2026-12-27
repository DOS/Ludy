// General journal vouchers (issue #888): phiếu kế toán khác, NVK. A user enters a balanced entry by hand (an accrual,
// salaries, depreciation, a reclassification): a date, a reason and two or more lines, each on one account, debit or
// credit, with a party where the account is kept per party. It becomes a proposal that an owner or admin approves like
// any posting (R3, four-eyes, fresh MFA), and approving it numbers the voucher (NVK00001 ...) and posts its journal
// entry. The finance module decides every rule; the shapes here are shared with the SPA.
import { z } from 'zod';
import { CIT_RATE_FIRST_YEAR } from './finance-cit-estimate.ts';
import { JOURNAL_VOUCHER_MAX_LINES, zAccountCode, zCostObjectTag, zDepreciationHeldBack, zExchangeRate, zId, zJournalAmount, zJournalVoucherProposal, zLocalDate, zVatPeriod } from './schemas.ts';

// The proposal kind and the command its approval runs.
export const JOURNAL_VOUCHER_KIND = 'finance.journal_voucher';
export const JOURNAL_VOUCHER_COMMAND = 'finance.journal_voucher.record';

// One line as entered: exactly one of debit and credit is above zero (the module checks it).
export const zJournalVoucherLineRequest = z.object({
  account: zAccountCode,
  // The customer, vendor or other party; required on the accounts kept per party (131, 331).
  partyId: zId.nullable().optional(),
  debit: zJournalAmount,
  credit: zJournalAmount,
  // Diễn giải of the line; the voucher's reason when empty.
  memo: z.string().trim().max(300).optional(),
  // Optional costing dimension tag for project/contract/department P&L (#13187).
  costObject: zCostObjectTag.nullable().optional(),
});
export type JournalVoucherLineRequest = z.infer<typeof zJournalVoucherLineRequest>;

// What a user enters (kernel.proposal.request with command finance.journal_voucher.record).
export const zJournalVoucherRequest = z.object({
  // Ngày chứng từ: the voucher and its journal entry are dated on it.
  date: zLocalDate,
  // Diễn giải of the voucher.
  description: z.string().trim().min(1).max(300),
  lines: z.array(zJournalVoucherLineRequest).min(2).max(JOURNAL_VOUCHER_MAX_LINES),
  // The legal entity whose books it is for (#1280), as in zLegalEntityChoice.
  legalEntityId: zId.optional(),
});
export type JournalVoucherRequest = z.infer<typeof zJournalVoucherRequest>;

// The resolution of the surplus of a confirmed count of stock (#3712 slice 2a): the surplus waits on 3381 after the count is confirmed, and a person decides where it goes. Asked for
// through the same proposal command (finance.journal_voucher.record) with this input instead of lines: the server builds the voucher, Dr 3381 / Cr `account`, for the count's whole
// surplus. The amount is never sent; the account is one of the three below, and 331 names the supplier whose goods they were.
export const SURPLUS_ACCOUNTS = ['711', '3388', '331'] as const;
export type SurplusAccount = (typeof SURPLUS_ACCOUNTS)[number];
export const zSurplusResolutionRequest = z.strictObject({
  surplus: z.strictObject({ countId: zId, account: z.enum(SURPLUS_ACCOUNTS), partyId: zId.optional() }),
});
export type SurplusResolutionRequest = z.infer<typeof zSurplusResolutionRequest>;

// The year-end CIT entry (#6710, slice 2): asked for through the same proposal command (finance.journal_voucher.record) with this input instead of lines. The server builds the voucher from the books: Dr the CIT expense
// account of the year's books (821 under Circular 133, 82111 under Circular 99) / Cr 3334, dated 31 December, for the year's estimated CIT (finance.cit.estimate, the fourth quarter) less what 3334 already holds as credits
// dated in the year. The amount is never sent. Nothing is proposed when that is 0 or less; a year not ended, a locked period, a year already closed to 911 and a second entry for the entity and year are refused.
export const zCitProposalRequest = z.strictObject({
  cit: z.strictObject({ year: z.number().int().min(CIT_RATE_FIRST_YEAR).max(2100), legalEntityId: zId.optional() }),
});
export type CitProposalRequest = z.infer<typeof zCitProposalRequest>;

// Carrying last year's retained earnings from 4212 to 4211 at the start of the new fiscal year (#6765): asked for through the same proposal command (finance.journal_voucher.record) with this input instead of lines.
// The server reads the 4212 balance at the last day of `year` (the closed fiscal year) and builds ONE general journal voucher dated the first day of the next fiscal year: Dr 4212 / Cr 4211 for a profit, or Dr 4211 / Cr 4212 for a loss.
// Refused when the year has not ended, is not closed, is a household, has zero balance on 4212, or already has a non-reversed carry voucher or pending proposal for that year.
export const zCarryResultProposalRequest = z.strictObject({
  carryResult: z.strictObject({ year: z.number().int().min(2000).max(2100), legalEntityId: zId.optional() }),
});
export type CarryResultProposalRequest = z.infer<typeof zCarryResultProposalRequest>;

// The period-end offset of the input VAT against the output VAT (#6766 step 2): asked for through the same proposal command (finance.journal_voucher.record) with this input instead of lines. The server reads the balances
// of 133 (1331, 1332) and of 3331 (3331, 33311, never 33312, the VAT on imports) at the last day of `period` and builds ONE general journal voucher dated that day: Dr 3331 / Cr 133 for the smaller of the two balances.
// Refused when the period has not ended, its return is not marked filed, either balance is not above 0, or a non-reversed offset voucher or a pending proposal already stands for the period; recomputed at approval, so a
// balance that moved since the request is refused as stale. Nothing posts on its own: a person approves the proposal.
// Posting of a monthly ad invoice (#9174). Converts the foreign invoice amount to VND at the provided rate (or 1 if VND),
// and builds a two-line entry (Dr 6421/6418, Cr 331). Reverse for credit_memo.
export const zAdInvoicePostingRequest = z.strictObject({
  adInvoicePosting: z.strictObject({
    adInvoiceId: zId,
    rate: zExchangeRate.optional(),
    supplierPartyId: zId.optional(),
  }),
});
export type AdInvoicePostingRequest = z.infer<typeof zAdInvoicePostingRequest>;

export const zPreparedJournalVoucher = z.object({
  kind: z.literal(JOURNAL_VOUCHER_KIND),
  command: z.literal(JOURNAL_VOUCHER_COMMAND),
  title: z.string(),
  payload: zJournalVoucherProposal,
});
export type PreparedJournalVoucher = z.infer<typeof zPreparedJournalVoucher>;

export const zVatOffsetProposalRequest = z.strictObject({
  vatOffset: z.strictObject({ period: zVatPeriod, legalEntityId: zId.optional() }),
});
export type VatOffsetProposalRequest = z.infer<typeof zVatOffsetProposalRequest>;

// Foreign Contractor Tax (FCT — Circular 103/2014/TT-BTC, #8573 FCT-1) R3 posting on TK 33382:
// asked for through finance.journal_voucher.record with { fct: { assessmentId, date?, legalEntityId? } }.
// The server builds the balanced lines from the draft fct_assessment and entity books (TT133 6422 / TT99 6427,
// 1331 if deductible VAT, 331 with partyId for GROSS, Cr 33382 — never 3334 or 33311), tags the description
// with [fct:<assessmentId>], refuses duplicates, and atomically marks the assessment posted on approval.
export const zFctProposalRequest = z.strictObject({
  fct: z.strictObject({
    assessmentId: zId,
    date: zLocalDate.optional(),
    legalEntityId: zId.optional(),
  }),
});
export type FctProposalRequest = z.infer<typeof zFctProposalRequest>;

// A correction of the CIT of a PRIOR year (#6774), asked for through the same proposal command with this input instead of lines: the tax found when the year's return is filed, above what was accrued. The server builds
// the voucher, Dr the CIT expense account of the books on its date / Cr 3334, for the amount (a whole amount above 0, in dong), described with the tag `[cit-prior:<year>]` that makes the year's estimate leave it out of what
// the current year has accrued. The tag is reserved for this request: a voucher typed by hand with it is refused. The date is today unless given; it must fall in a year after `year`. A refund is an ordinary voucher.
export const CIT_TRUE_UP_FIRST_YEAR = 2020;
export const zCitTrueUpRequest = z.strictObject({
  citTrueUp: z.strictObject({
    year: z.number().int().min(CIT_TRUE_UP_FIRST_YEAR).max(2100),
    amount: z.string().regex(/^[1-9]\d{0,14}$/, 'whole amount in dong above 0'),
    date: zLocalDate.optional(),
    legalEntityId: zId.optional(),
  }),
});
export type CitTrueUpRequest = z.infer<typeof zCitTrueUpRequest>;

// NVK00001 and the like.
export function journalVoucherCode(number: number): string {
  return `NVK${String(number).padStart(5, '0')}`;
}

// Year-end closing (issue #889), kết chuyển: classes 5 to 8 to 911, then the year's result to 4212, as a general
// journal voucher dated the year's last day. A user names the year; the server builds every line from the ledger.
export const YEAR_CLOSING_COMMAND = 'finance.closing.record';
// Each legal entity closes its own books (#1280): legalEntityId as in zLegalEntityChoice.
export const zYearClosingRequest = z.object({ year: z.number().int().min(2000).max(2100), legalEntityId: zId.optional() });
export type YearClosingRequest = z.infer<typeof zYearClosingRequest>;
// The proposal (kind finance.journal_voucher, shown as one) with the year it closes.
export const zYearClosingProposal = zJournalVoucherProposal.extend({ closingYear: zYearClosingRequest.shape.year });
export type YearClosingProposal = z.infer<typeof zYearClosingProposal>;

// Monthly depreciation and allocation (#919): for one month, every fixed asset and prepaid cost of the register its
// schedule counts, Dr expense / Cr 214x or 242, as one general journal voucher dated the month's last day. A user names
// the month; the server builds the lines from the register.
export const DEPRECIATION_COMMAND = 'finance.depreciation.record';
export const zMonth = z.string().regex(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/, 'YYYY-MM');
// The register of one legal entity (#1280): legalEntityId as in zLegalEntityChoice.
export const zDepreciationRequest = z.object({ month: zMonth, legalEntityId: zId.optional() });
export type DepreciationRequest = z.infer<typeof zDepreciationRequest>;
// The proposal (kind finance.journal_voucher, shown as one) with the month and each asset's amount, which recording
// writes to ludy_finance.depreciation_line, plus any reversed months held back for ended assets (#6909).
export const zDepreciationProposal = zJournalVoucherProposal.extend({
  depreciationMonth: zMonth,
  assets: z.array(z.object({ assetId: zId, amount: zJournalAmount })).min(1).max(2000),
  heldBack: z.array(zDepreciationHeldBack).max(2000).optional(),
});
export type DepreciationProposal = z.infer<typeof zDepreciationProposal>;

export const zFinanceAdInvoicePostingStatusRequest = z.strictObject({
  adInvoiceIds: z.array(zId).max(200),
});
export type FinanceAdInvoicePostingStatusRequest = z.infer<typeof zFinanceAdInvoicePostingStatusRequest>;

export const zFinanceAdInvoicePostingStatusResult = z.record(
  zId,
  z.strictObject({
    status: z.enum(['unposted', 'proposing', 'posted']),
    proposalId: zId.optional(),
    journalVoucherId: zId.optional(),
    voucherCode: z.string().nullable().optional(),
  })
);
export type FinanceAdInvoicePostingStatusResult = z.infer<typeof zFinanceAdInvoicePostingStatusResult>;
