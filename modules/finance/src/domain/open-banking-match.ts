// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic bank-to-ledger reconciliation matcher for Wise Business, Stripe, Plaid, GoCardless,
// and Tingee VA / Payment Collection (issue #13002, Wave 27-3).
//
// Invariants:
// - Strictly proposal-only: never posts journal entries or bypasses human approval.
// - Works 100% with AI off (zero LLM calls, zero network I/O, zero database access).
// - All monetary arithmetic uses decimal.js (@ludy/l10n-vn); zero JS floating-point math.
// - Strict ISO 4217 currency equality: cross-currency mismatches are always refused.
import type {
  ConfidenceTier,
  OpenBankingMatchHint,
  OpenBankingMatchRule,
  OpenBankingProvider,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { daysBetweenIsoDates, nameKey, numbersIn } from './bank-match.ts';
import { defaultBankFeeToleranceDecimal } from './bank-fee-settlement.ts';
import { canonical, minorUnits } from './money.ts';
import { foldVietnamese } from './portal-status.ts';
import { matchesInvoiceTransferTag } from './vietqr-collection.ts';

export const OPEN_BANKING_DATE_WINDOW_DAYS = 5;

const ISO_4217_RE = /^[A-Z]{3}$/;

export interface OpenBankingLineInput {
  date: string;
  description: string;
  amount: string;
  currency: string;
  reference?: string | null | undefined;
  counterpartyAccount?: string | null | undefined;
  providerHint?: OpenBankingProvider | null | undefined;
}

export interface OpenBankingPartyCandidate {
  id: string;
  name: string;
  taxCode?: string | null | undefined;
}

export interface OpenBankingInvoiceCandidate {
  id?: string | undefined;
  partyId: string;
  series: string;
  number: string;
  date: string;
  total: string;
  currency: string;
  isRecurring?: boolean | undefined;
}

export interface OpenBankingIntentCandidate {
  id: string;
  partyId: string | null;
  provider: string;
  amount: string;
  currency: string;
  virtualAccountNumber?: string | null | undefined;
  providerIntentId?: string | null | undefined;
  description?: string | null | undefined;
  referenceKind?: string | null | undefined;
  referenceId?: string | null | undefined;
}

export interface OpenBankingMatchOptions {
  toleranceMin?: string | undefined;
  toleranceRate?: string | undefined;
  dateWindowDays?: number | undefined;
}

export interface OpenBankingFeeSplitDetail {
  invoiceOpenAmount: string;
  bankAmount: string;
  feeAmount: string;
  feeRatePct: string;
  toleranceMax: string;
}

export interface OpenBankingMatchCandidate {
  rule: OpenBankingMatchRule;
  provider: OpenBankingProvider | null;
  partyId: string;
  confidence: ConfidenceTier;
  score: string;
  currency: string;
  invoice?: { id?: string | undefined; series: string; number: string } | undefined;
  intentId?: string | undefined;
  feeSplit?: OpenBankingFeeSplitDetail | undefined;
  daysApart?: number | undefined;
}

export interface OpenBankingMatchResult {
  provider: OpenBankingProvider | null;
  suggested: OpenBankingMatchCandidate | null;
  candidates: OpenBankingMatchCandidate[];
  feeSplitCandidates: OpenBankingMatchCandidate[];
}

export function normalizeIsoCurrency(code: string | null | undefined): string | null {
  if (!code) return null;
  const normalized = code.trim().toUpperCase();
  return ISO_4217_RE.test(normalized) ? normalized : null;
}

export function currenciesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const normA = normalizeIsoCurrency(a);
  const normB = normalizeIsoCurrency(b);
  return normA !== null && normB !== null && normA === normB;
}

