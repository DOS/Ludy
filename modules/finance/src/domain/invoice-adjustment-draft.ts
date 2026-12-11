// SPDX-License-Identifier: AGPL-3.0-only
// Pure ND123 purchase discount & return adjustment classifier and summary helper (Wave 68d, Refs #8068).
// Uses decimal.js (@ludy/l10n-vn money helpers) for all amount parsing and arithmetic; never JS numbers.
// Never auto-posts journal entries: only classifies and recommends a human-approved linked adjustment action.
import { money, toMoney, type DecimalValue } from '@ludy/l10n-vn';

export type InvoiceAdjustmentKind =
  | 'trade_discount'
  | 'return_decrease'
  | 'adjustment_decrease'
  | 'adjustment_increase'
  | 'replacement'
  | 'standard';

export type NonStandardInvoiceAdjustmentKind = Exclude<InvoiceAdjustmentKind, 'standard'>;

export type InvoiceAdjustmentMatchStatus = 'matched' | 'ambiguous' | 'not_found';

export interface ClassifyInvoiceAdjustmentInput {
  relatedKind?: 'replacement' | 'adjustment' | null | undefined;
  tradeDiscountLineCount?: number | undefined;
  subtotal?: string | null | undefined;
  vatAmount?: string | null | undefined;
  total?: string | null | undefined;
  lineDescriptions?: readonly string[] | undefined;
}

export interface InvoiceAdjustmentClassification {
  kind: InvoiceAdjustmentKind;
  netSubtotal: string;
  netVat: string;
  netTotal: string;
  recommendedActionVi: string;
}

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;
const RETURN_KEYWORDS = ['trả lại', 'tra lai', 'hàng trả', 'hang tra', 'hoàn trả', 'hoan tra', 'xuất trả', 'xuat tra'];
const DISCOUNT_KEYWORDS = ['chiết khấu', 'chiet khau', 'giảm giá', 'giam gia', 'cktm'];

function safeParseDecimal(raw: string | null | undefined): DecimalValue {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || !DECIMAL_RE.test(trimmed)) return money('0');
  return money(trimmed);
}

function canonicalZeroSafe(value: DecimalValue): string {
  return value.isZero() ? '0' : toMoney(value);
}

export function buildRecommendedAdjustmentActionVi(
  kind: InvoiceAdjustmentKind,
  matchStatus?: InvoiceAdjustmentMatchStatus,
): string {
  if (kind === 'standard') {
    return 'Hóa đơn thông thường, không phát hiện điều chỉnh hay chiết khấu thương mại.';
  }

  if (matchStatus === 'not_found') {
    switch (kind) {
      case 'trade_discount':
        return 'Chưa tìm thấy hóa đơn gốc trên sổ; vui lòng kiểm tra lại số hóa đơn hoặc ghi nhận hóa đơn gốc trước khi lập chứng từ chiết khấu thương mại (cần người duyệt).';
      case 'return_decrease':
        return 'Chưa tìm thấy hóa đơn gốc trên sổ; vui lòng kiểm tra lại số hóa đơn trước khi lập chứng từ trả lại hàng mua (cần người duyệt).';
      case 'adjustment_decrease':
        return 'Chưa tìm thấy hóa đơn gốc trên sổ; vui lòng kiểm tra lại số hóa đơn trước khi lập chứng từ điều chỉnh giảm (cần người duyệt).';
      case 'adjustment_increase':
        return 'Chưa tìm thấy hóa đơn gốc trên sổ; vui lòng kiểm tra lại số hóa đơn trước khi lập chứng từ điều chỉnh tăng (cần người duyệt).';
      case 'replacement':
        return 'Chưa tìm thấy hóa đơn gốc bị thay thế trên sổ; bạn có thể kiểm tra lại hoặc lập chứng từ mới chờ người duyệt.';
    }
  }

  if (matchStatus === 'ambiguous') {
    switch (kind) {
      case 'trade_discount':
        return 'Tìm thấy nhiều hóa đơn gốc có số tương tự; vui lòng đối chiếu chọn đúng hóa đơn gốc rồi lập chứng từ chiết khấu thương mại (người dùng duyệt trước khi ghi sổ).';
      case 'return_decrease':
        return 'Tìm thấy nhiều hóa đơn gốc có số tương tự; vui lòng chọn đúng hóa đơn gốc rồi lập chứng từ trả lại hàng mua (người dùng duyệt trước khi ghi sổ).';
      case 'adjustment_decrease':
        return 'Tìm thấy nhiều hóa đơn gốc có số tương tự; vui lòng chọn đúng hóa đơn gốc rồi lập chứng từ điều chỉnh giảm (người dùng duyệt trước khi ghi sổ).';
      case 'adjustment_increase':
        return 'Tìm thấy nhiều hóa đơn gốc có số tương tự; vui lòng chọn đúng hóa đơn gốc rồi lập chứng từ điều chỉnh tăng (người dùng duyệt trước khi ghi sổ).';
      case 'replacement':
        return 'Tìm thấy nhiều hóa đơn gốc có số tương tự; vui lòng chọn đúng hóa đơn bị thay thế trước khi lập chứng từ thay thế (người dùng duyệt trước khi ghi sổ).';
    }
  }

  switch (kind) {
    case 'trade_discount':
      return 'Đối chiếu hóa đơn gốc và lập chứng từ giảm trừ chiết khấu thương mại (người dùng duyệt trước khi ghi sổ).';
    case 'return_decrease':
      return 'Đối chiếu hóa đơn gốc và lập chứng từ trả lại hàng mua giảm công nợ/chi phí (người dùng duyệt trước khi ghi sổ).';
    case 'adjustment_decrease':
      return 'Đối chiếu hóa đơn gốc và lập chứng từ điều chỉnh giảm giá trị/thuế GTGT (người dùng duyệt trước khi ghi sổ).';
    case 'adjustment_increase':
      return 'Đối chiếu hóa đơn gốc và lập chứng từ điều chỉnh tăng giá trị/thuế GTGT (người dùng duyệt trước khi ghi sổ).';
    case 'replacement':
      return 'Kiểm tra hóa đơn gốc đã ghi sổ để hủy/đảo bút toán cũ và lập chứng từ thay thế (người dùng duyệt trước khi ghi sổ).';
  }
}

