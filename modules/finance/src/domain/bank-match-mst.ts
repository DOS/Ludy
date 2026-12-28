// SPDX-License-Identifier: AGPL-3.0-only
// Unambiguous bank-match partner MST and name propagation onto unposted bank drafts (Wave 32-1, #13399).
// Strictly pure: copies partner MST/name only for clean, unambiguous, single-invoice exact-amount matches,
// skips ambiguous/conflicting/multi-MST/posted/locked drafts, and invalidates prior approval when partner identity changes.
import { money, parseTaxCode, type Money } from '@ludy/l10n-vn';
import { taxCodesIn } from './bank-match.ts';

export type BankDraftPropagationSkipReason =
  | 'draft_already_posted'
  | 'period_locked'
  | 'ambiguous_bank_line'
  | 'match_not_clean'
  | 'ambiguous_candidates'
  | 'multi_mst_detected'
  | 'amount_mismatch'
  | 'scope_mismatch'
  | 'invalid_partner_mst'
  | 'missing_partner_name';

export interface BankDraftLineItem {
  readonly lineNo: number;
  readonly account: string;
  readonly amount: Money;
  readonly memo?: string | null | undefined;
  readonly partnerTaxCode?: string | null | undefined;
  readonly partnerName?: string | null | undefined;
}

export interface UnpostedBankDraft {
  readonly id: string;
  readonly orgId: string;
  readonly legalEntityId: string;
  readonly posted: boolean;
  readonly periodLocked: boolean;
  readonly partyId: string | null;
  readonly partnerTaxCode: string | null;
  readonly partnerName: string | null;
  readonly approvalStatus: 'pending' | 'approved' | 'rejected';
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly lines: readonly BankDraftLineItem[];
}

export interface BankMatchInvoiceForPropagation {
  readonly orgId: string;
  readonly legalEntityId: string;
  readonly partyId: string;
  readonly series: string;
  readonly number: string;
  readonly total: Money;
  readonly partnerTaxCode: string | null;
  readonly partnerName: string | null;
}

export interface BankMatchPropagationInput {
  readonly draft: UnpostedBankDraft;
  readonly bankLine: {
    readonly amount: Money;
    readonly description: string;
    readonly ambiguous: boolean;
  };
  readonly match: {
    readonly group: 'clean' | 'look';
    readonly why: string | null;
    readonly candidateCount: number;
    readonly suggestedPartyId: string | null;
    readonly matchedInvoices: readonly BankMatchInvoiceForPropagation[];
  };
}

export interface BankMatchPropagationResult {
  readonly propagated: boolean;
  readonly reason: 'propagated' | BankDraftPropagationSkipReason;
  readonly draft: UnpostedBankDraft;
  readonly identityChanged: boolean;
  readonly approvalInvalidated: boolean;
  readonly changedFields: readonly ('partyId' | 'partnerTaxCode' | 'partnerName')[];
}