function parseDecimalSafe(raw: string | null | undefined): DecimalValue | null {
  if (!raw) return null;
  try {
    const d = money(raw.trim());
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeToken(haystack: string, token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length === 0) return false;
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(trimmed)}(?![A-Za-z0-9])`, 'i');
  return re.test(haystack);
}

function foldedWords(text: string): string[] {
  return foldVietnamese(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

function stripNonAlnum(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/**
 * Deterministic provider detection from bank statement description and reference text.
 */
export function detectOpenBankingProvider(
  description: string,
  reference?: string | null | undefined,
): OpenBankingProvider | null {
  const raw = [description, reference ?? ''].filter(Boolean).join(' ');
  const norm = foldVietnamese(raw).toLowerCase();
  if (/\btingee\b/.test(norm) || /\bva[-_\s]?tingee\b/.test(norm)) return 'tingee';
  if (/\bstripe\b/.test(norm) || /\b(ch|pi|po|txn)_[a-z0-9]{6,}\b/i.test(raw)) return 'stripe';
  if (/\b(wise|transferwise)\b/.test(norm) || /\btw-[0-9]{6,}\b/i.test(raw)) return 'wise';
  if (/\b(gocardless|nordigen)\b/.test(norm) || /\bgc-[a-z0-9]{6,}\b/i.test(raw)) return 'gocardless';
  if (/\bplaid\b/.test(norm)) return 'plaid';
  return null;
}

function matchesPartyName(partyName: string, haystackWords: readonly string[], haystackCompact: string): boolean {
  const key = nameKey(partyName);
  if (!key) return false;
  const spaced = ` ${key.join(' ')} `;
  const haystackSpaced = ` ${haystackWords.join(' ')} `;
  if (haystackSpaced.includes(spaced)) return true;
  const joined = key.join('');
  return joined.length >= 6 && haystackCompact.includes(joined);
}

/**
 * Matches both Vietnam numeric invoice numbers (with/without leading zeros, LDY tags, series/number)
 * and international/recurring alphanumeric invoice references (e.g. INV-2026-0042, REC-2026-01).
 */
export function matchesOpenBankingInvoiceRef(
  haystack: string,
  series: string,
  number: string,
): boolean {
  if (matchesInvoiceTransferTag(haystack, { series, number })) return true;

  const trimmedSeries = series.trim();
  const trimmedNumber = number.trim();
  if (!trimmedNumber) return false;

  if (trimmedSeries.length > 0) {
    for (const sep of ['/', '-', ' ', '']) {
      const combined = `${trimmedSeries}${sep}${trimmedNumber}`;
      if (combined.length >= 4 && containsWholeToken(haystack, combined)) return true;
    }
  }

  // Alphanumeric invoice numbers (e.g. INV-2026-0042, REC-001, SI2026-10)
  if (/[A-Za-z]/.test(trimmedNumber)) {
    if (trimmedNumber.length >= 4 && containsWholeToken(haystack, trimmedNumber)) return true;
    const compactNum = stripNonAlnum(trimmedNumber);
    if (compactNum.length >= 5 && containsWholeToken(haystack, compactNum)) return true;
    return false;
  }

  // Purely numeric invoice number: match normalized number without leading zeros
  const normalizedNum = trimmedNumber.replace(/^0+(?=[0-9])/, '');
  if (normalizedNum === '0') return false;
  return numbersIn(haystack).has(normalizedNum);
}

function matchesIntentReference(
  line: OpenBankingLineInput,
  haystack: string,
  intent: OpenBankingIntentCandidate,
): boolean {
  const va = intent.virtualAccountNumber?.trim();
  if (va && va.length >= 6) {
    const cleanVa = stripNonAlnum(va);
    const cleanCounterparty = line.counterpartyAccount ? stripNonAlnum(line.counterpartyAccount) : '';
    if (cleanCounterparty.length >= 6 && cleanCounterparty === cleanVa) return true;
    if (containsWholeToken(haystack, va) || (cleanVa !== va && containsWholeToken(haystack, cleanVa))) return true;
  }

  const extId = intent.providerIntentId?.trim();
  if (extId && extId.length >= 4 && containsWholeToken(haystack, extId)) return true;

  const desc = intent.description?.trim();
  if (desc) {
    // Match explicit LDY collection codes or compact intent codes inside description
    const codeTokens = desc.match(/\b(?:LDY[A-Z0-9]{6,}|[A-Z]{2,6}[-_]?[0-9]{4,}[A-Z0-9]*)\b/gi) ?? [];
    for (const token of codeTokens) {
      if (containsWholeToken(haystack, token)) return true;
    }
    if (desc.length >= 6 && !/\s/.test(desc) && containsWholeToken(haystack, desc)) return true;
  }

  return false;
}

function computeTolerance(
  invoiceOpen: DecimalValue,
  currency: string,
  options?: OpenBankingMatchOptions,
): DecimalValue {
  const customMin = options?.toleranceMin ? parseDecimalSafe(options.toleranceMin) : null;
  const customRate = options?.toleranceRate ? parseDecimalSafe(options.toleranceRate) : null;
  if (customMin !== null || customRate !== null) {
    const floor = customMin && customMin.greaterThanOrEqualTo(0) ? customMin : defaultBankFeeToleranceDecimal('0', currency);
    const rate = customRate && customRate.greaterThanOrEqualTo(0) ? customRate : money('0.02');
    return Decimal.max(floor, invoiceOpen.times(rate));
  }
  return defaultBankFeeToleranceDecimal(invoiceOpen.toFixed(), currency);
}

export function toOpenBankingMatchHint(candidate: OpenBankingMatchCandidate): OpenBankingMatchHint {
  return {
    rule: candidate.rule,
    provider: candidate.provider,
    confidence: candidate.confidence,
    score: candidate.score,
    currency: candidate.currency,
    ...(candidate.intentId ? { intentId: candidate.intentId } : {}),
    ...(candidate.daysApart !== undefined ? { daysApart: candidate.daysApart } : {}),
  };
}

/**
 * Evaluates a single bank statement line deterministically against open invoices and payment-collection
 * intents across Wise Business, Stripe, Plaid, GoCardless, and Tingee VA.
 *
 * Rules evaluated in precedence order:
 * 1. Tingee VA / payment-collection intent exact reference + exact ISO 4217 amount (`tingee_va_intent`).
 * 2. Recurring / sales invoice reference + exact ISO 4217 amount (`invoice_ref_exact`).
 * 3. Plaid / GoCardless counterparty + exact ISO 4217 amount + 5-day date window (`counterparty_amount_window`).
 * 4. Stripe / Wise gross-minus-fee split within configured tolerance (`gateway_fee_split`, surfaced in `feeSplitCandidates`).
 */
export function matchOpenBankingLine(input: {
  line: OpenBankingLineInput;
  parties: readonly OpenBankingPartyCandidate[];
  invoices: readonly OpenBankingInvoiceCandidate[];
  intents?: readonly OpenBankingIntentCandidate[] | undefined;
  options?: OpenBankingMatchOptions | undefined;
}): OpenBankingMatchResult {
  const lineCurrency = normalizeIsoCurrency(input.line.currency);
  const signedAmount = parseDecimalSafe(input.line.amount);
  const detectedProvider =
    input.line.providerHint ?? detectOpenBankingProvider(input.line.description, input.line.reference);

  if (!lineCurrency || !signedAmount || signedAmount.isZero()) {
    return { provider: detectedProvider, suggested: null, candidates: [], feeSplitCandidates: [] };
  }

  const lineAbs = signedAmount.abs();
  const isInflow = signedAmount.isPositive();
  const haystack = [input.line.description, input.line.reference ?? ''].filter(Boolean).join(' ');
  const haystackWords = foldedWords(haystack);
  const haystackCompact = haystackWords.join('');
  const partyById = new Map(input.parties.map((p) => [p.id, p]));
  const scale = minorUnits(lineCurrency);
  const dateWindowDays = Math.max(0, Math.trunc(input.options?.dateWindowDays ?? OPEN_BANKING_DATE_WINDOW_DAYS));

  // Rule (a): Tingee VA / payment-collection intent reference exact match (inflows only).
  const intentMatches: OpenBankingMatchCandidate[] = [];
  if (isInflow && input.intents && input.intents.length > 0) {
    const matchedPartyIds = new Set<string>();
    const rawIntentHits: Array<{ intent: OpenBankingIntentCandidate; partyId: string; provider: OpenBankingProvider | null }> = [];
    for (const intent of input.intents) {
      if (!intent.partyId || !partyById.has(intent.partyId)) continue;
      if (!currenciesMatch(lineCurrency, intent.currency)) continue;
      const intentAmount = parseDecimalSafe(intent.amount);
      if (!intentAmount || !intentAmount.equals(lineAbs)) continue;
      if (!matchesIntentReference(input.line, haystack, intent)) continue;
      matchedPartyIds.add(intent.partyId);
      const prov: OpenBankingProvider | null =
        intent.provider.toLowerCase() === 'tingee' ? 'tingee' : detectedProvider;
      rawIntentHits.push({ intent, partyId: intent.partyId, provider: prov });
    }
    const uniqueParty = matchedPartyIds.size === 1;
    const seenParties = new Set<string>();
    for (const hit of rawIntentHits) {
      if (seenParties.has(hit.partyId)) continue;
      seenParties.add(hit.partyId);
      intentMatches.push({
        rule: 'tingee_va_intent',
        provider: hit.provider,
        partyId: hit.partyId,
        confidence: uniqueParty ? 'high' : 'low',
        score: uniqueParty ? '0.96' : '0.50',
        currency: lineCurrency,
        intentId: hit.intent.id,
      });
    }
  }

  // Rule (b): Recurring / sales invoice reference + exact ISO 4217 amount match.
  const invoiceRefMatches: OpenBankingMatchCandidate[] = [];
  {
    const rawRefHits: OpenBankingInvoiceCandidate[] = [];
    const matchedPartyIds = new Set<string>();
    for (const inv of input.invoices) {
      if (!partyById.has(inv.partyId)) continue;
      if (!currenciesMatch(lineCurrency, inv.currency)) continue;
      const invTotal = parseDecimalSafe(inv.total);
      if (!invTotal || !invTotal.equals(lineAbs)) continue;
      if (!matchesOpenBankingInvoiceRef(haystack, inv.series, inv.number)) continue;
      matchedPartyIds.add(inv.partyId);
      rawRefHits.push(inv);
    }
    const uniqueParty = matchedPartyIds.size === 1;
    const seenParties = new Set<string>();
    for (const inv of rawRefHits) {
      if (seenParties.has(inv.partyId)) continue;
      seenParties.add(inv.partyId);
      invoiceRefMatches.push({
        rule: 'invoice_ref_exact',
        provider: detectedProvider,
        partyId: inv.partyId,
        confidence: uniqueParty ? 'high' : 'low',
        score: uniqueParty ? '0.95' : '0.50',
        currency: lineCurrency,
        invoice: { ...(inv.id ? { id: inv.id } : {}), series: inv.series, number: inv.number },
      });
    }
  }

  // Rule (c): Stripe / Wise gross-minus-fee split detection within configured tolerance.
  const feeSplitCandidates: OpenBankingMatchCandidate[] = [];
  {
    const isFeeGateway = detectedProvider === 'stripe' || detectedProvider === 'wise';
    const rawFeeHits: Array<{
      inv: OpenBankingInvoiceCandidate;
      feeAmount: DecimalValue;
      invTotal: DecimalValue;
      toleranceMax: DecimalValue;
      hasRef: boolean;
      hasParty: boolean;
    }> = [];

    for (const inv of input.invoices) {
      const party = partyById.get(inv.partyId);
      if (!party) continue;
      if (!currenciesMatch(lineCurrency, inv.currency)) continue;
      const invTotal = parseDecimalSafe(inv.total);
      if (!invTotal || invTotal.lessThanOrEqualTo(0)) continue;
      if (inv.date > input.line.date) continue;

      const delta = isInflow ? invTotal.minus(lineAbs) : lineAbs.minus(invTotal);
      if (delta.lessThanOrEqualTo(0)) continue;

      const toleranceDec = computeTolerance(invTotal, lineCurrency, input.options);
      if (delta.greaterThan(toleranceDec)) continue;

      const hasRef = matchesOpenBankingInvoiceRef(haystack, inv.series, inv.number);
      const hasParty = matchesPartyName(party.name, haystackWords, haystackCompact);
      // Require at least one deterministic signal (Stripe/Wise provider hint, invoice ref, or party name).
      if (!isFeeGateway && !hasRef && !hasParty) continue;

      rawFeeHits.push({
        inv,
        feeAmount: delta,
        invTotal,
        toleranceMax: toleranceDec.toDecimalPlaces(scale, Decimal.ROUND_FLOOR),
        hasRef,
        hasParty,
      });
    }

    const uniqueHit = rawFeeHits.length === 1;
    for (const hit of rawFeeHits) {
      const feeRatePct = hit.feeAmount
        .dividedBy(hit.invTotal)
        .times(100)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toFixed();
      let confidence: ConfidenceTier = 'low';
      let score = '0.50';
      if (uniqueHit && (hit.hasRef || (isFeeGateway && hit.hasParty))) {
        confidence = 'high';
        score = '0.90';
      } else if (uniqueHit && (isFeeGateway || hit.hasParty)) {
        confidence = 'medium';
        score = '0.75';
      }
      feeSplitCandidates.push({
        rule: 'gateway_fee_split',
        provider: detectedProvider,
        partyId: hit.inv.partyId,
        confidence,
        score,
        currency: lineCurrency,
        invoice: { ...(hit.inv.id ? { id: hit.inv.id } : {}), series: hit.inv.series, number: hit.inv.number },
        feeSplit: {
          invoiceOpenAmount: canonical(hit.invTotal),
          bankAmount: canonical(lineAbs),
          feeAmount: canonical(hit.feeAmount),
          feeRatePct,
          toleranceMax: canonical(hit.toleranceMax),
        },
      });
    }
  }

  // Rule (d): Plaid / GoCardless counterparty + exact ISO 4217 amount + 5-day date window match.
  const windowMatches: OpenBankingMatchCandidate[] = [];
  {
    const rawWindowHits: Array<{ inv: OpenBankingInvoiceCandidate; daysApart: number }> = [];
    const matchedPartyIds = new Set<string>();
    for (const inv of input.invoices) {
      const party = partyById.get(inv.partyId);
      if (!party) continue;
      if (!currenciesMatch(lineCurrency, inv.currency)) continue;
      const invTotal = parseDecimalSafe(inv.total);
      if (!invTotal || !invTotal.equals(lineAbs)) continue;
      const daysApart = Math.abs(daysBetweenIsoDates(inv.date, input.line.date));
      if (!Number.isFinite(daysApart) || daysApart > dateWindowDays) continue;
      if (!matchesPartyName(party.name, haystackWords, haystackCompact)) continue;
      matchedPartyIds.add(inv.partyId);
      rawWindowHits.push({ inv, daysApart });
    }
    rawWindowHits.sort((a, b) => a.daysApart - b.daysApart || a.inv.date.localeCompare(b.inv.date));
    const uniqueParty = matchedPartyIds.size === 1;
    const seenParties = new Set<string>();
    for (const hit of rawWindowHits) {
      if (seenParties.has(hit.inv.partyId)) continue;
      seenParties.add(hit.inv.partyId);
      windowMatches.push({
        rule: 'counterparty_amount_window',
        provider: detectedProvider,
        partyId: hit.inv.partyId,
        confidence: uniqueParty ? 'medium' : 'low',
        score: uniqueParty ? '0.82' : '0.48',
        currency: lineCurrency,
        invoice: { ...(hit.inv.id ? { id: hit.inv.id } : {}), series: hit.inv.series, number: hit.inv.number },
        daysApart: hit.daysApart,
      });
    }
  }

  // Merge exact-amount candidates in precedence order, deduplicating by partyId.
  const candidates: OpenBankingMatchCandidate[] = [];
  const seenCandidateParties = new Set<string>();
  for (const list of [intentMatches, invoiceRefMatches, windowMatches, feeSplitCandidates]) {
    for (const c of list) {
      if (seenCandidateParties.has(c.partyId)) continue;
      seenCandidateParties.add(c.partyId);
      candidates.push(c);
    }
  }

  // Pick single unambiguous exact-amount suggestion (fee splits use the 3-line net-of-fee workflow).
  let suggested: OpenBankingMatchCandidate | null = null;
  if (intentMatches.length === 1) {
    suggested = intentMatches[0]!;
  } else if (intentMatches.length === 0 && invoiceRefMatches.length === 1) {
    suggested = invoiceRefMatches[0]!;
  } else if (intentMatches.length === 0 && invoiceRefMatches.length === 0 && windowMatches.length === 1) {
    suggested = windowMatches[0]!;
  }

  return {
    provider: detectedProvider,
    suggested,
    candidates,
    feeSplitCandidates,
  };
}
