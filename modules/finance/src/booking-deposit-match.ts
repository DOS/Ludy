// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic bank-feed, Tingee payment-collection matching, and VND bank account lookup for CRM Booking Deposits (#12388, Wave F2).
// - Matches ONLY when BOTH exact decimal amount (decimal.js) AND exact unique booking deposit transfer code
//   (whole alphanumeric token LDYDL[A-Z0-9]{8}) or exact deposit Tingee payment_collection_intent (`provider = 'tingee'`,
//   strictly excluding `sandbox`) match with zero ambiguity.
// - Partial amounts, non-VND rows, ambiguous bank lines, multi-code bank lines, and multi-credit bookings propose nothing.
// - Read-only Finance ports called by CRM via ctx.query(...) so CRM never queries ludy_finance.* directly.
import { sql } from 'kysely';
import {
  BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN,
  vietnamDayOf,
  zFinanceBookingDepositMatchQuery,
  zFinanceBookingDepositVietQrInfoQuery,
  type FinanceBookingDepositMatchCandidate,
  type FinanceBookingDepositMatchItem,
  type FinanceBookingDepositMatchResult,
  type FinanceBookingDepositReviewEntry,
  type FinanceBookingDepositVietQrInfoResult,
  type PublicPaymentCollectionView,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { daysBetweenIsoDates } from './domain/bank-match.ts';
import { foldVietnamese } from './domain/portal-status.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DEPOSIT_CODE_TOKEN_RE = /(?<![A-Z0-9])LDYDL[A-Z0-9]{8}(?![A-Z0-9])/g;
const BANK_LINE_MATCH_LIMIT = 1000;
const PAID_INTENT_MATCH_LIMIT = 500;
const SETTLEMENT_WINDOW_DAYS = 5;

export interface BookingDepositMatchBankLine {
  id: string;
  legalEntityId: string;
  valueDate: string;
  amount: string;
  description: string;
  reference: string | null;
  ambiguous: boolean;
}

export interface BookingDepositMatchPaidIntent {
  id: string;
  legalEntityId: string;
  referenceKind: 'deposit';
  referenceId: string;
  amount: string;
  paidAmount: string;
  currency: string;
  paidOn: string;
}

export function extractBookingDepositTransferCodes(description: string, reference: string | null): Set<string> {
  const combined = `${foldVietnamese(description)} ${foldVietnamese(reference ?? '')}`.toUpperCase();
  const out = new Set<string>();
  DEPOSIT_CODE_TOKEN_RE.lastIndex = 0;
  for (const hit of combined.matchAll(DEPOSIT_CODE_TOKEN_RE)) {
    out.add(hit[0]);
  }
  return out;
}

// Pure deterministic matcher for unit tests and finance.bank.booking_deposit_matches (#12388).
// Returns at most one match per booking and per credit; ambiguous or partial matches return nothing.
export function matchBookingDepositCredits(
  bookings: readonly FinanceBookingDepositMatchCandidate[],
  bankLines: readonly BookingDepositMatchBankLine[],
  paidIntents: readonly BookingDepositMatchPaidIntent[],
): FinanceBookingDepositMatchItem[] {
  const codeCounts = new Map<string, number>();
  const validBookings: FinanceBookingDepositMatchCandidate[] = [];
  for (const b of bookings) {
    if (b.currency !== 'VND') continue;
    const code = b.paymentCode.toUpperCase();
    if (!BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN.test(code)) continue;
    try {
      if (money(b.amount).lessThanOrEqualTo(0)) continue;
    } catch {
      continue;
    }
    codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
    validBookings.push({ ...b, paymentCode: code });
  }

  const byCode = new Map<string, FinanceBookingDepositMatchCandidate>();
  const byId = new Map<string, FinanceBookingDepositMatchCandidate>();
  for (const b of validBookings) {
    if (codeCounts.get(b.paymentCode) !== 1) continue;
    byCode.set(b.paymentCode, b);
    byId.set(b.bookingId, b);
  }
  if (byCode.size === 0) return [];

  const candidatesByBooking = new Map<string, FinanceBookingDepositMatchItem[]>();
  const addCandidate = (bookingId: string, item: FinanceBookingDepositMatchItem) => {
    const list = candidatesByBooking.get(bookingId);
    if (list) list.push(item);
    else candidatesByBooking.set(bookingId, [item]);
  };

  for (const line of bankLines) {
    if (line.ambiguous) continue;
    let lineAmount: ReturnType<typeof money>;
    try {
      lineAmount = money(line.amount);
    } catch {
      continue;
    }
    if (lineAmount.lessThanOrEqualTo(0)) continue;
    const codes = extractBookingDepositTransferCodes(line.description, line.reference);
    if (codes.size !== 1) continue;
    const [code] = codes;
    if (!code) continue;
    const booking = byCode.get(code);
    if (!booking) continue;
    if (line.legalEntityId !== booking.legalEntityId) continue;
    if (line.valueDate < booking.createdOn) continue;
    if (!lineAmount.equals(money(booking.amount))) continue;
    addCandidate(booking.bookingId, {
      bookingId: booking.bookingId,
      source: 'bank_feed',
      refId: line.id,
      amount: lineAmount.toFixed(),
      matchedOn: line.valueDate,
    });
  }

  for (const intent of paidIntents) {
    if (intent.currency !== 'VND' || intent.referenceKind !== 'deposit') continue;
    let intentAmount: ReturnType<typeof money>;
    let paidAmount: ReturnType<typeof money>;
    try {
      intentAmount = money(intent.amount);
      paidAmount = money(intent.paidAmount);
    } catch {
      continue;
    }
    if (intentAmount.lessThanOrEqualTo(0) || !paidAmount.equals(intentAmount)) continue;
    const matched = new Set<FinanceBookingDepositMatchCandidate>();
    const directById = byId.get(intent.referenceId);
    const directByCode = byCode.get(intent.referenceId.toUpperCase());
    if (directById && directById.legalEntityId === intent.legalEntityId) matched.add(directById);
    if (directByCode && directByCode.legalEntityId === intent.legalEntityId) matched.add(directByCode);
    if (matched.size !== 1) continue;
    const [booking] = matched;
    if (!booking) continue;
    if (!intentAmount.equals(money(booking.amount))) continue;
    addCandidate(booking.bookingId, {
      bookingId: booking.bookingId,
      source: 'payment_collection',
      refId: intent.id,
      amount: intentAmount.toFixed(),
      matchedOn: intent.paidOn,
    });
  }

  const chosen: FinanceBookingDepositMatchItem[] = [];
  const refUsage = new Map<string, number>();
  for (const list of candidatesByBooking.values()) {
    const bankMatches = list.filter((m) => m.source === 'bank_feed');
    const intentMatches = list.filter((m) => m.source === 'payment_collection');
    if (bankMatches.length > 1 || intentMatches.length > 1) continue;
    let picked: FinanceBookingDepositMatchItem | null = null;
    if (intentMatches.length === 1 && bankMatches.length === 0) {
      picked = intentMatches[0] ?? null;
    } else if (bankMatches.length === 1 && intentMatches.length === 0) {
      picked = bankMatches[0] ?? null;
    } else if (intentMatches.length === 1 && bankMatches.length === 1) {
      const intentMatch = intentMatches[0]!;
      const bankMatch = bankMatches[0]!;
      if (Math.abs(daysBetweenIsoDates(intentMatch.matchedOn, bankMatch.matchedOn)) <= SETTLEMENT_WINDOW_DAYS) {
        picked = {
          ...intentMatch,
          pairedBankLineId: bankMatch.refId,
        };
      }
    }
    if (!picked) continue;
    const refKey = `${picked.source}:${picked.refId.toLowerCase()}`;
    refUsage.set(refKey, (refUsage.get(refKey) ?? 0) + 1);
    chosen.push(picked);
  }

  return chosen.filter((m) => refUsage.get(`${m.source}:${m.refId.toLowerCase()}`) === 1);
}

const SUBSET_PAIR_MAX_CANDIDATES = 12;

function findSubsetBankLines(
  candidates: readonly BookingDepositMatchBankLine[],
  targetAmount: ReturnType<typeof money>,
): BookingDepositMatchBankLine[] | null {
  const pool = candidates.slice(0, SUBSET_PAIR_MAX_CANDIDATES);
  const amounts = pool.map((c) => money(c.amount));
  // Suffix sums for branch-and-bound pruning.
  const suffixSum: ReturnType<typeof money>[] = Array.from({ length: pool.length + 1 }, () => money(0));
  for (let i = pool.length - 1; i >= 0; i--) {
    suffixSum[i] = suffixSum[i + 1]!.plus(amounts[i]!);
  }
  const picked: BookingDepositMatchBankLine[] = [];
  const dfs = (idx: number, remaining: ReturnType<typeof money>): boolean => {
    if (remaining.equals(0)) return picked.length >= 2;
    if (idx >= pool.length) return false;
    if (suffixSum[idx]!.lessThan(remaining)) return false;
    const amt = amounts[idx]!;
    if (amt.lessThanOrEqualTo(remaining)) {
      picked.push(pool[idx]!);
      if (dfs(idx + 1, remaining.minus(amt))) return true;
      picked.pop();
    }
    return dfs(idx + 1, remaining);
  };
  return dfs(0, targetAmount) ? picked : null;
}

// Pair collected Tingee receipts (full, single-partial, and multi-partial) with matching settlement bank lines
// independently of clean-match selection so real duplicates (I + B1 + B2 -> 2 credits), single partial Tingee + settlement
// (100k intent + 100k bank line -> 1 credit), multi-partial Tingee (50k + 50k webhook transfers + two 50k bank lines -> 1 credit),
// and weekend settlements (up to SETTLEMENT_WINDOW_DAYS) never inflate review/refund credit lists (#12388).
export function pairTingeeReceiptsWithBankLines(
  bookings: readonly FinanceBookingDepositMatchCandidate[],
  receipts: readonly {
    bookingId: string;
    legalEntityId: string;
    intentId: string;
    receivedAmount: string;
    receivedOn: string;
    transfers?: readonly {
      receivedAmount: string;
      receivedOn: string;
    }[];
  }[],
  bankLines: readonly BookingDepositMatchBankLine[],
): {
  pairedBankLineByIntentKey: Map<string, string>;
  pairedBankLineIdsByIntentKey: Map<string, string[]>;
  pairedBankLineKeys: Set<string>;
} {
  const pairedBankLineByIntentKey = new Map<string, string>();
  const pairedBankLineIdsByIntentKey = new Map<string, string[]>();
  const pairedBankLineKeys = new Set<string>();
  const usedBankLineIds = new Set<string>();
  const bookingById = new Map(bookings.map((b) => [b.bookingId, b]));

  const linesByBooking = new Map<string, BookingDepositMatchBankLine[]>();
  for (const line of bankLines) {
    if (line.ambiguous) continue;
    let lineAmt: ReturnType<typeof money>;
    try {
      lineAmt = money(line.amount);
    } catch {
      continue;
    }
    if (lineAmt.lessThanOrEqualTo(0)) continue;
    const codes = extractBookingDepositTransferCodes(line.description, line.reference);
    if (codes.size !== 1) continue;
    const [code] = codes;
    if (!code) continue;
    for (const b of bookings) {
      if (b.legalEntityId !== line.legalEntityId) continue;
      if (line.valueDate < b.createdOn) continue;
      if (b.paymentCode.toUpperCase() !== code) continue;
      const list = linesByBooking.get(b.bookingId);
      if (list) list.push(line);
      else linesByBooking.set(b.bookingId, [line]);
    }
  }

  const sortCandidates = (list: BookingDepositMatchBankLine[], targetOn: string) => {
    list.sort((a, b) => {
      const distDiff =
        Math.abs(daysBetweenIsoDates(targetOn, a.valueDate)) -
        Math.abs(daysBetweenIsoDates(targetOn, b.valueDate));
      if (distDiff !== 0) return distDiff;
      const aAfter = a.valueDate >= targetOn ? 0 : 1;
      const bAfter = b.valueDate >= targetOn ? 0 : 1;
      if (aAfter !== bAfter) return aAfter - bAfter;
      if (a.valueDate !== b.valueDate) return a.valueDate.localeCompare(b.valueDate);
      return a.id.localeCompare(b.id);
    });
  };

  const pickSingleLine = (
    bookingId: string,
    targetAmount: string,
    targetOn: string,
    reserved: Set<string>,
  ): BookingDepositMatchBankLine | null => {
    const targetDec = money(targetAmount);
    const candidates = (linesByBooking.get(bookingId) ?? []).filter((line) => {
      if (usedBankLineIds.has(line.id) || reserved.has(line.id)) return false;
      if (!money(line.amount).equals(targetDec)) return false;
      return Math.abs(daysBetweenIsoDates(targetOn, line.valueDate)) <= SETTLEMENT_WINDOW_DAYS;
    });
    if (candidates.length === 0) return null;
    sortCandidates(candidates, targetOn);
    return candidates[0]!;
  };

  const orderedReceipts = [...receipts].sort((a, b) =>
    a.receivedOn === b.receivedOn ? a.intentId.localeCompare(b.intentId) : a.receivedOn.localeCompare(b.receivedOn),
  );

  for (const receipt of orderedReceipts) {
    const booking = bookingById.get(receipt.bookingId);
    if (!booking || booking.legalEntityId !== receipt.legalEntityId) continue;

    const matchedIds: string[] = [];
    if (receipt.transfers && receipt.transfers.length > 0) {
      const orderedTransfers = [...receipt.transfers].sort((a, b) =>
        a.receivedOn === b.receivedOn
          ? a.receivedAmount.localeCompare(b.receivedAmount)
          : a.receivedOn.localeCompare(b.receivedOn),
      );
      const tentative = new Set<string>();
      for (const tr of orderedTransfers) {
        const hit = pickSingleLine(receipt.bookingId, tr.receivedAmount, tr.receivedOn, tentative);
        if (hit) {
          tentative.add(hit.id);
          matchedIds.push(hit.id);
        }
      }
      // If individual transfer lines did not pair (e.g. bank settled multiple partials as one batched line),
      // fall back to matching the aggregated intent amount 1-to-1.
      if (matchedIds.length === 0) {
        const batched = pickSingleLine(receipt.bookingId, receipt.receivedAmount, receipt.receivedOn, new Set());
        if (batched) matchedIds.push(batched.id);
      }
    } else {
      const single = pickSingleLine(receipt.bookingId, receipt.receivedAmount, receipt.receivedOn, new Set());
      if (single) {
        matchedIds.push(single.id);
      } else {
        // Fallback when webhook rows are absent: reconcile 2+ smaller bank lines summing exactly to intent.paid_amount.
        const targetDec = money(receipt.receivedAmount);
        const smallerCandidates = (linesByBooking.get(receipt.bookingId) ?? []).filter((line) => {
          if (usedBankLineIds.has(line.id)) return false;
          const lineDec = money(line.amount);
          if (lineDec.lessThanOrEqualTo(0) || lineDec.greaterThanOrEqualTo(targetDec)) return false;
          return Math.abs(daysBetweenIsoDates(receipt.receivedOn, line.valueDate)) <= SETTLEMENT_WINDOW_DAYS;
        });
        if (smallerCandidates.length >= 2) {
          sortCandidates(smallerCandidates, receipt.receivedOn);
          const subset = findSubsetBankLines(smallerCandidates, targetDec);
          if (subset) {
            for (const line of subset) matchedIds.push(line.id);
          }
        }
      }
    }

    if (matchedIds.length === 0) continue;
    const intentKey = `${receipt.bookingId}:${receipt.intentId}`;
    const existing = pairedBankLineIdsByIntentKey.get(intentKey) ?? [];
    for (const lineId of matchedIds) {
      usedBankLineIds.add(lineId);
      pairedBankLineKeys.add(`${receipt.bookingId}:${lineId}`);
      if (!existing.includes(lineId)) existing.push(lineId);
    }
    pairedBankLineIdsByIntentKey.set(intentKey, existing);
    if (!pairedBankLineByIntentKey.has(intentKey) && existing[0]) {
      pairedBankLineByIntentKey.set(intentKey, existing[0]);
    }
  }

  return { pairedBankLineByIntentKey, pairedBankLineIdsByIntentKey, pairedBankLineKeys };
}

export const financeBookingDepositMatches = defineQuery({
  name: 'finance.bank.booking_deposit_matches',
  input: zFinanceBookingDepositMatchQuery,
  access: REQUESTERS,
  handler: async (ctx, input): Promise<FinanceBookingDepositMatchResult> => {
    if (input.bookings.length === 0) return { matches: [] };
    const entityIds = [...new Set(input.bookings.map((b) => b.legalEntityId))];
    const earliestCreatedOn = input.bookings.reduce(
      (min, b) => (b.createdOn < min ? b.createdOn : min),
      input.bookings[0]!.createdOn,
    );
    // Do not silently clip bank lines at a fixed lookback cutoff: the query is already narrowed to the
    // requested candidates' exact deposit codes and bounded by BANK_LINE_MATCH_LIMIT with explicit truncation (#12388).
    const sinceDate = earliestCreatedOn;

    const refIds = [
      ...new Set(
        input.bookings.flatMap((b) => [b.bookingId, b.paymentCode]),
      ),
    ];

    // Check ALL live Tingee intents with any collected payment (paid, partial, or paid_amount > 0) FIRST,
    // before bounded bank-line/paid-intent queries, so an overflow path can never fail open and drop collectedBookingIds (#12388).
    const collectedRows = await ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .select(['id', 'legal_entity_id', 'reference_id', 'status', 'amount', 'paid_amount', 'paid_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', 'in', entityIds)
      .where('provider', '=', 'tingee')
      .where('reference_kind', '=', 'deposit')
      .where('reference_id', 'in', refIds)
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['paid', 'partial']),
          sql<boolean>`paid_amount > 0`,
        ]),
      )
      .execute();

    // Load per-transfer Tingee webhook receipts for collected intents so multi-partial payments (e.g. 50k + 50k)
    // pair cleanly against each individual settlement bank line without double-counting in refund credits (#12388).
    const collectedIntentIds = [...new Set(collectedRows.map((r) => r.id))];
    const webhookTransfersByIntent = new Map<string, Array<{ receivedAmount: string; receivedOn: string }>>();
    if (collectedIntentIds.length > 0) {
      const webhookRows = await ctx.trx
        .selectFrom('ludy_finance.payment_collection_webhook_event')
        .select(['id', 'intent_id', 'amount', 'paid_at'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'tingee')
        .where('intent_id', 'in', collectedIntentIds)
        .where(sql<boolean>`amount > 0`)
        .orderBy('paid_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      for (const ev of webhookRows) {
        if (!ev.intent_id) continue;
        const item = { receivedAmount: money(ev.amount).toFixed(), receivedOn: vietnamDayOf(ev.paid_at) };
        const list = webhookTransfersByIntent.get(ev.intent_id);
        if (list) list.push(item);
        else webhookTransfersByIntent.set(ev.intent_id, [item]);
      }
    }

    const collectedBookingIds = new Set<string>();
    const tingeeReviewEntries: FinanceBookingDepositReviewEntry[] = [];
    const collectedReceipts: Array<{
      bookingId: string;
      legalEntityId: string;
      intentId: string;
      receivedAmount: string;
      receivedOn: string;
      transfers?: Array<{ receivedAmount: string; receivedOn: string }>;
    }> = [];
    for (const row of collectedRows) {
      const upperRef = row.reference_id.toUpperCase();
      const paidDec = money(row.paid_amount);
      const amtDec = money(row.amount);
      const received = paidDec.greaterThan(0) ? paidDec.toFixed() : amtDec.toFixed();
      const receivedOn = vietnamDayOf(row.paid_at ?? row.created_at);
      const isFullPaid = row.status === 'paid' && paidDec.equals(amtDec);
      const transfers = webhookTransfersByIntent.get(row.id);
      for (const b of input.bookings) {
        if (b.legalEntityId !== row.legal_entity_id) continue;
        if (b.bookingId === row.reference_id || b.paymentCode.toUpperCase() === upperRef) {
          collectedBookingIds.add(b.bookingId);
          collectedReceipts.push({
            bookingId: b.bookingId,
            legalEntityId: b.legalEntityId,
            intentId: row.id,
            receivedAmount: received,
            receivedOn,
            ...(transfers && transfers.length > 0 ? { transfers } : {}),
          });
          tingeeReviewEntries.push({
            bookingId: b.bookingId,
            source: 'payment_collection',
            refId: row.id,
            amount: received,
            reason: isFullPaid ? 'paid_collection' : 'partial_collection',
          });
        }
      }
    }
    const collectedField = collectedBookingIds.size > 0 ? { collectedBookingIds: [...collectedBookingIds] } : {};

    const bookCurrency = await orgBookCurrency(ctx);
    let bankLines: BookingDepositMatchBankLine[] = [];
    const codePatterns = [...new Set(input.bookings.map((b) => `%${b.paymentCode.toUpperCase()}%`))];
    if (bookCurrency === 'VND' && codePatterns.length > 0) {
      // Narrow bank-line lookup to the requested candidates' specific deposit codes (without amount or ambiguous filters)
      // so busy orgs with >1000 historical deposit lines never hit truncation on targeted checks, while still surfacing
      // wrong-amount, duplicate, and ambiguous transfers in reviewEntries/needsReviewBookingIds (#12388).
      const lineRows = await ctx.trx
        .selectFrom('ludy_finance.bank_line as l')
        .select(['l.id', 'l.legal_entity_id', 'l.value_date', 'l.amount', 'l.description', 'l.bank_ref', 'l.ambiguous'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.legal_entity_id', 'in', entityIds)
        .where('l.value_date', '>=', sinceDate)
        .where(notFeedRemovedBankLine('l'))
        .where(sql<boolean>`pg_catalog.left(l.bank_account, 4) <> '1122'`)
        .where(sql<boolean>`l.amount > 0`)
        .where(sql<boolean>`pg_catalog.upper(COALESCE(l.description, '') || ' ' || COALESCE(l.bank_ref, '')) LIKE ANY(${codePatterns}::text[])`)
        .orderBy('l.value_date', 'desc')
        .orderBy('l.id', 'desc')
        .limit(BANK_LINE_MATCH_LIMIT + 1)
        .execute();

      if (lineRows.length > BANK_LINE_MATCH_LIMIT) {
        return {
          matches: [],
          ...collectedField,
          ...(tingeeReviewEntries.length > 0 ? { reviewEntries: tingeeReviewEntries } : {}),
          truncated: true,
        };
      }
      bankLines = lineRows.map((row) => ({
        id: row.id,
        legalEntityId: row.legal_entity_id,
        valueDate:
          typeof row.value_date === 'string'
            ? row.value_date.slice(0, 10)
            : new Date(row.value_date).toISOString().slice(0, 10),
        amount: money(row.amount).toFixed(),
        description: row.description,
        reference: row.bank_ref,
        ambiguous: row.ambiguous,
      }));
    }

    // Strictly live provider = 'tingee' (never 'sandbox') to preserve sandbox isolation (#12388).
    const intentRows = await ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .select(['id', 'legal_entity_id', 'reference_kind', 'reference_id', 'amount', 'paid_amount', 'currency', 'paid_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', 'in', entityIds)
      .where('provider', '=', 'tingee')
      .where('reference_kind', '=', 'deposit')
      .where('status', '=', 'paid')
      .where('currency', '=', 'VND')
      .where('reference_id', 'in', refIds)
      .orderBy('created_at', 'desc')
      .limit(PAID_INTENT_MATCH_LIMIT + 1)
      .execute();

    if (intentRows.length > PAID_INTENT_MATCH_LIMIT) {
      return {
        matches: [],
        ...collectedField,
        ...(tingeeReviewEntries.length > 0 ? { reviewEntries: tingeeReviewEntries } : {}),
        truncated: true,
      };
    }
    const paidIntents: BookingDepositMatchPaidIntent[] = intentRows.map((row) => ({
      id: row.id,
      legalEntityId: row.legal_entity_id,
      referenceKind: 'deposit',
      referenceId: row.reference_id,
      amount: money(row.amount).toFixed(),
      paidAmount: money(row.paid_amount).toFixed(),
      currency: row.currency,
      paidOn: vietnamDayOf(row.paid_at ?? row.created_at),
    }));

    const matches = matchBookingDepositCredits(input.bookings, bankLines, paidIntents);
    const cleanMatchKeys = new Set(matches.map((m) => `${m.bookingId}:${m.source}:${m.refId}`));
    const { pairedBankLineByIntentKey, pairedBankLineIdsByIntentKey, pairedBankLineKeys } = pairTingeeReceiptsWithBankLines(
      input.bookings,
      collectedReceipts,
      bankLines,
    );
    for (const m of matches) {
      if (m.source === 'payment_collection' && m.pairedBankLineId) {
        const intentKey = `${m.bookingId}:${m.refId}`;
        // Never union two conflicting pairings for the same intent (e.g. multi-partial 50k+200k settlement lines
        // already paired by pairTingeeReceiptsWithBankLines plus an extra 250k duplicate bank line): keep one
        // consistent pairing per intent so extra transfers stay visible in reviewEntries (#12388).
        if (pairedBankLineIdsByIntentKey.has(intentKey)) {
          const authPaired = pairedBankLineByIntentKey.get(intentKey);
          if (authPaired) m.pairedBankLineId = authPaired;
          else delete m.pairedBankLineId;
          continue;
        }
        pairedBankLineByIntentKey.set(intentKey, m.pairedBankLineId);
        pairedBankLineIdsByIntentKey.set(intentKey, [m.pairedBankLineId]);
        pairedBankLineKeys.add(`${m.bookingId}:${m.pairedBankLineId}`);
      }
    }

    // Surface bank transfers carrying a candidate's exact deposit code that did NOT produce a clean match
    // (duplicate transfers, wrong/under/overpaid amounts, ambiguous or multi-code lines) so expiry/cancel fail closed.
    const bankReviewEntries: FinanceBookingDepositReviewEntry[] = [];
    for (const line of bankLines) {
      const codes = extractBookingDepositTransferCodes(line.description, line.reference);
      if (codes.size === 0) continue;
      for (const b of input.bookings) {
        if (b.legalEntityId !== line.legalEntityId) continue;
        if (line.valueDate < b.createdOn) continue;
        if (!codes.has(b.paymentCode.toUpperCase())) continue;
        if (cleanMatchKeys.has(`${b.bookingId}:bank_feed:${line.id}`)) continue;
        // If this bank line is the paired settlement of a collected Tingee receipt (full or partial), do not list it again.
        if (pairedBankLineKeys.has(`${b.bookingId}:${line.id}`)) continue;
        const reason: FinanceBookingDepositReviewEntry['reason'] =
          line.ambiguous || codes.size > 1
            ? 'ambiguous_transfer'
            : !money(line.amount).equals(money(b.amount))
              ? 'wrong_amount'
              : 'duplicate_transfer';
        bankReviewEntries.push({
          bookingId: b.bookingId,
          source: 'bank_feed',
          refId: line.id,
          amount: money(line.amount).toFixed(),
          reason,
        });
      }
    }

    const enrichedTingeeReviews: FinanceBookingDepositReviewEntry[] = tingeeReviewEntries.map((entry) => {
      const intentKey = `${entry.bookingId}:${entry.refId}`;
      const paired = pairedBankLineByIntentKey.get(intentKey);
      const pairedIds = pairedBankLineIdsByIntentKey.get(intentKey);
      return paired
        ? {
            ...entry,
            pairedBankLineId: paired,
            ...(pairedIds && pairedIds.length > 0 ? { pairedBankLineIds: pairedIds } : {}),
          }
        : entry;
    });
    const reviewEntries = [...enrichedTingeeReviews, ...bankReviewEntries];
    const needsReviewBookingIds = [
      ...new Set(
        reviewEntries
          .filter((e) => e.source === 'bank_feed' || e.reason === 'partial_collection')
          .map((e) => e.bookingId),
      ),
    ];

    return {
      matches,
      ...collectedField,
      ...(needsReviewBookingIds.length > 0 ? { needsReviewBookingIds } : {}),
      ...(reviewEntries.length > 0 ? { reviewEntries } : {}),
    };
  },
});

// Read-only Finance port for booking deposit VietQR bank account + Tingee payment collection lookup (#12388).
// Mirrors the exact Finance lookup logic used by the public booking deposit status/manage views.
export const financeBookingDepositVietQrInfo = defineQuery({
  name: 'finance.bank.booking_deposit_vietqr_info',
  input: zFinanceBookingDepositVietQrInfoQuery,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceBookingDepositVietQrInfoResult> => {
    const depositAmount = money(input.amount).toFixed();
    const refs = [input.bookingId, ...(input.paymentCode ? [input.paymentCode] : [])];

    // Unbounded existence check across ALL live Tingee intents for this booking (excluding any intent staff explicitly
    // dismissed) so older paid/partial intents beyond the 20-row window can never be missed and dismissed intents never block paying (#12388).
    let partialQuery = ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', input.legalEntityId)
      .where('provider', '=', 'tingee')
      .where('reference_kind', '=', 'deposit')
      .where('reference_id', 'in', refs)
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['partial', 'paid']),
          sql<boolean>`paid_amount > 0`,
        ]),
      );
    let intentsQuery = ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .select([
        'id',
        'provider',
        'status',
        'amount',
        'paid_amount',
        'currency',
        'payment_url',
        'qr_data',
        'virtual_account_number',
        'bank_code',
        'expires_at',
        'paid_at',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', input.legalEntityId)
      .where('provider', '=', 'tingee')
      .where('reference_kind', '=', 'deposit')
      .where('reference_id', 'in', refs);
    if (input.dismissedCollectionRefId) {
      partialQuery = partialQuery.where('id', '<>', input.dismissedCollectionRefId);
      intentsQuery = intentsQuery.where('id', '<>', input.dismissedCollectionRefId);
    }

    const [partialHit, intentRows] = await Promise.all([
      partialQuery.limit(1).executeTakeFirst(),
      intentsQuery.orderBy('created_at', 'desc').limit(20).execute(),
    ]);

    const nowMs = Date.now();
    const hasPartialCollection = Boolean(partialHit);

    const canOfferPendingPay =
      input.canShowPay && input.depositStatus === 'pending' && !hasPartialCollection;

    const eligibleIntents = intentRows
      .filter((i): i is (typeof intentRows)[number] & { status: 'pending' | 'paid' } => {
        if (i.currency !== input.currency) return false;
        if (!money(i.amount).equals(money(depositAmount))) return false;
        if (i.status === 'paid') return true;
        if (i.status === 'pending' && canOfferPendingPay) {
          return i.expires_at === null || new Date(i.expires_at).getTime() > nowMs;
        }
        return false;
      })
      .sort((a, b) => {
        const paidDiff = Number(b.status === 'paid') - Number(a.status === 'paid');
        if (paidDiff !== 0) return paidDiff;
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      });

    const top = eligibleIntents[0];
    const paymentCollection: PublicPaymentCollectionView | null = top
      ? {
          provider: top.provider,
          status: top.status,
          amount: money(top.amount).toFixed(),
          currency: top.currency,
          // Never expose reusable payment URL/QR/VA once Tingee already collected payment (#12388).
          paymentUrl:
            top.status === 'paid'
              ? null
              : top.payment_url && top.payment_url.startsWith('https://')
                ? top.payment_url
                : null,
          qrData: top.status === 'paid' ? null : top.qr_data,
          virtualAccountNumber: top.status === 'paid' ? null : top.virtual_account_number,
          bankCode: top.bank_code,
          expiresAt: top.expires_at ? new Date(top.expires_at).toISOString() : null,
          paidAt: top.paid_at ? new Date(top.paid_at).toISOString() : null,
        }
      : null;

    if (!canOfferPendingPay || input.currency !== 'VND' || !input.paymentCode) {
      return { bankCandidates: [], paymentCollection, hasPartialCollection };
    }

    const bankRows = await ctx.trx
      .selectFrom('ludy_finance.bank_account_number')
      .select(['bank_code', 'account_number'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', input.legalEntityId)
      .where('bank_code', 'is not', null)
      .where(sql<boolean>`pg_catalog.left(bank_account, 4) <> '1122'`)
      .orderBy(sql`(pg_catalog.left(bank_account, 4) = '1121') DESC`)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(10)
      .execute();

    return {
      bankCandidates: bankRows
        .filter((b): b is { bank_code: string; account_number: string } => typeof b.bank_code === 'string' && b.bank_code.trim() !== '')
        .map((b) => ({ bankCode: b.bank_code.trim(), accountNumber: b.account_number.trim() })),
      paymentCollection,
      hasPartialCollection,
    };
  },
});
