// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral External Accountant Period Review & Query Hub contracts (Wave 25-6, issue #12905).
import { z } from 'zod';
import { zBooksHealthBand } from './finance-books-health.ts';
import { zTaxRiskBand } from './finance-month-end.ts';
import { zLocalizationPack } from './localization-pack.ts';
import { zId } from './schemas.ts';

export const PERIOD_REVIEW_QUERY_STATUS_VALUES = ['open', 'answered', 'resolved'] as const;
export const zPeriodReviewQueryStatus = z.enum(PERIOD_REVIEW_QUERY_STATUS_VALUES);
export type PeriodReviewQueryStatusContract = z.infer<typeof zPeriodReviewQueryStatus>;

export const PERIOD_REVIEW_SIGNOFF_STATUS_VALUES = ['in_review', 'needs_changes', 'ready_for_filing'] as const;
export const zPeriodReviewSignoffStatus = z.enum(PERIOD_REVIEW_SIGNOFF_STATUS_VALUES);
export type PeriodReviewSignoffStatusContract = z.infer<typeof zPeriodReviewSignoffStatus>;

export const zPeriodReviewPeriodYm = z.string().regex(/^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/, 'Invalid YYYY-MM period');

export const zPeriodReviewReply = z.object({
  id: z.string(),
  authorUserId: zId,
  authorRole: z.string(),
  body: z.string(),
  createdAt: z.string(),
});
export type PeriodReviewReplyContract = z.infer<typeof zPeriodReviewReply>;

export const zPeriodReviewQueryRow = z.object({
  id: zId,
  legalEntityId: zId,
  periodYm: zPeriodReviewPeriodYm,
  voucherId: zId.nullable(),
  bankLineId: zId.nullable(),
  status: zPeriodReviewQueryStatus,
  subject: z.string(),
  question: z.string().nullable(),
  replies: z.array(zPeriodReviewReply),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
  resolvedBy: zId.nullable(),
  resolvedAt: z.string().nullable(),
});
export type PeriodReviewQueryRow = z.infer<typeof zPeriodReviewQueryRow>;

export const zPeriodReviewSignoffView = z.object({
  id: zId,
  legalEntityId: zId,
  periodYm: zPeriodReviewPeriodYm,
  status: zPeriodReviewSignoffStatus,
  reviewerUserId: zId,
  reviewerRole: z.string().nullable(),
  notes: z.string().nullable(),
  signedAt: z.string(),
  updatedAt: z.string(),
});
export type PeriodReviewSignoffView = z.infer<typeof zPeriodReviewSignoffView>;

export const zPeriodReviewSummaryInput = z.object({
  periodYm: zPeriodReviewPeriodYm.optional(),
  legalEntityId: zId.optional(),
  locale: z.enum(['en', 'vi']).optional(),
});
export type PeriodReviewSummaryInput = z.infer<typeof zPeriodReviewSummaryInput>;

export const zPeriodReviewRecentVoucher = z.object({
  id: zId,
  entryDate: z.string(),
  description: z.string(),
  sourceType: z.string(),
});
export type PeriodReviewRecentVoucher = z.infer<typeof zPeriodReviewRecentVoucher>;

export const zPeriodReviewRecentBankLine = z.object({
  id: zId,
  valueDate: z.string(),
  description: z.string(),
  amount: z.string(),
});
export type PeriodReviewRecentBankLine = z.infer<typeof zPeriodReviewRecentBankLine>;

export const zPeriodReviewSummaryOut = z.object({
  periodYm: zPeriodReviewPeriodYm,
  legalEntityId: zId,
  localizationPack: zLocalizationPack,
  bookCurrency: z.string(),
  canWriteQueries: z.boolean(),
  canSignOff: z.boolean(),
  booksHealth: z.object({
    score: z.number().int().min(0).max(100),
    band: zBooksHealthBand,
    priorityHintText: z.string(),
    overdueDocRequests: z.number().int().nonnegative(),
    receivedPendingReview: z.number().int().nonnegative(),
  }),
  taxRisk: z.object({
    applicable: z.boolean(),
    band: zTaxRiskBand.nullable(),
    hardBlockerCount: z.number().int().nonnegative(),
    highCount: z.number().int().nonnegative(),
    mediumCount: z.number().int().nonnegative(),
    totalFindings: z.number().int().nonnegative(),
  }),
  documentRequests: z.object({
    total: z.number().int().nonnegative(),
    openCount: z.number().int().nonnegative(),
    overdueCount: z.number().int().nonnegative(),
    receivedPendingReview: z.number().int().nonnegative(),
    completedCount: z.number().int().nonnegative(),
  }),
  queryCounts: z.object({
    open: z.number().int().nonnegative(),
    answered: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  queries: z.array(zPeriodReviewQueryRow),
  signoff: zPeriodReviewSignoffView.nullable(),
  recentVouchers: z.array(zPeriodReviewRecentVoucher),
  recentBankLines: z.array(zPeriodReviewRecentBankLine),
});
export type PeriodReviewSummaryOut = z.infer<typeof zPeriodReviewSummaryOut>;

export const zPeriodReviewQueryCreateInput = z.object({
  periodYm: zPeriodReviewPeriodYm,
  legalEntityId: zId.optional(),
  voucherId: zId.optional().nullable(),
  bankLineId: zId.optional().nullable(),
  subject: z.string().trim().min(1).max(240),
  question: z.string().trim().min(1).max(4000).optional().nullable(),
});
export type PeriodReviewQueryCreateInput = z.infer<typeof zPeriodReviewQueryCreateInput>;

export const zPeriodReviewQueryReplyInput = z.object({
  queryId: zId,
  legalEntityId: zId.optional(),
  body: z.string().trim().min(1).max(4000),
});
export type PeriodReviewQueryReplyInput = z.infer<typeof zPeriodReviewQueryReplyInput>;

export const zPeriodReviewQueryResolveInput = z.object({
  queryId: zId,
  legalEntityId: zId.optional(),
  reopen: z.boolean().optional(),
});
export type PeriodReviewQueryResolveInput = z.infer<typeof zPeriodReviewQueryResolveInput>;

export const zPeriodReviewSignoffSetInput = z.object({
  periodYm: zPeriodReviewPeriodYm,
  legalEntityId: zId.optional(),
  status: zPeriodReviewSignoffStatus,
  notes: z.string().trim().max(2000).optional().nullable(),
});
export type PeriodReviewSignoffSetInput = z.infer<typeof zPeriodReviewSignoffSetInput>;
