// SPDX-License-Identifier: AGPL-3.0-only
// Bank reconciliation ROI and statement memo quality (#14426). Pure and deterministic, with no model call: the query
// (bank-reconciliation.ts) reads the lines and runs the matcher, and this counts what came of them.
import type { BankLookBreakdown, BankLookWhy, BankMatchReason, BankMemoGuidance } from '@ludy/kernel-contract';
import { Decimal, parseTaxCode } from '@ludy/l10n-vn';
import { CLEAN_REASONS } from './bank-groups.ts';
import { taxCodesIn } from './bank-match.ts';
import { foldVietnamese } from './portal-status.ts';
import { hasLdyInvoiceTag } from './vietqr-collection.ts';

// The reasons the memo's own text gives: the only suggestions the false-match rate counts, taken or refused. A settled line
// is matched again without the learned rules (its own voucher may have taught one), so refusing one of those cannot be seen.
export const TEXT_REASONS: readonly BankMatchReason[] = ['reminder', 'tax_code', 'invoice', 'name'];

// "HD 0000123", "hóa đơn số 123", "INV-123", "HD 1C26TAA 123": a word for invoice, then its number (at most 8 digits
// after the zeros, so a phone or account number is not one).
const INVOICE_WORD = /(?<![A-Z0-9])(?:SO ?)?(?:HOA ?DON|HDDT|HD|INVOICE|INV)(?: ?(?:SO|NO|NUMBER))?[\s.:#_/-]*(?:[12]?[CK]\d{2}[A-Z]{3}[\s_/-]*)?0*[1-9]\d{0,7}(?!\d)/;
// An invoice series (C26TAA, 1C26TAA) followed by a number.
const INVOICE_SERIES = /(?<![A-Z0-9])[12]?[CK]\d{2}[A-Z]{3}[\s_/-]*0*[1-9]\d{0,7}(?!\d)/;

// Whether a memo names an invoice number or a tax code. Ten digits count as a tax code only when the check digit holds:
// a phone number has ten digits too.
export function hasStructuredReference(memo: string): boolean {
  if (hasLdyInvoiceTag(memo)) return true;
  if (taxCodesIn(memo).some((code) => parseTaxCode(code)?.checksumValid === true)) return true;
  const text = foldVietnamese(memo).toUpperCase();
  return INVOICE_WORD.test(text) || INVOICE_SERIES.test(text);
}

export interface MatchRecord {
  kind: 'suggested' | 'manual';
  reason?: BankMatchReason | undefined;
  invoice?: { series: string; number: string } | undefined;
}

export interface Rematch {
  partyId: string;
  reason: BankMatchReason;
  invoice?: { series: string; number: string } | undefined;
}

// A settled line that took the suggestion for what the memo names, with its invoice: what the clean group asks for.
export const settledClean = (match: MatchRecord | null): boolean =>
  match?.kind === 'suggested' && match.reason !== undefined && CLEAN_REASONS.includes(match.reason) && match.invoice !== undefined;

// Whether the person settled the line with another party or invoice than the matcher reads in the memo. A line settled
// with no party (a bank fee, an expense) is not counted: nothing says the person refused a suggestion.
export function overrodeSuggestion(match: MatchRecord | null, partyId: string | null, rematch: Rematch | null): boolean {
  if (!match || !rematch || !partyId || !TEXT_REASONS.includes(rematch.reason)) return false;
  if (match.kind === 'manual') return rematch.partyId !== partyId;
  if (rematch.partyId !== partyId || !match.invoice || !rematch.invoice) return false;
  return match.invoice.series !== rematch.invoice.series || match.invoice.number !== rematch.invoice.number;
}

// Whether a stored suggestion is one the false-match rate counts.
export const isTextSuggestion = (match: MatchRecord | null): boolean => match?.kind === 'suggested' && match.reason !== undefined && TEXT_REASONS.includes(match.reason);

export interface ReconciliationLine {
  state: 'open' | 'proposed' | 'reconciled';
  // Money in: only then can the payer be asked to write a better memo.
  inflow: boolean;
  memoHasReference: boolean;
  // An open line's group; `none` when the matcher found no party for it. Null for a line that is not open.
  group: 'clean' | 'none' | BankLookWhy | null;
  // How a reconciled line was settled. Null for a line that is not reconciled, and for a voucher with no record of it.
  match: MatchRecord | null;
  // From import to the voucher a person made for the line; null when another flow settled it (payroll, a transfer pair, a payout).
  secondsToSettle: number | null;
  // A person settled the line another way than suggested, reversed a voucher that took the suggestion, or rejected one.
  overridden: boolean;
  reversed: boolean;
  rejected: boolean;
}

export interface ReconciliationMetrics {
  totalLines: number;
  openCount: number;
  proposedCount: number;
  reconciledCount: number;
  cleanCount: number;
  autoMatchRatePct: number | null;
  lookCount: number;
  look: BankLookBreakdown;
  noCandidateCount: number;
  suggestionDecidedCount: number;
  overriddenCount: number;
  rejectedCount: number;
  reversedCount: number;
  falseMatchRatePct: number | null;
  exceptionsHandledCount: number;
  medianExceptionSeconds: number | null;
  zeroAiMatchedCount: number;
  zeroAiMatchRatePct: number | null;
  memo: { missingReferenceCount: number; missingReferencePct: number | null; exceptionsMissingReferenceCount: number; guidance: BankMemoGuidance | null };
}

const ratePct = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 1000) / 10);

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const right = sorted[mid] as number;
  return sorted.length % 2 === 1 ? right : Math.round(((sorted[mid - 1] as number) + right) / 2);
}

