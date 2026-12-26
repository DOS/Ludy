// SPDX-License-Identifier: AGPL-3.0-only
// The bank screen's clean group and the review page of matched lines (#2385): what asking for one clean line sends, the
// words that say why a line matched or why it needs a look, and how a batch's results read. No React imports, so it is
// unit tested. The grouping itself is the server's (finance.bank.match_groups); nothing here decides a match.
import type { BankMatchLine, BankMatchedBy, BankMatchReason, CashVoucherRequest } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { BulkResult } from './review.ts';

// What kernel.proposal.request takes for a clean line: the voucher the line makes with the party and invoice the matcher
// found, marked as the matcher's suggestion so the review page can say how the party was found. The server checks the mark
// against the matcher before it keeps it.
export function voucherRequestOf(item: BankMatchLine, legalEntityId: string | undefined): CashVoucherRequest | null {
  const voucher = item.voucher;
  const suggested = item.suggested;
  if (item.group !== 'clean' || !voucher || !suggested) return null;
  return {
    type: voucher.type,
    date: voucher.date,
    cashAccount: item.bankAccount,
    partyId: suggested.party.id,
    description: voucher.description,
    lines: [{ account: voucher.counterAccount, amount: voucher.amount }],
    bankLineId: item.line.id,
    matchedBy: { kind: 'suggested', reason: suggested.reason, ...(suggested.invoice ? { invoice: suggested.invoice } : {}) },
    ...(legalEntityId ? { legalEntityId } : {}),
  };
}

// How a party was found, as a tag the screen turns into words (`bank.match.reason.<tag>`): the code of a payment reminder we sent it in the transfer text (#6709), the tax code in the transfer text
// (with the invoice the amount settles when there is one), the invoice number, a rule learned from an earlier approval (#2402), the
// name, an open balance equal to the amount, or (#6649) one open invoice of the amount whose number is not written, or several of a party's open invoices that add up to it.
export type ReasonTag = 'reminder' | 'taxCodeInvoice' | 'taxCode' | 'invoice' | 'account' | 'learned' | 'name' | 'balance' | 'invoiceAmount' | 'invoicesSum' | 'none';

export function reasonTag(by: { reason?: BankMatchReason | undefined; invoice?: { number: string } | undefined }): { tag: ReasonTag; number: string } {
  const number = by.invoice?.number ?? '';
  switch (by.reason) {
    case 'reminder':
      return { tag: 'reminder', number };
    case 'tax_code':
      return { tag: by.invoice ? 'taxCodeInvoice' : 'taxCode', number };
    case 'invoice':
      return { tag: 'invoice', number };
    case 'account':
      return { tag: 'account', number };
    case 'learned':
      return { tag: 'learned', number };
    case 'name':
      return { tag: 'name', number };
    case 'balance':
      return { tag: 'balance', number };
    case 'invoice_amount':
      return { tag: 'invoiceAmount', number };
    case 'invoices_sum':
      return { tag: 'invoicesSum', number };
    default:
      return { tag: 'none', number };
  }
}

// How a match is shown on the review page: the matcher's suggestion with its reason, the person's own choice, or nothing
// for a voucher made before the match was recorded.
export type MatchedByTag = { tag: 'unknown'; number: '' } | { tag: 'manual'; number: '' } | { tag: 'reason'; reason: ReasonTag; number: string };

export function matchedByTag(by: BankMatchedBy | null): MatchedByTag {
  if (by === null) return { tag: 'unknown', number: '' };
  if (by.kind === 'manual') return { tag: 'manual', number: '' };
  const found = reasonTag(by);
  return { tag: 'reason', reason: found.tag, number: found.number };
}

export interface ApprovalSummary {
  approved: number;
  refused: Array<{ id: string; code: string; rule: string | null }>;
}

// A batch's results, as the screen reports them: how many vouchers were approved and posted, and each one the server
// refused with its code (four-eyes, a locked period, a line settled meanwhile ...). A refused voucher posts nothing and stays
// a proposal in the Inbox.
export function summarizeApproval(results: readonly BulkResult[]): ApprovalSummary {
  const summary: ApprovalSummary = { approved: 0, refused: [] };
  for (const r of results) {
    if (r.outcome === 'approved') summary.approved += 1;
    else summary.refused.push({ id: r.id, code: r.code, rule: r.rule });
  }
  return summary;
}

// The codes that mean the person asking is not the one who may approve under the org's policy (a second approver is
// needed), so the screen says why nothing was posted instead of a bare refusal.
export const SECOND_APPROVER_CODES: readonly string[] = ['FOUR_EYES_REQUIRED', 'NOT_ELIGIBLE'];
export const needsSecondApprover = (summary: ApprovalSummary): boolean => summary.refused.some((r) => SECOND_APPROVER_CODES.includes(r.code));

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

