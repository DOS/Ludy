// Proof of non-cash payment for deducting input VAT (#917, #6646). A purchase at or above a threshold, VAT included,
// may have its input VAT deducted only with a non-cash payment document. Sources:
// - from 2025-07-01: 5 million VND, Law on VAT No. 48/2024/QH15 (Article 14) and Decree 181/2025/ND-CP (Article 26);
// - before: 20 million VND, Circular 219/2013/TT-BTC, Article 15.
// The threshold applies per invoice by its invoice date, and also to multiple purchases from one seller on the same
// day whose VAT-included total reaches the threshold (Decree 181/2025/ND-CP, Article 26).
import { isCalendarDate, money, type Money } from '@ludy/l10n-vn';

export interface NonCashThreshold {
  // First invoice date the threshold applies to; null for the earliest rule.
  from: string | null;
  amount: Money;
  source: string;
}

// Newest first. A new rule goes on top with its effective date.
export const NON_CASH_THRESHOLDS: readonly NonCashThreshold[] = [
  { from: '2025-07-01', amount: '5000000', source: 'Law on VAT 48/2024/QH15 Art. 14; Decree 181/2025/ND-CP Art. 26' },
  { from: null, amount: '20000000', source: 'Circular 219/2013/TT-BTC Art. 15' },
];

export function nonCashThreshold(invoiceDate: string, rules: readonly NonCashThreshold[] = NON_CASH_THRESHOLDS): NonCashThreshold {
  const rule = rules.find((r) => r.from === null || r.from <= invoiceDate);
  if (!rule) throw new Error(`no non-cash payment threshold for ${invoiceDate}`);
  return rule;
}

// How the invoice says it was paid (HTTToan of the e-invoice, free text): bank when it names only a non-cash way, cash
// when it names only cash, unknown otherwise (empty, both, offsetting, anything else), which the accountant checks.
export type PaymentMethodKind = 'bank' | 'cash' | 'unknown';

const fold = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();

const CASH = new Set(['tm', 'tien mat']);
const BANK = new Set(['ck', 'chuyen khoan', 'chuyen khoan ngan hang', 'ngan hang', 'the', 'quet the', 'the ngan hang', 'nh']);

