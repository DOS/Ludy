// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { zId, zLocalizationPack } from './schemas.ts';

const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export const BOOKS_HEALTH_ITEM_KEYS = [
  'unmatched_bank_lines',
  'missing_purchase_invoices',
  'pending_proposals',
  'tax_risk_blockers',
  'month_close_readiness',
  'bank_balance_breaks',
  'negative_cash_days',
  'overdue_doc_requests',
] as const;

export const zBooksHealthItemKey = z.enum(BOOKS_HEALTH_ITEM_KEYS);
export type BooksHealthItemKey = z.infer<typeof zBooksHealthItemKey>;

export const BOOKS_HEALTH_HINT_CODES = [
  'healthy',
  'no_data',
  ...BOOKS_HEALTH_ITEM_KEYS,
] as const;

export const zBooksHealthHintCode = z.enum(BOOKS_HEALTH_HINT_CODES);
export type BooksHealthHintCode = z.infer<typeof zBooksHealthHintCode>;

export const BOOKS_HEALTH_BAND_VALUES = ['healthy', 'attention', 'critical', 'no_data'] as const;
export const zBooksHealthBand = z.enum(BOOKS_HEALTH_BAND_VALUES);
export type BooksHealthBand = z.infer<typeof zBooksHealthBand>;

export const zFinanceBooksHealthInput = z.object({
  month: zMonth.optional(),
  legalEntityId: zId.optional(),
  locale: z.enum(['en', 'vi']).optional(),
});

export type FinanceBooksHealthInput = z.infer<typeof zFinanceBooksHealthInput>;

export const zFinanceBooksHealthItem = z.object({
  key: zBooksHealthItemKey,
  count: z.number().int().nonnegative(),
  amountVnd: z.string().nullable(),
  severity: z.enum(['ok', 'warning', 'critical']),
  weightDeducted: z.number(),
  maxWeight: z.number().optional(),
  recoverablePoints: z.number().optional(),
});

export type FinanceBooksHealthItem = z.infer<typeof zFinanceBooksHealthItem>;

export const zFinanceBooksHealthResult = z.object({
  month: z.string(),
  legalEntityId: z.string(),
  purchasePeriod: z.string().nullable(),
  localizationPack: zLocalizationPack.optional(),
  bookCurrency: z.string().optional(),
  hasData: z.boolean().optional(),
  score: z.number(),
  band: zBooksHealthBand,
  items: z.array(zFinanceBooksHealthItem),
  priorityHint: z.object({
    kind: z.enum(['deterministic', 'ai']),
    text: z.string(),
    topKey: z.string().nullable(),
    hintCode: zBooksHealthHintCode.optional(),
  }),
  receivedPendingReview: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
});

export type FinanceBooksHealthResult = z.infer<typeof zFinanceBooksHealthResult>;
