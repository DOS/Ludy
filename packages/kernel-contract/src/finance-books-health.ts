// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { zId } from './schemas.ts';

const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export const zFinanceBooksHealthInput = z.object({
  month: zMonth.optional(),
  legalEntityId: zId.optional(),
});

export type FinanceBooksHealthInput = z.infer<typeof zFinanceBooksHealthInput>;

export const zFinanceBooksHealthResult = z.object({
  month: z.string(),
  legalEntityId: z.string(),
  purchasePeriod: z.string().nullable(),
  score: z.number(),
  band: z.enum(['healthy', 'attention', 'critical']),
  items: z.array(z.object({
    key: z.enum(['unmatched_bank_lines', 'missing_purchase_invoices', 'pending_proposals', 'tax_risk_blockers', 'month_close_readiness']),
    count: z.number(),
    amountVnd: z.string().nullable(),
    severity: z.enum(['ok', 'warning', 'critical']),
    weightDeducted: z.number(),
  })),
  priorityHint: z.object({
    kind: z.enum(['deterministic', 'ai']),
    text: z.string(),
    topKey: z.string().nullable(),
  }),
  receivedPendingReview: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
});

export type FinanceBooksHealthResult = z.infer<typeof zFinanceBooksHealthResult>;
