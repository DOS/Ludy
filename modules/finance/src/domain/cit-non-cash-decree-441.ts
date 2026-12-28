// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic domain engine for CIT deductible-expense non-cash payment exceptions
// under Decree 441/2026/ND-CP (issued and effective 2026-12-14, applicable from tax year 2026; #11958).
// Explicitly separated from input-VAT deduction checks (Law on VAT 48/2024/QH15 Art. 14 & Decree 181/2025/ND-CP Art. 26).
// Never auto-concludes tax deductibility or auto-modifies books/filings: every flagged item requires human accountant verification.
import { Decimal, money, type LegalCitationId, type Money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { hasValidDeferredPaymentContract, paymentMethodKind } from './non-cash-payment.ts';

export const CIT_DECREE_441_CHECK_KIND = 'cit_decree_441_exception_review' as const;
export const CIT_DECREE_441_PROVENANCE = 'Decree 441/2026/ND-CP' as const;
export const CIT_DECREE_441_ISSUED_DATE = '2026-12-14' as const;
export const CIT_DECREE_441_EFFECTIVE_TAX_YEAR = 2026 as const;
export const CIT_DECREE_441_EFFECTIVE_FROM = '2026-01-01' as const;
export const CIT_DECREE_441_THRESHOLD_VND: Money = '5000000';
export const DECREE_441_SCAN_CAP = 1000 as const;

/**
 * Slices a `LIMIT (cap + 1)` Decree 441 scan result back to `cap` and flags truncation when
 * an extra row was returned, so truncated scans never silently appear complete.
 */
export function sliceDecree441ScanRows<T>(
  rows: readonly T[],
  cap: number = DECREE_441_SCAN_CAP,
): { rows: readonly T[]; truncated: boolean } {
  if (rows.length > cap) {
    return { rows: rows.slice(0, cap), truncated: true };
  }
  return { rows, truncated: false };
}
export const CIT_DECREE_441_LEGAL_REF_ID: LegalCitationId = 'vn/nd/441-2026-nd-cp/art-1';
export const CIT_DECREE_441_REVIEW_STATUS = 'needs_accountant_verification' as const;
export const CIT_DECREE_441_REVIEW_LABEL_VI = 'Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP' as const;
export const CIT_DECREE_441_REVIEW_LABEL_EN = 'Needs accountant verification under Decree 441/2026/ND-CP' as const;

export const CIT_DECREE_441_CATEGORIES = [
  'agricultural_or_01_tndn_cash_purchase',
  'difficult_area_cash_payroll_bonus',
] as const;
export type CitDecree441Category = (typeof CIT_DECREE_441_CATEGORIES)[number];

export type CitDecree441TriggerReason = 'single' | 'same_day_total' | 'cash_payroll_bonus';

export interface CitDecree441CashPurchaseInput {
  id: string;
  sourceKind: 'cash_voucher' | 'purchase_document';
  transactionDate: string;
  amount: Money;
  paymentMethod?: string | null | undefined;
  sellerKey?: string | null | undefined;
  partyId?: string | null | undefined;
  partyKind?: string | null | undefined;
  sellerName?: string | null | undefined;
  sellerTaxCode?: string | null | undefined;
  description?: string | null | undefined;
  /** True when explicitly marked as direct agricultural purchase from a producer or 01/TNDN purchase list. */
  isAgriculturalOrList01Tndn?: boolean | undefined;
  /** True when the transaction is an employee advance (TK 141) rather than a purchase. */
  isEmployeeAdvance?: boolean | undefined;
  /** False when the voucher journal has no purchase/inventory/expense/AP debit (e.g. 3411 loan, 131 refund, 244 deposit). */
  hasPurchaseDebitAccount?: boolean | undefined;
  /** True when the purchase document already has verified bank settlement. */
  hasVerifiedBankSettlement?: boolean | undefined;
  /** Optional written deferred-payment contract ref (suppresses purchase_document candidates before due date; never cash_voucher). */
  deferredContractRef?: string | null | undefined;
  /** Optional contractual payment due date (YYYY-MM-DD) paired with deferredContractRef. */
  deferredDueDate?: string | null | undefined;
}

export interface CitDecree441CashPayrollInput {
  id: string;
  voucherDate: string;
  amount: Money;
  partyId?: string | null | undefined;
  personName?: string | null | undefined;
  description?: string | null | undefined;
  payrollRunId?: string | null | undefined;
  payrollPaymentKind?: string | null | undefined;
  /** True when the voucher journal entry touches payroll payable account 334%. */
  touchesAccount334?: boolean | undefined;
  /** True when the voucher journal entry debits tax/insurance remittance accounts (333%/338%) without 334%. */
  touchesRemittanceAccount?: boolean | undefined;
  workplaceOrResidenceText?: string | null | undefined;
}

export interface CitDecree441Candidate {
  id: string;
  kind: typeof CIT_DECREE_441_CHECK_KIND;
  taxScope: 'cit_deductible_expense';
  category: CitDecree441Category;
  triggerReason: CitDecree441TriggerReason;
  transactionDate: string;
  amount: Money;
  groupDayTotal: Money;
  status: typeof CIT_DECREE_441_REVIEW_STATUS;
  deductibilityConcluded: false;
  provenance: typeof CIT_DECREE_441_PROVENANCE;
  legalRefId: LegalCitationId;
  labelVi: typeof CIT_DECREE_441_REVIEW_LABEL_VI;
  labelEn: typeof CIT_DECREE_441_REVIEW_LABEL_EN;
  evidenceChecklistVi: readonly string[];
  evidenceChecklistEn: readonly string[];
}

export interface CitDecree441EvaluationResult {
  provenance: typeof CIT_DECREE_441_PROVENANCE;
  issuedDate: typeof CIT_DECREE_441_ISSUED_DATE;
  effectiveTaxYear: typeof CIT_DECREE_441_EFFECTIVE_TAX_YEAR;
  thresholdVnd: Money;
  legalRefId: LegalCitationId;
  reviewStatus: typeof CIT_DECREE_441_REVIEW_STATUS;
  reviewLabelVi: typeof CIT_DECREE_441_REVIEW_LABEL_VI;
  reviewLabelEn: typeof CIT_DECREE_441_REVIEW_LABEL_EN;
  purchaseCandidates: CitDecree441Candidate[];
  payrollCandidates: CitDecree441Candidate[];
  candidates: CitDecree441Candidate[];
  purchaseCandidateCount: number;
  purchaseCandidateTotal: Money;
  payrollCandidateCount: number;
  payrollCandidateTotal: Money;
  totalCandidateCount: number;
  totalCandidateAmount: Money;
}

export const CIT_DECREE_441_PURCHASE_CHECKLIST_VI: readonly string[] = [
  'Bảng kê thu mua hàng hóa, dịch vụ mua vào không có hóa đơn (mẫu 01/TNDN) có chữ ký người bán và đại diện doanh nghiệp',
  'Giấy tờ xác nhận người bán là cá nhân trực tiếp sản xuất nông sản hoặc hộ kinh doanh kèm thông tin cư trú, địa chỉ',
  'Phiếu chi tiền mặt, chứng từ giao nhận hàng hóa và phê duyệt chi của người có thẩm quyền',
];

export const CIT_DECREE_441_PURCHASE_CHECKLIST_EN: readonly string[] = [
  'Purchase list of goods and services without invoices (Form 01/TNDN) signed by the seller and company representative',
  'Confirmation of seller status (direct agricultural producer, individual, or household business) and residence/address details',
  'Cash payment vouchers, goods delivery receipts, and authorized disbursement approvals',
];

export const CIT_DECREE_441_PAYROLL_CHECKLIST_VI: readonly string[] = [
  'Bảng thanh toán tiền lương, tiền thưởng bằng tiền mặt có đầy đủ chữ ký người nhận và phê duyệt',
  'Hồ sơ xác minh nơi làm việc hoặc nơi cư trú hiện tại của người lao động thuộc địa bàn có điều kiện kinh tế - xã hội khó khăn hoặc đặc biệt khó khăn',
  'Hợp đồng lao động, quy chế lương thưởng và phiếu chi tiền mặt hợp lệ',
];

export const CIT_DECREE_441_PAYROLL_CHECKLIST_EN: readonly string[] = [
  'Cash payroll or bonus disbursement sheet with recipient signatures and management approval',
  'Verification records confirming workplace or current residence in an eligible difficult or specially difficult socio-economic area',
  'Employment contracts, compensation policy, and valid cash payment vouchers',
];

function foldText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const INDIVIDUAL_OR_HOUSEHOLD_KINDS = new Set([
  'person',
  'individual',
  'household',
  'household_business',
  'ca_nhan',
  'ho_kinh_doanh',
]);

const AGRICULTURAL_OR_LIST_01_TNDN_KEYWORDS: readonly string[] = [
  '01/tndn',
  '01-tndn',
  'bang ke thu mua',
  'bang ke 01',
  'nong san',
  'lam san',
  'thuy san',
  'hai san',
  'nguoi san xuat',
  'ho kinh doanh',
  'ca nhan khong kinh doanh',
  'thu mua truc tiep',
  'agricultural',
];

const ACCENTED_PAYROLL_BONUS_RE =
  /(?<![\p{L}\p{N}])(?:chi\s+lương|trả\s+lương|thanh\s+toán\s+lương|tiền\s+lương|tạm\s+ứng\s+lương|lương\s+tháng|chi\s+thưởng|tiền\s+thưởng|thưởng\s+tết|thưởng\s+tháng|thưởng\s+cuối\s+năm)(?![\p{L}\p{N}])/u;

const ENGLISH_PAYROLL_BONUS_RE = /\b(?:payroll|salary|bonus)\b/i;

const UNACCENTED_PAYROLL_BONUS_RE =
  /\b(?:chi\s+luong|tra\s+luong|thanh\s+toan\s+luong|tien\s+luong|tam\s+ung\s+luong|luong\s+thang|chi\s+thuong|tien\s+thuong|thuong\s+tet|thuong\s+thang|thuong\s+cuoi\s+nam)\b/i;

const NON_PAYROLL_LOOKALIKE_RE = /\b(?:thuong\s+xuyen|so\s+luong|kiem\s+tra\s+luong|luong\s+hang)\b/i;

const HAS_VIETNAMESE_DIACRITICS_RE = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;

const EXCLUDED_PAYROLL_REMITTANCE_KINDS = new Set([
  'insurance',
  'social_insurance',
  'bhxh',
  'pit',
  'tax',
  'union',
  'union_fee',
]);

export function isCitDecree441EffectiveDate(isoDate: string): boolean {
  return isoDate >= CIT_DECREE_441_EFFECTIVE_FROM;
}

export function isExcludedPayrollRemittanceKind(payrollPaymentKind: string | null | undefined): boolean {
  if (!payrollPaymentKind) return false;
  return EXCLUDED_PAYROLL_REMITTANCE_KINDS.has(foldText(payrollPaymentKind));
}

export function isAgriculturalOrList01TndnPurchase(input: CitDecree441CashPurchaseInput): boolean {
  if (input.isEmployeeAdvance === true) return false;
  if (input.hasPurchaseDebitAccount === false) return false;
  if (input.isAgriculturalOrList01Tndn === true) return true;
  const kind = input.partyKind ? foldText(input.partyKind) : '';
  if (kind.length > 0 && INDIVIDUAL_OR_HOUSEHOLD_KINDS.has(kind)) return true;
  const desc = input.description ? foldText(input.description) : '';
  if (desc.length > 0 && AGRICULTURAL_OR_LIST_01_TNDN_KEYWORDS.some((kw) => desc.includes(kw))) return true;
  const name = input.sellerName ? foldText(input.sellerName) : '';
  if (name.length > 0 && (name.includes('ho kinh doanh') || name.includes('hkd '))) return true;
  return false;
}

export function isCashPayrollOrBonusCandidate(input: CitDecree441CashPayrollInput): boolean {
  if (input.payrollPaymentKind) {
    if (isExcludedPayrollRemittanceKind(input.payrollPaymentKind)) return false;
    return true;
  }
  if (input.payrollRunId && input.payrollRunId.trim().length > 0) return true;
  if (input.touchesAccount334 === true) return true;
  if (input.touchesRemittanceAccount === true) return false;
  const rawDesc = input.description?.normalize('NFC').toLowerCase().trim() ?? '';
  if (rawDesc.length === 0) return false;
  if (ACCENTED_PAYROLL_BONUS_RE.test(rawDesc) || ENGLISH_PAYROLL_BONUS_RE.test(rawDesc)) return true;
  // For unaccented ASCII-only Vietnamese descriptions, guard against lookalike phrases ("thuong xuyen", "so luong")
  // and agricultural/01-TNDN purchase signals.
  if (!HAS_VIETNAMESE_DIACRITICS_RE.test(rawDesc)) {
    const folded = foldText(rawDesc);
    if (NON_PAYROLL_LOOKALIKE_RE.test(folded)) return false;
    if (AGRICULTURAL_OR_LIST_01_TNDN_KEYWORDS.some((kw) => folded.includes(kw))) return false;
    if (UNACCENTED_PAYROLL_BONUS_RE.test(folded)) return true;
  }
  return false;
}

function resolveSellerGroupKey(input: CitDecree441CashPurchaseInput): string {
  const explicit = input.sellerKey?.trim() ?? '';
  if (explicit.length > 0) return `key:${foldText(explicit)}`;
  const taxCode = input.sellerTaxCode?.trim() ?? '';
  if (taxCode.length > 0) return `tax:${taxCode}`;
  const partyId = input.partyId?.trim() ?? '';
  if (partyId.length > 0) return `party:${foldText(partyId)}`;
  const sellerName = input.sellerName?.trim() ?? '';
  if (sellerName.length > 0) return `name:${foldText(sellerName)}`;
  return '';
}

function isNonBankPurchase(input: CitDecree441CashPurchaseInput): boolean {
  if (input.hasVerifiedBankSettlement === true) return false;
  if (input.sourceKind === 'cash_voucher') return true;
  return paymentMethodKind(input.paymentMethod ?? null) !== 'bank';
}

function isDeferredPurchaseDocument(
  input: CitDecree441CashPurchaseInput,
  asOfDate?: string | null,
): boolean {
  if (input.sourceKind !== 'purchase_document') return false;
  return hasValidDeferredPaymentContract(
    {
      issueDate: input.transactionDate,
      paymentMethod: input.paymentMethod ?? null,
      deferredContractRef: input.deferredContractRef,
      deferredDueDate: input.deferredDueDate,
    },
    asOfDate,
  );
}

export function findCitDecree441PurchaseCandidates(
  purchases: readonly CitDecree441CashPurchaseInput[],
  thresholdVnd: Money = CIT_DECREE_441_THRESHOLD_VND,
  asOfDate?: string | null | undefined,
): CitDecree441Candidate[] {
  const threshold = money(thresholdVnd);
  const flaggedReason = new Map<string, { reason: 'single' | 'same_day_total'; groupDayTotal: Money }>();
  const bySourceSellerDay = new Map<string, CitDecree441CashPurchaseInput[]>();
  const eligibleById = new Map<string, CitDecree441CashPurchaseInput>();
  const deferredIds = new Set<string>();

  for (const item of purchases) {
    if (!isCitDecree441EffectiveDate(item.transactionDate)) continue;
    if (!isNonBankPurchase(item)) continue;
    if (!isAgriculturalOrList01TndnPurchase(item)) continue;
    const amt = money(item.amount);
    if (!amt.greaterThan(0)) continue;

    const isDeferred = isDeferredPurchaseDocument(item, asOfDate);
    if (isDeferred) deferredIds.add(item.id);
    eligibleById.set(item.id, item);

    if (!isDeferred && amt.greaterThanOrEqualTo(threshold)) {
      flaggedReason.set(item.id, { reason: 'single', groupDayTotal: canonical(amt) });
    }

    const sellerKey = resolveSellerGroupKey(item);
    if (sellerKey.length === 0) continue;
    // Scope same-day grouping per sourceKind so a purchase document and its own cash payment voucher
    // are never double-counted into one combined daily sum. Deferred purchase_document siblings still
    // contribute to the same-day total (matching non-cash-payment.ts) while being suppressed individually.
    const groupKey = `${item.sourceKind}\0${sellerKey}\0${item.transactionDate}`;
    const list = bySourceSellerDay.get(groupKey);
    if (list) list.push(item);
    else bySourceSellerDay.set(groupKey, [item]);
  }

  for (const group of bySourceSellerDay.values()) {
    if (group.length < 2) continue;
    let dayTotal = money(0);
    for (const item of group) {
      dayTotal = dayTotal.plus(money(item.amount));
    }
    if (!dayTotal.greaterThanOrEqualTo(threshold)) continue;
    const canonicalTotal = canonical(dayTotal);
    for (const item of group) {
      if (deferredIds.has(item.id)) continue;
      const existing = flaggedReason.get(item.id);
      if (existing) {
        flaggedReason.set(item.id, { reason: existing.reason, groupDayTotal: canonicalTotal });
      } else {
        flaggedReason.set(item.id, { reason: 'same_day_total', groupDayTotal: canonicalTotal });
      }
    }
  }

  const candidates: CitDecree441Candidate[] = [];
  for (const [id, info] of flaggedReason.entries()) {
    const item = eligibleById.get(id);
    if (!item) continue;
    candidates.push({
      id: item.id,
      kind: CIT_DECREE_441_CHECK_KIND,
      taxScope: 'cit_deductible_expense',
      category: 'agricultural_or_01_tndn_cash_purchase',
      triggerReason: info.reason,
      transactionDate: item.transactionDate,
      amount: canonical(money(item.amount)),
      groupDayTotal: info.groupDayTotal,
      status: CIT_DECREE_441_REVIEW_STATUS,
      deductibilityConcluded: false,
      provenance: CIT_DECREE_441_PROVENANCE,
      legalRefId: CIT_DECREE_441_LEGAL_REF_ID,
      labelVi: CIT_DECREE_441_REVIEW_LABEL_VI,
      labelEn: CIT_DECREE_441_REVIEW_LABEL_EN,
      evidenceChecklistVi: CIT_DECREE_441_PURCHASE_CHECKLIST_VI,
      evidenceChecklistEn: CIT_DECREE_441_PURCHASE_CHECKLIST_EN,
    });
  }
  return candidates;
}

export function findCitDecree441PayrollCandidates(
  payrollPayments: readonly CitDecree441CashPayrollInput[],
): CitDecree441Candidate[] {
  const candidates: CitDecree441Candidate[] = [];
  for (const item of payrollPayments) {
    if (!isCitDecree441EffectiveDate(item.voucherDate)) continue;
    if (!isCashPayrollOrBonusCandidate(item)) continue;
    const amt = money(item.amount).abs();
    if (!amt.greaterThan(0)) continue;
    const canonicalAmt = canonical(amt);
    candidates.push({
      id: item.id,
      kind: CIT_DECREE_441_CHECK_KIND,
      taxScope: 'cit_deductible_expense',
      category: 'difficult_area_cash_payroll_bonus',
      triggerReason: 'cash_payroll_bonus',
      transactionDate: item.voucherDate,
      amount: canonicalAmt,
      groupDayTotal: canonicalAmt,
      status: CIT_DECREE_441_REVIEW_STATUS,
      deductibilityConcluded: false,
      provenance: CIT_DECREE_441_PROVENANCE,
      legalRefId: CIT_DECREE_441_LEGAL_REF_ID,
      labelVi: CIT_DECREE_441_REVIEW_LABEL_VI,
      labelEn: CIT_DECREE_441_REVIEW_LABEL_EN,
      evidenceChecklistVi: CIT_DECREE_441_PAYROLL_CHECKLIST_VI,
      evidenceChecklistEn: CIT_DECREE_441_PAYROLL_CHECKLIST_EN,
    });
  }
  return candidates;
}

export function evaluateCitDecree441Exceptions(input: {
  purchases: readonly CitDecree441CashPurchaseInput[];
  payrollPayments: readonly CitDecree441CashPayrollInput[];
  thresholdVnd?: Money | undefined;
  asOfDate?: string | null | undefined;
}): CitDecree441EvaluationResult {
  const thresholdVnd = input.thresholdVnd ?? CIT_DECREE_441_THRESHOLD_VND;
  const purchaseCandidates = findCitDecree441PurchaseCandidates(input.purchases, thresholdVnd, input.asOfDate);
  const payrollCandidates = findCitDecree441PayrollCandidates(input.payrollPayments);

  let purchaseTotal = money(0);
  for (const c of purchaseCandidates) purchaseTotal = purchaseTotal.plus(money(c.amount));
  let payrollTotal = money(0);
  for (const c of payrollCandidates) payrollTotal = payrollTotal.plus(money(c.amount));

  const candidates = [...purchaseCandidates, ...payrollCandidates];
  const totalAmount = purchaseTotal.plus(payrollTotal);

  return {
    provenance: CIT_DECREE_441_PROVENANCE,
    issuedDate: CIT_DECREE_441_ISSUED_DATE,
    effectiveTaxYear: CIT_DECREE_441_EFFECTIVE_TAX_YEAR,
    thresholdVnd,
    legalRefId: CIT_DECREE_441_LEGAL_REF_ID,
    reviewStatus: CIT_DECREE_441_REVIEW_STATUS,
    reviewLabelVi: CIT_DECREE_441_REVIEW_LABEL_VI,
    reviewLabelEn: CIT_DECREE_441_REVIEW_LABEL_EN,
    purchaseCandidates,
    payrollCandidates,
    candidates,
    purchaseCandidateCount: purchaseCandidates.length,
    purchaseCandidateTotal: canonical(purchaseTotal),
    payrollCandidateCount: payrollCandidates.length,
    payrollCandidateTotal: canonical(payrollTotal),
    totalCandidateCount: candidates.length,
    totalCandidateAmount: canonical(totalAmount),
  };
}

export type CitDecree441SettlementLink =
  | { kind: 'document_id'; documentId: string; amount: Money }
  | { kind: 'invoice_ref'; invoiceSeries: string; invoiceNumber: string };

export interface CitDecree441FlaggedDocBudget {
  documentId: string;
  partyId: string | null;
  invoiceDate: string;
  /** Optional ledger posting date (journal_entry.entry_date); when later than invoiceDate, AP dedup starts on postingDate. */
  postingDate?: string | null | undefined;
  invoiceSeries?: string | null | undefined;
  invoiceNumber?: string | null | undefined;
  /** Remaining unpaid AP (331) amount eligible to deduplicate against Dr 331 cash vouchers. */
  apDedupBudget: Money;
}

export interface CitDecree441ApVoucherDedupInput {
  voucherId: string;
  voucherDate: string;
  partyId: string | null;
  debitPurchaseAmount: Money;
  debit331Amount: Money;
  settlementLinks?: readonly CitDecree441SettlementLink[] | undefined;
}

const POSITIVE_VND_AMOUNT_RE = /^[0-9]{1,15}(?:\.[0-9]{1,4})?$/;
const POSITIVE_FX_VND_RE = /^[0-9]+(?:\.[0-9]+)?$/;

function parsePositiveAmount(raw: unknown, pattern: RegExp): Money | null {
  const str =
    typeof raw === 'string'
      ? raw
      : typeof raw === 'number' && Number.isFinite(raw)
        ? String(raw)
        : null;
  if (str === null) return null;
  const trimmed = str.trim();
  if (!pattern.test(trimmed)) return null;
  const dec = money(trimmed);
  return dec.greaterThan(0) ? canonical(dec) : null;
}

/**
 * Extracts explicit document settlement links stored on a cash voucher or its proposal payload
 * (invoiceAllocations, feeSettlement, fx_settlements, or matchedBy.invoice).
 */
export function extractCitDecree441SettlementLinks(raw: {
  fxSettlements?: unknown;
  invoiceAllocations?: unknown;
  feeSettlement?: unknown;
  matchedInvoiceSeries?: string | null | undefined;
  matchedInvoiceNumber?: string | null | undefined;
}): CitDecree441SettlementLink[] {
  const links: CitDecree441SettlementLink[] = [];

  if (Array.isArray(raw.invoiceAllocations)) {
    for (const item of raw.invoiceAllocations) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const docId = typeof rec['documentId'] === 'string' ? rec['documentId'].trim().toLowerCase() : '';
      const amt = parsePositiveAmount(rec['amount'], POSITIVE_VND_AMOUNT_RE);
      if (docId.length > 0 && amt !== null) {
        links.push({ kind: 'document_id', documentId: docId, amount: amt });
      }
    }
  }

  if (raw.feeSettlement !== null && typeof raw.feeSettlement === 'object' && !Array.isArray(raw.feeSettlement)) {
    const rec = raw.feeSettlement as Record<string, unknown>;
    const docId = typeof rec['documentId'] === 'string' ? rec['documentId'].trim().toLowerCase() : '';
    const amt = parsePositiveAmount(rec['invoiceOpenAmount'], POSITIVE_VND_AMOUNT_RE);
    if (docId.length > 0 && amt !== null) {
      links.push({ kind: 'document_id', documentId: docId, amount: amt });
    }
  }

  if (Array.isArray(raw.fxSettlements)) {
    for (const item of raw.fxSettlements) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const docId = typeof rec['documentId'] === 'string' ? rec['documentId'].trim().toLowerCase() : '';
      const amt = parsePositiveAmount(rec['bookVnd'], POSITIVE_FX_VND_RE);
      if (docId.length > 0 && amt !== null) {
        links.push({ kind: 'document_id', documentId: docId, amount: amt });
      }
    }
  }

  if (links.length === 0) {
    const invoiceNumber = raw.matchedInvoiceNumber?.trim() ?? '';
    if (invoiceNumber.length > 0) {
      links.push({
        kind: 'invoice_ref',
        invoiceSeries: raw.matchedInvoiceSeries?.trim() ?? '',
        invoiceNumber,
      });
    }
  }

  return links;
}

