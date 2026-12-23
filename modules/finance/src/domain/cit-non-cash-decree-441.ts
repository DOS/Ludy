// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic domain engine for CIT deductible-expense non-cash payment exceptions
// under Decree 441/2026/ND-CP (issued and effective 2026-12-14, applicable from tax year 2026; #11958).
// Explicitly separated from input-VAT deduction checks (Law on VAT 48/2024/QH15 Art. 14 & Decree 181/2025/ND-CP Art. 26).
// Never auto-concludes tax deductibility or auto-modifies books/filings: every flagged item requires human accountant verification.
import { money, type LegalCitationId, type Money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { paymentMethodKind } from './non-cash-payment.ts';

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

export function findCitDecree441PurchaseCandidates(
  purchases: readonly CitDecree441CashPurchaseInput[],
  thresholdVnd: Money = CIT_DECREE_441_THRESHOLD_VND,
): CitDecree441Candidate[] {
  const threshold = money(thresholdVnd);
  const flaggedReason = new Map<string, { reason: 'single' | 'same_day_total'; groupDayTotal: Money }>();
  const bySourceSellerDay = new Map<string, CitDecree441CashPurchaseInput[]>();
  const eligibleById = new Map<string, CitDecree441CashPurchaseInput>();

  for (const item of purchases) {
    if (!isCitDecree441EffectiveDate(item.transactionDate)) continue;
    if (!isNonBankPurchase(item)) continue;
    if (!isAgriculturalOrList01TndnPurchase(item)) continue;
    const amt = money(item.amount);
    if (!amt.greaterThan(0)) continue;

    eligibleById.set(item.id, item);

    if (amt.greaterThanOrEqualTo(threshold)) {
      flaggedReason.set(item.id, { reason: 'single', groupDayTotal: canonical(amt) });
    }

    const sellerKey = resolveSellerGroupKey(item);
    if (sellerKey.length === 0) continue;
    // Scope same-day grouping per sourceKind so a purchase document and its own cash payment voucher
    // are never double-counted into one combined daily sum.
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
}): CitDecree441EvaluationResult {
  const thresholdVnd = input.thresholdVnd ?? CIT_DECREE_441_THRESHOLD_VND;
  const purchaseCandidates = findCitDecree441PurchaseCandidates(input.purchases, thresholdVnd);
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
