// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic 3-line plain-language pre-sign summary builder for the external signing ceremony (#8142).
// Works 100% with AI off; never invokes AI or network calls; all money arithmetic uses Decimal (@ludy/l10n-vn).
import { Decimal } from '@ludy/l10n-vn';
import type { SignPricingTableConfig } from '@ludy/kernel-contract';
import type { PublicSignField, PublicSignViewState } from './sign-api.ts';

export type ReadyPublicSignView = Extract<PublicSignViewState, { state: 'ready' }>;
export type PreSignSummaryLocale = 'vi' | 'en';
export type PreSignSummaryLine2Source =
  | 'shared_summary'
  | 'installments'
  | 'pricing_table'
  | 'deposit_preview'
  | 'fields_scope';
export type PreSignSummaryActionKind = 'approver_review' | 'jump_next_required' | 'ready_to_finish';

export interface ComputedPricingTotalLike {
  grandTotal: string;
  currency?: string | undefined;
}

export interface BuildPreSignSummaryInput {
  viewState: ReadyPublicSignView;
  locale?: string | undefined;
  incompleteRequiredCount: number;
  visibleFields?: readonly PublicSignField[] | undefined;
  isApproverCeremony?: boolean | undefined;
  computedPricingTotals?: Readonly<Record<string, ComputedPricingTotalLike | undefined>> | undefined;
}

export interface PreSignSummaryFieldCounts {
  signature: number;
  initials: number;
  stamp: number;
  attachment: number;
  other: number;
}

export interface PreSignSummaryModel {
  line1: {
    senderName: string;
    documentCount: number;
    totalPageCount: number;
    roleText: string;
    text: string;
  };
  line2: {
    source: PreSignSummaryLine2Source;
    verifiedBySender: boolean;
    totalAmountVnd: string | null;
    depositPercent: string | null;
    requiredFieldCounts: PreSignSummaryFieldCounts;
    text: string;
  };
  line3: {
    actionKind: PreSignSummaryActionKind;
    remainingRequiredCount: number;
    deadlineText: string | null;
    text: string;
  };
}

const MAX_SHARED_SUMMARY_SNIPPET_CHARS = 180;

function normalizeLocale(locale: string | undefined): PreSignSummaryLocale {
  return locale && locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
}

function parseNonNegativeDecimal(raw: string | number | null | undefined): InstanceType<typeof Decimal> | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.isNegative()) return null;
    return dec;
  } catch {
    return null;
  }
}

export interface PricingTableDepositBreakdown {
  depositAmount: string;
  remainingBalance: string;
  depositPercent: number;
}

/**
 * Computes exact VND deposit and remaining balance from a pricing_table grand total using
 * Decimal ROUND_HALF_UP (matches apps/kernel/src/sign-link.ts server calculation).
 */
export function computePricingTableDepositBreakdown(
  grandTotal: string | null | undefined,
  depositPercent: number | null | undefined,
): PricingTableDepositBreakdown | null {
  if (depositPercent === null || depositPercent === undefined) return null;
  if (!Number.isInteger(depositPercent) || depositPercent <= 0 || depositPercent > 100) return null;
  const grand = parseNonNegativeDecimal(grandTotal);
  if (!grand || grand.lte(0)) return null;
  const depositDec = grand.times(depositPercent).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  if (!depositDec.isFinite() || depositDec.lte(0) || depositDec.gt('9999999999999999')) return null;
  const remainingDec = Decimal.max(0, grand.minus(depositDec)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  return {
    depositAmount: depositDec.toFixed(0),
    remainingBalance: remainingDec.toFixed(0),
    depositPercent,
  };
}

export function formatPreSignVnd(raw: string | InstanceType<typeof Decimal>, locale: PreSignSummaryLocale): string {
  try {
    const dec = raw instanceof Decimal ? raw : new Decimal(raw);
    const rounded = dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    const sep = locale === 'en' ? ',' : '.';
    return `${rounded.replace(/\B(?=(\d{3})+(?!\d))/g, sep)} VND`;
  } catch {
    return `${String(raw)} VND`;
  }
}

export function formatPreSignDeadline(
  expiresAt: string | null | undefined,
  locale: PreSignSummaryLocale,
): string | null {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).format(date);
  } catch {
    return expiresAt;
  }
}

function extractFirstSentence(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const match = collapsed.match(/^(.+?[.!?])(?:\s|$)/);
  const candidate = match?.[1] ? match[1].trim() : collapsed;
  if (candidate.length <= MAX_SHARED_SUMMARY_SNIPPET_CHARS) {
    return candidate;
  }
  return `${candidate.slice(0, MAX_SHARED_SUMMARY_SNIPPET_CHARS - 3).trimEnd()}...`;
}

