// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic bank-feed, payment-collection matching, and VND bank account lookup for CRM Sales Orders (#12303, Wave E1).
// - Matches ONLY when BOTH exact decimal amount (decimal.js) AND exact unique order transfer code
//   (whole alphanumeric token LDYDH[A-Z0-9]{8}) or exact sales_order/linked-quote payment_collection_intent match
//   with zero ambiguity. Partial amounts, non-VND orders, ambiguous bank lines, multi-code bank lines, and
//   multi-credit orders propose nothing.
// - Read-only Finance ports called by CRM via ctx.query(...) so CRM never queries ludy_finance.* directly.
import { sql } from 'kysely';
import {
  MILESTONE_PAYMENT_CODE_PATTERN,
  ORDER_PAYMENT_CODE_PATTERN,
  vietnamDayOf,
  zFinanceMilestonePaymentMatchQuery,
  zFinanceOrderPaymentMatchQuery,
  zFinanceOrderVietQrInfoQuery,
  type FinanceMilestonePaymentMatchCandidate,
  type FinanceMilestonePaymentMatchItem,
  type FinanceMilestonePaymentMatchResult,
  type FinanceOrderPaymentMatchCandidate,
  type FinanceOrderPaymentMatchItem,
  type FinanceOrderPaymentMatchResult,
  type FinanceOrderVietQrInfoResult,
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
const ORDER_CODE_TOKEN_RE = /(?<![A-Z0-9])LDYDH[A-Z0-9]{8}(?![A-Z0-9])/g;
const QUOTE_CODE_TOKEN_RE = /(?<![A-Z0-9])LDYQ[A-Z0-9]{8}(?![A-Z0-9])/g;
const MILESTONE_CODE_TOKEN_RE = /(?<![A-Z0-9])LDYM[A-Z0-9]{8}(?![A-Z0-9])/g;
const BANK_LINE_MATCH_LIMIT = 1000;
const PAID_INTENT_MATCH_LIMIT = 500;
const MAX_LOOKBACK_DAYS = 180;

export interface OrderMatchBankLine {
  id: string;
  legalEntityId: string;
  valueDate: string;
  amount: string;
  description: string;
  reference: string | null;
  ambiguous: boolean;
}

export interface OrderMatchPaidIntent {
  id: string;
  legalEntityId: string;
  referenceKind: 'sales_order' | 'quote';
  referenceId: string;
  amount: string;
  paidAmount: string;
  currency: string;
  paidOn: string;
}

function extractOrderTransferCodes(description: string, reference: string | null): Set<string> {
  const combined = `${foldVietnamese(description)} ${foldVietnamese(reference ?? '')}`.toUpperCase();
  const out = new Set<string>();
  ORDER_CODE_TOKEN_RE.lastIndex = 0;
  for (const hit of combined.matchAll(ORDER_CODE_TOKEN_RE)) {
    out.add(hit[0]);
  }
  return out;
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

function extractMilestoneTransferCodes(description: string, reference: string | null): Set<string> {
  const combined = `${foldVietnamese(description)} ${foldVietnamese(reference ?? '')}`.toUpperCase();
  const out = new Set<string>();
  MILESTONE_CODE_TOKEN_RE.lastIndex = 0;
  for (const hit of combined.matchAll(MILESTONE_CODE_TOKEN_RE)) {
    out.add(hit[0]);
  }
  return out;
}

// Pure deterministic matcher for split-milestone bank credits (#12627, Wave H1).
// Returns at most one match per milestone and per bank credit; ambiguous, multi-code, or partial matches return nothing.
export function matchMilestoneBankCredits(
  milestones: readonly FinanceMilestonePaymentMatchCandidate[],
  bankLines: readonly OrderMatchBankLine[],
): FinanceMilestonePaymentMatchItem[] {
  const codeCounts = new Map<string, number>();
  const validMilestones: FinanceMilestonePaymentMatchCandidate[] = [];
  for (const m of milestones) {
    if (m.currency !== 'VND') continue;
    const code = m.paymentCode.toUpperCase();
    if (!MILESTONE_PAYMENT_CODE_PATTERN.test(code)) continue;
    try {
      if (money(m.amount).lessThanOrEqualTo(0)) continue;
    } catch {
      continue;
    }
    codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
    validMilestones.push({ ...m, paymentCode: code });
  }
  const byCode = new Map<string, FinanceMilestonePaymentMatchCandidate>();
  for (const m of validMilestones) {
    if (codeCounts.get(m.paymentCode) !== 1) continue;
    byCode.set(m.paymentCode, m);
  }
  if (byCode.size === 0) return [];

  const candidatesByMilestone = new Map<string, FinanceMilestonePaymentMatchItem[]>();
  for (const line of bankLines) {
    if (line.ambiguous) continue;
    let lineAmount: ReturnType<typeof money>;
    try {
      lineAmount = money(line.amount);
    } catch {
      continue;
    }
    if (lineAmount.lessThanOrEqualTo(0)) continue;
    const milestoneCodes = extractMilestoneTransferCodes(line.description, line.reference);
    if (milestoneCodes.size !== 1) continue;
    // Never match a bank line that also carries an order-level LDYDH or quote-level LDYQ code.
    if (extractOrderTransferCodes(line.description, line.reference).size > 0) continue;
    if (extractQuoteTransferCodes(line.description, line.reference).size > 0) continue;
    const [code] = milestoneCodes;
    if (!code) continue;
    const milestone = byCode.get(code);
    if (!milestone) continue;
    if (line.legalEntityId !== milestone.issuerEntityId) continue;
    if (line.valueDate < milestone.confirmedOn) continue;
    if (!lineAmount.equals(money(milestone.amount))) continue;
    const list = candidatesByMilestone.get(milestone.milestoneId);
    const item: FinanceMilestonePaymentMatchItem = {
      milestoneId: milestone.milestoneId,
      orderId: milestone.orderId,
      source: 'bank_feed',
      refId: line.id,
      amount: lineAmount.toFixed(),
      matchedOn: line.valueDate,
    };
    if (list) list.push(item);
    else candidatesByMilestone.set(milestone.milestoneId, [item]);
  }

  const chosen: FinanceMilestonePaymentMatchItem[] = [];
  const refUsage = new Map<string, number>();
  for (const list of candidatesByMilestone.values()) {
    if (list.length !== 1) continue;
    const picked = list[0]!;
    const refKey = `${picked.source}:${picked.refId.toLowerCase()}`;
    refUsage.set(refKey, (refUsage.get(refKey) ?? 0) + 1);
    chosen.push(picked);
  }
  return chosen.filter((m) => refUsage.get(`${m.source}:${m.refId.toLowerCase()}`) === 1);
}

// Pure deterministic matcher for unit tests and finance.bank.order_payment_matches (#12303).
// Returns at most one match per order and per credit; ambiguous or partial matches return nothing.
export function matchOrderBankCredits(
  orders: readonly FinanceOrderPaymentMatchCandidate[],
  bankLines: readonly OrderMatchBankLine[],
  paidIntents: readonly OrderMatchPaidIntent[],
): FinanceOrderPaymentMatchItem[] {
  const codeCounts = new Map<string, number>();
  const validOrders: FinanceOrderPaymentMatchCandidate[] = [];
  for (const o of orders) {
    if (o.currency !== 'VND') continue;
    const code = o.paymentCode.toUpperCase();
    if (!ORDER_PAYMENT_CODE_PATTERN.test(code)) continue;
    try {
      if (money(o.total).lessThanOrEqualTo(0)) continue;
    } catch {
      continue;
    }
    codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
    validOrders.push({ ...o, paymentCode: code });
  }
  const byCode = new Map<string, FinanceOrderPaymentMatchCandidate>();
  const byId = new Map<string, FinanceOrderPaymentMatchCandidate>();
  const byQuoteId = new Map<string, FinanceOrderPaymentMatchCandidate>();
  const byQuoteCode = new Map<string, FinanceOrderPaymentMatchCandidate>();
  for (const o of validOrders) {
    if (codeCounts.get(o.paymentCode) !== 1) continue;
    byCode.set(o.paymentCode, o);
    byId.set(o.orderId, o);
    if (o.quoteId) byQuoteId.set(o.quoteId, o);
    if (o.quotePaymentCode) byQuoteCode.set(o.quotePaymentCode.toUpperCase(), o);
  }
  if (byCode.size === 0) return [];

  const candidatesByOrder = new Map<string, FinanceOrderPaymentMatchItem[]>();
  const addCandidate = (orderId: string, item: FinanceOrderPaymentMatchItem) => {
    const list = candidatesByOrder.get(orderId);
    if (list) list.push(item);
    else candidatesByOrder.set(orderId, [item]);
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
    const codes = extractOrderTransferCodes(line.description, line.reference);
    if (codes.size !== 1) continue;
    const [code] = codes;
    if (!code) continue;
    const order = byCode.get(code);
    if (!order) continue;
    if (line.legalEntityId !== order.issuerEntityId) continue;
    if (line.valueDate < order.confirmedOn) continue;
    if (!lineAmount.equals(money(order.total))) continue;
    addCandidate(order.orderId, {
      orderId: order.orderId,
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
    const matched = new Set<FinanceOrderPaymentMatchCandidate>();
    if (intent.referenceKind === 'sales_order') {
      const directById = byId.get(intent.referenceId);
      const directByCode = byCode.get(intent.referenceId.toUpperCase());
      if (directById && directById.issuerEntityId === intent.legalEntityId) matched.add(directById);
      if (directByCode && directByCode.issuerEntityId === intent.legalEntityId) matched.add(directByCode);
    } else if (intent.referenceKind === 'quote') {
      const directByQuote = byQuoteId.get(intent.referenceId);
      const directByQuoteCode = byQuoteCode.get(intent.referenceId.toUpperCase());
      if (directByQuote && directByQuote.issuerEntityId === intent.legalEntityId) matched.add(directByQuote);
      if (directByQuoteCode && directByQuoteCode.issuerEntityId === intent.legalEntityId) matched.add(directByQuoteCode);
    }
    if (matched.size !== 1) continue;
    const [order] = matched;
    if (!order) continue;
    if (!intentAmount.equals(money(order.total))) continue;
    addCandidate(order.orderId, {
      orderId: order.orderId,
      source: 'payment_collection',
      refId: intent.id,
      amount: intentAmount.toFixed(),
      matchedOn: intent.paidOn,
    });
  }

  const chosen: FinanceOrderPaymentMatchItem[] = [];
  const refUsage = new Map<string, number>();
  for (const list of candidatesByOrder.values()) {
    const bankMatches = list.filter((m) => m.source === 'bank_feed');
    const intentMatches = list.filter((m) => m.source === 'payment_collection');
    if (bankMatches.length > 1 || intentMatches.length > 1) continue;
    let picked: FinanceOrderPaymentMatchItem | null = null;
    if (intentMatches.length === 1 && bankMatches.length === 0) {
      picked = intentMatches[0] ?? null;
    } else if (bankMatches.length === 1 && intentMatches.length === 0) {
      picked = bankMatches[0] ?? null;
    } else if (intentMatches.length === 1 && bankMatches.length === 1) {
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

export const financeOrderPaymentMatches = defineQuery({
  name: 'finance.bank.order_payment_matches',
  input: zFinanceOrderPaymentMatchQuery,
  access: REQUESTERS,
  handler: async (ctx, input): Promise<FinanceOrderPaymentMatchResult> => {
    if (input.orders.length === 0) return { matches: [] };
    const entityIds = [...new Set(input.orders.map((o) => o.issuerEntityId))];
    const exactTotals = [...new Set(input.orders.map((o) => money(o.total).toFixed()))];
    const earliestConfirmedOn = input.orders.reduce(
      (min, o) => (o.confirmedOn < min ? o.confirmedOn : min),
      input.orders[0]!.confirmedOn,
    );
    const minWindowDate = isoDateDaysAgo(new Date(), MAX_LOOKBACK_DAYS);
    const sinceDate = earliestConfirmedOn > minWindowDate ? earliestConfirmedOn : minWindowDate;

    const bookCurrency = await orgBookCurrency(ctx);
    let bankLines: OrderMatchBankLine[] = [];
    if (bookCurrency === 'VND') {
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
        .where(sql<boolean>`pg_catalog.upper(COALESCE(l.description, '') || ' ' || COALESCE(l.bank_ref, '')) LIKE '%LDYDH%'`)
        .orderBy('l.value_date', 'desc')
        .orderBy('l.id', 'desc')
        .limit(BANK_LINE_MATCH_LIMIT + 1)
        .execute();

      if (lineRows.length > BANK_LINE_MATCH_LIMIT) return { matches: [] };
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

    const refIds = [
      ...new Set(
        input.orders.flatMap((o) => [
          o.orderId,
          o.paymentCode,
          ...(o.quoteId ? [o.quoteId] : []),
          ...(o.quotePaymentCode ? [o.quotePaymentCode] : []),
        ]),
      ),
    ];
    const intentRows = await ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .select(['id', 'legal_entity_id', 'reference_kind', 'reference_id', 'amount', 'paid_amount', 'currency', 'paid_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', 'in', entityIds)
      // A sandbox intent is a test: it never proposes a payment for a real order (#12423).
      .where('provider', '=', 'tingee')
      .where('reference_kind', 'in', ['sales_order', 'quote'])
      .where('status', '=', 'paid')
      .where('currency', '=', 'VND')
      .where('reference_id', 'in', refIds)
      .orderBy('created_at', 'desc')
      .limit(PAID_INTENT_MATCH_LIMIT + 1)
      .execute();

    if (intentRows.length > PAID_INTENT_MATCH_LIMIT) return { matches: [] };
    const paidIntents: OrderMatchPaidIntent[] = intentRows.map((row) => ({
      id: row.id,
      legalEntityId: row.legal_entity_id,
      referenceKind: row.reference_kind as 'sales_order' | 'quote',
      referenceId: row.reference_id,
      amount: money(row.amount).toFixed(),
      paidAmount: money(row.paid_amount).toFixed(),
      currency: row.currency,
      paidOn: vietnamDayOf(row.paid_at ?? row.created_at),
    }));

    return { matches: matchOrderBankCredits(input.orders, bankLines, paidIntents) };
  },
});

// Read-only Finance port for seller-side VietQR bank account + Tingee payment collection lookup (#12303).
// Mirrors the exact Finance lookup logic used by the public sales order payment view.
export const financeOrderVietQrInfo = defineQuery({
  name: 'finance.bank.order_vietqr_info',
  input: zFinanceOrderVietQrInfoQuery,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceOrderVietQrInfoResult> => {
    const orderTotal = money(input.total).toFixed();
    const orderRefs = [input.orderId, ...(input.paymentCode ? [input.paymentCode] : [])];
    const quoteRefs = [
      ...(input.quoteId ? [input.quoteId] : []),
      ...(input.quotePaymentCode ? [input.quotePaymentCode] : []),
    ];

    const orderIntents = ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', input.issuerEntityId)
      .where('provider', '=', 'tingee')
      .where((eb) => {
        const orderCond = eb.and([
          eb('reference_kind', '=', 'sales_order'),
          eb('reference_id', 'in', orderRefs),
        ]);
        return quoteRefs.length > 0
          ? eb.or([orderCond, eb.and([eb('reference_kind', '=', 'quote'), eb('reference_id', 'in', quoteRefs)])])
          : orderCond;
      });

    // Asked of every matching intent, not of the page below: an older partial collection must still block a second
    // transfer after more than 20 newer unpaid intents (#12423).
    const collected = await orderIntents
      .select('id')
      .where((eb) => eb.or([eb('status', 'in', ['partial', 'paid']), eb('paid_amount', '>', '0')]))
      .limit(1)
      .executeTakeFirst();
    const hasPartialCollection = collected !== undefined;

    const intentRows = await orderIntents
      .select([
        'provider',
        'status',
        'amount',
        'currency',
        'payment_url',
        'qr_data',
        'virtual_account_number',
        'bank_code',
        'expires_at',
        'paid_at',
        'reference_kind',
        'created_at',
      ])
      // Paid first, as on the public order page, so a paid intent is never cut off by newer unpaid ones.
      .orderBy(sql`(status = 'paid') DESC`)
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute();

    const nowMs = Date.now();
    const eligibleIntents = intentRows
      .filter((i): i is (typeof intentRows)[number] & { status: 'pending' | 'paid' } => {
        if (i.currency !== input.currency) return false;
        if (!money(i.amount).equals(money(orderTotal))) return false;
        if (i.status === 'paid') return true;
        if (i.status === 'pending' && input.paymentStatus === 'unpaid' && !hasPartialCollection) {
          return i.expires_at === null || new Date(i.expires_at).getTime() > nowMs;
        }
        return false;
      })
      .sort((a, b) => {
        const paidDiff = Number(b.status === 'paid') - Number(a.status === 'paid');
        if (paidDiff !== 0) return paidDiff;
        const kindDiff = Number(b.reference_kind === 'sales_order') - Number(a.reference_kind === 'sales_order');
        if (kindDiff !== 0) return kindDiff;
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      });

    const top = eligibleIntents[0];
    const paymentCollection: PublicPaymentCollectionView | null = top
      ? {
          provider: top.provider,
          status: top.status,
          amount: money(top.amount).toFixed(),
          currency: top.currency,
          paymentUrl: top.payment_url && top.payment_url.startsWith('https://') ? top.payment_url : null,
          qrData: top.qr_data,
          virtualAccountNumber: top.virtual_account_number,
          bankCode: top.bank_code,
          expiresAt: top.expires_at ? new Date(top.expires_at).toISOString() : null,
          paidAt: top.paid_at ? new Date(top.paid_at).toISOString() : null,
        }
      : null;

    if (input.currency !== 'VND' || (!input.paymentCode && !input.hasMilestones) || input.paymentStatus !== 'unpaid' || hasPartialCollection) {
      return { bankCandidates: [], paymentCollection, hasPartialCollection };
    }

    const bankRows = await ctx.trx
      .selectFrom('ludy_finance.bank_account_number')
      .select(['bank_code', 'account_number'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', input.issuerEntityId)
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

// Read-only Finance port for deterministic VND milestone bank-feed matching (#12627, Wave H1).
export const financeMilestonePaymentMatches = defineQuery({
  name: 'finance.bank.milestone_payment_matches',
  input: zFinanceMilestonePaymentMatchQuery,
  access: REQUESTERS,
  handler: async (ctx, input): Promise<FinanceMilestonePaymentMatchResult> => {
    if (input.milestones.length === 0) return { matches: [] };
    const bookCurrency = await orgBookCurrency(ctx);
    if (bookCurrency !== 'VND') return { matches: [] };

    const entityIds = [...new Set(input.milestones.map((m) => m.issuerEntityId))];
    const exactAmounts = [...new Set(input.milestones.map((m) => money(m.amount).toFixed()))];
    const earliestConfirmedOn = input.milestones.reduce(
      (min, m) => (m.confirmedOn < min ? m.confirmedOn : min),
      input.milestones[0]!.confirmedOn,
    );
    const minWindowDate = isoDateDaysAgo(new Date(), MAX_LOOKBACK_DAYS);
    const sinceDate = earliestConfirmedOn > minWindowDate ? earliestConfirmedOn : minWindowDate;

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
      .where(sql<boolean>`l.amount = ANY(${exactAmounts}::numeric[])`)
      .where(sql<boolean>`pg_catalog.upper(COALESCE(l.description, '') || ' ' || COALESCE(l.bank_ref, '')) LIKE '%LDYM%'`)
      .orderBy('l.value_date', 'desc')
      .orderBy('l.id', 'desc')
      .limit(BANK_LINE_MATCH_LIMIT + 1)
      .execute();

    if (lineRows.length > BANK_LINE_MATCH_LIMIT) return { matches: [] };
    const bankLines: OrderMatchBankLine[] = lineRows.map((row) => ({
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

    return { matches: matchMilestoneBankCredits(input.milestones, bankLines) };
  },
});
