// SPDX-License-Identifier: AGPL-3.0-only
// What an original (XML) that arrived after its invoice was posted says differently from the posted document, and the finance
// coworker's words on it (#2376, part B of #2335). `originals.explain` reads the stored posted proposal in the caller's own context
// (the Inbox's visibility: another org or an entity outside the caller's scope is not found), computes every figure in code from the
// posted document and the original's own reading, and shows them as data: the card words them in fixed copy. `note` is the model's
// wording of what the difference means, in at most three sentences with no digit; it never carries a figure, never changes the books
// and has no action. The model is told closed codes only (which totals differ and in which direction, whether the lines line up, the
// signature state), never an amount or a word of the original.
import { z } from 'zod';
import { zId, zLocalDate, zMoney, zProposalSignature } from './schemas.ts';

export const zOriginalExplainAsk = z.strictObject({ proposalId: zId, lang: z.enum(['vi', 'en']).optional() });
export type OriginalExplainAsk = z.infer<typeof zOriginalExplainAsk>;

export const zOriginalFieldDifference = z.strictObject({
  field: z.enum(['subtotal', 'vat', 'total']),
  // The posted amount, null when the document kept none in the original's currency.
  posted: zMoney.nullable(),
  read: zMoney,
  // The original's amount minus the posted one; null when `posted` is.
  delta: zMoney.nullable(),
});

export const zOriginalLineDifference = z.strictObject({ lineNo: z.number().int().nonnegative(), posted: zMoney, read: zMoney, delta: zMoney });

export const zOriginalDifference = z.strictObject({
  currency: z.strictObject({ posted: z.string().max(10), read: z.string().max(10) }).nullable(),
  // The currency every amount below is in: the posted document's own (dong, or the foreign currency an invoice in one is compared in).
  currencyCode: z.string().max(10),
  fields: z.array(zOriginalFieldDifference).max(3),
  // same_count: the same line numbers on both sides, `lines` lists the ones that differ; count: the line numbers are not the same; not_compared: a foreign-currency invoice.
  linesComparison: z.enum(['same_count', 'count', 'not_compared']),
  lineCounts: z.strictObject({ posted: z.number().int().nonnegative(), read: z.number().int().nonnegative() }).nullable(),
  lines: z.array(zOriginalLineDifference).max(1000),
});
export type OriginalDifferenceView = z.infer<typeof zOriginalDifference>;

export const zOriginalExplained = z.strictObject({
  fileId: zId,
  filename: z.string().max(300),
  receivedAt: z.string().max(40),
  // The comparison at the time the original was attached (`extraction.original_differs`): what raised the notification.
  differs: z.boolean(),
  signature: zProposalSignature.nullable(),
  // Null when the original's reading cannot be compared any more (its stored reading is not an invoice this version understands).
  difference: zOriginalDifference.nullable(),
});

export const zOriginalExplain = z.strictObject({
  // used: the model's words are in `note`; off: no model, or nothing to word; busy: asked too often; budget: the AI budget is spent or the finance coworker is stopped (the meter refuses both at its reserve); failed: a failed call or a refused text.
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  // The originals that arrived after the posting, those that differ or are not verified first, at most 20 (as the proposal's `originals`).
  originals: z.array(zOriginalExplained).max(20),
  // The model's wording of what the differences mean, in at most three sentences with no digit; empty unless `ai` is `used`.
  note: z.string().max(480),
});
export type OriginalExplain = z.infer<typeof zOriginalExplain>;

// What a person may do about an original that differs from, or is not verified against, its posted invoice (#2376 B2), decided by code from the stored rows and offered only where the existing
// commands allow it: the posting is reversed (finance.journal.reverse, asked through inbox.request and approved like any posting, which also voids the document) and then the original is read again
// (kernel.file.reextract), which makes a new pending proposal from the original. Nothing here posts or changes anything; each step is a command a person presses.
//   can_reverse       the posting may be reversed: `entryId` is its entry, `entryDate` the entry's date (a reversal is never dated before it)
//   reversal_pending  a reversal of the entry waits for approval: its proposal
//   locked            the invoice's date is in a locked period: no button, the accountant decides how to correct it
//   declared          the VAT return of the period the invoice declares in is marked filed: no button, the accountant decides how to correct it (a supplementary declaration included)
//   cannot            the posting has no entry to reverse that this screen knows of: no button, the accountant decides
//   voided            the posting was reversed (the document is voided): each original that needs a look can be read again; `rereadProposalId` is the proposal that reading made, when there is one
export const zOriginalRemedy = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('can_reverse'), entryId: zId, entryDate: zLocalDate }),
  z.strictObject({ state: z.literal('reversal_pending'), reversalProposalId: zId }),
  z.strictObject({ state: z.literal('locked'), lockedThrough: zLocalDate }),
  z.strictObject({ state: z.literal('declared'), period: z.string().max(10) }),
  z.strictObject({ state: z.literal('cannot') }),
  z.strictObject({
    state: z.literal('voided'),
    originals: z.array(z.strictObject({ fileId: zId, filename: z.string().max(300), rereadProposalId: zId.nullable() })).max(20),
  }),
]);
export type OriginalRemedy = z.infer<typeof zOriginalRemedy>;