export function classifyInvoiceAdjustment(input: ClassifyInvoiceAdjustmentInput): InvoiceAdjustmentClassification {
  const sub = safeParseDecimal(input.subtotal);
  const vat = safeParseDecimal(input.vatAmount);
  const rawTotal = safeParseDecimal(input.total);
  const effectiveTotal = rawTotal.isZero() && (!sub.isZero() || !vat.isZero()) ? sub.plus(vat) : rawTotal;

  const netSubtotal = canonicalZeroSafe(sub);
  const netVat = canonicalZeroSafe(vat);
  const netTotal = canonicalZeroSafe(effectiveTotal);

  const combinedDesc = (input.lineDescriptions ?? []).map((line) => line.toLowerCase()).join(' ');
  const hasReturnKeyword = RETURN_KEYWORDS.some((kw) => combinedDesc.includes(kw));
  const hasDiscountKeyword = DISCOUNT_KEYWORDS.some((kw) => combinedDesc.includes(kw));
  const tradeDiscountCount = input.tradeDiscountLineCount ?? 0;

  let kind: InvoiceAdjustmentKind;

  if (input.relatedKind === 'replacement') {
    kind = 'replacement';
  } else if (tradeDiscountCount > 0) {
    kind = 'trade_discount';
  } else if (input.relatedKind === 'adjustment') {
    if (hasReturnKeyword) {
      kind = 'return_decrease';
    } else if (hasDiscountKeyword && effectiveTotal.isNegative()) {
      kind = 'trade_discount';
    } else if (effectiveTotal.isNegative() || sub.isNegative()) {
      kind = 'adjustment_decrease';
    } else if (effectiveTotal.isPositive() || sub.isPositive()) {
      kind = 'adjustment_increase';
    } else if (hasDiscountKeyword) {
      kind = 'trade_discount';
    } else {
      kind = 'adjustment_decrease';
    }
  } else if (effectiveTotal.isNegative() || sub.isNegative()) {
    if (hasReturnKeyword) {
      kind = 'return_decrease';
    } else if (hasDiscountKeyword) {
      kind = 'trade_discount';
    } else {
      kind = 'adjustment_decrease';
    }
  } else {
    kind = 'standard';
  }

  return {
    kind,
    netSubtotal,
    netVat,
    netTotal,
    recommendedActionVi: buildRecommendedAdjustmentActionVi(kind),
  };
}
