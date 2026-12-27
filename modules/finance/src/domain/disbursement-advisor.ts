// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic AP disbursement batch advisor and anomaly pre-flight engine (Wave 27-2, Refs #13001).
// Ranks approved VND supplier payments by due urgency, fits eligible items within remaining daily and
// per-batch VND caps using decimal.js string arithmetic only, and separates pre-flight anomaly risks
// (24h new-bank-account holds, cap breaches, duplicate invoice/amount risks, inactive bank accounts,
// already-batched or exported items). Works 100% deterministically with AI off; never initiates payouts.
import { money } from '@ludy/l10n-vn';

export const DISBURSEMENT_ANOMALY_CODES = [
  'HOLD_24H',
  'CAP_EXCEEDED_BATCH',
  'CAP_EXCEEDED_DAILY',
  'DUPLICATE_INVOICE_RISK',
  'DUPLICATE_AMOUNT_RISK',
  'BANK_ACCOUNT_INACTIVE',
  'ALREADY_IN_DISBURSEMENT',
  'ALREADY_EXPORTED',
  'NON_VND_CURRENCY',
  'VOIDED_DOCUMENT',
  'AMOUNT_MISMATCH',
] as const;

export type DisbursementAnomalyCode = (typeof DISBURSEMENT_ANOMALY_CODES)[number];

export const DISBURSEMENT_URGENCY_LEVELS = [
  'overdue',
  'due_soon',
  'upcoming',
  'no_due_date',
] as const;

export type DisbursementUrgency = (typeof DISBURSEMENT_URGENCY_LEVELS)[number];

export interface DisbursementCandidate {
  readonly paymentId: string;
  readonly legalEntityId: string;
  readonly partyId: string;
  readonly supplierName: string;
  readonly purchaseDocumentId: string;
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  readonly dueDate: string | null;
  readonly amount: string;
  readonly currency: string;
  readonly approvedAt: string;
  readonly exportCount: number;
  readonly payableAfter: string | null;
  readonly payableReady: boolean;
  readonly accountOk: boolean;
  readonly bankName: string | null;
  readonly last4: string | null;
  readonly voided: boolean;
  readonly amountMatchesProposal: boolean;
  readonly inLiveDisbursement: boolean;
  readonly docInLiveDisbursement: boolean;
}

export interface DisbursementAdvisorInput {
  readonly candidates: readonly DisbursementCandidate[];
  readonly legalEntityId?: string | null;
  readonly maxBatchAmountVnd: string;
  readonly maxDailyAmountVnd: string;
  readonly dailySpentVnd: string;
  readonly todayYmd: string;
  readonly nowIso: string;
  readonly dueSoonDays?: number;
  readonly maxItemsPerBatch?: number;
  readonly duplicateAmountWindowDays?: number;
}

export interface SuggestedDisbursementItem {
  readonly paymentId: string;
  readonly partyId: string;
  readonly supplierName: string;
  readonly purchaseDocumentId: string;
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  readonly dueDate: string | null;
  readonly daysUntilDue: number | null;
  readonly urgency: DisbursementUrgency;
  readonly amount: string;
  readonly currency: string;
  readonly bankName: string | null;
  readonly last4: string | null;
}

export interface FlaggedDisbursementItem extends SuggestedDisbursementItem {
  readonly reasons: readonly DisbursementAnomalyCode[];
  readonly payableAfter: string | null;
}

export interface DisbursementAdvisorSummary {
  readonly totalCandidates: number;
  readonly suggestedCount: number;
  readonly suggestedTotalVnd: string;
  readonly flaggedCount: number;
  readonly flaggedTotalVnd: string;
  readonly overdueSuggestedCount: number;
  readonly dueSoonSuggestedCount: number;
  readonly heldCount: number;
  readonly capExceededCount: number;
  readonly duplicateRiskCount: number;
  readonly missingBankCount: number;
  readonly alreadyInDisbursementCount: number;
}

export interface DisbursementBatchSuggestion {
  readonly legalEntityId: string | null;
  readonly asOfDate: string;
  readonly maxBatchAmountVnd: string;
  readonly maxDailyAmountVnd: string;
  readonly dailySpentVnd: string;
  readonly remainingDailyVnd: string;
  readonly effectiveBatchCapVnd: string;
  readonly suggested: readonly SuggestedDisbursementItem[];
  readonly flagged: readonly FlaggedDisbursementItem[];
  readonly summary: DisbursementAdvisorSummary;
}