export function paymentMethodKind(method: string | null): PaymentMethodKind {
  if (!method) return 'unknown';
  const parts = fold(method)
    .split(/[/,;+&]|\bhoac\b|\bva\b/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return 'unknown';
  if (parts.every((p) => BANK.has(p))) return 'bank';
  if (parts.every((p) => CASH.has(p))) return 'cash';
  return 'unknown';
}

/**
 * Returns true when an invoice carries a written deferred-payment contract reference, a valid
 * contractual due date (>= issueDate), AND a valid `asOfDate` proving the invoice is not yet
 * overdue (`asOfDate <= deferredDueDate`).
 * Missing/blank/invalid `asOfDate` never suppresses an alert (fail closed).
 * Per Decree 181/2025/ND-CP Art. 26 (and legacy Circular 219/2013/TT-BTC Art. 15), qualifying
 * deferred-payment purchases remain eligible before their due date without immediate bank proof.
 */
export function hasValidDeferredPaymentContract(
  invoice: {
    issueDate: string;
    paymentMethod?: string | null | undefined;
    deferredContractRef?: string | null | undefined;
    deferredDueDate?: string | null | undefined;
  },
  asOfDate?: string | null | undefined,
): boolean {
  // An invoice already recorded as paid in cash (TM / tiền mặt) cannot be rescued by a deferred contract.
  if (invoice.paymentMethod !== undefined && paymentMethodKind(invoice.paymentMethod) === 'cash') {
    return false;
  }
  const ref = invoice.deferredContractRef?.trim() ?? '';
  const due = invoice.deferredDueDate?.trim() ?? '';
  const checkDate = asOfDate?.trim() ?? '';
  if (ref.length === 0 || !isCalendarDate(due) || !isCalendarDate(checkDate)) return false;
  if (!isCalendarDate(invoice.issueDate) || due < invoice.issueDate) return false;
  return checkDate <= due;
}

// Whether an input invoice needs proof of non-cash payment checked: at or above the threshold of its date, not
// shown as paid by bank, and not covered by a valid non-overdue written deferred-payment contract.
export function needsPaymentCheck(
  invoice: {
    issueDate: string;
    total: Money;
    paymentMethod: string | null;
    deferredContractRef?: string | null | undefined;
    deferredDueDate?: string | null | undefined;
  },
  rules?: readonly NonCashThreshold[],
  asOfDate?: string | null | undefined,
): boolean {
  const threshold = nonCashThreshold(invoice.issueDate, rules);
  if (!money(invoice.total).greaterThanOrEqualTo(money(threshold.amount))) return false;
  if (paymentMethodKind(invoice.paymentMethod) === 'bank') return false;
  if (hasValidDeferredPaymentContract(invoice, asOfDate)) return false;
  return true;
}

export type PaymentCheckReason = 'single' | 'same_day_total';

export interface PaymentCheckInvoice {
  id: string;
  issueDate: string;
  total: Money;
  paymentMethod: string | null;
  sellerTaxCode: string | null;
  /** Optional fallback supplier key (e.g. partyId) for same-day grouping when sellerTaxCode is blank (#8358). */
  partyId?: string | null;
  /** Optional written deferred-payment contract/PO reference suppressing false non-cash flags prior to due date (#13400). */
  deferredContractRef?: string | null | undefined;
  /** Optional contractual payment due date (YYYY-MM-DD) paired with deferredContractRef (#13400). */
  deferredDueDate?: string | null | undefined;
}

// Finds every input invoice that needs proof of non-cash payment checked (#917, #6646, #8358, #13400):
// 1. Single invoice at or above the threshold of its date and not paid by bank ('single').
// 2. Multiple invoices from the same seller on the same invoice date whose VAT-included total reaches the threshold of
//    that date, flagging every non-bank invoice in the group ('same_day_total'; Decree 181/2025/ND-CP Art. 26). Grouped
//    by trimmed sellerTaxCode when present, falling back to folded partyId when sellerTaxCode is blank. Single-invoice
//    flags keep 'single'. Invoices covered by a valid non-overdue written deferred-payment contract are suppressed.
export function findPaymentChecks(
  invoices: readonly PaymentCheckInvoice[],
  rules?: readonly NonCashThreshold[],
  asOfDate?: string | null | undefined,
): Map<string, PaymentCheckReason> {
  const flagged = new Map<string, PaymentCheckReason>();
  const groups = new Map<string, PaymentCheckInvoice[]>();

  for (const inv of invoices) {
    if (needsPaymentCheck(inv, rules, asOfDate)) {
      flagged.set(inv.id, 'single');
    }
    const taxCode = inv.sellerTaxCode?.trim() ?? '';
    const foldedParty = taxCode.length === 0 ? fold(inv.partyId?.trim() ?? '') : '';
    const sellerKey = taxCode.length > 0 ? `tax:${taxCode}` : foldedParty.length > 0 ? `party:${foldedParty}` : '';
    if (sellerKey.length === 0) continue;
    const key = `${sellerKey}\0${inv.issueDate}`;
    const list = groups.get(key);
    if (list) {
      list.push(inv);
    } else {
      groups.set(key, [inv]);
    }
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    if (!first) continue;
    const threshold = nonCashThreshold(first.issueDate, rules);
    let dayTotal = money(0);
    let hasNonBank = false;
    for (const inv of group) {
      const amount = money(inv.total);
      dayTotal = dayTotal.plus(amount);
      if (amount.greaterThan(0) && paymentMethodKind(inv.paymentMethod) !== 'bank') hasNonBank = true;
    }
    if (!hasNonBank || !dayTotal.greaterThanOrEqualTo(money(threshold.amount))) continue;
    for (const inv of group) {
      if (!money(inv.total).greaterThan(0)) continue;
      if (paymentMethodKind(inv.paymentMethod) === 'bank') continue;
      if (hasValidDeferredPaymentContract(inv, asOfDate)) continue;
      if (!flagged.has(inv.id)) flagged.set(inv.id, 'same_day_total');
    }
  }

  return flagged;
}

// Explicit VAT-scope discriminator distinguishing input-VAT non-cash checks (Law on VAT 48/2024/QH15 Art. 14
// & Decree 181/2025/ND-CP Art. 26) from CIT deductible-expense exception reviews under Decree 441/2026/ND-CP (#11958).
export const VAT_NON_CASH_CHECK_KIND = 'vat_non_cash_required' as const;
export type NonCashCheckKind = 'vat_non_cash_required' | 'cit_decree_441_exception_review';

export interface VatNonCashCheckItem {
  id: string;
  kind: typeof VAT_NON_CASH_CHECK_KIND;
  taxScope: 'vat_input_deduction';
  reason: PaymentCheckReason;
  threshold: Money;
  ruleSource: string;
}

export interface DeferredContractSuppressionItem {
  id: string;
  deferredContractRef: string;
  deferredDueDate: string;
  threshold: Money;
  ruleSource: string;
}

// Structured wrapper over findPaymentChecks() that attaches explicit VAT input-deduction scope and legal provenance
// without altering any existing VAT threshold or same-day aggregation behavior (#11958, #13400).
export function evaluateVatNonCashChecks(
  invoices: readonly PaymentCheckInvoice[],
  rules: readonly NonCashThreshold[] = NON_CASH_THRESHOLDS,
  asOfDate?: string | null | undefined,
): VatNonCashCheckItem[] {
  const flagged = findPaymentChecks(invoices, rules, asOfDate);
  const byId = new Map<string, PaymentCheckInvoice>();
  for (const inv of invoices) byId.set(inv.id, inv);

  const items: VatNonCashCheckItem[] = [];
  for (const [id, reason] of flagged.entries()) {
    const inv = byId.get(id);
    if (!inv) continue;
    const rule = nonCashThreshold(inv.issueDate, rules);
    items.push({
      id,
      kind: VAT_NON_CASH_CHECK_KIND,
      taxScope: 'vat_input_deduction',
      reason,
      threshold: rule.amount,
      ruleSource: rule.source,
    });
  }
  return items;
}

/**
 * Evaluates VAT non-cash checks while also reporting invoices whose false-positive flag was
 * deterministically suppressed by a valid, non-overdue written deferred-payment contract (#13400).
 */
export function evaluateNonCashChecksWithDeferred(
  invoices: readonly PaymentCheckInvoice[],
  options?: { rules?: readonly NonCashThreshold[] | undefined; asOfDate?: string | null | undefined },
): {
  flagged: VatNonCashCheckItem[];
  suppressedByDeferredContract: DeferredContractSuppressionItem[];
} {
  const rules = options?.rules ?? NON_CASH_THRESHOLDS;
  const asOfDate = options?.asOfDate;
  const flagged = evaluateVatNonCashChecks(invoices, rules, asOfDate);
  const unlinkedFlagged = findPaymentChecks(
    invoices.map(({ deferredContractRef: _ref, deferredDueDate: _due, ...rest }) => rest),
    rules,
    asOfDate,
  );
  const flaggedIds = new Set(flagged.map((f) => f.id));
  const suppressedByDeferredContract: DeferredContractSuppressionItem[] = [];

  for (const inv of invoices) {
    if (!unlinkedFlagged.has(inv.id) || flaggedIds.has(inv.id)) continue;
    if (!hasValidDeferredPaymentContract(inv, asOfDate)) continue;
    const rule = nonCashThreshold(inv.issueDate, rules);
    suppressedByDeferredContract.push({
      id: inv.id,
      deferredContractRef: inv.deferredContractRef!.trim(),
      deferredDueDate: inv.deferredDueDate!.trim(),
      threshold: rule.amount,
      ruleSource: rule.source,
    });
  }

  return { flagged, suppressedByDeferredContract };
}
