// SPDX-License-Identifier: AGPL-3.0-only
// Pure, decimal-safe domain helpers for the Standalone TK 141 Advances & Expense Claims workspace (#10103, Wave 5C-B2; Refs #10099).
// Zero JS floating-point arithmetic: every monetary calculation runs through decimal.js (@ludy/l10n-vn money()).
import {
  cashRootOf,
  isCalendarDate,
  isInternationalRegime,
  type AccountingRegime,
  type EmployeeAdvanceStatusContract,
  type EmployeeAdvanceView,
  type ExpenseClaimDeltaModeContract,
  type ExpenseClaimKindContract,
  type ExpenseClaimLinePaymentMethodContract,
  type ExpenseClaimStatusContract,
  type ExpenseClaimView,
  type InboxAdvanceRefundPreview,
  type InboxAdvanceRequestPreview,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import { showDecimal } from './decimal-input.ts';
import { isVoucherAmount, minorUnitsOf, normalizeAmount } from './vouchers.ts';

export const ADVANCE_ACCOUNT_CODE = '141';
export const NON_CASH_VAT_EFFECTIVE_DATE = '2025-07-01';
export const NON_CASH_VAT_THRESHOLD_VND = '5000000';
export const LEGACY_NON_CASH_VAT_THRESHOLD_VND = '20000000';

export const ADVANCE_STATUS_ORDER: readonly EmployeeAdvanceStatusContract[] = [
  'draft',
  'pending_approval',
  'disbursed',
  'partially_settled',
  'settled',
  'cancelled',
];

export const CLAIM_STATUS_ORDER: readonly ExpenseClaimStatusContract[] = [
  'draft',
  'pending_approval',
  'approved',
  'rejected',
  'cancelled',
];

export function nonCashThresholdForDate(isoDate: string): string {
  return isoDate >= NON_CASH_VAT_EFFECTIVE_DATE ? NON_CASH_VAT_THRESHOLD_VND : LEGACY_NON_CASH_VAT_THRESHOLD_VND;
}

export function isCashOrBankPayoutAccount(accountCode: string, regime?: AccountingRegime): boolean {
  if (regime !== undefined && isInternationalRegime(regime)) {
    const cashRoot = cashRootOf('cash_receipt', regime);
    const bankRoot = cashRootOf('bank_credit', regime);
    return (
      accountCode === cashRoot ||
      accountCode.startsWith(`${cashRoot}.`) ||
      accountCode === bankRoot ||
      accountCode.startsWith(`${bankRoot}.`)
    );
  }
  return accountCode.startsWith('111') || accountCode.startsWith('112');
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function formatRefundDefaultAmount(
  remainingAmount: string,
  currency: string,
  locale: Locale,
): string {
  const parsed = parseDecimalSafe(remainingAmount);
  if (!parsed || !parsed.greaterThan(0)) return '';
  const minor = minorUnitsOf(currency);
  const fixed = parsed.toFixed(minor);
  const canonicalStr = minor > 0 ? fixed.replace(/\.?0+$/, '') : fixed;
  return minor > 0 ? showDecimal(canonicalStr, locale) : canonicalStr;
}

export function normalizeRefundAmount(raw: string, currency = 'VND', locale?: Locale): string {
  return normalizeAmount(raw, currency, locale);
}

export type AdvanceRefundFieldKey = 'refundDate' | 'amount' | 'receiptAccount' | 'note';
export type AdvanceRefundErrorCode =
  | 'dateRequired'
  | 'refundBeforeAdvance'
  | 'amountPositiveCurrency'
  | 'refundExceedsRemaining'
  | 'receiptAccountRequired'
  | 'noteInvalid';

export type AdvanceRefundValidationResult =
  | { ok: true; normalizedAmount: string; trimmedNote: string | undefined }
  | { ok: false; errors: Partial<Record<AdvanceRefundFieldKey, AdvanceRefundErrorCode>> };

export function validateAdvanceRefundInput(input: {
  refundDate: string;
  advanceDate: string;
  amount: string;
  remainingAmount: string;
  currency: string;
  receiptAccount: string;
  note: string;
  locale: Locale;
  regime?: AccountingRegime | undefined;
}): AdvanceRefundValidationResult {
  const errors: Partial<Record<AdvanceRefundFieldKey, AdvanceRefundErrorCode>> = {};

  if (!input.refundDate || !isCalendarDate(input.refundDate)) {
    errors.refundDate = 'dateRequired';
  } else if (input.advanceDate && input.refundDate < input.advanceDate) {
    errors.refundDate = 'refundBeforeAdvance';
  }

  const normalizedAmount = normalizeRefundAmount(input.amount, input.currency, input.locale);
  if (!isVoucherAmount(normalizedAmount, input.currency)) {
    errors.amount = 'amountPositiveCurrency';
  } else {
    const refundDecimal = parseDecimalSafe(normalizedAmount);
    const remainingDecimal = parseDecimalSafe(input.remainingAmount);
    if (!refundDecimal || !refundDecimal.greaterThan(0)) {
      errors.amount = 'amountPositiveCurrency';
    } else if (remainingDecimal && refundDecimal.greaterThan(remainingDecimal)) {
      errors.amount = 'refundExceedsRemaining';
    }
  }

  if (!input.receiptAccount || !isCashOrBankPayoutAccount(input.receiptAccount, input.regime)) {
    errors.receiptAccount = 'receiptAccountRequired';
  }

  const cleanedNote = input.note.replace(/[\r\n]+/g, ' ').trim();
  if (cleanedNote.length > 300 || hasControlChars(cleanedNote)) {
    errors.note = 'noteInvalid';
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    normalizedAmount,
    trimmedNote: cleanedNote.length > 0 ? cleanedNote : undefined,
  };
}

export function normalizeMoneyInput(raw: string): string {
  const trimmed = raw.replace(/[\s_]/g, '').trim();
  if (/^-?\d{1,3}(,\d{3})+$/.test(trimmed)) {
    return trimmed.replace(/,/g, '');
  }
  return trimmed;
}

export function parseDecimalSafe(raw: string): InstanceType<typeof Decimal> | null {
  const cleaned = normalizeMoneyInput(raw);
  if (!cleaned || !/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  try {
    return money(cleaned);
  } catch {
    return null;
  }
}

export function isPositiveWholeVnd(raw: string): boolean {
  const cleaned = normalizeMoneyInput(raw);
  if (!/^\d+$/.test(cleaned)) return false;
  const d = parseDecimalSafe(cleaned);
  return d !== null && d.greaterThan(0) && d.isInteger();
}

export function isNonNegativeWholeVnd(raw: string): boolean {
  const cleaned = normalizeMoneyInput(raw);
  if (!/^\d+$/.test(cleaned)) return false;
  const d = parseDecimalSafe(cleaned);
  return d !== null && d.greaterThanOrEqualTo(0) && d.isInteger();
}

export interface DraftExpenseClaimLine {
  localId: string;
  expenseDate: string;
  description: string;
  expenseAccount: string;
  amountNet: string;
  vatAmount: string;
  vatDeductible: boolean;
  paymentMethod: ExpenseClaimLinePaymentMethodContract;
  vendorName: string;
  vendorTaxCode: string;
  invoiceSeries: string;
  invoiceNumber: string;
  invoiceDate: string;
}

export interface DraftClaimEvaluation {
  totalNet: string;
  totalVat: string;
  totalAmount: string;
  nonCashVatRiskLineNos: number[];
  missingVatInvoiceLineNos: number[];
  hasVatNonCashRisk: boolean;
  hasMissingInvoice: boolean;
}

// Mirrors backend modules/finance/src/domain/non-cash-payment.ts fold(): strips Vietnamese diacritics and maps đ/Đ -> d.
function foldVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

// Mirrors backend modules/finance/src/domain/employee-advance.ts & non-cash-payment.ts:
// - flags non-bank lines >= 5M VND (or >= 20M VND before 2025-07-01);
// - includes bank lines in the same-day same-vendor cumulative 5M sum while only flagging non-bank lines;
// - folds Vietnamese diacritics on vendorName when vendorTaxCode is blank;
// - flags lines with VAT > 0 and no invoice number (matching backend missingVatInvoice).
export function evaluateDraftClaimLines(lines: readonly DraftExpenseClaimLine[]): DraftClaimEvaluation {
  let totalNet = new Decimal(0);
  let totalVat = new Decimal(0);
  let totalAmount = new Decimal(0);

  const lineTotals: Array<{
    lineNo: number;
    date: string;
    total: InstanceType<typeof Decimal>;
    vat: InstanceType<typeof Decimal>;
    vatDeductible: boolean;
    paymentMethod: ExpenseClaimLinePaymentMethodContract;
    vendorKey: string | null;
    hasInvoiceNumber: boolean;
  }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const net = parseDecimalSafe(line.amountNet) ?? new Decimal(0);
    const vat = parseDecimalSafe(line.vatAmount) ?? new Decimal(0);
    const safeNet = net.lessThan(0) ? new Decimal(0) : net;
    const safeVat = vat.lessThan(0) ? new Decimal(0) : vat;
    const total = safeNet.plus(safeVat);

    totalNet = totalNet.plus(safeNet);
    totalVat = totalVat.plus(safeVat);
    totalAmount = totalAmount.plus(total);

    const taxCode = line.vendorTaxCode.trim();
    const foldedVendorName = taxCode.length === 0 ? foldVietnamese(line.vendorName.trim()) : '';
    const vendorKey = taxCode.length > 0 ? `tax:${taxCode}` : foldedVendorName.length > 0 ? `party:${foldedVendorName}` : null;

    lineTotals.push({
      lineNo: i + 1,
      date: line.invoiceDate.trim() || line.expenseDate.trim(),
      total,
      vat: safeVat,
      vatDeductible: line.vatDeductible,
      paymentMethod: line.paymentMethod,
      vendorKey,
      hasInvoiceNumber: line.invoiceNumber.trim().length > 0,
    });
  }

  // Mirrors backend findPaymentChecks(): group ALL lines (both bank and non-bank) by same vendor & same date
  // for Decree 181/2025/ND-CP cumulative 5M VND check, while only flagging non-bank lines.
  const sameDayVendorGroups = new Map<string, typeof lineTotals>();
  const nonCashSet = new Set<number>();

  for (const item of lineTotals) {
    const threshold = money(nonCashThresholdForDate(item.date || NON_CASH_VAT_EFFECTIVE_DATE));
    if (item.paymentMethod !== 'bank' && item.total.greaterThanOrEqualTo(threshold)) {
      nonCashSet.add(item.lineNo);
    }
    if (item.vendorKey && item.date) {
      const groupKey = `${item.vendorKey}\0${item.date}`;
      const list = sameDayVendorGroups.get(groupKey);
      if (list) {
        list.push(item);
      } else {
        sameDayVendorGroups.set(groupKey, [item]);
      }
    }
  }

  for (const group of sameDayVendorGroups.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    if (!first) continue;
    const threshold = money(nonCashThresholdForDate(first.date || NON_CASH_VAT_EFFECTIVE_DATE));
    let dayTotal = new Decimal(0);
    let hasNonBank = false;
    for (const item of group) {
      dayTotal = dayTotal.plus(item.total);
      if (item.total.greaterThan(0) && item.paymentMethod !== 'bank') {
        hasNonBank = true;
      }
    }
    if (!hasNonBank || !dayTotal.greaterThanOrEqualTo(threshold)) continue;
    for (const item of group) {
      if (!item.total.greaterThan(0)) continue;
      if (item.paymentMethod === 'bank') continue;
      nonCashSet.add(item.lineNo);
    }
  }

  const nonCashVatRiskLineNos: number[] = [];
  const missingVatInvoiceLineNos: number[] = [];

  for (const item of lineTotals) {
    if (item.vat.greaterThan(0) && nonCashSet.has(item.lineNo)) {
      nonCashVatRiskLineNos.push(item.lineNo);
    }
    if (item.vat.greaterThan(0) && !item.hasInvoiceNumber) {
      missingVatInvoiceLineNos.push(item.lineNo);
    }
  }

  return {
    totalNet: totalNet.toFixed(0),
    totalVat: totalVat.toFixed(0),
    totalAmount: totalAmount.toFixed(0),
    nonCashVatRiskLineNos,
    missingVatInvoiceLineNos,
    hasVatNonCashRisk: nonCashVatRiskLineNos.length > 0,
    hasMissingInvoice: missingVatInvoiceLineNos.length > 0,
  };
}

export interface ClaimDeltaPreview {
  deltaAmount: string;
  absDeltaAmount: string;
  suggestedDeltaMode: ExpenseClaimDeltaModeContract;
  direction: 'direct' | 'exact' | 'refund' | 'payout';
}

export function computeClaimDeltaPreview(
  kind: ExpenseClaimKindContract,
  totalAmountRaw: string,
  advanceRemainingRaw: string | null,
): ClaimDeltaPreview {
  const total = parseDecimalSafe(totalAmountRaw) ?? new Decimal(0);
  if (kind === 'direct_reimbursement') {
    return {
      deltaAmount: total.toFixed(0),
      absDeltaAmount: total.abs().toFixed(0),
      suggestedDeltaMode: 'payout_now',
      direction: 'direct',
    };
  }
  const remaining = parseDecimalSafe(advanceRemainingRaw ?? '0') ?? new Decimal(0);
  const delta = total.minus(remaining);
  if (delta.isZero()) {
    return {
      deltaAmount: '0',
      absDeltaAmount: '0',
      suggestedDeltaMode: 'none',
      direction: 'exact',
    };
  }
  if (delta.lessThan(0)) {
    return {
      deltaAmount: delta.toFixed(0),
      absDeltaAmount: delta.abs().toFixed(0),
      suggestedDeltaMode: 'keep_open',
      direction: 'refund',
    };
  }
  return {
    deltaAmount: delta.toFixed(0),
    absDeltaAmount: delta.abs().toFixed(0),
    suggestedDeltaMode: 'payout_now',
    direction: 'payout',
  };
}

export interface AdvancesWorkspaceKpis {
  openAdvanceTotal: string;
  openAdvanceCount: number;
  overdueCount: number;
  pendingClaimsCount: number;
  vatRiskCount: number;
}

export function computeAdvancesKpis(
  advances: readonly EmployeeAdvanceView[],
  claims: readonly ExpenseClaimView[],
): AdvancesWorkspaceKpis {
  let openAdvanceTotal = new Decimal(0);
  let openAdvanceCount = 0;
  let overdueCount = 0;

  for (const adv of advances) {
    if (adv.status === 'disbursed' || adv.status === 'partially_settled') {
      openAdvanceCount += 1;
      openAdvanceTotal = openAdvanceTotal.plus(money(adv.remainingAmount));
      if (adv.isOverdue) overdueCount += 1;
    }
  }

  let pendingClaimsCount = 0;
  let vatRiskCount = 0;
  for (const claim of claims) {
    if (claim.status === 'pending_approval') {
      pendingClaimsCount += 1;
    }
    if (claim.status !== 'cancelled' && claim.status !== 'rejected' && claim.hasVatNonCashRisk) {
      vatRiskCount += 1;
    }
  }

  return {
    openAdvanceTotal: openAdvanceTotal.toFixed(0),
    openAdvanceCount,
    overdueCount,
    pendingClaimsCount,
    vatRiskCount,
  };
}

export interface WorkspaceLyFlagsSummary {
  overdueAdvancesCount: number;
  maxDaysOverdue: number;
  nonCashVatRiskClaimsCount: number;
  missingInvoiceClaimsCount: number;
  totalFlaggedCount: number;
}

export function collectWorkspaceLyFlags(
  advances: readonly EmployeeAdvanceView[],
  claims: readonly ExpenseClaimView[],
): WorkspaceLyFlagsSummary {
  let overdueAdvancesCount = 0;
  let maxDaysOverdue = 0;
  for (const adv of advances) {
    const overdueFlag = adv.lyFlags.find((f) => f.code === 'overdue_advance_141');
    if (overdueFlag) {
      overdueAdvancesCount += 1;
      if ((overdueFlag.daysOverdue ?? 0) > maxDaysOverdue) {
        maxDaysOverdue = overdueFlag.daysOverdue ?? 0;
      }
    }
  }

  let nonCashVatRiskClaimsCount = 0;
  let missingInvoiceClaimsCount = 0;
  for (const claim of claims) {
    if (claim.status === 'cancelled' || claim.status === 'rejected') continue;
    if (claim.lyFlags.some((f) => f.code === 'non_cash_vat_risk_5m') || claim.hasVatNonCashRisk) {
      nonCashVatRiskClaimsCount += 1;
    }
    if (claim.lyFlags.some((f) => f.code === 'missing_vat_invoice') || claim.hasMissingInvoice) {
      missingInvoiceClaimsCount += 1;
    }
  }

  return {
    overdueAdvancesCount,
    maxDaysOverdue,
    nonCashVatRiskClaimsCount,
    missingInvoiceClaimsCount,
    totalFlaggedCount: overdueAdvancesCount + nonCashVatRiskClaimsCount + missingInvoiceClaimsCount,
  };
}

export interface AdvanceJournalPreviewLine {
  account: string;
  debit: string;
  credit: string;
}

export function previewAdvanceJournalLines(advance: Pick<InboxAdvanceRequestPreview, 'amount' | 'payoutAccount'>): AdvanceJournalPreviewLine[] {
  return [
    { account: ADVANCE_ACCOUNT_CODE, debit: advance.amount, credit: '0' },
    { account: advance.payoutAccount, debit: '0', credit: advance.amount },
  ];
}

export function previewAdvanceRefundJournalLines(refund: Pick<InboxAdvanceRefundPreview, 'amount' | 'receiptAccount'>): AdvanceJournalPreviewLine[] {
  return [
    { account: refund.receiptAccount, debit: refund.amount, credit: '0' },
    { account: ADVANCE_ACCOUNT_CODE, debit: '0', credit: refund.amount },
  ];
}

export const ADVANCE_STATUS_VARIANT: Readonly<Record<EmployeeAdvanceStatusContract, 'secondary' | 'warning' | 'default' | 'success' | 'destructive'>> = {
  draft: 'secondary',
  pending_approval: 'warning',
  disbursed: 'default',
  partially_settled: 'default',
  settled: 'success',
  cancelled: 'destructive',
};

export const CLAIM_STATUS_VARIANT: Readonly<Record<ExpenseClaimStatusContract, 'secondary' | 'warning' | 'success' | 'destructive'>> = {
  draft: 'secondary',
  pending_approval: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'destructive',
};