const DEFAULT_DUE_SOON_DAYS = 7;
const DEFAULT_MAX_ITEMS_PER_BATCH = 100;
const DEFAULT_DUPLICATE_AMOUNT_WINDOW_DAYS = 7;
const MS_PER_DAY = 86_400_000;

const URGENCY_RANK: Record<DisbursementUrgency, number> = {
  overdue: 0,
  due_soon: 1,
  upcoming: 2,
  no_due_date: 3,
};

function parseYmdUtcMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day);
  return Number.isFinite(ms) ? ms : null;
}

function calendarDayDiff(fromYmd: string, toYmd: string): number | null {
  const a = parseYmdUtcMs(fromYmd);
  const b = parseYmdUtcMs(toYmd);
  if (a === null || b === null) return null;
  return Math.round((b - a) / MS_PER_DAY);
}

function classifyUrgency(
  dueDate: string | null,
  todayYmd: string,
  dueSoonDays: number,
): { daysUntilDue: number | null; urgency: DisbursementUrgency } {
  if (!dueDate) return { daysUntilDue: null, urgency: 'no_due_date' };
  const diff = calendarDayDiff(todayYmd, dueDate);
  if (diff === null) return { daysUntilDue: null, urgency: 'no_due_date' };
  if (diff < 0) return { daysUntilDue: diff, urgency: 'overdue' };
  if (diff <= dueSoonDays) return { daysUntilDue: diff, urgency: 'due_soon' };
  return { daysUntilDue: diff, urgency: 'upcoming' };
}

function isHeld24h(candidate: DisbursementCandidate, nowMs: number): boolean {
  if (!candidate.payableReady) return true;
  if (candidate.payableAfter === null) return false;
  const afterMs = Date.parse(candidate.payableAfter);
  return Number.isFinite(afterMs) && Number.isFinite(nowMs) && afterMs > nowMs;
}

function normalizeInvoiceNumber(invoiceNumber: string): string {
  return invoiceNumber.trim().toUpperCase().replace(/\s+/g, '');
}

function detectDuplicateRisks(
  candidates: readonly DisbursementCandidate[],
  windowDays: number,
): { duplicateInvoiceIds: ReadonlySet<string>; duplicateAmountIds: ReadonlySet<string> } {
  const duplicateInvoiceIds = new Set<string>();
  const duplicateAmountIds = new Set<string>();

  const byDocId = new Map<string, string[]>();
  const byPartyInvoice = new Map<string, string[]>();
  const byPartyAmount = new Map<string, Array<{ paymentId: string; invoiceDate: string }>>();

  for (const c of candidates) {
    const docKey = c.purchaseDocumentId.toLowerCase();
    const docList = byDocId.get(docKey) ?? [];
    docList.push(c.paymentId);
    byDocId.set(docKey, docList);

    const normInv = normalizeInvoiceNumber(c.invoiceNumber);
    if (normInv.length > 0) {
      const invKey = `${c.partyId.toLowerCase()}:${normInv}`;
      const invList = byPartyInvoice.get(invKey) ?? [];
      invList.push(c.paymentId);
      byPartyInvoice.set(invKey, invList);
    }

    if (c.currency.trim().toUpperCase() === 'VND') {
      const amtKey = `${c.partyId.toLowerCase()}:${money(c.amount).toFixed(4)}`;
      const amtList = byPartyAmount.get(amtKey) ?? [];
      amtList.push({ paymentId: c.paymentId, invoiceDate: c.invoiceDate });
      byPartyAmount.set(amtKey, amtList);
    }
  }

  for (const ids of byDocId.values()) {
    if (ids.length > 1) {
      for (const id of ids) duplicateInvoiceIds.add(id);
    }
  }

  for (const ids of byPartyInvoice.values()) {
    if (ids.length > 1) {
      for (const id of ids) duplicateInvoiceIds.add(id);
    }
  }

  for (const group of byPartyAmount.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!;
        const b = group[j]!;
        const diff = calendarDayDiff(a.invoiceDate, b.invoiceDate);
        if (diff === null || Math.abs(diff) <= windowDays) {
          duplicateAmountIds.add(a.paymentId);
          duplicateAmountIds.add(b.paymentId);
        }
      }
    }
  }

  return { duplicateInvoiceIds, duplicateAmountIds };
}

