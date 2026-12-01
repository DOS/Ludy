// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's plain-words note beside the VAT return worksheet (form 01/GTGT) of a period (#5422). The note is written from CLOSED FACTS the server derives by code from the result of
// finance.vat.period (which sides have invoices, which rates and invoice warnings are present, where [22] came from, whether the return is marked filed, whether a supplementary block exists):
// no amount, count, date, invoice number, name or typed text reaches the model, and the note states no figure. Read-only: it stores nothing and decides nothing.
import { z } from 'zod';
import { zId, zVatPeriod } from './schemas.ts';

// How the person chose [25] for the exported file (the screen's "Cách tính"): left at zero, all of [24], or [24] less the VAT set aside for want of proof of non-cash payment. An enum, never an amount.
export const VAT_WORKING_DEDUCT_CHOICES = ['none', 'all', 'suggested'] as const;

// What the note is asked for: the period and entity, the person's own choices on the screen as enums (never a typed amount), and the language of the note.
export const zVatWorkingExplainAsk = z.strictObject({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  deduct: z.enum(VAT_WORKING_DEDUCT_CHOICES).optional(),
  // The person typed another amount in [22] than the one filled in from the previous return.
  carryEdited: z.boolean().optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type VatWorkingExplainAsk = z.infer<typeof zVatWorkingExplainAsk>;

// ai: used (a note came back and passed the check), off (the deployment has no model), busy (too many asks at once), budget (the org's AI budget of the month is spent), failed (the call failed or its
// text was refused), quiet (nothing to say: no invoice, no supplementary block, no late sale, no flag). Without text the screen shows no note and the worksheet is unchanged.
export const zVatWorkingExplanation = z.strictObject({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'quiet']),
  text: z.string().max(1100).nullable(),
});
export type VatWorkingExplanation = z.infer<typeof zVatWorkingExplanation>;

// The part of a finance.vat.period result the closed facts are derived from (the report passes as is; a test plants one with names and amounts to prove none of them travels).
interface VatWorkingSide {
  available: boolean;
  documents: ReadonlyArray<{ warnings: ReadonlyArray<string> }>;
  totals: { byRate: ReadonlyArray<{ rate: string }> };
}
export interface VatWorkingSource {
  period: { kind: 'month' | 'quarter' };
  input: VatWorkingSide;
  output: VatWorkingSide;
  supplementary: { documents: ReadonlyArray<{ warnings: ReadonlyArray<string> }>; totals: { byRate: ReadonlyArray<{ rate: string }> } };
  lateSales: ReadonlyArray<unknown>;
  paymentChecks: { items: ReadonlyArray<{ mark: { outcome: string } | null }>; unchecked: number };
  carryForward: { previous: { source: 'entered' | 'computed' } | null };
  filed: { source: 'entered' | 'computed' } | null;
}
