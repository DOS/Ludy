// SPDX-License-Identifier: AGPL-3.0-only
// The overdue receivables of a company by invoice, for the year-end review of doubtful debts (#6881). Read only: Ludy posts nothing and fixes no provision; a person (the accountant) decides which debts to provide for.
// The bands are those of Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. a (read in the VCCI full-text copy; the official texts were not reachable), counted in whole months from the due date, and the share of each band is
// a REFERENCE for the reader: the screen says so and says it waits for the accountant (#61), so no figure here is a booked or deductible provision.
import { z } from 'zod';
import { CASH_FORECAST_DOCUMENTS_MAX } from './finance-cash-forecast.ts';
import { zBaseCurrency, zId, zLocalDate, zLocalizationPack, zMoney } from './schemas.ts';

// not_due: not past the due date. under_6_months: past it by at least a day and less than six months (no provision in the circular). The rest are the circular's bands of whole months overdue.
export const RECEIVABLE_REVIEW_BANDS = ['not_due', 'under_6_months', 'months_6_to_12', 'years_1_to_2', 'years_2_to_3', 'years_3_plus'] as const;
export type ReceivableReviewBand = (typeof RECEIVABLE_REVIEW_BANDS)[number];

// The most invoice rows one answer lists (the largest amounts first among those past due); `truncated` says more were left out.
export const RECEIVABLE_REVIEW_ROWS_MAX = 300;

export const zReceivableReviewInput = z.strictObject({
  // The day the review is read at; never after today (a later day is today). Left out: today.
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  // How many invoice rows to list, at most the invoices one read holds; left out, the card's RECEIVABLE_REVIEW_ROWS_MAX. Only the Excel export asks for more.
  rows: z.number().int().min(1).max(CASH_FORECAST_DOCUMENTS_MAX).optional(),
});
export type ReceivableReviewInput = z.infer<typeof zReceivableReviewInput>;

const zReceivableReviewInvoice = z.strictObject({
  documentId: zId,
  partyId: zId,
  partyName: z.string().max(300),
  series: z.string(),
  number: z.string(),
  date: zLocalDate,
  dueDate: zLocalDate,
  amountDue: zMoney,
  daysOverdue: z.number().int(),
  // Whole months past the due date (calendar months), 0 while under a month.
  monthsOverdue: z.number().int().min(0),
  band: z.enum(RECEIVABLE_REVIEW_BANDS),
  // An invoice entered behind the opening balance (#6898, #6920): no e-invoice series, worded as the opening balance in the card and Excel export.
  opening: z.boolean().optional(),
  // Optional customer collection-pause date (YYYY-MM-DD, inclusive; #12688) so Follow-Up Priority Queue never escalates paused payment plans.
  pausedUntil: zLocalDate.nullable().optional(),
});

const zReceivableReviewBand = z.strictObject({
  band: z.enum(RECEIVABLE_REVIEW_BANDS),
  count: z.number().int().min(0),
  amount: zMoney,
  // The circular's share of the band as a whole percent string ("30"), null where the circular sets none (not due, under six months).
  referencePercent: z.string().nullable(),
  // amount x referencePercent, a decimal string; null with referencePercent. A reference, never a booked provision.
  referenceAmount: zMoney.nullable(),
});

export const zReceivableReview = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId,
  // Backward-compatible book currency and localization pack (#12571) so Global orgs get currency-accurate working papers and international allowance framing.
  currency: zBaseCurrency.optional(),
  localizationPack: zLocalizationPack.optional(),
  bands: z.array(zReceivableReviewBand),
  // Past due, by amount, largest first: at most `rows` of the input, else RECEIVABLE_REVIEW_ROWS_MAX.
  invoices: z.array(zReceivableReviewInvoice),
  overdueTotal: zMoney,
  referenceTotal: zMoney,
  // The 131 balance no invoice covers: it has no due date and is in no band.
  undated: zMoney,
  // A bound of the read was hit, or more rows than the list holds exist: the bands cover what was read, the list its largest.
  truncated: z.boolean(),
});
export type ReceivableReview = z.infer<typeof zReceivableReview>;