function compareRanked(
  a: { candidate: DisbursementCandidate; urgency: DisbursementUrgency },
  b: { candidate: DisbursementCandidate; urgency: DisbursementUrgency },
): number {
  const rankDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
  if (rankDiff !== 0) return rankDiff;

  const dueA = a.candidate.dueDate ?? '9999-12-31';
  const dueB = b.candidate.dueDate ?? '9999-12-31';
  if (dueA !== dueB) return dueA.localeCompare(dueB);

  if (a.candidate.invoiceDate !== b.candidate.invoiceDate) {
    return a.candidate.invoiceDate.localeCompare(b.candidate.invoiceDate);
  }

  if (a.candidate.approvedAt !== b.candidate.approvedAt) {
    return a.candidate.approvedAt.localeCompare(b.candidate.approvedAt);
  }

  return a.candidate.paymentId.localeCompare(b.candidate.paymentId);
}

function toBaseItem(
  c: DisbursementCandidate,
  daysUntilDue: number | null,
  urgency: DisbursementUrgency,
): SuggestedDisbursementItem {
  return {
    paymentId: c.paymentId,
    partyId: c.partyId,
    supplierName: c.supplierName,
    purchaseDocumentId: c.purchaseDocumentId,
    invoiceNumber: c.invoiceNumber,
    invoiceDate: c.invoiceDate,
    dueDate: c.dueDate,
    daysUntilDue,
    urgency,
    amount: money(c.amount).toFixed(4),
    currency: c.currency.trim().toUpperCase(),
    bankName: c.bankName,
    last4: c.last4,
  };
}

