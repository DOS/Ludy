// SPDX-License-Identifier: AGPL-3.0-only
// Pure Decree 117/2025/ND-CP (2025-07-01..2026-06-30) and Decree 252/2026/ND-CP Arts. 43-46 (2026-07-01+)
// e-commerce marketplace withholding reconciliation helper for both household (HKD) and corporate sellers (#13400).
// Uses exact decimal.js arithmetic throughout. Never posts journal entries automatically; flags double-tax risk
// and suppresses false bank shortfall alerts when platform-withheld VAT/PIT explains the cash payout difference.
import { isCalendarDate, money, toMoney, type LegalCitationId, type Money } from '@ludy/l10n-vn';

export const DECREE_117_EFFECTIVE_FROM = '2025-07-01' as const;
export const DECREE_252_ECOMMERCE_EFFECTIVE_FROM = '2026-07-01' as const;
export const DECREE_117_LEGAL_REF_ID: LegalCitationId = 'vn/nd/117-2025-nd-cp/art-1';
export const DECREE_252_LEGAL_REF_ID: LegalCitationId = 'vn/nd/252-2026-nd-cp/art-43';

export type MarketplaceSellerKind = 'household' | 'company';

export type MarketplaceWithholdingWarningCode =
  | 'double_tax_risk'
  | 'pre_effective_withholding'
  | 'unreconciled_variance';

export interface MarketplaceWithholdingReconcileInput {
  sellerKind: MarketplaceSellerKind;
  /** Settlement reference date (YYYY-MM-DD). */
  settlementDate: string;
  grossSales: Money;
  sellerDiscount?: Money | undefined;
  refunds?: Money | undefined;
  platformFees?: Money | undefined;
  platformWithheldVat?: Money | undefined;
  platformWithheldPit?: Money | undefined;
  otherAdjustments?: Money | undefined;
  bankNetReceived: Money;
}

export interface MarketplaceWithholdingWarning {
  code: MarketplaceWithholdingWarningCode;
  severity: 'high' | 'medium';
  legalRefId: LegalCitationId;
  status: 'commentary';
  messageVi: string;
  messageEn: string;
}

export interface MarketplaceWithholdingReconcileResult {
  sellerKind: MarketplaceSellerKind;
  settlementDate: string;
  legalRefId: LegalCitationId;
  regimePeriod: 'pre_decree_117' | 'decree_117' | 'decree_252';
  receivableBeforeWithholding: Money;
  expectedBankWithoutWithholding: Money;
  expectedBankAfterWithholding: Money;
  platformWithheldVat: Money;
  platformWithheldPit: Money;
  platformWithheldTotal: Money;
  rawBankShortfall: Money;
  reconciledVariance: Money;
  falseShortfallSuppressed: boolean;
  doubleTaxWarning: boolean;
  recommendedReceivableAccount: '1388' | null;
  requiresAccountantSignOff: boolean;
  warnings: MarketplaceWithholdingWarning[];
}

function resolvePeriodAndRef(settlementDate: string): {
  regimePeriod: 'pre_decree_117' | 'decree_117' | 'decree_252';
  legalRefId: LegalCitationId;
} {
  if (!isCalendarDate(settlementDate)) {
    throw new RangeError(`invalid settlementDate (expected YYYY-MM-DD): ${settlementDate}`);
  }
  if (settlementDate >= DECREE_252_ECOMMERCE_EFFECTIVE_FROM) {
    return { regimePeriod: 'decree_252', legalRefId: DECREE_252_LEGAL_REF_ID };
  }
  if (settlementDate >= DECREE_117_EFFECTIVE_FROM) {
    return { regimePeriod: 'decree_117', legalRefId: DECREE_117_LEGAL_REF_ID };
  }
  return { regimePeriod: 'pre_decree_117', legalRefId: DECREE_117_LEGAL_REF_ID };
}

/**
 * Reconciles a marketplace settlement against the actual bank deposit while explicitly accounting
 * for platform-withheld VAT/PIT on non-HKD corporate sellers as well as household sellers.
 */
