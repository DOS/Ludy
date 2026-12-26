// SPDX-License-Identifier: AGPL-3.0-only
// Pure, decimal-safe domain helpers for the Standalone TK 141 Advances & Expense Claims workspace (#10103, Wave 5C-B2; Refs #10099).
// Zero JS floating-point arithmetic: every monetary calculation runs through decimal.js (@ludy/l10n-vn money()).
import {
  cashRootOf,
  isCalendarDate,
  isInternationalRegime,
  vietnamToday,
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
  type zPurchaseDocument,
} from '@ludy/kernel-contract';
import type { z } from 'zod';
import { Decimal, money, toMoney } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import { DEAL_CSV_UTF8_BOM, escapeCsvCell } from './deal-csv-export.ts';
import { showDecimal } from './decimal-input.ts';
import { isVoucherAmount, minorUnitsOf, normalizeAmount } from './vouchers.ts';

export const ADVANCE_ACCOUNT_CODE = '141';
export const ADVANCE_OVERDUE_THRESHOLD_DAYS = 30;
export const ADVANCES_CSV_UTF8_BOM = DEAL_CSV_UTF8_BOM;
export const NON_CASH_VAT_EFFECTIVE_DATE = '2025-07-01';
export const NON_CASH_VAT_THRESHOLD_VND = '5000000';
export const LEGACY_NON_CASH_VAT_THRESHOLD_VND = '20000000';

export const ADVANCE_AGING_FILTERS = ['all', 'open', 'overdue_30d'] as const;
export type AdvanceAgingFilter = (typeof ADVANCE_AGING_FILTERS)[number];

export type AdvanceRefundStatus =
  | 'not_applicable'
  | 'unrefunded'
  | 'partially_settled_or_refunded'
  | 'settled_or_refunded';

export interface AdvanceAgingSummary {
  all: number;
  open: number;
  overdue30d: number;
}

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

export function advanceAccountCodeOf(regime?: AccountingRegime): string {
  return regime !== undefined && isInternationalRegime(regime) ? '1130' : ADVANCE_ACCOUNT_CODE;
}

export function isClaimExpenseAccount(accountCode: string, regime?: AccountingRegime): boolean {
  if (regime !== undefined && isInternationalRegime(regime)) {
    if (accountCode === '8900' || accountCode === '1290') return false;
    return (
      accountCode.startsWith('5') ||
      accountCode.startsWith('6') ||
      accountCode.startsWith('71') ||
      accountCode.startsWith('79') ||
      accountCode.startsWith('80') ||
      accountCode.startsWith('12') ||
      accountCode.startsWith('130')
    );
  }
  return accountCode.startsWith('6') || accountCode.startsWith('15') || accountCode.startsWith('242');
}

export function resolveDefaultClaimExpenseAccount(
  accounts: readonly { code: string }[],
  regime?: AccountingRegime,
): string {
  if (regime !== undefined && isInternationalRegime(regime)) {
    const preferred = accounts.find((a) => a.code === '6200') ?? accounts.find((a) => a.code.startsWith('6'));
    return preferred?.code ?? accounts[0]?.code ?? '6200';
  }
  const preferred = accounts.find((a) => a.code === '6422') ?? accounts.find((a) => a.code.startsWith('6'));
  return preferred?.code ?? accounts[0]?.code ?? '6422';
}