export function suggestDisbursementBatch(
  input: DisbursementAdvisorInput,
): DisbursementBatchSuggestion {
  const dueSoonDays = input.dueSoonDays ?? DEFAULT_DUE_SOON_DAYS;
  const maxItemsPerBatch = input.maxItemsPerBatch ?? DEFAULT_MAX_ITEMS_PER_BATCH;
  const dupWindowDays = input.duplicateAmountWindowDays ?? DEFAULT_DUPLICATE_AMOUNT_WINDOW_DAYS;
  const nowMs = Date.parse(input.nowIso);

  const maxBatch = money(input.maxBatchAmountVnd);
  const maxDaily = money(input.maxDailyAmountVnd);
  const dailySpent = money(input.dailySpentVnd);
  const rawRemainingDaily = maxDaily.minus(dailySpent);
  const remainingDaily = rawRemainingDaily.gt(money('0')) ? rawRemainingDaily : money('0');
  const effectiveBatchCap = remainingDaily.lt(maxBatch) ? remainingDaily : maxBatch;

  // Determine the single legal entity for the candidate batch.
  let scopedEntityId: string | null = input.legalEntityId ?? null;
  let scopedCandidates = input.candidates;
  if (scopedEntityId !== null) {
    scopedCandidates = input.candidates.filter((c) => c.legalEntityId === scopedEntityId);
  } else if (input.candidates.length > 0) {
    const rankedAll = input.candidates
      .map((candidate) => ({
        candidate,
        ...classifyUrgency(candidate.dueDate, input.todayYmd, dueSoonDays),
      }))
      .sort(compareRanked);
    const firstActionable = rankedAll.find(
      ({ candidate: c }) =>
        c.currency.trim().toUpperCase() === 'VND' &&
        !c.voided &&
        c.amountMatchesProposal &&
        !c.inLiveDisbursement &&
        !c.docInLiveDisbursement &&
        c.exportCount === 0 &&
        c.accountOk &&
        !isHeld24h(c, nowMs),
    );
    scopedEntityId = (firstActionable ?? rankedAll[0]!).candidate.legalEntityId;
    scopedCandidates = input.candidates.filter((c) => c.legalEntityId === scopedEntityId);
  }

  const { duplicateInvoiceIds, duplicateAmountIds } = detectDuplicateRisks(
    scopedCandidates,
    dupWindowDays,
  );

  const ranked = scopedCandidates
    .map((candidate) => ({
      candidate,
      ...classifyUrgency(candidate.dueDate, input.todayYmd, dueSoonDays),
    }))
    .sort(compareRanked);

  const suggested: SuggestedDisbursementItem[] = [];
  const flagged: FlaggedDisbursementItem[] = [];

  let suggestedTotal = money('0');
  let flaggedTotal = money('0');
  let overdueSuggestedCount = 0;
  let dueSoonSuggestedCount = 0;
  let heldCount = 0;
  let capExceededCount = 0;
  let duplicateRiskCount = 0;
  let missingBankCount = 0;
  let alreadyInDisbursementCount = 0;

  for (const entry of ranked) {
    const c = entry.candidate;
    const base = toBaseItem(c, entry.daysUntilDue, entry.urgency);
    const reasons: DisbursementAnomalyCode[] = [];

    const isVnd = base.currency === 'VND';
    if (!isVnd) reasons.push('NON_VND_CURRENCY');
    if (c.voided) reasons.push('VOIDED_DOCUMENT');
    if (!c.amountMatchesProposal) reasons.push('AMOUNT_MISMATCH');
    if (c.inLiveDisbursement || c.docInLiveDisbursement) reasons.push('ALREADY_IN_DISBURSEMENT');
    if (c.exportCount > 0) reasons.push('ALREADY_EXPORTED');
    if (!c.accountOk) reasons.push('BANK_ACCOUNT_INACTIVE');
    if (isHeld24h(c, nowMs)) reasons.push('HOLD_24H');
    if (duplicateInvoiceIds.has(c.paymentId)) reasons.push('DUPLICATE_INVOICE_RISK');
    if (duplicateAmountIds.has(c.paymentId) && !duplicateInvoiceIds.has(c.paymentId)) {
      reasons.push('DUPLICATE_AMOUNT_RISK');
    }

    if (reasons.length === 0) {
      const amt = money(c.amount);
      const nextTotal = suggestedTotal.plus(amt);
      const withinItemCap = suggested.length < maxItemsPerBatch;
      const withinBatchCap = nextTotal.lte(maxBatch);
      const withinDailyCap = nextTotal.lte(remainingDaily);

      if (withinItemCap && withinBatchCap && withinDailyCap) {
        suggested.push(base);
        suggestedTotal = nextTotal;
        if (entry.urgency === 'overdue') overdueSuggestedCount += 1;
        if (entry.urgency === 'due_soon') dueSoonSuggestedCount += 1;
        continue;
      }

      if (!withinItemCap || !withinBatchCap) reasons.push('CAP_EXCEEDED_BATCH');
      if (!withinDailyCap) reasons.push('CAP_EXCEEDED_DAILY');
    }

    flagged.push({
      ...base,
      reasons,
      payableAfter: c.payableAfter,
    });
    if (isVnd) {
      flaggedTotal = flaggedTotal.plus(money(c.amount));
    }
    if (reasons.includes('HOLD_24H')) heldCount += 1;
    if (reasons.includes('CAP_EXCEEDED_BATCH') || reasons.includes('CAP_EXCEEDED_DAILY')) {
      capExceededCount += 1;
    }
    if (reasons.includes('DUPLICATE_INVOICE_RISK') || reasons.includes('DUPLICATE_AMOUNT_RISK')) {
      duplicateRiskCount += 1;
    }
    if (reasons.includes('BANK_ACCOUNT_INACTIVE')) missingBankCount += 1;
    if (reasons.includes('ALREADY_IN_DISBURSEMENT')) alreadyInDisbursementCount += 1;
  }

  return {
    legalEntityId: scopedEntityId,
    asOfDate: input.todayYmd,
    maxBatchAmountVnd: maxBatch.toFixed(4),
    maxDailyAmountVnd: maxDaily.toFixed(4),
    dailySpentVnd: dailySpent.toFixed(4),
    remainingDailyVnd: remainingDaily.toFixed(4),
    effectiveBatchCapVnd: effectiveBatchCap.toFixed(4),
    suggested,
    flagged,
    summary: {
      totalCandidates: scopedCandidates.length,
      suggestedCount: suggested.length,
      suggestedTotalVnd: suggestedTotal.toFixed(4),
      flaggedCount: flagged.length,
      flaggedTotalVnd: flaggedTotal.toFixed(4),
      overdueSuggestedCount,
      dueSoonSuggestedCount,
      heldCount,
      capExceededCount,
      duplicateRiskCount,
      missingBankCount,
      alreadyInDisbursementCount,
    },
  };
}