interface GuidanceFacts {
  look: BankLookBreakdown;
  noCandidateIn: number;
  noCandidateOut: number;
  weakOut: number;
  // Money-in exceptions whose memo names no invoice or tax code.
  missingReferenceIn: number;
}

// The first thing to fix: the payers' memos when at least half of the exceptions are money in with no reference, else the largest group.
function guidanceOf({ look, noCandidateIn, noCandidateOut, weakOut, missingReferenceIn }: GuidanceFacts): BankMemoGuidance | null {
  const exceptions = look.several + look.weak + look.no_invoice + look.duplicate + noCandidateIn + noCandidateOut;
  if (exceptions === 0) return null;
  if (missingReferenceIn * 2 >= exceptions) return 'add_reference';
  const groups: Array<[BankMemoGuidance, number]> = [
    ['check_duplicate', look.duplicate],
    ['record_invoice', look.no_invoice + weakOut],
    ['name_one_party', look.several],
    ['add_reference', look.weak - weakOut],
    ['add_party', noCandidateIn],
    ['book_outgoing', noCandidateOut],
  ];
  return groups.reduce((top, group) => (group[1] > top[1] ? group : top))[0];
}

export function computeReconciliationMetrics(lines: readonly ReconciliationLine[]): ReconciliationMetrics {
  const look: BankLookBreakdown = { several: 0, weak: 0, no_invoice: 0, duplicate: 0 };
  let openCount = 0;
  let proposedCount = 0;
  let reconciledCount = 0;
  let cleanCount = 0;
  let noCandidateCount = 0;
  let noCandidateOut = 0;
  let weakOut = 0;
  let missingReferenceIn = 0;
  let accepted = 0;
  let overriddenCount = 0;
  let rejectedCount = 0;
  let reversedCount = 0;
  let zeroAiMatchedCount = 0;
  let missingReferenceCount = 0;
  let exceptionsMissingReferenceCount = 0;
  const exceptionSeconds: number[] = [];

  for (const line of lines) {
    if (!line.memoHasReference) missingReferenceCount += 1;
    if (line.state === 'open') {
      openCount += 1;
      if (line.group === 'clean') cleanCount += 1;
      else {
        if (line.group === 'none' || line.group === null) {
          noCandidateCount += 1;
          if (!line.inflow) noCandidateOut += 1;
        } else {
          look[line.group] += 1;
          if (line.group === 'weak' && !line.inflow) weakOut += 1;
        }
        if (!line.memoHasReference) {
          exceptionsMissingReferenceCount += 1;
          if (line.inflow) missingReferenceIn += 1;
        }
      }
    } else if (line.state === 'proposed') {
      proposedCount += 1;
    } else {
      reconciledCount += 1;
      if (line.match?.kind === 'suggested') zeroAiMatchedCount += 1;
      if (settledClean(line.match)) cleanCount += 1;
      else if (line.secondsToSettle !== null) exceptionSeconds.push(Math.max(0, Math.round(line.secondsToSettle)));
    }
    // Each line counts once, under what the person did last: a suggestion taken after a rejection or a reversal is taken.
    if (line.overridden) overriddenCount += 1;
    else if (line.state === 'reconciled' && isTextSuggestion(line.match)) accepted += 1;
    else if (line.reversed) reversedCount += 1;
    else if (line.rejected) rejectedCount += 1;
  }

  const falseMatches = overriddenCount + reversedCount + rejectedCount;
  const suggestionDecidedCount = falseMatches + accepted;
  return {
    totalLines: lines.length,
    openCount,
    proposedCount,
    reconciledCount,
    cleanCount,
    autoMatchRatePct: ratePct(cleanCount, openCount + reconciledCount),
    lookCount: look.several + look.weak + look.no_invoice + look.duplicate,
    look,
    noCandidateCount,
    suggestionDecidedCount,
    overriddenCount,
    rejectedCount,
    reversedCount,
    falseMatchRatePct: ratePct(falseMatches, suggestionDecidedCount),
    exceptionsHandledCount: exceptionSeconds.length,
    medianExceptionSeconds: median(exceptionSeconds),
    zeroAiMatchedCount,
    zeroAiMatchRatePct: ratePct(zeroAiMatchedCount, reconciledCount),
    memo: {
      missingReferenceCount,
      missingReferencePct: ratePct(missingReferenceCount, lines.length),
      exceptionsMissingReferenceCount,
      guidance: guidanceOf({ look, noCandidateIn: noCandidateCount - noCandidateOut, noCandidateOut, weakOut, missingReferenceIn }),
    },
  };
}

// The AI cost of one reconciled line, a decimal string of at most six places (the meter's own scale); null with none reconciled.
export const costPerLine = (total: string, reconciled: number): string | null =>
  reconciled === 0 ? null : new Decimal(total).dividedBy(reconciled).toDecimalPlaces(6).toFixed();