function canonicalDecimalString(value: InstanceType<typeof Decimal>): string {
  if (value.isZero()) return '0';
  const fixed = value.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

export function isPositiveBookAmount(raw: string, currency = 'VND', locale?: Locale): boolean {
  const normalized = normalizeAmount(raw, currency, locale);
  if (!isVoucherAmount(normalized, currency)) return false;
  try {
    return money(normalized).greaterThan(0);
  } catch {
    return false;
  }
}

export function isNonNegativeBookAmount(raw: string, currency = 'VND', locale?: Locale): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const normalized = normalizeAmount(trimmed, currency, locale);
  const minor = minorUnitsOf(currency);
  const pattern = minor === 0 ? /^\d{1,15}$/ : new RegExp(`^\\d{1,15}(?:\\.\\d{1,${minor}})?$`);
  if (!pattern.test(normalized)) return false;
  try {
    return money(normalized).greaterThanOrEqualTo(0);
  } catch {
    return false;
  }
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

export interface DraftExpenseClaimLine {
  localId: string;
  expenseDate: string;
  description: string;
  expenseAccount: string;
  amountNet: string;
  amountNetLocale?: Locale | undefined;
  vatAmount: string;
  vatAmountLocale?: Locale | undefined;
  vatDeductible: boolean;
  paymentMethod: ExpenseClaimLinePaymentMethodContract;
  vendorName: string;
  vendorTaxCode: string;
  invoiceSeries: string;
  invoiceNumber: string;
  invoiceDate: string;
  purchaseDocumentId?: string | undefined;
  receiptFileId?: string | undefined;
  receiptFilename?: string | undefined;
  receiptFromDoc?: boolean | undefined;
}

export type ClaimPurchaseDocumentOption = z.infer<typeof zPurchaseDocument>;

export const RECEIPT_UPLOAD_ACCEPT =
  '.pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp';
export const RECEIPT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
const RECEIPT_ACCEPTED_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const RECEIPT_ACCEPTED_EXT_RE = /\.(pdf|jpe?g|png|webp)$/i;
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAcceptedReceiptFile(file: { name: string; type: string; size: number }): 'ok' | 'type' | 'size' {
  if (file.size <= 0) return 'type';
  if (file.size > RECEIPT_UPLOAD_MAX_BYTES) return 'size';
  const normalizedType = file.type.trim().toLowerCase();
  if (normalizedType !== '') {
    return RECEIPT_ACCEPTED_MIMES.has(normalizedType) ? 'ok' : 'type';
  }
  return RECEIPT_ACCEPTED_EXT_RE.test(file.name.trim()) ? 'ok' : 'type';
}

// Strict UUID check before building an /api/files/<id> URL so tainted strings can never inject paths or schemes.
export function safeReceiptFileHref(fileId: string | null | undefined): string | null {
  if (typeof fileId !== 'string') return null;
  const trimmed = fileId.trim();
  if (!STRICT_UUID_RE.test(trimmed)) return null;
  return `/api/files/${trimmed.toLowerCase()}`;
}

// Eligible posted, non-void, book-currency purchase documents not already selected on another line of the claim.
export function filterEligibleClaimPurchaseDocs(
  docs: readonly ClaimPurchaseDocumentOption[],
  currentDocId: string | undefined,
  otherSelectedDocIds: ReadonlySet<string>,
): ClaimPurchaseDocumentOption[] {
  const currentLower = currentDocId?.trim().toLowerCase() ?? '';
  return docs.filter((doc) => {
    if (doc.direction !== 'purchase') return false;
    if (doc.voided !== null) return false;
    if (doc.journalEntryId === null) return false;
    if (doc.foreign !== null) return false;
    const idLower = doc.id.toLowerCase();
    if (currentLower && idLower === currentLower) return true;
    return !otherSelectedDocIds.has(idLower);
  });
}

// Formats a canonical decimal amount string (e.g. "5000000" or "125.50") for an editable form input in the active locale.
export function formatClaimAmountForInput(raw: string, currency: string, locale: Locale): string {
  const parsed = parseDecimalSafe(raw);
  if (!parsed || parsed.lessThan(0)) return '';
  if (parsed.isZero()) return '0';
  const minor = minorUnitsOf(currency);
  const fixed = parsed.toFixed(minor);
  const canonicalStr = minor > 0 ? fixed.replace(/\.?0+$/, '') : fixed;
  return minor > 0 ? showDecimal(canonicalStr, locale) : canonicalStr;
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

export interface EvaluateDraftClaimOptions {
  isGlobalPack?: boolean | undefined;
  currency?: string | undefined;
  locale?: Locale | undefined;
}

// Mirrors backend modules/finance/src/domain/employee-advance.ts & non-cash-payment.ts:
// - flags non-bank lines >= 5M VND (or >= 20M VND before 2025-07-01) for VN orgs only (skipped on Global pack);
// - includes bank lines in the same-day same-vendor cumulative 5M sum while only flagging non-bank lines;
// - folds Vietnamese diacritics on vendorName when vendorTaxCode is blank;
// - flags lines with VAT > 0 and no invoice number (matching backend missingVatInvoice).
export function evaluateDraftClaimLines(
  lines: readonly DraftExpenseClaimLine[],
  options?: EvaluateDraftClaimOptions,
): DraftClaimEvaluation {
  const isGlobal = options?.isGlobalPack === true;
  const currency = options?.currency;
  const locale = options?.locale;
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
    hasPurchaseDocument: boolean;
  }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const rawNet = currency ? normalizeAmount(line.amountNet, currency, line.amountNetLocale ?? locale) : line.amountNet;
    const rawVat = currency ? normalizeAmount(line.vatAmount, currency, line.vatAmountLocale ?? locale) : line.vatAmount;
    const net = parseDecimalSafe(rawNet) ?? new Decimal(0);
    const vat = parseDecimalSafe(rawVat) ?? new Decimal(0);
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
      hasPurchaseDocument: Boolean(line.purchaseDocumentId?.trim()),
    });
  }

  // Mirrors backend findPaymentChecks(): group ALL lines (both bank and non-bank) by same vendor & same date
  // for Decree 181/2025/ND-CP cumulative 5M VND check (VN orgs only), while only flagging non-bank lines.
  const sameDayVendorGroups = new Map<string, typeof lineTotals>();
  const nonCashSet = new Set<number>();

  if (!isGlobal) {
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
  }

  const nonCashVatRiskLineNos: number[] = [];
  const missingVatInvoiceLineNos: number[] = [];

  for (const item of lineTotals) {
    if (!isGlobal && item.vat.greaterThan(0) && !item.hasPurchaseDocument && nonCashSet.has(item.lineNo)) {
      nonCashVatRiskLineNos.push(item.lineNo);
    }
    if (item.vat.greaterThan(0) && !item.hasPurchaseDocument && !item.hasInvoiceNumber) {
      missingVatInvoiceLineNos.push(item.lineNo);
    }
  }

  return {
    totalNet: canonicalDecimalString(totalNet),
    totalVat: canonicalDecimalString(totalVat),
    totalAmount: canonicalDecimalString(totalAmount),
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
      deltaAmount: canonicalDecimalString(total),
      absDeltaAmount: canonicalDecimalString(total.abs()),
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
      deltaAmount: canonicalDecimalString(delta),
      absDeltaAmount: canonicalDecimalString(delta.abs()),
      suggestedDeltaMode: 'keep_open',
      direction: 'refund',
    };
  }
  return {
    deltaAmount: canonicalDecimalString(delta),
    absDeltaAmount: canonicalDecimalString(delta.abs()),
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
  options?: { isGlobalPack?: boolean | undefined },
): AdvancesWorkspaceKpis {
  const isGlobal = options?.isGlobalPack === true;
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
    if (!isGlobal && claim.status !== 'cancelled' && claim.status !== 'rejected' && claim.hasVatNonCashRisk) {
      vatRiskCount += 1;
    }
  }

  return {
    openAdvanceTotal: canonicalDecimalString(openAdvanceTotal),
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
  options?: { isGlobalPack?: boolean | undefined },
): WorkspaceLyFlagsSummary {
  const isGlobal = options?.isGlobalPack === true;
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
    if (!isGlobal && (claim.lyFlags.some((f) => f.code === 'non_cash_vat_risk_5m') || claim.hasVatNonCashRisk)) {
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

export function previewAdvanceJournalLines(
  advance: Pick<InboxAdvanceRequestPreview, 'amount' | 'payoutAccount'>,
  regime?: AccountingRegime,
): AdvanceJournalPreviewLine[] {
  const advCode = advanceAccountCodeOf(regime);
  return [
    { account: advCode, debit: advance.amount, credit: '0' },
    { account: advance.payoutAccount, debit: '0', credit: advance.amount },
  ];
}

export function previewAdvanceRefundJournalLines(
  refund: Pick<InboxAdvanceRefundPreview, 'amount' | 'receiptAccount'>,
  regime?: AccountingRegime,
): AdvanceJournalPreviewLine[] {
  const advCode = advanceAccountCodeOf(regime);
  return [
    { account: refund.receiptAccount, debit: refund.amount, credit: '0' },
    { account: advCode, debit: '0', credit: refund.amount },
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

const MS_PER_DAY = 86_400_000;

export function isOpenAdvanceStatus(status: EmployeeAdvanceStatusContract): boolean {
  return status === 'disbursed' || status === 'partially_settled';
}

export function isDisbursedAdvanceStatus(status: EmployeeAdvanceStatusContract): boolean {
  return status === 'disbursed' || status === 'partially_settled' || status === 'settled';
}

// Deterministic calendar-day difference (UTC midnight to UTC midnight) clamped at >= 0.
export function computeAdvanceDaysOpen(advanceDate: string, asOfDate: string): number {
  if (!isCalendarDate(advanceDate) || !isCalendarDate(asOfDate)) return 0;
  const startMs = Date.parse(`${advanceDate}T00:00:00Z`);
  const endMs = Date.parse(`${asOfDate}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.floor((endMs - startMs) / MS_PER_DAY));
}

// Only disbursed or partially_settled advances open for strictly more than thresholdDays (default 30) count as overdue.
// Settled, cancelled, draft, and pending_approval advances are never flagged overdue.
export function isAdvanceOverdue30d(
  advance: Pick<EmployeeAdvanceView, 'status' | 'advanceDate'>,
  asOfDate: string,
  thresholdDays = ADVANCE_OVERDUE_THRESHOLD_DAYS,
): boolean {
  if (!isOpenAdvanceStatus(advance.status)) return false;
  return computeAdvanceDaysOpen(advance.advanceDate, asOfDate) > thresholdDays;
}

export function filterAdvancesByAging<T extends Pick<EmployeeAdvanceView, 'status' | 'advanceDate'>>(
  advances: readonly T[],
  filter: AdvanceAgingFilter,
  asOfDate: string,
): T[] {
  if (filter === 'all') return [...advances];
  if (filter === 'open') return advances.filter((adv) => isOpenAdvanceStatus(adv.status));
  return advances.filter((adv) => isAdvanceOverdue30d(adv, asOfDate));
}

export function summarizeAdvanceAging(
  advances: readonly Pick<EmployeeAdvanceView, 'status' | 'advanceDate'>[],
  asOfDate: string,
): AdvanceAgingSummary {
  let open = 0;
  let overdue30d = 0;
  for (const adv of advances) {
    if (isOpenAdvanceStatus(adv.status)) {
      open += 1;
      if (isAdvanceOverdue30d(adv, asOfDate)) {
        overdue30d += 1;
      }
    }
  }
  return { all: advances.length, open, overdue30d };
}

export function mergeAdvancesById<T extends Pick<EmployeeAdvanceView, 'id' | 'advanceDate'>>(
  primary: readonly T[],
  ...supplements: ReadonlyArray<readonly T[]>
): T[] {
  const byId = new Map<string, T>();
  for (const item of primary) {
    byId.set(item.id, item);
  }
  for (const list of supplements) {
    for (const item of list) {
      if (!byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
  }
  return [...byId.values()].sort(
    (a, b) => b.advanceDate.localeCompare(a.advanceDate) || a.id.localeCompare(b.id),
  );
}

export function deriveAdvanceRefundStatus(
  advance: Pick<EmployeeAdvanceView, 'status' | 'settledAmount'>,
): AdvanceRefundStatus {
  if (advance.status === 'settled') {
    return 'settled_or_refunded';
  }
  if (advance.status === 'partially_settled') {
    return 'partially_settled_or_refunded';
  }
  if (advance.status === 'disbursed') {
    const settled = parseDecimalSafe(advance.settledAmount);
    return settled && settled.greaterThan(0) ? 'partially_settled_or_refunded' : 'unrefunded';
  }
  return 'not_applicable';
}

// Canonical decimal string via decimal.js (never JS Number floating-point math).
export function formatAdvanceCsvDecimal(raw: string): string {
  const parsed = parseDecimalSafe(raw);
  if (!parsed) return raw;
  return parsed.isZero() ? '0' : toMoney(parsed);
}

export interface AdvancesCsvExportLabels {
  headers: {
    reference: string;
    employee: string;
    advanceDate: string;
    dueDate: string;
    purpose: string;
    currency: string;
    requestedAmount: string;
    disbursedAmount: string;
    settledAmount: string;
    remainingBalance: string;
    status: string;
    refundStatus: string;
    daysOpen: string;
    overdue: string;
  };
  statusLabels: Readonly<Record<EmployeeAdvanceStatusContract, string>>;
  refundStatusLabels: Readonly<Record<AdvanceRefundStatus, string>>;
  yesLabel: string;
  noLabel: string;
}

export function buildAdvancesCsv(
  advances: readonly Pick<
    EmployeeAdvanceView,
    | 'id'
    | 'partyName'
    | 'advanceDate'
    | 'dueDate'
    | 'purpose'
    | 'currency'
    | 'amount'
    | 'settledAmount'
    | 'remainingAmount'
    | 'status'
  >[],
  options: {
    asOfDate: string;
    labels: AdvancesCsvExportLabels;
  },
): string {
  const { asOfDate, labels } = options;
  const headerCells = [
    labels.headers.reference,
    labels.headers.employee,
    labels.headers.advanceDate,
    labels.headers.dueDate,
    labels.headers.purpose,
    labels.headers.currency,
    labels.headers.requestedAmount,
    labels.headers.disbursedAmount,
    labels.headers.settledAmount,
    labels.headers.remainingBalance,
    labels.headers.status,
    labels.headers.refundStatus,
    labels.headers.daysOpen,
    labels.headers.overdue,
  ];

  const lines: string[] = [headerCells.map(escapeCsvCell).join(',')];

  for (const adv of advances) {
    const open = isOpenAdvanceStatus(adv.status);
    const disbursed = isDisbursedAdvanceStatus(adv.status);
    const daysOpen = open ? String(computeAdvanceDaysOpen(adv.advanceDate, asOfDate)) : '';
    const overdue = isAdvanceOverdue30d(adv, asOfDate);
    const refundStatus = deriveAdvanceRefundStatus(adv);
    const requestedAmount = formatAdvanceCsvDecimal(adv.amount);
    const disbursedAmount = disbursed ? requestedAmount : '0';
    const settledAmount = disbursed ? formatAdvanceCsvDecimal(adv.settledAmount) : '0';
    const remainingBalance = disbursed ? formatAdvanceCsvDecimal(adv.remainingAmount) : '0';
    const rowCells = [
      adv.id,
      adv.partyName,
      adv.advanceDate,
      adv.dueDate ?? '',
      adv.purpose,
      adv.currency,
      requestedAmount,
      disbursedAmount,
      settledAmount,
      remainingBalance,
      labels.statusLabels[adv.status] ?? adv.status,
      labels.refundStatusLabels[refundStatus] ?? refundStatus,
      daysOpen,
      overdue ? labels.yesLabel : labels.noLabel,
    ];
    lines.push(rowCells.map(escapeCsvCell).join(','));
  }

  return `${ADVANCES_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function advancesCsvFilename(
  filter: AdvanceAgingFilter,
  orgSlug?: string,
  dateStr?: string,
  statusFilter: EmployeeAdvanceStatusContract | 'all' = 'all',
  isGlobalPack = false,
): string {
  const cleanSlug = (orgSlug ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const filterSlug = filter === 'overdue_30d' ? 'overdue-30d' : filter;
  const statusSlug = statusFilter === 'all' ? '' : `-${statusFilter.replaceAll('_', '-')}`;
  const safeDate = dateStr && isCalendarDate(dateStr) ? dateStr : vietnamToday();
  const base = isGlobalPack ? 'employee-advances' : 'tk141-advances';
  return `${cleanSlug ? `${cleanSlug}-` : ''}${base}-${filterSlug}${statusSlug}-${safeDate}.csv`;
}

export function downloadAdvancesCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.parentNode?.removeChild(anchor);
    URL.revokeObjectURL(url);
  }
}

export interface ExpenseClaimsCsvExportLabels {
  headers: {
    reference: string;
    title: string;
    employee: string;
    kind: string;
    claimDate: string;
    linkedAdvance: string;
    currency: string;
    totalNet: string;
    totalVat: string;
    totalAmount: string;
    deltaAmount: string;
    deltaMode: string;
    payoutAccount: string;
    vatNonCashRisk: string;
    missingInvoice: string;
    status: string;
  };
  kindLabels: Readonly<Record<ExpenseClaimKindContract, string>>;
  deltaModeLabels: Readonly<Record<ExpenseClaimDeltaModeContract, string>>;
  statusLabels: Readonly<Record<ExpenseClaimStatusContract, string>>;
  yesLabel: string;
  noLabel: string;
}

// Formula-safe UTF-8 BOM CSV export for expense claims: every cell passes through escapeCsvCell
// (neutralizing leading =, +, -, @, tab, CR and quoting per RFC 4180).
export function buildExpenseClaimsCsv(
  claims: readonly Pick<
    ExpenseClaimView,
    | 'id'
    | 'title'
    | 'partyName'
    | 'kind'
    | 'claimDate'
    | 'advanceId'
    | 'totalNet'
    | 'totalVat'
    | 'totalAmount'
    | 'deltaAmount'
    | 'deltaMode'
    | 'payoutAccount'
    | 'hasVatNonCashRisk'
    | 'hasMissingInvoice'
    | 'status'
  >[],
  options: {
    currency: string;
    isGlobalPack?: boolean | undefined;
    labels: ExpenseClaimsCsvExportLabels;
  },
): string {
  const { currency, isGlobalPack = false, labels } = options;
  const headerCells = [
    labels.headers.reference,
    labels.headers.title,
    labels.headers.employee,
    labels.headers.kind,
    labels.headers.claimDate,
    labels.headers.linkedAdvance,
    labels.headers.currency,
    labels.headers.totalNet,
    labels.headers.totalVat,
    labels.headers.totalAmount,
    labels.headers.deltaAmount,
    labels.headers.deltaMode,
    labels.headers.payoutAccount,
    ...(isGlobalPack ? [] : [labels.headers.vatNonCashRisk]),
    labels.headers.missingInvoice,
    labels.headers.status,
  ];
  const lines: string[] = [headerCells.map(escapeCsvCell).join(',')];
  for (const claim of claims) {
    const rowCells = [
      claim.id,
      claim.title,
      claim.partyName,
      labels.kindLabels[claim.kind] ?? claim.kind,
      claim.claimDate,
      claim.advanceId ?? '',
      currency,
      formatAdvanceCsvDecimal(claim.totalNet),
      formatAdvanceCsvDecimal(claim.totalVat),
      formatAdvanceCsvDecimal(claim.totalAmount),
      formatAdvanceCsvDecimal(claim.deltaAmount),
      labels.deltaModeLabels[claim.deltaMode] ?? claim.deltaMode,
      claim.payoutAccount ?? '',
      ...(isGlobalPack ? [] : [claim.hasVatNonCashRisk ? labels.yesLabel : labels.noLabel]),
      claim.hasMissingInvoice ? labels.yesLabel : labels.noLabel,
      labels.statusLabels[claim.status] ?? claim.status,
    ];
    lines.push(rowCells.map(escapeCsvCell).join(','));
  }
  return `${ADVANCES_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function claimsCsvFilename(
  statusFilter: ExpenseClaimStatusContract | 'all' = 'all',
  orgSlug?: string,
  dateStr?: string,
  isGlobalPack = false,
): string {
  const cleanSlug = (orgSlug ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const statusSlug = statusFilter === 'all' ? '' : `-${statusFilter.replaceAll('_', '-')}`;
  const safeDate = dateStr && isCalendarDate(dateStr) ? dateStr : vietnamToday();
  const base = isGlobalPack ? 'expense-claims' : 'tk141-expense-claims';
  return `${cleanSlug ? `${cleanSlug}-` : ''}${base}${statusSlug}-${safeDate}.csv`;
}
