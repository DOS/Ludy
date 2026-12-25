// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain logic for MISA-style Risk Control hub (Wave 70a, Issue #8125; Audit A9, Issue #8259).
// All money comparisons, conversions, and sums use decimal.js via @ludy/l10n-vn; all helpers are linear O(n).
//
// Statutory non-cash payment thresholds (VAT included) for high-value supplier tax-code review:
// - From 2025-07-01: 5,000,000 VND under Law on VAT No. 48/2024/QH15 (Article 14) and
//   Decree 181/2025/ND-CP (Article 26).
// - Before 2025-07-01: 20,000,000 VND under Decree 209/2013/ND-CP (Article 9) and
//   Circular 219/2013/TT-BTC (Article 15).
import {
  RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
  RISK_CONTROL_DEFAULT_STALE_DAYS,
  RISK_CONTROL_LEGACY_THRESHOLD_CITATION,
  RISK_CONTROL_THRESHOLD_EFFECTIVE_DATE,
  type FinanceRiskControlSummary,
  type RiskControlDuplicateInvoiceGroup,
  type RiskControlHighValueMissingTaxCodeItem,
  type RiskControlSeverityCounts,
  type RiskControlStaleProposalItem,
  type RiskControlStatus,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { BOOK_CURRENCY, checkRate, toBookAmount } from './foreign-currency.ts';
import { MoneyError, canonical, parseDecimal } from './money.ts';
import { nonCashThreshold } from './non-cash-payment.ts';

const MS_PER_DAY = 86_400_000;
const CUSTOM_THRESHOLD_CITATION = 'Custom threshold override';

export interface RiskControlPurchaseDocInput {
  readonly documentId: string;
  readonly partyId: string;
  readonly partyName: string;
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  /** Document total in `currency` (original face value for non-VND invoices, or VND for VND invoices). */
  readonly total: string;
  readonly currency: string;
  /** Authoritative booked VND total when already converted at posting time (e.g. `purchase_document.total` for FX rows). */
  readonly totalVnd?: string | null | undefined;
  /** Positive VND-per-unit exchange rate (e.g. '25450' for USD -> VND). Used when `totalVnd` is not provided. */
  readonly exchangeRate?: string | null | undefined;
  readonly taxCode: string | null;
  readonly voided?: boolean | undefined;
}

export interface RiskControlProposalInput {
  readonly proposalId: string;
  readonly command: string;
  readonly title: string;
  readonly createdAt: string;
}

export interface EvaluateRiskControlInput {
  readonly legalEntityId: string;
  readonly month: string;
  readonly purchaseDocs: readonly RiskControlPurchaseDocInput[];
  readonly pendingProposals: readonly RiskControlProposalInput[];
  readonly asOfIso: string;
  readonly staleDays?: number | undefined;
  readonly highValueThresholdVnd?: string | undefined;
  readonly totalPurchaseInvoices?: number | undefined;
  readonly totalStaleProposals?: number | undefined;
  readonly bookCurrency?: string | undefined;
  readonly localizationPack?: string | undefined;
}

export interface RiskControlThresholdRule {
  readonly amount: string;
  readonly citation: string;
}

export interface ResolvedRiskControlDocVnd {
  readonly currency: string;
  readonly total: string;
  readonly totalVnd: string | null;
  readonly exchangeRate: string | null;
  readonly missingExchangeRate: boolean;
}

export function normalizeRiskInvoiceNumber(raw: string): string {
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

export function resolveRiskControlThreshold(
  dateOrMonth: string,
  overrideVnd?: string | undefined,
  localizationPack?: string | undefined,
): RiskControlThresholdRule {
  if (overrideVnd !== undefined) {
    return {
      amount: canonical(money(overrideVnd)),
      citation: CUSTOM_THRESHOLD_CITATION,
    };
  }
  const pack = (localizationPack ?? 'vn').trim().toLowerCase();
  if (pack !== 'vn') {
    return {
      amount: '0',
      citation: '',
    };
  }
  const effectiveDate = dateOrMonth.length === 7 ? `${dateOrMonth}-01` : dateOrMonth;
  const rule = nonCashThreshold(effectiveDate);
  const citation =
    rule.from !== null && rule.from >= RISK_CONTROL_THRESHOLD_EFFECTIVE_DATE
      ? RISK_CONTROL_CURRENT_THRESHOLD_CITATION
      : RISK_CONTROL_LEGACY_THRESHOLD_CITATION;
  return {
    amount: canonical(money(rule.amount)),
    citation,
  };
}

export function resolveRiskControlDocVnd(
  doc: RiskControlPurchaseDocInput,
  bookCurrency: string = BOOK_CURRENCY,
): ResolvedRiskControlDocVnd {
  const book = bookCurrency.trim().toUpperCase();
  const currency = doc.currency.trim().toUpperCase();
  const docTotal = canonical(money(doc.total));

  if (currency === book) {
    const rawVnd = doc.totalVnd?.trim();
    if (rawVnd) {
      try {
        return {
          currency: book,
          total: docTotal,
          totalVnd: canonical(parseDecimal(rawVnd)),
          exchangeRate: null,
          missingExchangeRate: false,
        };
      } catch (error) {
        if (!(error instanceof MoneyError)) throw error;
      }
    }
    return {
      currency: book,
      total: docTotal,
      totalVnd: docTotal,
      exchangeRate: null,
      missingExchangeRate: false,
    };
  }

  const rawRate = doc.exchangeRate?.trim() ?? '';
  const rawTotalVnd = doc.totalVnd?.trim() ?? '';

  if (rawRate.length > 0) {
    try {
      const rate = checkRate(rawRate);
      if (rawTotalVnd.length > 0) {
        const bookedVnd = parseDecimal(rawTotalVnd);
        return {
          currency,
          total: docTotal,
          totalVnd: canonical(bookedVnd),
          exchangeRate: canonical(rate),
          missingExchangeRate: false,
        };
      }
      const convertedBook = toBookAmount(docTotal, rate, book);
      return {
        currency,
        total: docTotal,
        totalVnd: canonical(convertedBook),
        exchangeRate: canonical(rate),
        missingExchangeRate: false,
      };
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error;
      return {
        currency,
        total: docTotal,
        totalVnd: null,
        exchangeRate: null,
        missingExchangeRate: true,
      };
    }
  }

  if (rawTotalVnd.length > 0) {
    try {
      const bookedVnd = parseDecimal(rawTotalVnd);
      return {
        currency,
        total: docTotal,
        totalVnd: canonical(bookedVnd),
        exchangeRate: null,
        missingExchangeRate: false,
      };
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error;
    }
  }

  return {
    currency,
    total: docTotal,
    totalVnd: null,
    exchangeRate: null,
    missingExchangeRate: true,
  };
}

export function findDuplicateSupplierInvoices(
  docs: readonly RiskControlPurchaseDocInput[],
  bookCurrency: string = BOOK_CURRENCY,
): RiskControlDuplicateInvoiceGroup[] {
  const buckets = new Map<
    string,
    {
      partyId: string;
      partyName: string;
      normalizedInvoiceNumber: string;
      invoiceNumberDisplay: string;
      documentIds: string[];
      total: ReturnType<typeof money>;
      hasMissingExchangeRate: boolean;
      latestInvoiceDate: string;
    }
  >();

  for (const doc of docs) {
    if (doc.voided === true) continue;
    const normalized = normalizeRiskInvoiceNumber(doc.invoiceNumber);
    if (normalized === '') continue;
    const key = `${doc.partyId}::${normalized}`;
    const resolved = resolveRiskControlDocVnd(doc, bookCurrency);
    const amountVnd = resolved.totalVnd !== null ? money(resolved.totalVnd) : money(0);
    const existing = buckets.get(key);
    if (existing) {
      existing.documentIds.push(doc.documentId);
      existing.total = existing.total.plus(amountVnd);
      if (resolved.missingExchangeRate) existing.hasMissingExchangeRate = true;
      if (doc.invoiceDate > existing.latestInvoiceDate) {
        existing.latestInvoiceDate = doc.invoiceDate;
      }
    } else {
      buckets.set(key, {
        partyId: doc.partyId,
        partyName: doc.partyName,
        normalizedInvoiceNumber: normalized,
        invoiceNumberDisplay: doc.invoiceNumber.trim(),
        documentIds: [doc.documentId],
        total: amountVnd,
        hasMissingExchangeRate: resolved.missingExchangeRate,
        latestInvoiceDate: doc.invoiceDate,
      });
    }
  }

  const groups: RiskControlDuplicateInvoiceGroup[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.documentIds.length < 2) continue;
    groups.push({
      partyId: bucket.partyId,
      partyName: bucket.partyName,
      normalizedInvoiceNumber: bucket.normalizedInvoiceNumber,
      invoiceNumberDisplay: bucket.invoiceNumberDisplay,
      count: bucket.documentIds.length,
      totalAmount: canonical(bucket.total),
      hasMissingExchangeRate: bucket.hasMissingExchangeRate,
      documentIds: bucket.documentIds,
      latestInvoiceDate: bucket.latestInvoiceDate,
      severity: 'high',
    });
  }

  groups.sort((a, b) => {
    if (a.latestInvoiceDate !== b.latestInvoiceDate) {
      return b.latestInvoiceDate.localeCompare(a.latestInvoiceDate);
    }
    if (a.partyName !== b.partyName) {
      return a.partyName.localeCompare(b.partyName);
    }
    return a.normalizedInvoiceNumber.localeCompare(b.normalizedInvoiceNumber);
  });

  return groups;
}

export function findHighValueMissingTaxCode(
  docs: readonly RiskControlPurchaseDocInput[],
  thresholdVnd?: string | undefined,
  options?: { bookCurrency?: string | undefined; localizationPack?: string | undefined },
): RiskControlHighValueMissingTaxCodeItem[] {
  const localizationPack = (options?.localizationPack ?? 'vn').trim().toLowerCase();
  // Vietnam statutory 5M/20M VND missing-MST non-cash gate applies strictly to VN orgs unless an explicit custom override is given.
  if (localizationPack !== 'vn' && thresholdVnd === undefined) {
    return [];
  }
  const book = (options?.bookCurrency ?? BOOK_CURRENCY).trim().toUpperCase();
  const flagged: RiskControlHighValueMissingTaxCodeItem[] = [];
  const sameDayTotals = new Map<string, ReturnType<typeof money>>();
  const candidates: Array<{
    doc: RiskControlPurchaseDocInput;
    thresholdRule: RiskControlThresholdRule;
    resolved: ResolvedRiskControlDocVnd;
    totalVndText: string;
    totalVnd: ReturnType<typeof money>;
    dayKey: string | null;
  }> = [];

  for (const doc of docs) {
    if (doc.voided === true) continue;
    const hasTaxCode = doc.taxCode !== null && doc.taxCode.trim().length > 0;
    if (hasTaxCode) continue;

    const thresholdRule = resolveRiskControlThreshold(doc.invoiceDate, thresholdVnd, localizationPack);
    const resolved = resolveRiskControlDocVnd(doc, book);

    if (resolved.missingExchangeRate || resolved.totalVnd === null) {
      // Never compare a raw foreign-currency amount to a book-currency threshold. Flag any positive
      // non-book purchase missing both supplier tax code and exchange rate for manual review.
      const faceAmount = money(resolved.total);
      if (faceAmount.lessThanOrEqualTo(0)) continue;
      flagged.push({
        documentId: doc.documentId,
        partyId: doc.partyId,
        partyName: doc.partyName,
        invoiceNumber: doc.invoiceNumber.trim(),
        invoiceDate: doc.invoiceDate,
        total: resolved.total,
        foreignTotal: resolved.currency === book ? null : resolved.total,
        currency: resolved.currency,
        totalVnd: null,
        exchangeRate: null,
        missingExchangeRate: true,
        appliedThresholdVnd: thresholdRule.amount,
        thresholdCitation: thresholdRule.citation,
        severity: 'high',
      });
      continue;
    }

    const totalVndText = resolved.totalVnd;
    const totalVnd = money(totalVndText);
    const normalizedParty = doc.partyId.trim().toLowerCase();
    const dayKey = normalizedParty.length > 0 ? `${normalizedParty}\0${doc.invoiceDate}` : null;
    if (dayKey !== null) {
      sameDayTotals.set(dayKey, (sameDayTotals.get(dayKey) ?? money(0)).plus(totalVnd));
    }
    candidates.push({ doc, thresholdRule, resolved, totalVndText, totalVnd, dayKey });
  }

  for (const { doc, thresholdRule, resolved, totalVndText, totalVnd, dayKey } of candidates) {
    const threshold = money(thresholdRule.amount);
    // Aggregate same-day (partyId, invoiceDate) totals for split purchases without MST (#8358; Decree 181/2025/ND-CP Art. 26).
    const dayTotal = dayKey !== null ? (sameDayTotals.get(dayKey) ?? totalVnd) : totalVnd;
    const meetsSingle = totalVnd.greaterThanOrEqualTo(threshold);
    const meetsSameDay = totalVnd.greaterThan(0) && dayTotal.greaterThanOrEqualTo(threshold);
    if (!meetsSingle && !meetsSameDay) continue;
    flagged.push({
      documentId: doc.documentId,
      partyId: doc.partyId,
      partyName: doc.partyName,
      invoiceNumber: doc.invoiceNumber.trim(),
      invoiceDate: doc.invoiceDate,
      // Keep `total` in VND so older open tabs never misdisplay foreign face values as VND;
      // new UI renders `foreignTotal` in `currency` alongside `totalVnd`.
      total: totalVndText,
      foreignTotal: resolved.currency === book ? null : resolved.total,
      currency: resolved.currency,
      totalVnd: totalVndText,
      exchangeRate: resolved.exchangeRate,
      missingExchangeRate: false,
      appliedThresholdVnd: thresholdRule.amount,
      thresholdCitation: thresholdRule.citation,
      severity: 'high',
    });
  }

  flagged.sort((a, b) => {
    if (a.invoiceDate !== b.invoiceDate) {
      return b.invoiceDate.localeCompare(a.invoiceDate);
    }
    return a.documentId.localeCompare(b.documentId);
  });

  return flagged;
}

export function findStalePendingProposals(
  proposals: readonly RiskControlProposalInput[],
  asOfIso: string,
  staleDays: number = RISK_CONTROL_DEFAULT_STALE_DAYS,
): RiskControlStaleProposalItem[] {
  const asOfMs = Date.parse(asOfIso);
  if (Number.isNaN(asOfMs)) return [];
  const thresholdDays = Math.max(1, Math.floor(staleDays));
  const items: RiskControlStaleProposalItem[] = [];

  for (const proposal of proposals) {
    if (!proposal.command.startsWith('finance.')) continue;
    const createdMs = Date.parse(proposal.createdAt);
    if (Number.isNaN(createdMs)) continue;
    const ageDays = Math.floor((asOfMs - createdMs) / MS_PER_DAY);
    if (ageDays < thresholdDays) continue;
    items.push({
      proposalId: proposal.proposalId,
      command: proposal.command,
      title: proposal.title,
      createdAt: proposal.createdAt,
      ageDays,
      severity: 'medium',
    });
  }

  items.sort((a, b) => {
    if (a.ageDays !== b.ageDays) return b.ageDays - a.ageDays;
    if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
    return a.proposalId.localeCompare(b.proposalId);
  });

  return items;
}

export function evaluateRiskControlSummary(input: EvaluateRiskControlInput): FinanceRiskControlSummary {
  const staleDays = input.staleDays ?? RISK_CONTROL_DEFAULT_STALE_DAYS;
  const bookCurrency = (input.bookCurrency ?? BOOK_CURRENCY).trim().toUpperCase();
  const localizationPack = (input.localizationPack ?? 'vn').trim().toLowerCase();
  const periodThreshold = resolveRiskControlThreshold(
    input.month,
    input.highValueThresholdVnd,
    localizationPack,
  );
  const duplicateInvoices = findDuplicateSupplierInvoices(input.purchaseDocs, bookCurrency);
  const highValueMissingTaxCode = findHighValueMissingTaxCode(input.purchaseDocs, input.highValueThresholdVnd, {
    bookCurrency,
    localizationPack,
  });
  const stalePendingProposals = findStalePendingProposals(input.pendingProposals, input.asOfIso, staleDays);

  const severityCounts: RiskControlSeverityCounts = { high: 0, medium: 0, low: 0 };
  for (const item of duplicateInvoices) severityCounts[item.severity] += 1;
  for (const item of highValueMissingTaxCode) severityCounts[item.severity] += 1;
  for (const item of stalePendingProposals) severityCounts[item.severity] += 1;

  const totalFindings = severityCounts.high + severityCounts.medium + severityCounts.low;

  const scannedPurchaseInvoices = input.purchaseDocs.length;
  const totalPurchaseInvoices = Math.max(
    scannedPurchaseInvoices,
    input.totalPurchaseInvoices ?? scannedPurchaseInvoices,
  );
  const purchaseInvoicesTruncated = totalPurchaseInvoices > scannedPurchaseInvoices;

  const scannedStaleProposals = input.pendingProposals.length;
  const totalStaleProposals = Math.max(
    scannedStaleProposals,
    input.totalStaleProposals ?? scannedStaleProposals,
  );
  const staleProposalsTruncated = totalStaleProposals > scannedStaleProposals;

  const truncated = purchaseInvoicesTruncated || staleProposalsTruncated;

  // Never report 'clean' when invoices or proposals were truncated beyond the scan cap.
  const status: RiskControlStatus =
    severityCounts.high > 0 ? 'critical' : totalFindings > 0 || truncated ? 'attention' : 'clean';

  return {
    legalEntityId: input.legalEntityId,
    month: input.month,
    staleDays,
    highValueThresholdVnd: periodThreshold.amount,
    thresholdCitation: periodThreshold.citation,
    status,
    severityCounts,
    totalFindings,
    truncated,
    purchaseInvoicesTruncated,
    scannedPurchaseInvoices,
    totalPurchaseInvoices,
    staleProposalsTruncated,
    scannedStaleProposals,
    totalStaleProposals,
    duplicateInvoices,
    highValueMissingTaxCode,
    stalePendingProposals,
  };
}