function normalizePartyKey(partyId: string | null | undefined): string | null {
  if (!partyId) return null;
  const normalized = partyId.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Resolves the uncovered cash purchase amount per cash voucher after deduplicating Dr 331 AP
 * settlements against already-flagged purchase_document candidates (#12060):
 * 1. Pass 1 consumes explicit settlement links (invoiceAllocations, feeSettlement, fx_settlements,
 *    matchedBy.invoice) first so linked vouchers claim only their target documents and vouchers
 *    explicitly settling non-flagged / prior-month documents never consume unrelated flagged docs.
 * 2. Pass 2 processes unlinked Dr 331 vouchers (or unallocated remainders) chronologically and
 *    restricts matching strictly to flagged documents of the same party whose effective AP date
 *    (max(invoiceDate, postingDate)) is on or before voucherDate, using a per-party FIFO cursor
 *    and same-day bucket map so runtime stays O(N + M).
 */
export function resolveCitDecree441VoucherPurchaseAmounts(input: {
  flaggedDocs: readonly CitDecree441FlaggedDocBudget[];
  vouchers: readonly CitDecree441ApVoucherDedupInput[];
}): Map<string, Money> {
  interface MutableDoc {
    documentId: string;
    partyKey: string | null;
    effectiveDate: string;
    invoiceSeries: string;
    invoiceNumber: string;
    remaining: ReturnType<typeof money>;
  }

  const byDocId = new Map<string, MutableDoc>();
  const byParty = new Map<string, MutableDoc[]>();
  const byPartyDateAmount = new Map<string, { docs: MutableDoc[]; cursor: number }>();

  for (const doc of input.flaggedDocs) {
    const budget = Decimal.max(money(0), money(doc.apDedupBudget));
    if (!budget.greaterThan(0)) continue;
    const normalizedId = doc.documentId.trim().toLowerCase();
    const partyKey = normalizePartyKey(doc.partyId);
    const effectiveDate =
      doc.postingDate && doc.postingDate > doc.invoiceDate ? doc.postingDate : doc.invoiceDate;
    const state: MutableDoc = {
      documentId: normalizedId,
      partyKey,
      effectiveDate,
      invoiceSeries: doc.invoiceSeries?.trim() ?? '',
      invoiceNumber: doc.invoiceNumber?.trim() ?? '',
      remaining: budget,
    };
    byDocId.set(normalizedId, state);
    if (partyKey !== null) {
      const list = byParty.get(partyKey);
      if (list) list.push(state);
      else byParty.set(partyKey, [state]);
      const amtKey = `${partyKey}\0${effectiveDate}\0${canonical(budget)}`;
      const bucket = byPartyDateAmount.get(amtKey);
      if (bucket) bucket.docs.push(state);
      else byPartyDateAmount.set(amtKey, { docs: [state], cursor: 0 });
    }
  }

  for (const list of byParty.values()) {
    list.sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a.documentId.localeCompare(b.documentId));
  }
  for (const bucket of byPartyDateAmount.values()) {
    bucket.docs.sort((a, b) => a.documentId.localeCompare(b.documentId));
  }

  const sortedVouchers = input.vouchers
    .slice()
    .sort((a, b) => a.voucherDate.localeCompare(b.voucherDate) || a.voucherId.localeCompare(b.voucherId));

  const deductedByVoucher = new Map<string, ReturnType<typeof money>>();
  const unallocatedByVoucher = new Map<string, ReturnType<typeof money>>();

  // Pass 1: Explicit settlement links claim their exact target documents before any heuristic runs.
  for (const v of sortedVouchers) {
    const debit331 = Decimal.max(money(0), money(v.debit331Amount));
    if (!debit331.greaterThan(0)) continue;
    const links = v.settlementLinks ?? [];
    if (links.length === 0) {
      unallocatedByVoucher.set(v.voucherId, debit331);
      continue;
    }

    const voucherPartyKey = normalizePartyKey(v.partyId);
    let allocatedAcrossAllDocs = money(0);
    let deductedFromFlagged = money(0);

    for (const link of links) {
      const room = debit331.minus(allocatedAcrossAllDocs);
      if (!room.greaterThan(0)) break;

      if (link.kind === 'document_id') {
        const linkAmt = Decimal.min(Decimal.max(money(0), money(link.amount)), room);
        if (!linkAmt.greaterThan(0)) continue;
        allocatedAcrossAllDocs = allocatedAcrossAllDocs.plus(linkAmt);
        const doc = byDocId.get(link.documentId.trim().toLowerCase());
        // Explicit documentId links (invoiceAllocations, feeSettlement, fx_settlements) were already
        // date-validated at approval time, so honor them even if the document's JE was later revised.
        if (
          doc &&
          doc.remaining.greaterThan(0) &&
          (doc.partyKey === null || voucherPartyKey === null || doc.partyKey === voucherPartyKey)
        ) {
          const consumed = Decimal.min(linkAmt, doc.remaining);
          doc.remaining = doc.remaining.minus(consumed);
          deductedFromFlagged = deductedFromFlagged.plus(consumed);
        }
      } else {
        // Explicit invoice reference (matchedBy.invoice): applies strictly to that invoice; never falls back to another doc.
        allocatedAcrossAllDocs = allocatedAcrossAllDocs.plus(room);
        if (voucherPartyKey !== null) {
          const partyDocs = byParty.get(voucherPartyKey) ?? [];
          const doc = partyDocs.find(
            (d) =>
              d.remaining.greaterThan(0) &&
              d.effectiveDate <= v.voucherDate &&
              d.invoiceSeries === link.invoiceSeries &&
              d.invoiceNumber === link.invoiceNumber,
          );
          if (doc) {
            const consumed = Decimal.min(room, doc.remaining);
            doc.remaining = doc.remaining.minus(consumed);
            deductedFromFlagged = deductedFromFlagged.plus(consumed);
          }
        }
      }
    }

    if (deductedFromFlagged.greaterThan(0)) {
      deductedByVoucher.set(v.voucherId, deductedFromFlagged);
    }
    const unallocated = Decimal.max(money(0), debit331.minus(allocatedAcrossAllDocs));
    if (unallocated.greaterThan(0)) {
      unallocatedByVoucher.set(v.voucherId, unallocated);
    }
  }

  // Pass 2: Unlinked Dr 331 vouchers (or unallocated remainders) match chronologically against
  // same-party flagged documents with effectiveDate <= voucherDate (O(1) amortized same-day exact-amount
  // bucket cursor first, then O(N+M) FIFO cursor).
  const fifoCursorByParty = new Map<string, number>();

  for (const v of sortedVouchers) {
    let remainingToMatch = unallocatedByVoucher.get(v.voucherId) ?? money(0);
    const voucherPartyKey = normalizePartyKey(v.partyId);
    if (!remainingToMatch.greaterThan(0) || voucherPartyKey === null) continue;
    const partyDocs = byParty.get(voucherPartyKey);
    if (!partyDocs || partyDocs.length === 0) continue;

    let deducted = deductedByVoucher.get(v.voucherId) ?? money(0);

    const amtBucket = byPartyDateAmount.get(`${voucherPartyKey}\0${v.voucherDate}\0${canonical(remainingToMatch)}`);
    let matchedExactSameDay = false;
    if (amtBucket) {
      while (amtBucket.cursor < amtBucket.docs.length) {
        const doc = amtBucket.docs[amtBucket.cursor];
        amtBucket.cursor += 1;
        if (doc && doc.remaining.equals(remainingToMatch)) {
          doc.remaining = money(0);
          deducted = deducted.plus(remainingToMatch);
          remainingToMatch = money(0);
          matchedExactSameDay = true;
          break;
        }
      }
    }

    if (!matchedExactSameDay) {
      let idx = fifoCursorByParty.get(voucherPartyKey) ?? 0;
      while (idx < partyDocs.length && remainingToMatch.greaterThan(0)) {
        const doc = partyDocs[idx];
        if (!doc) break;
        if (!doc.remaining.greaterThan(0)) {
          idx += 1;
          continue;
        }
        if (doc.effectiveDate > v.voucherDate) break;
        const consumed = Decimal.min(remainingToMatch, doc.remaining);
        doc.remaining = doc.remaining.minus(consumed);
        deducted = deducted.plus(consumed);
        remainingToMatch = remainingToMatch.minus(consumed);
        if (!doc.remaining.greaterThan(0)) {
          idx += 1;
        }
      }
      fifoCursorByParty.set(voucherPartyKey, idx);
    }

    if (deducted.greaterThan(0)) {
      deductedByVoucher.set(v.voucherId, deducted);
    }
  }

  const out = new Map<string, Money>();
  for (const v of input.vouchers) {
    const debitPurchase = Decimal.max(money(0), money(v.debitPurchaseAmount));
    const debit331 = Decimal.max(money(0), money(v.debit331Amount));
    const deducted = deductedByVoucher.get(v.voucherId) ?? money(0);
    const uncovered331 = Decimal.max(money(0), debit331.minus(deducted));
    const total = debitPurchase.plus(uncovered331);
    if (total.greaterThan(0)) {
      out.set(v.voucherId, canonical(total));
    }
  }
  return out;
}

export interface Decree441KeysetCursor {
  date: string;
  id: string;
}

/**
 * Bounded keyset pagination driver for Decree 441 candidate scans (#12060).
 * Pages through rows using a (date, id) cursor up to `hardCap` and reports `truncated: true`
 * strictly when at least one row exists beyond `hardCap`.
 */
export async function scanPaginatedDecree441Rows<T>(input: {
  pageSize: number;
  hardCap: number;
  fetchPage: (cursor: Decree441KeysetCursor | null, limit: number) => Promise<readonly T[]>;
  cursorOf: (row: T) => Decree441KeysetCursor;
}): Promise<{ rows: T[]; truncated: boolean }> {
  const pageSize = Number.isFinite(input.pageSize) ? Math.max(1, Math.floor(input.pageSize)) : DECREE_441_SCAN_CAP;
  const hardCap = Number.isFinite(input.hardCap) ? Math.max(1, Math.floor(input.hardCap)) : DECREE_441_SCAN_CAP * 10;
  const rows: T[] = [];
  let cursor: Decree441KeysetCursor | null = null;

  while (rows.length < hardCap) {
    const remaining = hardCap - rows.length;
    const take = Math.min(pageSize, remaining);
    const fetched = await input.fetchPage(cursor, take + 1);
    const hasMore = fetched.length > take;
    const page = hasMore ? fetched.slice(0, take) : fetched;
    for (const row of page) rows.push(row);

    if (!hasMore || page.length === 0) {
      return { rows, truncated: false };
    }
    if (rows.length >= hardCap) {
      return { rows, truncated: true };
    }
    const last = page[page.length - 1];
    if (!last) return { rows, truncated: false };
    cursor = input.cursorOf(last);
  }

  return { rows, truncated: false };
}
