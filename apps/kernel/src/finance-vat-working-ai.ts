// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's plain-words note beside the VAT return worksheet (01/GTGT) of a period (#5422), on the API side. finance.vat.period runs in the member's own transaction and computes every
// figure and status; the closed facts are derived from its result here by code (which sides have invoices, which rates and invoice warnings are present, where [22] came from, whether the return is
// marked filed, whether a supplementary block exists), and the model call then runs outside any transaction, through the AI budget meter (the request's AI scope names the org and the member). The
// model is never told an amount, count, date, invoice number, name, tax code or any text a person typed, and its text is checked against those facts before it returns (packages/agent vat-working.ts).
//
// The note is read, never written: nothing here stores a text, declares, posts or files anything, and it is not a command; a person reads the figures and files the return. With no model, the AI budget
// spent, the member's calls too frequent, nothing to say, a failed call or a refused text, the answer names the state (`ai`) with no text and the worksheet works identically. An answer is kept for a while
// by its facts. A failure is named, never quoted.
import { AiBudgetExhaustedError, VAT_WORKING_RATES, VAT_WORKING_WARNINGS, vatWorkingFactsText, vatWorkingQuiet, type InboxReader, type VatWorkingFacts } from '@ludy/agent';
import type { VatWorkingExplainAsk, VatWorkingExplanation, VatWorkingSource } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface VatWorkingAi {
  reader: Pick<InboxReader, 'vatWorkingNote'> | null;
  budget: DraftBudget;
  // Notes by org, entity, language and facts, with the time they were written; null text is a refusal, kept shorter so the same refused facts do not pay for the model again on every refetch.
  kept: Map<string, { text: string | null; at: number }>;
}

export const VAT_WORKING_KEEP_MS = 30 * 60 * 1000;
export const VAT_WORKING_REFUSED_KEEP_MS = 5 * 60 * 1000;
export const VAT_WORKING_KEEP_MAX = 200;

export function vatWorkingAi(reader: VatWorkingAi['reader'], budget: DraftBudget): VatWorkingAi {
  return { reader, budget, kept: new Map() };
}

// What the person chose on the screen, as enums and flags only.
export type VatWorkingChoice = Pick<VatWorkingExplainAsk, 'deduct' | 'carryEdited'>;

/** The closed facts a note is written from: booleans and enums derived from the working, with no amount, count, date, invoice number, name or typed text. */
export function vatWorkingFacts(report: VatWorkingSource, choice: VatWorkingChoice, language: 'vi' | 'en'): VatWorkingFacts {
  // The rates are those of the SALES (the sales lines of the form follow them; the purchase lines are always shown); the flags are those of any invoice.
  const rates = new Set<string>();
  const warnings = new Set<string>();
  for (const side of [report.output, report.supplementary]) for (const row of side.totals.byRate) rates.add(row.rate);
  for (const side of [report.input, report.output, report.supplementary]) for (const document of side.documents) for (const warning of document.warnings) warnings.add(warning);
  return {
    language,
    kind: report.period.kind,
    hasInput: report.input.documents.length > 0,
    hasOutput: report.output.documents.length > 0,
    outputAvailable: report.output.available,
    rates: VAT_WORKING_RATES.filter((rate) => rates.has(rate)),
    warnings: VAT_WORKING_WARNINGS.filter((warning) => warnings.has(warning)),
    carry: report.carryForward.previous ? report.carryForward.previous.source : 'missing',
    carryEdited: choice.carryEdited === true,
    filed: report.filed ? report.filed.source : 'none',
    supplementary: report.supplementary.documents.length > 0,
    lateSalesHere: report.lateSales.length > 0,
    unchecked: report.paymentChecks.unchecked > 0,
    setAside: report.paymentChecks.items.some((item) => item.mark?.outcome === 'not_deductible'),
    deduct: choice.deduct ?? 'none',
  };
}

function keep(ai: VatWorkingAi, key: string, text: string | null, at: number): void {
  if (ai.kept.size >= VAT_WORKING_KEEP_MAX) ai.kept.delete(ai.kept.keys().next().value as string);
  ai.kept.delete(key);
  ai.kept.set(key, { text, at });
}

export async function explainVatWorking(
  ai: VatWorkingAi,
  orgId: string,
  userId: string,
  legalEntityId: string | undefined,
  report: VatWorkingSource,
  choice: VatWorkingChoice,
  language: 'vi' | 'en',
  now: () => number = Date.now,
): Promise<VatWorkingExplanation> {
  const answer = (state: VatWorkingExplanation['ai'], text: string | null = null): VatWorkingExplanation => ({ ai: state, text });
  if (!ai.reader) return answer('off');
  const facts = vatWorkingFacts(report, choice, language);
  if (vatWorkingQuiet(facts)) return answer('quiet');
  const key = `${orgId}\n${legalEntityId ?? ''}\n${language}\n${vatWorkingFactsText(facts)}`;
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < (hit.text === null ? VAT_WORKING_REFUSED_KEEP_MS : VAT_WORKING_KEEP_MS)) return hit.text === null ? answer('failed') : answer('used', hit.text);
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.vatWorkingNote(facts);
    if (result.kind === 'none') {
      console.error(`[finance-vat-working-ai] note refused: ${result.code}`);
      keep(ai, key, null, now());
      return answer('failed');
    }
    keep(ai, key, result.text, now());
    return answer('used', result.text);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[finance-vat-working-ai] note failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
