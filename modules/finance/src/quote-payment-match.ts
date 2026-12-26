// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic bank-feed and payment-collection matching for CRM VND quotes (#6822).
// Matches ONLY when BOTH exact decimal amount (decimal.js) AND exact unique quote transfer code
// (whole alphanumeric token LDYQ[A-Z0-9]{8}) match with zero ambiguity. Partial amounts,
// non-VND quotes, ambiguous bank lines, multi-code bank lines, and multi-credit quotes propose nothing.
import { sql } from 'kysely';
import {
  QUOTE_PAYMENT_CODE_PATTERN,
  vietnamDayOf,
  zFinanceQuotePaymentMatchQuery,
  type FinanceQuotePaymentMatchCandidate,
  type FinanceQuotePaymentMatchItem,
  type FinanceQuotePaymentMatchResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { daysBetweenIsoDates } from './domain/bank-match.ts';
import { foldVietnamese } from './domain/portal-status.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const QUOTE_CODE_TOKEN_RE = /(?<![A-Z0-9])LDYQ[A-Z0-9]{8}(?![A-Z0-9])/g;
const BANK_LINE_MATCH_LIMIT = 1000;
const PAID_INTENT_MATCH_LIMIT = 500;
const MAX_LOOKBACK_DAYS = 180;

export interface QuoteMatchBankLine {
  id: string;
  legalEntityId: string;
  valueDate: string;
  amount: string;
  description: string;
  reference: string | null;
  ambiguous: boolean;
}

export interface QuoteMatchPaidIntent {
  id: string;
  legalEntityId: string;
  referenceId: string;
  amount: string;
  paidAmount: string;
  currency: string;
  paidOn: string;
}

function extractQuoteTransferCodes(description: string, reference: string | null): Set<string> {
  const combined = `${foldVietnamese(description)} ${foldVietnamese(reference ?? '')}`.toUpperCase();
  const out = new Set<string>();
  QUOTE_CODE_TOKEN_RE.lastIndex = 0;
  for (const hit of combined.matchAll(QUOTE_CODE_TOKEN_RE)) {
    out.add(hit[0]);
  }
  return out;
}

// Pure deterministic matcher for unit tests and finance.bank.quote_payment_matches (#6822).
// Returns at most one match per quote and per credit; ambiguous or partial matches return nothing.
export function matchQuoteBankCredits(
  quotes: readonly FinanceQuotePaymentMatchCandidate[],
  bankLines: readonly QuoteMatchBankLine[],
  paidIntents: readonly QuoteMatchPaidIntent[],
): FinanceQuotePaymentMatchItem[] {
  // Exclude duplicate transfer codes defensively so two quotes sharing a code never match.
  const codeCounts = new Map<string, number>();
  const validQuotes: FinanceQuotePaymentMatchCandidate[] = [];
  for (const q of quotes) {
    if (q.currency !== 'VND') continue;
    const code = q.paymentCode.toUpperCase();
    if (!QUOTE_PAYMENT_CODE_PATTERN.test(code)) continue;
    try {
      if (money(q.total).lessThanOrEqualTo(0)) continue;
    } catch {
      continue;
    }
    codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
    validQuotes.push({ ...q, paymentCode: code });
  }
  const byCode = new Map<string, FinanceQuotePaymentMatchCandidate>();
  const byId = new Map<string, FinanceQuotePaymentMatchCandidate>();
  for (const q of validQuotes) {
    if (codeCounts.get(q.paymentCode) !== 1) continue;
    byCode.set(q.paymentCode, q);
    byId.set(q.quoteId, q);
  }
  if (byCode.size === 0) return [];

  const candidatesByQuote = new Map<string, FinanceQuotePaymentMatchItem[]>();
  const addCandidate = (quoteId: string, item: FinanceQuotePaymentMatchItem) => {
    const list = candidatesByQuote.get(quoteId);
    if (list) list.push(item);
    else candidatesByQuote.set(quoteId, [item]);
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
    const codes = extractQuoteTransferCodes(line.description, line.reference);
    // Any bank line carrying 0 or >=2 quote transfer codes is unmatched or ambiguous.
    if (codes.size !== 1) continue;
    const [code] = codes;
    if (!code) continue;
    const quote = byCode.get(code);
    if (!quote) continue;
    if (line.legalEntityId !== quote.issuerEntityId) continue;
    if (line.valueDate < quote.sentOn) continue;
    if (!lineAmount.equals(money(quote.total))) continue;
    addCandidate(quote.quoteId, {
      quoteId: quote.quoteId,
      source: 'bank_feed',
      refId: line.id,
      amount: lineAmount.toFixed(),
      matchedOn: line.valueDate,
    });
  }

  for (const intent of paidIntents) {
    if (intent.currency !== 'VND') continue;
    let intentAmount: ReturnType<typeof money>;
    let paidAmount: ReturnType<typeof money>;
    try {
      intentAmount = money(intent.amount);
      paidAmount = money(intent.paidAmount);
    } catch {
      continue;
    }
    if (intentAmount.lessThanOrEqualTo(0) || !paidAmount.equals(intentAmount)) continue;
    const directById = byId.get(intent.referenceId);
    const directByCode = byCode.get(intent.referenceId.toUpperCase());
    const matched = new Set<FinanceQuotePaymentMatchCandidate>();
    if (directById && directById.issuerEntityId === intent.legalEntityId) matched.add(directById);
    if (directByCode && directByCode.issuerEntityId === intent.legalEntityId) matched.add(directByCode);
    if (matched.size !== 1) continue;
    const [quote] = matched;
    if (!quote) continue;
    if (!intentAmount.equals(money(quote.total))) continue;
    addCandidate(quote.quoteId, {
      quoteId: quote.quoteId,
      source: 'payment_collection',
      refId: intent.id,
      amount: intentAmount.toFixed(),
      matchedOn: intent.paidOn,
    });
  }

  const chosen: FinanceQuotePaymentMatchItem[] = [];
  const refUsage = new Map<string, number>();
  for (const list of candidatesByQuote.values()) {
    const bankMatches = list.filter((m) => m.source === 'bank_feed');
    const intentMatches = list.filter((m) => m.source === 'payment_collection');
    // Multiple matching credits on the same rail are ambiguous: propose nothing.
    if (bankMatches.length > 1 || intentMatches.length > 1) continue;
    let picked: FinanceQuotePaymentMatchItem | null = null;
    if (intentMatches.length === 1 && bankMatches.length === 0) {
      picked = intentMatches[0] ?? null;
    } else if (bankMatches.length === 1 && intentMatches.length === 0) {
      picked = bankMatches[0] ?? null;
    } else if (intentMatches.length === 1 && bankMatches.length === 1) {
      // When both a paid payment_collection intent and a single bank_feed credit match the same quote
      // within 1 day for the exact same total (dual-rail settlement), prefer payment_collection;
      // if dates are >1 day apart, treat as ambiguous duplicate payment and propose nothing.
      const intentMatch = intentMatches[0]!;
      const bankMatch = bankMatches[0]!;
      if (Math.abs(daysBetweenIsoDates(intentMatch.matchedOn, bankMatch.matchedOn)) <= 1) {
        picked = intentMatch;
      }
    }
    if (!picked) continue;
    const refKey = `${picked.source}:${picked.refId.toLowerCase()}`;
    refUsage.set(refKey, (refUsage.get(refKey) ?? 0) + 1);
    chosen.push(picked);
  }

  return chosen.filter((m) => refUsage.get(`${m.source}:${m.refId.toLowerCase()}`) === 1);
}

function isoDateDaysAgo(now: Date, days: number): string {
  return vietnamDayOf(new Date(now.getTime() - days * 86_400_000));
}

// Read-only Finance port called by CRM (`crm.quote.sync_payment_matches`) via ctx.query(...)
// so CRM never reads Finance tables directly.
export const financeQuotePaymentMatches = defineQuery({
  name: 'finance.bank.quote_payment_matches',
  input: zFinanceQuotePaymentMatchQuery,
  access: REQUESTERS,
  handler: async (ctx, input): Promise<FinanceQuotePaymentMatchResult> => {
    if (input.quotes.length === 0) return { matches: [] };
    const entityIds = [...new Set(input.quotes.map((q) => q.issuerEntityId))];
    const exactTotals = [...new Set(input.quotes.map((q) => money(q.total).toFixed()))];
    const earliestSentOn = input.quotes.reduce((min, q) => (q.sentOn < min ? q.sentOn : min), input.quotes[0]!.sentOn);
    const minWindowDate = isoDateDaysAgo(new Date(), MAX_LOOKBACK_DAYS);
    const sinceDate = earliestSentOn > minWindowDate ? earliestSentOn : minWindowDate;

    const bookCurrency = await orgBookCurrency(ctx);
    let bankLines: QuoteMatchBankLine[] = [];
    if (bookCurrency === 'VND') {
      // Pre-filter for LDYQ transfer-code marker and exclude foreign-currency 1122 accounts before bounding.
      // Fetch LIMIT + 1 so any truncated candidate set fails closed rather than claiming a false unique match.
      const lineRows = await ctx.trx
        .selectFrom('ludy_finance.bank_line as l')
        .select(['l.id', 'l.legal_entity_id', 'l.value_date', 'l.amount', 'l.description', 'l.bank_ref', 'l.ambiguous'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.legal_entity_id', 'in', entityIds)
        .where('l.value_date', '>=', sinceDate)
        .where('l.ambiguous', '=', false)
        .where(notFeedRemovedBankLine('l'))
        .where(sql<boolean>`pg_catalog.left(l.bank_account, 4) <> '1122'`)
        .where(sql<boolean>`l.amount > 0`)
        .where(sql<boolean>`l.amount = ANY(${exactTotals}::numeric[])`)
        .where(sql<boolean>`pg_catalog.upper(COALESCE(l.description, '') || ' ' || COALESCE(l.bank_ref, '')) LIKE '%LDYQ%'`)
        .orderBy('l.value_date', 'desc')
        .orderBy('l.id', 'desc')
        .limit(BANK_LINE_MATCH_LIMIT + 1)
        .execute();

      if (lineRows.length > BANK_LINE_MATCH_LIMIT) return { matches: [] };
      bankLines = lineRows.map((row) => ({
        id: row.id,
        legalEntityId: row.legal_entity_id,
        valueDate: typeof row.value_date === 'string' ? row.value_date.slice(0, 10) : new Date(row.value_date).toISOString().slice(0, 10),
        amount: money(row.amount).toFixed(),
        description: row.description,
        reference: row.bank_ref,
        ambiguous: row.ambiguous,
      }));
    }

    const refIds = [...new Set(input.quotes.flatMap((q) => [q.quoteId, q.paymentCode]))];
    const intentRows = await ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .select(['id', 'legal_entity_id', 'reference_id', 'amount', 'paid_amount', 'currency', 'paid_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', 'in', entityIds)
      .where('reference_kind', '=', 'quote')
      .where('status', '=', 'paid')
      .where('currency', '=', 'VND')
      .where('reference_id', 'in', refIds)
      .orderBy('created_at', 'desc')
      .limit(PAID_INTENT_MATCH_LIMIT + 1)
      .execute();

    if (intentRows.length > PAID_INTENT_MATCH_LIMIT) return { matches: [] };
    const paidIntents: QuoteMatchPaidIntent[] = intentRows.map((row) => ({
      id: row.id,
      legalEntityId: row.legal_entity_id,
      referenceId: row.reference_id,
      amount: money(row.amount).toFixed(),
      paidAmount: money(row.paid_amount).toFixed(),
      currency: row.currency,
      paidOn: vietnamDayOf(row.paid_at ?? row.created_at),
    }));

    return { matches: matchQuoteBankCredits(input.quotes, bankLines, paidIntents) };
  },
});
