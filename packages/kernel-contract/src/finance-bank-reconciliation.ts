// SPDX-License-Identifier: AGPL-3.0-only
// Bank reconciliation ROI and statement memo quality (#14426), read by the Bank screen and by the brief Vy reports.
// Counts, rates and seconds only: no memo text, party, account number or line id leaves the query.
// This file imports nothing but zod, because schemas.ts (which most contract files import) reads the brief from it.
import { z } from 'zod';

const zCount = z.number().int().nonnegative();
const zRatePct = z.number().min(0).max(100).nullable();
const zWindowDays = z.union([z.literal(30), z.literal(60), z.literal(90)]);

// What to fix first, by the largest group of lines that fell out of the clean group; null when none did.
export const BANK_MEMO_GUIDANCE = ['add_reference', 'name_one_party', 'record_invoice', 'check_duplicate', 'add_party', 'book_outgoing'] as const;
export const zBankMemoGuidance = z.enum(BANK_MEMO_GUIDANCE);
export type BankMemoGuidance = z.infer<typeof zBankMemoGuidance>;

export const zBankReconciliationSummaryInput = z.object({
  legalEntityId: z.uuid().optional(),
  windowDays: zWindowDays.optional(),
});

// The keys are BANK_LOOK_WHY (bank-statement.ts).
export const zBankLookBreakdown = z.strictObject({ several: zCount, weak: zCount, no_invoice: zCount, duplicate: zCount });
export type BankLookBreakdown = z.infer<typeof zBankLookBreakdown>;

export const zBankReconciliationSummary = z.strictObject({
  legalEntityId: z.uuid(),
  windowDays: zWindowDays,
  // Lines imported in the window: open (nothing settles them), proposed (a voucher waits for approval) and reconciled.
  totalLines: zCount,
  openCount: zCount,
  proposedCount: zCount,
  reconciledCount: zCount,
  // Clean lines among the open and the reconciled ones.
  cleanCount: zCount,
  autoMatchRatePct: zRatePct,
  // Open lines that need a look, by the first reason; noCandidateCount: open lines the matcher found no party for.
  lookCount: zCount,
  look: zBankLookBreakdown,
  noCandidateCount: zCount,
  // Lines on which a person took or refused a suggestion read from the memo (reminder, tax code, invoice, name), and how the refused ones went.
  suggestionDecidedCount: zCount,
  overriddenCount: zCount,
  rejectedCount: zCount,
  reversedCount: zCount,
  falseMatchRatePct: zRatePct,
  // Reconciled lines that were not clean and that a person made a voucher for, and the median time from import to the voucher.
  exceptionsHandledCount: zCount,
  medianExceptionSeconds: zCount.nullable(),
  // Reconciled lines whose party the deterministic matcher found: no model picks a match.
  zeroAiMatchedCount: zCount,
  zeroAiMatchRatePct: zRatePct,
  // The bank-line AI features' cost in the deployment's AI price unit, decimal strings. The cost is metered per org, so it is
  // visible only to an owner or admin who sees the whole org, and only when the org has one legal entity.
  aiCost: z.strictObject({ visible: z.boolean(), calls: zCount.nullable(), total: z.string().nullable(), perReconciledLine: z.string().nullable() }),
  memo: z.strictObject({
    // Lines naming neither an invoice number nor a tax code, among all lines and among the open exceptions.
    missingReferenceCount: zCount,
    missingReferencePct: zRatePct,
    exceptionsMissingReferenceCount: zCount,
    guidance: zBankMemoGuidance.nullable(),
  }),
  // More lines than one read takes: the figures are those of the newest lines.
  truncated: z.boolean(),
});
export type BankReconciliationSummary = z.infer<typeof zBankReconciliationSummary>;

// The part Vy reports with the unmatched-lines pack.
export const zBankReconciliationBrief = z.strictObject({
  windowDays: zWindowDays,
  totalLines: zCount,
  reconciledCount: zCount,
  autoMatchRatePct: zRatePct,
  falseMatchRatePct: zRatePct,
  medianExceptionSeconds: zCount.nullable(),
  zeroAiMatchRatePct: zRatePct,
  look: zBankLookBreakdown,
  noCandidateCount: zCount,
  missingReferencePct: zRatePct,
  guidance: zBankMemoGuidance.nullable(),
  truncated: z.boolean(),
});
export type BankReconciliationBrief = z.infer<typeof zBankReconciliationBrief>;