function isPricingTableConfig(options: PublicSignField['options']): options is SignPricingTableConfig {
  if (!options || Array.isArray(options) || typeof options !== 'object') {
    return false;
  }
  const maybe = options as { packages?: unknown };
  return Array.isArray(maybe.packages) && maybe.packages.length > 0;
}

function computePricingTableFallbackTotal(config: SignPricingTableConfig): InstanceType<typeof Decimal> | null {
  const selectedPkg = config.packages.find((pkg) => pkg.defaultSelected) ?? config.packages[0];
  if (!selectedPkg) return null;
  const pkgPrice = parseNonNegativeDecimal(selectedPkg.unitPrice);
  if (!pkgPrice) return null;

  let subtotal = pkgPrice;
  for (const addon of config.addons ?? []) {
    const qty = addon.defaultQty ?? 0;
    if (qty > 0) {
      const addonPrice = parseNonNegativeDecimal(addon.unitPrice);
      if (addonPrice) {
        subtotal = subtotal.plus(addonPrice.times(new Decimal(qty)));
      }
    }
  }

  const vatRate = parseNonNegativeDecimal(config.vatRate) ?? new Decimal(0);
  const vatAmount = subtotal.times(vatRate).div(new Decimal(100));
  return subtotal.plus(vatAmount).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

function countRequiredFields(fields: readonly PublicSignField[]): PreSignSummaryFieldCounts {
  const counts: PreSignSummaryFieldCounts = {
    signature: 0,
    initials: 0,
    stamp: 0,
    attachment: 0,
    other: 0,
  };
  for (const field of fields) {
    if (!field.required) continue;
    if (field.fieldType === 'signature') {
      counts.signature += 1;
    } else if (field.fieldType === 'initials') {
      counts.initials += 1;
    } else if (field.fieldType === 'stamp') {
      counts.stamp += 1;
    } else if (field.fieldType === 'attachment') {
      counts.attachment += 1;
    } else {
      counts.other += 1;
    }
  }
  return counts;
}

function formatRequiredFieldsScope(
  counts: PreSignSummaryFieldCounts,
  viewState: ReadyPublicSignView,
  isApproverCeremony: boolean,
  locale: PreSignSummaryLocale,
): string {
  const parts: string[] = [];
  if (locale === 'en') {
    if (counts.signature > 0) parts.push(`${counts.signature} signature${counts.signature === 1 ? '' : 's'}`);
    if (counts.initials > 0) parts.push(`${counts.initials} initial${counts.initials === 1 ? '' : 's'}`);
    if (counts.stamp > 0) parts.push(`${counts.stamp} stamp${counts.stamp === 1 ? '' : 's'}`);
    if (counts.attachment > 0) parts.push(`${counts.attachment} attachment${counts.attachment === 1 ? '' : 's'}`);
    if (counts.other > 0) parts.push(`${counts.other} input field${counts.other === 1 ? '' : 's'}`);
  } else {
    if (counts.signature > 0) parts.push(`${counts.signature} chữ ký`);
    if (counts.initials > 0) parts.push(`${counts.initials} ký nháy`);
    if (counts.stamp > 0) parts.push(`${counts.stamp} con dấu`);
    if (counts.attachment > 0) parts.push(`${counts.attachment} tệp đính kèm`);
    if (counts.other > 0) parts.push(`${counts.other} ô điền thông tin`);
  }

  const notes: string[] = [];
  if (viewState.requireEmailOtp) {
    notes.push(
      locale === 'en'
        ? viewState.otpVerified
          ? 'email OTP verified'
          : 'email OTP required'
        : viewState.otpVerified
          ? 'đã xác thực OTP email'
          : 'yêu cầu OTP email',
    );
  }
  if (viewState.allowDelegation && !viewState.inPerson) {
    notes.push(locale === 'en' ? 'delegation enabled' : 'cho phép ủy quyền ký');
  }

  const noteSuffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';

  if (isApproverCeremony && parts.length === 0) {
    return locale === 'en'
      ? `Approval review only, no signature drawing required${noteSuffix}.`
      : `Chỉ cần xem nội dung và xác nhận phê duyệt, không cần vẽ chữ ký${noteSuffix}.`;
  }

  if (parts.length === 0) {
    return locale === 'en'
      ? `Review the document and confirm your electronic signature${noteSuffix}.`
      : `Xem kỹ tài liệu và xác nhận ký điện tử${noteSuffix}.`;
  }

  return locale === 'en'
    ? `Required items: ${parts.join(', ')}${noteSuffix}.`
    : `Mục cần hoàn tất: ${parts.join(', ')}${noteSuffix}.`;
}

export function buildPreSignSummary(input: BuildPreSignSummaryInput): PreSignSummaryModel {
  const { viewState, computedPricingTotals } = input;
  const locale = normalizeLocale(input.locale);
  const isApproverCeremony = input.isApproverCeremony ?? viewState.signerRole === 'approver';
  const fields = input.visibleFields ?? viewState.fields;

  // Line 1: Who & What (omits viewState.title because the ceremony header renders it in <h1> directly above)
  const senderName =
    viewState.branding?.displayName?.trim() ||
    viewState.orgName.trim() ||
    (locale === 'en' ? 'Sender' : 'Đơn vị gửi');
  const documentCount = viewState.documents && viewState.documents.length > 0 ? viewState.documents.length : 1;
  const totalPageCount =
    viewState.documents && viewState.documents.length > 0
      ? viewState.documents.reduce((acc, doc) => acc + Math.max(1, doc.pageCount), 0)
      : Math.max(1, viewState.pageCount);
  const roleText =
    viewState.roleLabel?.trim() ||
    (isApproverCeremony
      ? locale === 'en'
        ? 'Approver'
        : 'Người duyệt'
      : locale === 'en'
        ? 'Signer'
        : 'Người ký');

  const line1Text =
    locale === 'en'
      ? `Sent by ${senderName} (${documentCount} ${documentCount === 1 ? 'document' : 'documents'}, ${totalPageCount} ${totalPageCount === 1 ? 'page' : 'pages'}) for you as ${roleText}.`
      : `Do ${senderName} gửi (${documentCount} tài liệu, ${totalPageCount} trang) tới bạn với vai trò ${roleText}.`;

  // Line 2: Money / Key Term / Scope
  const requiredFieldCounts = countRequiredFields(fields);
  let line2Source: PreSignSummaryLine2Source = 'fields_scope';
  let verifiedBySender = false;
  let totalAmountVnd: string | null = null;
  let depositPercent: string | null = null;
  let line2Text = '';

  const sharedSummary = viewState.sharedSummary ?? null;
  const sharedSummaryFirstSentence = sharedSummary?.summaryText
    ? extractFirstSentence(sharedSummary.summaryText)
    : '';
  const topSharedTerm = sharedSummary?.keyTerms?.[0] ?? null;

  if (sharedSummary && (sharedSummaryFirstSentence || topSharedTerm)) {
    line2Source = 'shared_summary';
    verifiedBySender = true;
    line2Text = sharedSummaryFirstSentence
      ? sharedSummaryFirstSentence
      : `${topSharedTerm!.label.trim()}: ${topSharedTerm!.value.trim()}`;
  } else if (viewState.installments && viewState.installments.length > 0) {
    let installmentTotal = new Decimal(0);
    let validCount = 0;
    for (const item of viewState.installments) {
      const amt = parseNonNegativeDecimal(item.amount);
      if (amt) {
        installmentTotal = installmentTotal.plus(amt);
        validCount += 1;
      }
    }
    if (validCount > 0) {
      line2Source = 'installments';
      totalAmountVnd = installmentTotal.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
      const formatted = formatPreSignVnd(installmentTotal, locale);
      const count = viewState.installments.length;
      line2Text =
        locale === 'en'
          ? `Total payment schedule: ${formatted} across ${count} ${count === 1 ? 'installment' : 'installments'}.`
          : `Tổng giá trị thanh toán: ${formatted} (${count} đợt thanh toán).`;
    }
  }

  if (!line2Text) {
    const pricingFields = fields.filter((f) => f.fieldType === 'pricing_table');
    if (pricingFields.length > 0) {
      let pricingTotal = new Decimal(0);
      let hasPricingAmount = false;
      let matchedDepositTargetTotal: InstanceType<typeof Decimal> | null = null;
      const preview = viewState.depositPreview;
      const matchingKeyCount =
        preview?.amountMode === 'formula'
          ? fields.filter((f) => f.fieldKey === preview.formulaFieldKey).length
          : 0;
      const uniqueTargetKey = matchingKeyCount === 1 ? preview?.formulaFieldKey : null;
      for (const field of pricingFields) {
        const computed = computedPricingTotals?.[field.id];
        const computedDec = computed ? parseNonNegativeDecimal(computed.grandTotal) : null;
        let fieldTotalDec: InstanceType<typeof Decimal> | null = null;
        if (computedDec) {
          fieldTotalDec = computedDec;
        } else if (isPricingTableConfig(field.options)) {
          fieldTotalDec = computePricingTableFallbackTotal(field.options);
        }
        if (fieldTotalDec) {
          pricingTotal = pricingTotal.plus(fieldTotalDec);
          hasPricingAmount = true;
          if (
            uniqueTargetKey &&
            preview?.amountMode === 'formula' &&
            field.fieldKey === uniqueTargetKey &&
            preview.depositPercent > 0 &&
            computedDec
          ) {
            matchedDepositTargetTotal = computedDec;
          }
        }
      }
      if (hasPricingAmount) {
        line2Source = 'pricing_table';
        totalAmountVnd = pricingTotal.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
        const formatted = formatPreSignVnd(pricingTotal, locale);
        line2Text =
          locale === 'en'
            ? `Estimated pricing total: ${formatted} (incl. VAT where applicable).`
            : `Tổng bảng giá ước tính: ${formatted} (đã gồm VAT nếu áp dụng).`;
        if (preview && matchedDepositTargetTotal) {
          const breakdown = computePricingTableDepositBreakdown(
            matchedDepositTargetTotal.toFixed(),
            preview.depositPercent,
          );
          if (breakdown) {
            const pctDec = parseNonNegativeDecimal(breakdown.depositPercent);
            depositPercent = pctDec ? pctDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString() : String(breakdown.depositPercent);
            const depositFormatted = formatPreSignVnd(breakdown.depositAmount, locale);
            const remainingFormatted = formatPreSignVnd(breakdown.remainingBalance, locale);
            line2Text =
              locale === 'en'
                ? `${line2Text} VietQR deposit (${depositPercent}%): ${depositFormatted}, remaining ${remainingFormatted}.`
                : `${line2Text} Cọc VietQR (${depositPercent}%): ${depositFormatted}, còn lại ${remainingFormatted}.`;
          }
        }
      }
    }
  }

  if (!line2Text && viewState.depositPreview && viewState.depositPreview.depositPercent > 0) {
    const pctDec = parseNonNegativeDecimal(viewState.depositPreview.depositPercent);
    if (pctDec && pctDec.greaterThan(0)) {
      line2Source = 'deposit_preview';
      depositPercent = pctDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString();
      line2Text =
        locale === 'en'
          ? `Deposit required after signing: ${depositPercent}% of contract value.`
          : `Yêu cầu đặt cọc ${depositPercent}% giá trị hợp đồng sau khi ký.`;
    }
  }

  if (!line2Text) {
    line2Source = 'fields_scope';
    line2Text = formatRequiredFieldsScope(requiredFieldCounts, viewState, isApproverCeremony, locale);
  }

  // Line 3: Action & Deadline
  const remainingRequiredCount = Math.max(0, Math.floor(input.incompleteRequiredCount));
  const deadlineText = formatPreSignDeadline(viewState.expiresAt, locale);
  let actionKind: PreSignSummaryActionKind;
  let line3Text: string;

  if (isApproverCeremony) {
    actionKind = 'approver_review';
    const base =
      locale === 'en'
        ? 'Review the document and confirm approval below.'
        : 'Xem tài liệu bên dưới rồi xác nhận phê duyệt.';
    line3Text = deadlineText
      ? locale === 'en'
        ? `${base} Deadline: ${deadlineText}.`
        : `${base} Hạn duyệt: ${deadlineText}.`
      : base;
  } else if (remainingRequiredCount > 0) {
    actionKind = 'jump_next_required';
    const base =
      locale === 'en'
        ? `${remainingRequiredCount} required ${remainingRequiredCount === 1 ? 'field' : 'fields'} left. Tap "Jump to next field" to continue.`
        : `Còn ${remainingRequiredCount} ô bắt buộc cần điền. Bấm "Đi tới ô tiếp theo" để tiếp tục.`;
    line3Text = deadlineText
      ? locale === 'en'
        ? `${base} Deadline: ${deadlineText}.`
        : `${base} Hạn ký: ${deadlineText}.`
      : base;
  } else {
    actionKind = 'ready_to_finish';
    const base =
      locale === 'en'
        ? 'All required fields are complete and ready to finish signing.'
        : 'Đã điền đủ các ô bắt buộc, sẵn sàng xác nhận và hoàn tất ký.';
    line3Text = deadlineText
      ? locale === 'en'
        ? `${base} Deadline: ${deadlineText}.`
        : `${base} Hạn ký: ${deadlineText}.`
      : base;
  }

  return {
    line1: {
      senderName,
      documentCount,
      totalPageCount,
      roleText,
      text: line1Text,
    },
    line2: {
      source: line2Source,
      verifiedBySender,
      totalAmountVnd,
      depositPercent,
      requiredFieldCounts,
      text: line2Text,
    },
    line3: {
      actionKind,
      remainingRequiredCount,
      deadlineText,
      text: line3Text,
    },
  };
}