// Exact decimal.js sum of absolute bank-line amounts for selective Clean-batch previews (#12641).
export function sumBankMatchAmounts(items: ReadonlyArray<Pick<BankMatchLine, 'line'>>): string {
  let total = new Decimal(0);
  for (const item of items) {
    const cleaned = item.line.amount.trim();
    if (!DECIMAL_RE.test(cleaned)) continue;
    total = total.plus(new Decimal(cleaned).abs());
  }
  return total.isZero() ? '0' : total.toFixed();
}

// Resolves which Clean lines are currently checked; null means all currently loaded Clean lines are selected by default.
export function resolveSelectedCleanLines(
  clean: readonly BankMatchLine[],
  selectedIds: ReadonlySet<string> | null,
): BankMatchLine[] {
  if (selectedIds === null) return [...clean];
  return clean.filter((item) => selectedIds.has(item.line.id));
}

// Pure checkbox toggle for selective Clean-batch approval, pruning any stale IDs no longer in the current Clean list.
export function toggleCleanLineSelection(
  clean: readonly BankMatchLine[],
  selectedIds: ReadonlySet<string> | null,
  lineId: string,
  checked: boolean,
): Set<string> {
  const validIds = new Set(clean.map((item) => item.line.id));
  const next = selectedIds === null ? new Set(validIds) : new Set<string>();
  if (selectedIds !== null) {
    for (const id of selectedIds) {
      if (validIds.has(id)) next.add(id);
    }
  }
  if (checked && validIds.has(lineId)) next.add(lineId);
  else next.delete(lineId);
  return next;
}

export interface CleanSelectionSummary {
  selected: BankMatchLine[];
  selectedCount: number;
  totalCount: number;
  selectedTotal: string;
  allSelected: boolean;
  noneSelected: boolean;
}

export function summarizeCleanSelection(
  clean: readonly BankMatchLine[],
  selectedIds: ReadonlySet<string> | null,
): CleanSelectionSummary {
  const selected = resolveSelectedCleanLines(clean, selectedIds);
  return {
    selected,
    selectedCount: selected.length,
    totalCount: clean.length,
    selectedTotal: sumBankMatchAmounts(selected),
    allSelected: clean.length > 0 && selected.length === clean.length,
    noneSelected: selected.length === 0,
  };
}

export const LOOK_CONFIDENCE_FILTERS = ['all', 'medium', 'low'] as const;
export type LookConfidenceFilter = (typeof LOOK_CONFIDENCE_FILTERS)[number];

export function countLookByConfidence(
  look: readonly BankMatchLine[],
): Record<LookConfidenceFilter, number> {
  let medium = 0;
  let low = 0;
  for (const item of look) {
    if (item.confidenceTier === 'medium') medium += 1;
    else if (item.confidenceTier === 'low') low += 1;
  }
  return { all: look.length, medium, low };
}

export function filterLookByConfidence(
  look: readonly BankMatchLine[],
  filter: LookConfidenceFilter,
): BankMatchLine[] {
  if (filter === 'all') return [...look];
  return look.filter((item) => item.confidenceTier === filter);
}

export interface BankMatchEvidenceSummary {
  reason: ReasonTag;
  invoiceRef: string | null;
  voucherRef: string | null;
  bankRef: string | null;
  counterAccount: string | null;
  partyName: string | null;
  candidateCount: number;
  confidenceScorePercent: string | null;
  hasOverrideHistory: boolean;
  hasHighValueCap: boolean;
}

// Deterministic evidence summary for expandable "Why Ly proposed this" panels on Clean and Look rows (#12641).
export function bankMatchEvidenceOf(item: BankMatchLine): BankMatchEvidenceSummary {
  const matched = reasonTag({ reason: item.suggested?.reason, invoice: item.suggested?.invoice });
  const invoice = item.suggested?.invoice;
  const invoiceRef = invoice
    ? invoice.series
      ? `${invoice.series}-${invoice.number}`
      : invoice.number
    : null;
  const existingCodes = (item.existingVouchers ?? []).map((v) => v.code).filter(Boolean);
  const voucherRef = existingCodes.length > 0 ? existingCodes.join(', ') : null;
  const bankRef = item.line.reference?.trim() || null;
  const rawScore = item.confidenceScore?.trim();
  const confidenceScorePercent =
    rawScore && DECIMAL_RE.test(rawScore)
      ? new Decimal(rawScore).times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0)
      : null;
  const reasons = item.confidenceReasons ?? [];
  return {
    reason: matched.tag,
    invoiceRef,
    voucherRef,
    bankRef,
    counterAccount: item.voucher?.counterAccount ?? null,
    partyName: item.suggested?.party.name ?? null,
    candidateCount: (item.candidates ?? []).length,
    confidenceScorePercent,
    hasOverrideHistory: reasons.includes('rule_history_overridden'),
    hasHighValueCap: reasons.includes('high_value_amount'),
  };
}