export function reconcileMarketplaceWithholding(
  input: MarketplaceWithholdingReconcileInput,
): MarketplaceWithholdingReconcileResult {
  const { regimePeriod, legalRefId } = resolvePeriodAndRef(input.settlementDate);

  const gross = money(input.grossSales);
  const discount = money(input.sellerDiscount ?? '0');
  const refunds = money(input.refunds ?? '0');
  const fees = money(input.platformFees ?? '0');
  const withheldVat = money(input.platformWithheldVat ?? '0');
  const withheldPit = money(input.platformWithheldPit ?? '0');
  const other = money(input.otherAdjustments ?? '0');
  const bankReceived = money(input.bankNetReceived);

  const receivableBeforeWithholding = gross.minus(discount).minus(refunds);
  const expectedBankWithoutWithholding = receivableBeforeWithholding.minus(fees).plus(other);
  const withheldTotal = withheldVat.plus(withheldPit);
  const expectedBankAfterWithholding = expectedBankWithoutWithholding.minus(withheldTotal);

  const rawShortfall = expectedBankWithoutWithholding.minus(bankReceived);
  const variance = expectedBankAfterWithholding.minus(bankReceived);
  const hasWithholding = withheldTotal.greaterThan(0);

  const falseShortfallSuppressed =
    hasWithholding && !rawShortfall.isZero() && variance.isZero();

  const warnings: MarketplaceWithholdingWarning[] = [];
  let doubleTaxWarning = false;
  let recommendedReceivableAccount: '1388' | null = null;

  if (hasWithholding && regimePeriod === 'pre_decree_117') {
    warnings.push({
      code: 'pre_effective_withholding',
      severity: 'medium',
      legalRefId,
      status: 'commentary',
      messageVi:
        'Phát sinh khấu trừ thuế từ sàn trước ngày 01/07/2025 (chưa đến hiệu lực Nghị định 117/2025/NĐ-CP); kế toán cần kiểm tra chứng từ sàn và hoàn/bù trừ.',
      messageEn:
        'Platform tax withholding appears prior to 2025-07-01 (before Decree 117/2025/ND-CP took effect); accountant should verify platform documentation and recovery.',
    });
  }

  if (hasWithholding && input.sellerKind === 'company') {
    doubleTaxWarning = true;
    recommendedReceivableAccount = '1388';
    const messageVi =
      regimePeriod === 'pre_decree_117'
        ? 'Người bán là doanh nghiệp (không phải HKD) bị sàn khấu trừ thuế GTGT/TNCN trước ngày Nghị định 117/2025/NĐ-CP có hiệu lực; tránh nộp trùng thuế khi kê khai GTGT/TNDN và theo dõi khoản khấu trừ trên TK 1388 chờ đối chiếu/hoàn (chờ kế toán #61 xác nhận).'
        : regimePeriod === 'decree_252'
          ? 'Người bán là doanh nghiệp (không phải HKD) bị sàn khấu trừ thuế GTGT/TNCN theo Nghị định 252/2026/NĐ-CP Điều 43-46; tránh nộp trùng thuế khi kê khai GTGT/TNDN và theo dõi khoản khấu trừ trên TK 1388 chờ đối chiếu/hoàn (chờ kế toán #61 xác nhận).'
          : 'Người bán là doanh nghiệp (không phải HKD) bị sàn khấu trừ thuế GTGT/TNCN theo Nghị định 117/2025/NĐ-CP; tránh nộp trùng thuế khi kê khai GTGT/TNDN và theo dõi khoản khấu trừ trên TK 1388 chờ đối chiếu/hoàn (chờ kế toán #61 xác nhận).';
    const messageEn =
      regimePeriod === 'pre_decree_117'
        ? 'Corporate (non-HKD) seller had VAT/PIT withheld by the platform prior to the 2025-07-01 effective date of Decree 117/2025/ND-CP; avoid double-paying VAT/CIT on returns and track the withheld balance in account 1388 pending reconciliation/refund (pending accountant #61 confirmation).'
        : regimePeriod === 'decree_252'
          ? 'Corporate (non-HKD) seller had VAT/PIT withheld by the platform under Decree 252/2026/ND-CP Arts. 43-46; avoid double-paying VAT/CIT on returns and track the withheld balance in account 1388 pending reconciliation/refund (pending accountant #61 confirmation).'
          : 'Corporate (non-HKD) seller had VAT/PIT withheld by the platform under Decree 117/2025/ND-CP; avoid double-paying VAT/CIT on returns and track the withheld balance in account 1388 pending reconciliation/refund (pending accountant #61 confirmation).';
    warnings.push({
      code: 'double_tax_risk',
      severity: 'high',
      legalRefId,
      status: 'commentary',
      messageVi,
      messageEn,
    });
  }

  if (!variance.isZero()) {
    warnings.push({
      code: 'unreconciled_variance',
      severity: 'medium',
      legalRefId,
      status: 'commentary',
      messageVi:
        'Sau khi đã tính thuế sàn khấu trừ, số tiền thực nhận vẫn lệch so với kỳ đối soát; kế toán cần kiểm tra phí ẩn hoặc điều chỉnh khác.',
      messageEn:
        'After accounting for platform-withheld tax, bank received still differs from expected settlement payout; review unlisted fees or adjustments.',
    });
  }

  return {
    sellerKind: input.sellerKind,
    settlementDate: input.settlementDate,
    legalRefId,
    regimePeriod,
    receivableBeforeWithholding: toMoney(receivableBeforeWithholding),
    expectedBankWithoutWithholding: toMoney(expectedBankWithoutWithholding),
    expectedBankAfterWithholding: toMoney(expectedBankAfterWithholding),
    platformWithheldVat: toMoney(withheldVat),
    platformWithheldPit: toMoney(withheldPit),
    platformWithheldTotal: toMoney(withheldTotal),
    rawBankShortfall: toMoney(rawShortfall),
    reconciledVariance: toMoney(variance),
    falseShortfallSuppressed,
    doubleTaxWarning,
    recommendedReceivableAccount,
    requiresAccountantSignOff: warnings.length > 0,
    warnings,
  };
}