function normalizeName(name: string | null | undefined): string {
  return (name ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeEnterpriseOrBranchMst(raw: string | null | undefined): string | null {
  const parsed = parseTaxCode(raw);
  if (!parsed || parsed.kind === 'individual') return null;
  return parsed.normalized;
}

function skip(
  draft: UnpostedBankDraft,
  reason: BankDraftPropagationSkipReason,
): BankMatchPropagationResult {
  return {
    propagated: false,
    reason,
    draft,
    identityChanged: false,
    approvalInvalidated: false,
    changedFields: [],
  };
}

function extractTaxCodesForConflictCheck(text: string): string[] {
  const found = new Set<string>();
  const matchedSpans: Array<{ start: number; end: number }> = [];
  // Match 13-digit branch MSTs first (single hyphen/dot with optional spaces, single space, or contiguous)
  // so we never collapse branch codes to 10-digit HQ MSTs or accept malformed repeated separators like "--".
  for (const m of text.matchAll(/(?<![0-9])([0-9]{10})(?:(?:\s*[-.]\s*|\s)([0-9]{3})|([0-9]{3}))(?![0-9])/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const branch = m[2] ?? m[3];
    const normalized = normalizeEnterpriseOrBranchMst(`${m[1]}-${branch}`);
    if (normalized) {
      found.add(normalized);
      matchedSpans.push({ start, end });
    }
  }
  const insideMatched = (idx: number): boolean =>
    matchedSpans.some((s) => idx >= s.start && idx < s.end);
  // Capture malformed branch separators/suffixes (e.g. "9900000010-12", "9900000010-1234",
  // "9900000010--001", "9900000010- -001", "9900000010  001") as non-colliding sentinel tokens
  // so they can never equal a valid normalized HQ or branch MST.
  for (const m of text.matchAll(/(?<![0-9])([0-9]{10})(?:[\s]*[-.][\s.-]*([0-9]+)|[ ]{2,}([0-9]{3}))(?![0-9])/g)) {
    const start = m.index ?? 0;
    if (insideMatched(start)) continue;
    found.add(`malformed:${m[0].replace(/\s+/g, '')}`);
    matchedSpans.push({ start, end: start + m[0].length });
  }
  for (const m of text.matchAll(/(?<![0-9])([0-9]{10})(?![0-9])/g)) {
    const idx = m.index ?? 0;
    if (insideMatched(idx)) continue;
    const normalized = normalizeEnterpriseOrBranchMst(m[1]);
    if (normalized) found.add(normalized);
  }
  for (const code of taxCodesIn(text)) {
    const norm = normalizeEnterpriseOrBranchMst(code) ?? code;
    if (norm.includes('-')) {
      found.add(norm);
    } else if (![...found].some((existing) => existing.startsWith(`${norm}-`))) {
      found.add(norm);
    }
  }
  return [...found];
}

export function propagateBankMatchMstToDraft(
  input: BankMatchPropagationInput,
): BankMatchPropagationResult {
  const { draft, bankLine, match } = input;

  if (draft.posted) return skip(draft, 'draft_already_posted');
  if (draft.periodLocked) return skip(draft, 'period_locked');
  if (bankLine.ambiguous) return skip(draft, 'ambiguous_bank_line');
  if (match.group !== 'clean' || match.why !== null) return skip(draft, 'match_not_clean');
  if (!match.suggestedPartyId || match.candidateCount !== 1 || match.matchedInvoices.length !== 1) {
    return skip(draft, 'ambiguous_candidates');
  }

  // Refuse propagation if bank description mentions more than one distinct tax code (including contiguous 13-digit branch MSTs).
  const descCodes = extractTaxCodesForConflictCheck(bankLine.description);
  if (descCodes.length > 1) return skip(draft, 'multi_mst_detected');

  const invoice = match.matchedInvoices[0]!;
  if (
    invoice.orgId.toLowerCase() !== draft.orgId.toLowerCase() ||
    invoice.legalEntityId.toLowerCase() !== draft.legalEntityId.toLowerCase()
  ) {
    return skip(draft, 'scope_mismatch');
  }
  if (invoice.partyId !== match.suggestedPartyId) {
    return skip(draft, 'ambiguous_candidates');
  }

  // Exact decimal.js equality check between bank line magnitude and invoice total.
  const lineAbs = money(bankLine.amount).abs();
  const invoiceTotal = money(invoice.total).abs();
  if (!lineAbs.equals(invoiceTotal)) {
    return skip(draft, 'amount_mismatch');
  }

  const nextTaxCode = normalizeEnterpriseOrBranchMst(invoice.partnerTaxCode);
  if (!nextTaxCode) return skip(draft, 'invalid_partner_mst');

  // Also ensure description MST (when present) does not contradict the matched invoice MST.
  if (descCodes.length === 1 && descCodes[0] !== nextTaxCode) {
    return skip(draft, 'multi_mst_detected');
  }

  const nextName = normalizeName(invoice.partnerName);
  if (!nextName) return skip(draft, 'missing_partner_name');

  const prevTaxCode = normalizeEnterpriseOrBranchMst(draft.partnerTaxCode);
  const prevName = normalizeName(draft.partnerName);
  const headerPartyMatches = draft.partyId === invoice.partyId;
  const headerTaxMatches = prevTaxCode === nextTaxCode;
  const headerNameMatches = prevName === nextName;
  const changedFieldSet = new Set<'partyId' | 'partnerTaxCode' | 'partnerName'>();
  if (!headerPartyMatches) changedFieldSet.add('partyId');
  if (!headerTaxMatches) changedFieldSet.add('partnerTaxCode');
  if (!headerNameMatches) changedFieldSet.add('partnerName');

  // Distinguish empty line metadata inheriting an already-approved matching header
  // from conflicting (or malformed) line-level identity, which must invalidate prior approval.
  const headerFullyMatches = headerPartyMatches && headerTaxMatches && headerNameMatches;
  for (const line of draft.lines) {
    const hasLineTax = typeof line.partnerTaxCode === 'string' && line.partnerTaxCode.trim() !== '';
    const hasLineName = typeof line.partnerName === 'string' && line.partnerName.trim() !== '';
    if (hasLineTax) {
      const lineTax = normalizeEnterpriseOrBranchMst(line.partnerTaxCode);
      if (lineTax !== nextTaxCode) changedFieldSet.add('partnerTaxCode');
    } else if (!headerFullyMatches) {
      changedFieldSet.add('partnerTaxCode');
    }
    if (hasLineName) {
      const lineName = normalizeName(line.partnerName);
      if (lineName !== nextName) changedFieldSet.add('partnerName');
    } else if (!headerFullyMatches) {
      changedFieldSet.add('partnerName');
    }
  }

  const changedFields = [...changedFieldSet];
  const identityChanged = changedFields.length > 0;
  const wasApproved =
    draft.approvalStatus === 'approved' || draft.approvedBy !== null || draft.approvedAt !== null;
  const approvalInvalidated = identityChanged && wasApproved;

  const updatedLines: BankDraftLineItem[] = draft.lines.map((line) => ({
    ...line,
    partnerTaxCode: nextTaxCode,
    partnerName: nextName,
  }));

  const updatedDraft: UnpostedBankDraft = {
    ...draft,
    partyId: invoice.partyId,
    partnerTaxCode: nextTaxCode,
    partnerName: nextName,
    ...(approvalInvalidated
      ? { approvalStatus: 'pending' as const, approvedBy: null, approvedAt: null }
      : {}),
    lines: updatedLines,
  };

  return {
    propagated: true,
    reason: 'propagated',
    draft: updatedDraft,
    identityChanged,
    approvalInvalidated,
    changedFields,
  };
}
