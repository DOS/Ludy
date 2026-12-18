// SPDX-License-Identifier: AGPL-3.0-only
// Pure in-memory sender-side signer dry-run simulator and deterministic flow/logic checker
// for eSign Slice 83 (Wave 22 package C, #8587).
// Zero React imports, zero network writes, zero signing tokens minted, and strict refusal
// of AI calls on confidential sources (hr_contract, meeting_minutes).
import {
  SIGN_FIELD_KEY_PATTERN,
  SIGN_NUMERIC_MAX_LENGTH,
  SIGN_NUMERIC_VALUE_PATTERN,
  SIGN_UNCONDITIONAL_FIELD_TYPES,
  buildDefaultSignPricingTableSelection,
  evaluateSignFieldLogic,
  extractSignConditionReferences,
  extractSignFormulaReferences,
  formatSignNumericValue,
  parseSignFormulaAst,
  parseSignPricingTableComputed,
  validateSignFieldLogicGraph,
  zSignFieldCondition,
  zSignPricingTableConfig,
  type EvaluateSignFieldLogicResult,
  type SignDependencyFieldValue,
  type SignFieldAnswerInput,
  type SignFieldCondition,
  type SignFieldConditionRule,
  type SignFieldFormula,
  type SignFormulaEvalErrorCode,
  type SignPricingTableComputed,
  type SignPricingTableConfig,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import {
  normalizeChoiceOptions,
  type SignDeliveryMode,
  type SignFieldType,
  type SignRoutingMode,
  type SignSignerRole,
} from './sign-fields.ts';
import { isConfidentialSignSourceKind } from './sign-zalo-handoff.ts';

export const DRY_RUN_VIEWPORTS = ['desktop', 'phone'] as const;
export type DryRunViewport = (typeof DRY_RUN_VIEWPORTS)[number];

export const DRY_RUN_PHONE_WIDTH_PX = 375;

export const DRY_RUN_LANGUAGES = ['vi', 'en'] as const;
export type DryRunLanguage = (typeof DRY_RUN_LANGUAGES)[number];

export function normalizeDryRunLanguage(locale: string | null | undefined): DryRunLanguage {
  return (locale ?? '').trim().toLowerCase().startsWith('en') ? 'en' : 'vi';
}

export function isDryRunConfidentialSource(sourceKind: string | null | undefined): boolean {
  return Boolean(sourceKind && isConfidentialSignSourceKind(sourceKind));
}

export interface DryRunRoleInput {
  readonly id: string;
  readonly roleKey?: string | null | undefined;
  readonly signerRole: SignSignerRole;
  readonly roleLabel: string | null;
  readonly name?: string | null | undefined;
  readonly routingOrder: number;
  readonly deliveryMode: SignDeliveryMode;
  readonly requireEmailOtp: boolean;
  readonly hasPasscode?: boolean | undefined;
  readonly passcodeHint?: string | null | undefined;
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly fixedUserId?: string | null | undefined;
}

export interface DryRunDocumentInput {
  readonly id: string | null;
  readonly docIndex: number;
  readonly title: string;
  readonly pageCount: number | null;
}

export interface DryRunFieldInput {
  readonly id: string;
  readonly signerId: string;
  readonly documentId?: string | null | undefined;
  readonly docIndex?: number | undefined;
  readonly fieldKey?: string | null | undefined;
  readonly fieldType: SignFieldType;
  readonly pageNumber: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly label: string | null;
  readonly required: boolean;
  readonly options?: readonly string[] | SignPricingTableConfig | null | undefined;
  readonly condition?: SignFieldCondition | null | undefined;
  readonly formula?: SignFieldFormula | null | undefined;
  readonly valueText?: string | null | undefined;
  readonly valueChecked?: boolean | null | undefined;
  readonly hasAttachment?: boolean | undefined;
  readonly attachmentFilename?: string | null | undefined;
}

export interface DryRunDepositInput {
  readonly amountMode: 'fixed' | 'formula';
  readonly amount: string | null;
  readonly formulaFieldKey: string | null;
  readonly depositPercent: number | null;
  readonly memoToken?: string | null | undefined;
  readonly dueDays?: number | null | undefined;
}

export interface DryRunSampleValue {
  readonly valueText?: string | undefined;
  readonly valueChecked?: boolean | undefined;
  readonly signed?: boolean | undefined;
  readonly attachmentName?: string | undefined;
}

export type DryRunGateBadgeKind = 'passcode' | 'email_otp' | 'zalo_phone' | 'vietqr_deposit';

export interface DryRunGateBadge {
  readonly kind: DryRunGateBadgeKind;
  readonly detail: string | null;
}

export type DryRunDepositWarningCode =
  | 'SIGN_DEPOSIT_CURRENCY_MISMATCH'
  | 'SIGN_DEPOSIT_DUPLICATE_KEY';

export interface DryRunDepositPreview {
  readonly amountMode: 'fixed' | 'formula';
  readonly formattedAmount: string | null;
  readonly rawAmount: string | null;
  readonly depositPercent: number | null;
  readonly formulaFieldKey: string | null;
  readonly memoToken: string | null;
  readonly dueDays: number | null;
  readonly pendingFormulaInput: boolean;
  readonly warningCode: DryRunDepositWarningCode | null;
}

export interface DryRunSimulatedField {
  readonly id: string;
  readonly fieldKey: string | null;
  readonly fieldType: SignFieldType;
  readonly label: string;
  readonly required: boolean;
  readonly visible: boolean;
  readonly filled: boolean;
  readonly isMissingRequired: boolean;
  readonly docKey: string;
  readonly docIndex: number;
  readonly docTitle: string;
  readonly pageNumber: number;
  readonly choiceOptions: readonly string[];
  readonly pricingConfig: SignPricingTableConfig | null;
  readonly computedFormulaRaw: string | null;
  readonly computedFormulaFormatted: string | null;
  readonly formulaError: SignFormulaEvalErrorCode | null;
  readonly computedPricing: SignPricingTableComputed | null;
  readonly pricingError: string | null;
  readonly valueText: string;
  readonly valueChecked: boolean;
  readonly signed: boolean;
  readonly attachmentName: string;
}

export interface DryRunRoleSimulationResult {
  readonly activeRole: DryRunRoleInput | null;
  readonly previewLanguage: DryRunLanguage;
  readonly ceremonyMode: 'signer' | 'approver' | 'cc' | 'empty';
  readonly isApproverWithoutSignature: boolean;
  readonly visibleFields: readonly DryRunSimulatedField[];
  readonly hiddenFields: readonly DryRunSimulatedField[];
  readonly totalAssignedFields: number;
  readonly requiredVisibleCount: number;
  readonly filledRequiredCount: number;
  readonly missingRequiredCount: number;
  readonly requiredAttachmentCount: number;
  readonly filledAttachmentCount: number;
  readonly hasFormulaOrPricingError: boolean;
  readonly readyToComplete: boolean;
  readonly gates: readonly DryRunGateBadge[];
  readonly depositPreview: DryRunDepositPreview | null;
  readonly logicEval: EvaluateSignFieldLogicResult;
}

export interface DryRunPreviewCopy {
  readonly simulationBannerTitle: string;
  readonly simulationBannerBody: string;
  readonly recipientHeading: string;
  readonly routingParallelLabel: string;
  readonly routingSequentialStep: (order: number) => string;
  readonly roleBadgeSigner: string;
  readonly roleBadgeApprover: string;
  readonly roleBadgeCc: string;
  readonly gatePasscode: (hint: string | null) => string;
  readonly gateEmailOtp: string;
  readonly gateZaloPhone: (phone: string) => string;
  readonly gateVietQrDeposit: (amount: string | null, pct: number | null) => string;
  readonly readinessReady: string;
  readonly readinessMissing: (missing: number, filled: number, total: number) => string;
  readonly readinessErrors: string;
  readonly attachmentsProgress: (filled: number, total: number) => string;
  readonly ccReadOnlyTitle: string;
  readonly ccReadOnlyBody: string;
  readonly approverNoticeTitle: string;
  readonly approverNoticeBody: string;
  readonly noFieldsForRole: string;
  readonly hiddenFieldsSummary: (count: number) => string;
  readonly pageLabel: (docTitle: string | null, page: number) => string;
  readonly requiredBadge: string;
  readonly optionalBadge: string;
  readonly missingBadge: string;
  readonly conditionalBadge: string;
  readonly formulaBadge: string;
  readonly prefilledBadge: string;
  readonly signSampleToggleOff: string;
  readonly signSampleToggleOn: string;
  readonly stampSampleToggleOff: string;
  readonly stampSampleToggleOn: string;
  readonly initialsPlaceholder: string;
  readonly dateSampleFillToday: string;
  readonly attachmentToggleOff: string;
  readonly attachmentToggleOn: (filename: string) => string;
  readonly dropdownPlaceholder: string;
  readonly formulaErrorLabel: (code: SignFormulaEvalErrorCode) => string;
  readonly depositCardTitle: string;
  readonly depositPendingFormula: (fieldKey: string, pct: number) => string;
  readonly depositComputedSummary: (amount: string, memo: string | null, dueDays: number | null) => string;
  readonly depositCurrencyMismatchWarning: (fieldKey: string) => string;
  readonly depositDuplicateKeyWarning: (fieldKey: string) => string;
  readonly primaryActionSigner: string;
  readonly primaryActionApprover: string;
  readonly primaryActionDisabledHint: string;
  readonly pricingSelectedBadge: string;
  readonly pricingAddonsLabel: string;
  readonly pricingAddonAdd: string;
  readonly pricingAddonAdded: string;
  readonly pricingSubtotal: string;
  readonly pricingVat: (rate: string) => string;
  readonly pricingGrandTotal: string;
  readonly pricingEstimatedDeposit: (pct: number) => string;
  readonly pricingDecreaseQtyAria: (name: string) => string;
  readonly pricingIncreaseQtyAria: (name: string) => string;
  readonly fieldTypeLabels: Readonly<Record<SignFieldType, string>>;
}

const PREVIEW_COPY_VI: DryRunPreviewCopy = {
  simulationBannerTitle: 'CHẾ ĐỘ XEM THỬ - KHÔNG GỬI THẬT, KHÔNG LƯU DỮ LIỆU',
  simulationBannerBody:
    'Mọi thao tác nhập thử chỉ nằm trong bộ nhớ trình duyệt: không tạo mã ký, không ghi cơ sở dữ liệu, không gửi email hay tin nhắn.',
  recipientHeading: 'Người nhận đang xem thử',
  routingParallelLabel: 'Ký song song',
  routingSequentialStep: (order) => `Thứ tự #${String(order)}`,
  roleBadgeSigner: 'Người ký',
  roleBadgeApprover: 'Người duyệt',
  roleBadgeCc: 'Nhận bản sao (CC)',
  gatePasscode: (hint) => (hint ? `Mã PIN / Zalo (${hint})` : 'Yêu cầu mã PIN / Zalo'),
  gateEmailOtp: 'Xác thực OTP 6 số qua email',
  gateZaloPhone: (phone) => `Số nhận thông báo: ${phone}`,
  gateVietQrDeposit: (amount, pct) =>
    amount ? `Đặt cọc VietQR sau khi ký: ${amount}` : `Đặt cọc VietQR sau khi ký (${String(pct ?? 0)}%)`,
  readinessReady: 'Đã điền đủ tất cả mục bắt buộc để hoàn tất',
  readinessMissing: (missing, filled, total) =>
    `Còn thiếu ${String(missing)} mục bắt buộc (đã điền ${String(filled)}/${String(total)})`,
  readinessErrors: 'Có ô công thức hoặc bảng giá đang báo lỗi dữ liệu đầu vào',
  attachmentsProgress: (filled, total) => `Tệp đính kèm bắt buộc: ${String(filled)}/${String(total)}`,
  ccReadOnlyTitle: 'Người nhận bản sao (CC) chỉ xem hồ sơ',
  ccReadOnlyBody:
    'Vai trò CC không cần nhập mã OTP, không điền ô dữ liệu và không ký tên. Khi hợp đồng hoàn tất, người này nhận bản sao PDF đã niêm phong kèm chứng chỉ kiểm toán.',
  approverNoticeTitle: 'Giao diện dành cho người duyệt',
  approverNoticeBody:
    'Người duyệt kiểm tra nội dung hồ sơ (và các ô được giao nếu có), sau đó bấm Duyệt hồ sơ hoặc Từ chối mà không bắt buộc phải có ô chữ ký tay.',
  noFieldsForRole: 'Vai trò này hiện chưa được gán ô dữ liệu hay chữ ký nào.',
  hiddenFieldsSummary: (count) =>
    `${String(count)} ô đang ẩn theo điều kiện. Hãy đổi giá trị các ô phía trên để kiểm tra khi nào ô xuất hiện.`,
  pageLabel: (docTitle, page) => (docTitle ? `${docTitle} · Trang ${String(page)}` : `Trang ${String(page)}`),
  requiredBadge: 'Bắt buộc',
  optionalBadge: 'Tùy chọn',
  missingBadge: 'Chưa hoàn tất',
  conditionalBadge: 'Có điều kiện',
  formulaBadge: 'Tự tính Decimal',
  prefilledBadge: 'Đã điền sẵn',
  signSampleToggleOff: 'Chạm để ký thử',
  signSampleToggleOn: 'Đã ký thử (bấm để bỏ)',
  stampSampleToggleOff: 'Chạm để đóng dấu thử',
  stampSampleToggleOn: 'Đã đóng dấu thử (bấm để bỏ)',
  initialsPlaceholder: 'Nhập ký nháy mẫu (ví dụ: NVA)',
  dateSampleFillToday: 'Điền ngày mẫu hôm nay',
  attachmentToggleOff: 'Giả lập tải tệp đính kèm',
  attachmentToggleOn: (filename) => `Đã đính kèm mẫu: ${filename} (bấm để gỡ)`,
  dropdownPlaceholder: 'Chọn một phương án...',
  formulaErrorLabel: (code) => {
    switch (code) {
      case 'DIVISION_BY_ZERO':
        return 'Lỗi chia cho 0';
      case 'NON_NUMERIC_DEPENDENCY':
        return 'Ô tham chiếu chứa chữ không phải số';
      case 'CYCLE_ERROR':
        return 'Vòng lặp tham chiếu công thức';
      case 'OVERFLOW':
        return 'Số vượt giới hạn cho phép';
      default:
        return 'Lỗi cú pháp công thức';
    }
  },
  depositCardTitle: 'Bước đặt cọc VietQR sau khi ký',
  depositPendingFormula: (fieldKey, pct) =>
    `Sẽ tính ${String(pct)}% trên ô "${fieldKey}" ngay khi người ký điền giá trị hợp lệ.`,
  depositComputedSummary: (amount, memo, dueDays) => {
    const parts = [`Số tiền cọc: ${amount}`];
    if (memo) parts.push(`Nội dung CK: ${memo}`);
    if (dueDays !== null && dueDays !== undefined) parts.push(`Hạn thanh toán: ${String(dueDays)} ngày`);
    return parts.join(' · ');
  },
  depositCurrencyMismatchWarning: (fieldKey) =>
    `Ô công thức "${fieldKey}" đang đặt đơn vị USD; đặt cọc VietQR chỉ hỗ trợ VND hoặc ô không gắn đơn vị tiền tệ.`,
  depositDuplicateKeyWarning: (fieldKey) =>
    `Có nhiều ô đang trùng khóa "${fieldKey}" nên chưa thể tính tiền cọc VietQR cho tới khi khóa là duy nhất.`,
  primaryActionSigner: 'Hoàn tất & ký (mô phỏng)',
  primaryActionApprover: 'Duyệt hồ sơ (mô phỏng)',
  primaryActionDisabledHint: 'Nút hoàn tất chỉ bật khi người nhận điền đủ mọi ô bắt buộc.',
  pricingSelectedBadge: 'Đang chọn',
  pricingAddonsLabel: 'Hạng mục cộng thêm',
  pricingAddonAdd: 'Thêm',
  pricingAddonAdded: 'Đã thêm',
  pricingSubtotal: 'Tạm tính',
  pricingVat: (rate) => `Thuế GTGT (${rate}%)`,
  pricingGrandTotal: 'Tổng thanh toán',
  pricingEstimatedDeposit: (pct) => `Đặt cọc ước tính (${String(pct)}%)`,
  pricingDecreaseQtyAria: (name) => `Giảm số lượng ${name}`,
  pricingIncreaseQtyAria: (name) => `Tăng số lượng ${name}`,
  fieldTypeLabels: {
    signature: 'Chữ ký',
    initials: 'Ký nháy',
    stamp: 'Con dấu',
    date: 'Ngày ký',
    text: 'Văn bản',
    number: 'Số',
    formula: 'Công thức',
    checkbox: 'Hộp kiểm',
    dropdown: 'Danh sách chọn',
    radio: 'Lựa chọn một',
    attachment: 'Tệp đính kèm',
    pricing_table: 'Bảng giá tùy chọn',
    image: 'Ảnh chèn',
  },
};

const PREVIEW_COPY_EN: DryRunPreviewCopy = {
  simulationBannerTitle: 'DRY-RUN SIMULATION - NOT SENT, ZERO DATA SAVED',
  simulationBannerBody:
    'Sample inputs stay strictly in browser memory: zero signing tokens minted, zero database writes, and zero emails or messages sent.',
  recipientHeading: 'Simulated recipient view',
  routingParallelLabel: 'Parallel signing',
  routingSequentialStep: (order) => `Step #${String(order)}`,
  roleBadgeSigner: 'Signer',
  roleBadgeApprover: 'Approver',
  roleBadgeCc: 'CC (copy only)',
  gatePasscode: (hint) => (hint ? `PIN / Zalo passcode (${hint})` : 'PIN / Zalo passcode required'),
  gateEmailOtp: '6-digit email OTP verification',
  gateZaloPhone: (phone) => `Notification phone: ${phone}`,
  gateVietQrDeposit: (amount, pct) =>
    amount ? `Post-sign VietQR deposit: ${amount}` : `Post-sign VietQR deposit (${String(pct ?? 0)}%)`,
  readinessReady: 'All required items are filled and ready to submit',
  readinessMissing: (missing, filled, total) =>
    `${String(missing)} required item(s) remaining (${String(filled)}/${String(total)} completed)`,
  readinessErrors: 'A formula or pricing table has an input error',
  attachmentsProgress: (filled, total) => `Required attachments: ${String(filled)}/${String(total)}`,
  ccReadOnlyTitle: 'CC recipient receives a read-only copy',
  ccReadOnlyBody:
    'CC recipients see no OTP gates, fill no fields, and place no signature. Once completed, they receive the sealed PDF and audit certificate.',
  approverNoticeTitle: 'Approver review experience',
  approverNoticeBody:
    'Approvers inspect the packet (and any assigned fields), then click Approve or Decline without needing a handwritten signature box.',
  noFieldsForRole: 'No fields or signature boxes are currently assigned to this role.',
  hiddenFieldsSummary: (count) =>
    `${String(count)} conditional field(s) currently hidden. Change upstream inputs above to test when they appear.`,
  pageLabel: (docTitle, page) => (docTitle ? `${docTitle} · Page ${String(page)}` : `Page ${String(page)}`),
  requiredBadge: 'Required',
  optionalBadge: 'Optional',
  missingBadge: 'Incomplete',
  conditionalBadge: 'Conditional',
  formulaBadge: 'Decimal formula',
  prefilledBadge: 'Pre-filled',
  signSampleToggleOff: 'Tap to place sample signature',
  signSampleToggleOn: 'Sample signature placed (click to clear)',
  stampSampleToggleOff: 'Tap to place sample stamp',
  stampSampleToggleOn: 'Sample stamp placed (click to clear)',
  initialsPlaceholder: 'Type sample initials (e.g. JDS)',
  dateSampleFillToday: 'Fill sample date',
  attachmentToggleOff: 'Simulate file upload',
  attachmentToggleOn: (filename) => `Simulated file: ${filename} (click to remove)`,
  dropdownPlaceholder: 'Select an option...',
  formulaErrorLabel: (code) => {
    switch (code) {
      case 'DIVISION_BY_ZERO':
        return 'Division by zero';
      case 'NON_NUMERIC_DEPENDENCY':
        return 'Referenced field has a non-numeric value';
      case 'CYCLE_ERROR':
        return 'Circular formula reference';
      case 'OVERFLOW':
        return 'Number exceeds maximum allowed range';
      default:
        return 'Invalid formula syntax';
    }
  },
  depositCardTitle: 'Post-sign VietQR deposit step',
  depositPendingFormula: (fieldKey, pct) =>
    `Computes ${String(pct)}% of "${fieldKey}" once the signer enters a valid amount.`,
  depositComputedSummary: (amount, memo, dueDays) => {
    const parts = [`Deposit amount: ${amount}`];
    if (memo) parts.push(`Transfer memo: ${memo}`);
    if (dueDays !== null && dueDays !== undefined) parts.push(`Due within: ${String(dueDays)} day(s)`);
    return parts.join(' · ');
  },
  depositCurrencyMismatchWarning: (fieldKey) =>
    `Formula field "${fieldKey}" uses USD; VietQR deposits only support VND or unitless formula fields.`,
  depositDuplicateKeyWarning: (fieldKey) =>
    `Multiple fields share key "${fieldKey}"; make field keys unique before computing the VietQR deposit.`,
  primaryActionSigner: 'Finish & sign (simulated)',
  primaryActionApprover: 'Approve document (simulated)',
  primaryActionDisabledHint: 'Completion activates only when all required fields are satisfied.',
  pricingSelectedBadge: 'Selected',
  pricingAddonsLabel: 'Optional add-ons',
  pricingAddonAdd: 'Add',
  pricingAddonAdded: 'Added',
  pricingSubtotal: 'Subtotal',
  pricingVat: (rate) => `VAT (${rate}%)`,
  pricingGrandTotal: 'Grand total',
  pricingEstimatedDeposit: (pct) => `Estimated deposit (${String(pct)}%)`,
  pricingDecreaseQtyAria: (name) => `Decrease quantity for ${name}`,
  pricingIncreaseQtyAria: (name) => `Increase quantity for ${name}`,
  fieldTypeLabels: {
    signature: 'Signature',
    initials: 'Initials',
    stamp: 'Stamp',
    date: 'Signing date',
    text: 'Text',
    number: 'Number',
    formula: 'Formula',
    checkbox: 'Checkbox',
    dropdown: 'Dropdown',
    radio: 'Single choice',
    attachment: 'Attachment',
    pricing_table: 'Pricing table',
    image: 'Image',
  },
};

export function getDryRunPreviewCopy(language: DryRunLanguage): DryRunPreviewCopy {
  return language === 'en' ? PREVIEW_COPY_EN : PREVIEW_COPY_VI;
}

export function formatDryRunVnd(raw: string, language: DryRunLanguage): string {
  const trimmed = raw.trim();
  if (!trimmed || !SIGN_NUMERIC_VALUE_PATTERN.test(trimmed)) return `${trimmed} VND`;
  try {
    const rounded = new Decimal(trimmed).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    const negative = rounded.startsWith('-');
    const digits = negative ? rounded.slice(1) : rounded;
    const sep = language === 'en' ? ',' : '.';
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
    return `${negative ? '-' : ''}${grouped} VND`;
  } catch {
    return `${trimmed} VND`;
  }
}

export function formatDryRunFormulaValue(
  raw: string,
  formula: SignFieldFormula | null | undefined,
  language: DryRunLanguage,
): string {
  const currency = formula?.currency ?? 'VND';
  if (currency === 'VND' && (formula?.decimals ?? 0) === 0) {
    return formatDryRunVnd(raw, language);
  }
  return formatSignNumericValue(raw, {
    ...(formula?.decimals !== undefined ? { decimals: formula.decimals } : {}),
    currency,
  });
}

const SAMPLE_SIGNATURE_TOKEN = 'DRY_RUN_SAMPLE_SIG';

export function buildInitialDryRunSamples(fields: readonly DryRunFieldInput[]): Record<string, DryRunSampleValue> {
  const initial: Record<string, DryRunSampleValue> = {};
  for (const field of fields) {
    if (field.fieldType === 'pricing_table') {
      const existingComputed = parseSignPricingTableComputed(field.valueText);
      if (existingComputed) {
        const addons: Record<string, number> = {};
        for (const addon of existingComputed.addons) {
          addons[addon.id] = addon.qty;
        }
        initial[field.id] = {
          valueText: JSON.stringify({ packageId: existingComputed.packageId, addons }),
        };
        continue;
      }
      const cfgParsed = zSignPricingTableConfig.safeParse(field.options);
      if (cfgParsed.success) {
        const cfg = cfgParsed.data;
        const defaultSelection = buildDefaultSignPricingTableSelection(cfg);
        if (defaultSelection) {
          initial[field.id] = {
            valueText: JSON.stringify(defaultSelection),
          };
        } else if (field.required && cfg.packages[0]) {
          const addons: Record<string, number> = {};
          for (const addon of cfg.addons) {
            if ((addon.defaultQty ?? 0) > 0) {
              addons[addon.id] = addon.defaultQty!;
            }
          }
          initial[field.id] = {
            valueText: JSON.stringify(
              cfg.selectionMode === 'multi'
                ? { packageId: cfg.packages[0].id, packageIds: [cfg.packages[0].id], addons }
                : { packageId: cfg.packages[0].id, addons },
            ),
          };
        }
      }
      continue;
    }

    if (field.fieldType === 'checkbox') {
      if (field.valueChecked === true) {
        initial[field.id] = { valueChecked: true };
      }
      continue;
    }

    if (field.fieldType === 'attachment') {
      if (field.hasAttachment || field.attachmentFilename?.trim()) {
        initial[field.id] = {
          attachmentName: field.attachmentFilename?.trim() || 'tai-lieu-mau.pdf',
        };
      }
      continue;
    }

    if (field.valueText && field.valueText.trim().length > 0 && field.fieldType !== 'formula') {
      initial[field.id] = { valueText: field.valueText.trim() };
    }
  }
  return initial;
}

function toAnswerInput(field: DryRunFieldInput, sample: DryRunSampleValue | undefined): SignFieldAnswerInput {
  const signed = sample?.signed === true;
  const attachmentName = sample?.attachmentName?.trim() ?? '';
  const valueText = sample?.valueText ?? field.valueText ?? '';
  const valueChecked = sample?.valueChecked ?? (field.valueChecked === true);
  return {
    valueText,
    valueChecked,
    signaturePngBase64: signed ? SAMPLE_SIGNATURE_TOKEN : null,
    hasAttachment: attachmentName.length > 0,
  };
}

function resolveDocMeta(
  field: DryRunFieldInput,
  docs: readonly DryRunDocumentInput[],
  fallbackTitle: string,
): { docKey: string; docIndex: number; docTitle: string } {
  if (docs.length === 0) {
    const idx = field.docIndex ?? 1;
    return { docKey: field.documentId ?? `doc-${String(idx)}`, docIndex: idx, docTitle: fallbackTitle };
  }
  const byId = field.documentId ? docs.find((d) => d.id === field.documentId) : undefined;
  const byIndex = !byId && field.docIndex !== undefined ? docs.find((d) => d.docIndex === field.docIndex) : undefined;
  const chosen = byId ?? byIndex ?? docs[0]!;
  return {
    docKey: chosen.id ?? `doc-${String(chosen.docIndex)}`,
    docIndex: chosen.docIndex,
    docTitle: chosen.title || fallbackTitle,
  };
}

function isSimulatedFieldFilled(
  field: DryRunFieldInput,
  sample: DryRunSampleValue | undefined,
  logicEval: EvaluateSignFieldLogicResult,
): boolean {
  switch (field.fieldType) {
    case 'signature':
    case 'stamp':
    case 'image':
      return sample?.signed === true;
    case 'initials':
      return sample?.signed === true || Boolean((sample?.valueText ?? field.valueText ?? '').trim());
    case 'checkbox':
      return (sample?.valueChecked ?? field.valueChecked) === true;
    case 'attachment':
      return Boolean(sample?.attachmentName?.trim());
    case 'formula':
      return (
        logicEval.computedFormulas[field.id] !== undefined &&
        logicEval.formulaErrors[field.id] === undefined
      );
    case 'pricing_table':
      return (
        logicEval.computedPricingTables[field.id] !== undefined &&
        logicEval.pricingTableErrors[field.id] === undefined
      );
    case 'number': {
      const raw = (sample?.valueText ?? field.valueText ?? '').trim();
      return raw.length > 0 && raw.length <= SIGN_NUMERIC_MAX_LENGTH && SIGN_NUMERIC_VALUE_PATTERN.test(raw);
    }
    case 'dropdown':
    case 'radio': {
      const raw = (sample?.valueText ?? field.valueText ?? '').trim();
      if (!raw) return false;
      const opts = normalizeChoiceOptions(Array.isArray(field.options) ? field.options : null);
      return opts.length === 0 ? true : opts.includes(raw);
    }
    default:
      return (sample?.valueText ?? field.valueText ?? '').trim().length > 0;
  }
}

function isUnsupportedDepositFormulaCurrency(formula: SignFieldFormula | null | undefined): boolean {
  const currency = formula?.currency?.trim().toUpperCase() || null;
  return currency !== null && currency !== 'VND' && currency !== 'NONE';
}

function computeDepositPreview(params: {
  deposit: DryRunDepositInput | null | undefined;
  sourceKind: string | null | undefined;
  signerRole: SignSignerRole;
  allFields: readonly DryRunFieldInput[];
  globalEval: EvaluateSignFieldLogicResult;
  samples: Readonly<Record<string, DryRunSampleValue>>;
  language: DryRunLanguage;
}): DryRunDepositPreview | null {
  const { deposit, sourceKind, signerRole, allFields, globalEval, samples, language } = params;
  if (!deposit || signerRole === 'cc' || isDryRunConfidentialSource(sourceKind)) {
    return null;
  }

  const memoToken = deposit.memoToken?.trim() || null;
  const dueDays = deposit.dueDays ?? null;

  if (deposit.amountMode === 'fixed') {
    const raw = deposit.amount?.trim() || null;
    if (!raw || !SIGN_NUMERIC_VALUE_PATTERN.test(raw)) {
      return null;
    }
    const rounded = new Decimal(raw).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    return {
      amountMode: 'fixed',
      rawAmount: rounded,
      formattedAmount: formatDryRunVnd(rounded, language),
      depositPercent: null,
      formulaFieldKey: null,
      memoToken,
      dueDays,
      pendingFormulaInput: false,
      warningCode: null,
    };
  }

  const targetKey = deposit.formulaFieldKey?.trim() || null;
  const pct = deposit.depositPercent ?? null;
  if (!targetKey || !pct || pct <= 0) {
    return null;
  }

  const matchingFields = allFields.filter((f) => (f.fieldKey ?? '').trim() === targetKey);
  if (matchingFields.length > 1) {
    return {
      amountMode: 'formula',
      rawAmount: null,
      formattedAmount: null,
      depositPercent: pct,
      formulaFieldKey: targetKey,
      memoToken,
      dueDays,
      pendingFormulaInput: false,
      warningCode: 'SIGN_DEPOSIT_DUPLICATE_KEY',
    };
  }

  const sourceField = matchingFields[0];
  if (
    sourceField &&
    sourceField.fieldType === 'formula' &&
    isUnsupportedDepositFormulaCurrency(sourceField.formula)
  ) {
    return {
      amountMode: 'formula',
      rawAmount: null,
      formattedAmount: null,
      depositPercent: pct,
      formulaFieldKey: targetKey,
      memoToken,
      dueDays,
      pendingFormulaInput: false,
      warningCode: 'SIGN_DEPOSIT_CURRENCY_MISMATCH',
    };
  }

  let baseDecimalStr: string | null = null;
  if (sourceField && globalEval.visibleByFieldId[sourceField.id] !== false) {
    if (sourceField.fieldType === 'formula') {
      baseDecimalStr = globalEval.computedFormulas[sourceField.id] ?? null;
    } else if (sourceField.fieldType === 'pricing_table') {
      baseDecimalStr = globalEval.computedPricingTables[sourceField.id]?.grandTotal ?? null;
    } else if (sourceField.fieldType === 'number') {
      const candidate = (samples[sourceField.id]?.valueText ?? sourceField.valueText ?? '').trim();
      if (candidate && SIGN_NUMERIC_VALUE_PATTERN.test(candidate)) {
        baseDecimalStr = candidate;
      }
    }
  }

  if (!baseDecimalStr || !SIGN_NUMERIC_VALUE_PATTERN.test(baseDecimalStr)) {
    return {
      amountMode: 'formula',
      rawAmount: null,
      formattedAmount: null,
      depositPercent: pct,
      formulaFieldKey: targetKey,
      memoToken,
      dueDays,
      pendingFormulaInput: true,
      warningCode: null,
    };
  }

  try {
    const base = new Decimal(baseDecimalStr);
    if (!base.isFinite() || base.lte(0)) {
      return {
        amountMode: 'formula',
        rawAmount: null,
        formattedAmount: null,
        depositPercent: pct,
        formulaFieldKey: targetKey,
        memoToken,
        dueDays,
        pendingFormulaInput: true,
        warningCode: null,
      };
    }
    const computedVnd = base.times(pct).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    return {
      amountMode: 'formula',
      rawAmount: computedVnd,
      formattedAmount: formatDryRunVnd(computedVnd, language),
      depositPercent: pct,
      formulaFieldKey: targetKey,
      memoToken,
      dueDays,
      pendingFormulaInput: false,
      warningCode: null,
    };
  } catch {
    return {
      amountMode: 'formula',
      rawAmount: null,
      formattedAmount: null,
      depositPercent: pct,
      formulaFieldKey: targetKey,
      memoToken,
      dueDays,
      pendingFormulaInput: true,
      warningCode: null,
    };
  }
}

export function simulateDryRunForRole(input: {
  readonly roles: readonly DryRunRoleInput[];
  readonly activeRoleId: string | null;
  readonly fields: readonly DryRunFieldInput[];
  readonly documents: readonly DryRunDocumentInput[];
  readonly fallbackTitle: string;
  readonly routingMode: SignRoutingMode;
  readonly sourceKind?: string | null | undefined;
  readonly deposit?: DryRunDepositInput | null | undefined;
  readonly samples: Readonly<Record<string, DryRunSampleValue>>;
  readonly previewLanguage: DryRunLanguage;
}): DryRunRoleSimulationResult {
  const activeRole =
    input.roles.find((r) => r.id === input.activeRoleId) ?? input.roles[0] ?? null;

  if (!activeRole) {
    const emptyEval: EvaluateSignFieldLogicResult = {
      visibleByFieldId: {},
      hiddenFieldIds: [],
      computedFormulas: {},
      formulaErrors: {},
      computedPricingTables: {},
      pricingTableErrors: {},
    };
    return {
      activeRole: null,
      previewLanguage: input.previewLanguage,
      ceremonyMode: 'empty',
      isApproverWithoutSignature: false,
      visibleFields: [],
      hiddenFields: [],
      totalAssignedFields: 0,
      requiredVisibleCount: 0,
      filledRequiredCount: 0,
      missingRequiredCount: 0,
      requiredAttachmentCount: 0,
      filledAttachmentCount: 0,
      hasFormulaOrPricingError: false,
      readyToComplete: false,
      gates: [],
      depositPreview: null,
      logicEval: emptyEval,
    };
  }

  const roleById = new Map<string, DryRunRoleInput>();
  for (const r of input.roles) roleById.set(r.id, r);

  // Evaluate upstream fields first when sequential routing allows cross-signer dependencies.
  const allAnswers: Record<string, SignFieldAnswerInput> = {};
  for (const field of input.fields) {
    allAnswers[field.id] = toAnswerInput(field, input.samples[field.id]);
  }

  const upstreamDependencyValues: Record<string, SignDependencyFieldValue> = {};
  if (input.routingMode === 'sequential') {
    const upstreamFields = input.fields.filter((f) => {
      const owner = roleById.get(f.signerId);
      return owner !== undefined && owner.id !== activeRole.id && owner.routingOrder < activeRole.routingOrder;
    });
    if (upstreamFields.length > 0) {
      const upstreamEval = evaluateSignFieldLogic({
        fields: upstreamFields.map((f) => ({
          id: f.id,
          fieldKey: f.fieldKey ?? null,
          fieldType: f.fieldType,
          required: f.required,
          valueText: f.valueText ?? null,
          options: f.options,
          condition: f.condition ?? null,
          formula: f.formula ?? null,
        })),
        answers: allAnswers,
        Decimal,
      });
      for (const upField of upstreamFields) {
        const key = (upField.fieldKey ?? '').trim();
        if (!key || !SIGN_FIELD_KEY_PATTERN.test(key)) continue;
        const visible = upstreamEval.visibleByFieldId[upField.id] !== false;
        if (!visible) continue;
        const filled = isSimulatedFieldFilled(upField, input.samples[upField.id], upstreamEval);
        let resolvedText = (input.samples[upField.id]?.valueText ?? upField.valueText ?? '').trim();
        if (upField.fieldType === 'formula') {
          resolvedText = upstreamEval.computedFormulas[upField.id] ?? '';
        } else if (upField.fieldType === 'pricing_table') {
          resolvedText = upstreamEval.computedPricingTables[upField.id]?.grandTotal ?? '';
        }
        upstreamDependencyValues[key] = {
          fieldType: upField.fieldType === 'pricing_table' ? 'number' : upField.fieldType,
          valueText: resolvedText,
          valueChecked: (input.samples[upField.id]?.valueChecked ?? upField.valueChecked) === true,
          filled,
        };
      }
    }
  }

  const roleFieldsRaw =
    activeRole.signerRole === 'cc'
      ? []
      : input.fields.filter((f) => f.signerId === activeRole.id);

  const sortedRoleFields = roleFieldsRaw.toSorted((a, b) => {
    const docA = resolveDocMeta(a, input.documents, input.fallbackTitle);
    const docB = resolveDocMeta(b, input.documents, input.fallbackTitle);
    if (docA.docIndex !== docB.docIndex) return docA.docIndex - docB.docIndex;
    if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
    if (a.yNorm !== b.yNorm) return a.yNorm - b.yNorm;
    return a.xNorm - b.xNorm;
  });

  const logicEval = evaluateSignFieldLogic({
    fields: sortedRoleFields.map((f) => ({
      id: f.id,
      fieldKey: f.fieldKey ?? null,
      fieldType: f.fieldType,
      required: f.required,
      valueText: f.valueText ?? null,
      options: f.options,
      condition: f.condition ?? null,
      formula: f.formula ?? null,
    })),
    answers: allAnswers,
    dependencyValues: upstreamDependencyValues,
    Decimal,
  });

  // Also run a packet-wide eval so VietQR formula deposit can read an earlier signer's pricing_table/formula if needed.
  const globalEval = evaluateSignFieldLogic({
    fields: input.fields.map((f) => ({
      id: f.id,
      fieldKey: f.fieldKey ?? null,
      fieldType: f.fieldType,
      required: f.required,
      valueText: f.valueText ?? null,
      options: f.options,
      condition: f.condition ?? null,
      formula: f.formula ?? null,
    })),
    answers: allAnswers,
    Decimal,
  });

  const copy = getDryRunPreviewCopy(input.previewLanguage);
  const visibleFields: DryRunSimulatedField[] = [];
  const hiddenFields: DryRunSimulatedField[] = [];
  let requiredVisibleCount = 0;
  let filledRequiredCount = 0;
  let missingRequiredCount = 0;
  let requiredAttachmentCount = 0;
  let filledAttachmentCount = 0;
  let hasFormulaOrPricingError = false;

  for (const field of sortedRoleFields) {
    const docMeta = resolveDocMeta(field, input.documents, input.fallbackTitle);
    const sample = input.samples[field.id];
    const visible = logicEval.visibleByFieldId[field.id] !== false;
    const filled = visible ? isSimulatedFieldFilled(field, sample, logicEval) : false;
    const isMissingRequired = visible && field.required && !filled;

    const choiceOptions =
      field.fieldType === 'dropdown' || field.fieldType === 'radio'
        ? normalizeChoiceOptions(Array.isArray(field.options) ? field.options : null)
        : [];
    const pricingParsed =
      field.fieldType === 'pricing_table' ? zSignPricingTableConfig.safeParse(field.options) : null;
    const pricingConfig = pricingParsed && pricingParsed.success ? pricingParsed.data : null;

    const computedFormulaRaw = visible ? (logicEval.computedFormulas[field.id] ?? null) : null;
    const computedFormulaFormatted =
      computedFormulaRaw !== null
        ? formatDryRunFormulaValue(computedFormulaRaw, field.formula, input.previewLanguage)
        : null;
    const formulaError = visible ? (logicEval.formulaErrors[field.id] ?? null) : null;
    const computedPricing = visible ? (logicEval.computedPricingTables[field.id] ?? null) : null;
    const pricingError = visible ? (logicEval.pricingTableErrors[field.id] ?? null) : null;

    if (visible && (formulaError !== null || pricingError !== null)) {
      hasFormulaOrPricingError = true;
    }

    if (visible && field.required) {
      requiredVisibleCount += 1;
      if (filled) filledRequiredCount += 1;
      else missingRequiredCount += 1;

      if (field.fieldType === 'attachment') {
        requiredAttachmentCount += 1;
        if (filled) filledAttachmentCount += 1;
      }
    }

    const simulated: DryRunSimulatedField = {
      id: field.id,
      fieldKey: field.fieldKey?.trim() || null,
      fieldType: field.fieldType,
      label: field.label?.trim() || copy.fieldTypeLabels[field.fieldType],
      required: field.required,
      visible,
      filled,
      isMissingRequired,
      docKey: docMeta.docKey,
      docIndex: docMeta.docIndex,
      docTitle: docMeta.docTitle,
      pageNumber: field.pageNumber,
      choiceOptions,
      pricingConfig,
      computedFormulaRaw,
      computedFormulaFormatted,
      formulaError,
      computedPricing,
      pricingError,
      valueText: sample?.valueText ?? field.valueText ?? '',
      valueChecked: (sample?.valueChecked ?? field.valueChecked) === true,
      signed: sample?.signed === true,
      attachmentName: sample?.attachmentName?.trim() ?? '',
    };

    if (visible) visibleFields.push(simulated);
    else hiddenFields.push(simulated);
  }

  const depositPreview = computeDepositPreview({
    deposit: input.deposit,
    sourceKind: input.sourceKind,
    signerRole: activeRole.signerRole,
    allFields: input.fields,
    globalEval,
    samples: input.samples,
    language: input.previewLanguage,
  });

  const gates: DryRunGateBadge[] = [];
  if (activeRole.signerRole !== 'cc') {
    if (activeRole.hasPasscode) {
      gates.push({ kind: 'passcode', detail: activeRole.passcodeHint?.trim() || null });
    }
    if (activeRole.requireEmailOtp) {
      gates.push({ kind: 'email_otp', detail: activeRole.email?.trim() || null });
    }
    if (activeRole.phone?.trim() && !isDryRunConfidentialSource(input.sourceKind)) {
      gates.push({ kind: 'zalo_phone', detail: activeRole.phone.trim() });
    }
    if (depositPreview) {
      gates.push({
        kind: 'vietqr_deposit',
        detail: depositPreview.formattedAmount,
      });
    }
  }

  const isApproverWithoutSignature =
    activeRole.signerRole === 'approver' &&
    sortedRoleFields.every(
      (f) => f.fieldType !== 'signature' && f.fieldType !== 'initials' && f.fieldType !== 'stamp',
    );

  const readyToComplete =
    activeRole.signerRole === 'cc'
      ? true
      : activeRole.signerRole === 'signer' && sortedRoleFields.length === 0
        ? false
        : missingRequiredCount === 0 && !hasFormulaOrPricingError;

  return {
    activeRole,
    previewLanguage: input.previewLanguage,
    ceremonyMode: activeRole.signerRole,
    isApproverWithoutSignature,
    visibleFields,
    hiddenFields,
    totalAssignedFields: sortedRoleFields.length,
    requiredVisibleCount,
    filledRequiredCount,
    missingRequiredCount,
    requiredAttachmentCount,
    filledAttachmentCount,
    hasFormulaOrPricingError,
    readyToComplete,
    gates,
    depositPreview,
    logicEval,
  };
}

// ============================================================================
// Deterministic Signer Flow & Logic Checker (runs 100% offline / with AI off)
// ============================================================================

export type DryRunFlowFindingCode =
  | 'SIGNER_ZERO_FIELDS'
  | 'SIGNER_MISSING_SIGNATURE'
  | 'UNREACHABLE_CONDITION'
  | 'FORMULA_MISSING_OR_INVALID_REF'
  | 'FORMULA_HIDDEN_FIELD'
  | 'MISSING_REQUIRED_LABEL'
  | 'MISSING_CHOICE_OPTIONS'
  | 'DEPOSIT_FORMULA_MISSING_REF'
  | 'SIGN_DEPOSIT_CURRENCY_MISMATCH';

export type DryRunFlowFindingSeverity = 'critical' | 'warn';

export interface DryRunFlowFinding {
  readonly id: string;
  readonly code: DryRunFlowFindingCode;
  readonly severity: DryRunFlowFindingSeverity;
  readonly roleId: string | null;
  readonly roleName: string | null;
  readonly fieldId: string | null;
  readonly fieldLabel: string | null;
  readonly referencedKey: string | null;
}

export interface DryRunFlowCheckReport {
  readonly ok: boolean;
  readonly criticalCount: number;
  readonly warnCount: number;
  readonly findings: readonly DryRunFlowFinding[];
}

const INPUT_TYPES_REQUIRING_EXPLICIT_LABEL: ReadonlySet<SignFieldType> = new Set([
  'text',
  'number',
  'checkbox',
  'dropdown',
  'radio',
  'attachment',
]);

const NUMERIC_FORMULA_SOURCE_TYPES: ReadonlySet<SignFieldType> = new Set([
  'number',
  'formula',
  'pricing_table',
  'checkbox',
]);

function roleDisplayName(role: DryRunRoleInput): string {
  return role.name?.trim() || role.roleLabel?.trim() || role.roleKey?.trim() || role.id;
}

function areConditionRulesContradictory(rules: readonly SignFieldConditionRule[]): boolean {
  const byKey = new Map<string, SignFieldConditionRule[]>();
  for (const r of rules) {
    const list = byKey.get(r.fieldKey);
    if (list) list.push(r);
    else byKey.set(r.fieldKey, [r]);
  }

  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const ops = new Set(group.map((r) => r.op));
    if (ops.has('is_checked') && ops.has('is_unchecked')) return true;
    if (ops.has('is_filled') && ops.has('is_empty')) return true;

    const eqValues = new Set(
      group.filter((r) => r.op === 'equals').map((r) => (r.value ?? '').trim()),
    );
    if (eqValues.size > 1) return true;
    if (eqValues.has('') && ops.has('is_filled')) return true;
    if (ops.has('is_empty')) {
      for (const eqVal of eqValues) {
        if (eqVal.length > 0) return true;
      }
    }
    for (const r of group) {
      if (r.op === 'not_equals' && eqValues.has((r.value ?? '').trim())) {
        return true;
      }
    }

    // Numeric interval contradiction check using exact Decimal comparison.
    let lower: { val: DecimalValue; inclusive: boolean } | null = null;
    let upper: { val: DecimalValue; inclusive: boolean } | null = null;
    for (const r of group) {
      const raw = (r.value ?? '').trim();
      if (!SIGN_NUMERIC_VALUE_PATTERN.test(raw)) continue;
      const dec = new Decimal(raw);
      if (r.op === 'gt' || r.op === 'gte') {
        const inc = r.op === 'gte';
        if (!lower || dec.gt(lower.val) || (dec.eq(lower.val) && !inc)) {
          lower = { val: dec, inclusive: inc };
        }
      } else if (r.op === 'lt' || r.op === 'lte') {
        const inc = r.op === 'lte';
        if (!upper || dec.lt(upper.val) || (dec.eq(upper.val) && !inc)) {
          upper = { val: dec, inclusive: inc };
        }
      }
    }
    if (lower && upper) {
      const cmp = lower.val.cmp(upper.val);
      if (cmp > 0) return true;
      if (cmp === 0 && (!lower.inclusive || !upper.inclusive)) return true;
    }
  }
  return false;
}

function isRuleImpossibleAgainstSource(rule: SignFieldConditionRule, sourceField: DryRunFieldInput): boolean {
  if ((rule.op === 'is_checked' || rule.op === 'is_unchecked') && sourceField.fieldType !== 'checkbox') {
    return true;
  }
  if (sourceField.fieldType === 'dropdown' || sourceField.fieldType === 'radio') {
    const opts = normalizeChoiceOptions(Array.isArray(sourceField.options) ? sourceField.options : null);
    if (opts.length > 0) {
      if (rule.op === 'equals') {
        const expected = (rule.value ?? '').trim();
        if (expected.length > 0 && !opts.includes(expected)) return true;
      }
      if (rule.op === 'gt' || rule.op === 'gte' || rule.op === 'lt' || rule.op === 'lte') {
        const hasNumericOption = opts.some((opt) => SIGN_NUMERIC_VALUE_PATTERN.test(opt.trim()));
        if (!hasNumericOption) return true;
      }
    }
  }
  return false;
}

function canFieldDependOnSource(
  fieldOwner: DryRunRoleInput | undefined,
  sourceOwner: DryRunRoleInput | undefined,
  fieldOwnerId: string,
  sourceOwnerId: string,
  routingMode: SignRoutingMode,
): boolean {
  if (fieldOwnerId === sourceOwnerId) return true;
  if (routingMode === 'parallel') return false;
  const fieldOrder = fieldOwner?.routingOrder ?? 1;
  const sourceOrder = sourceOwner?.routingOrder ?? 1;
  return sourceOrder < fieldOrder;
}

export function runDryRunDeterministicFlowCheck(input: {
  readonly roles: readonly DryRunRoleInput[];
  readonly fields: readonly DryRunFieldInput[];
  readonly routingMode: SignRoutingMode;
  readonly deposit?: DryRunDepositInput | null | undefined;
  readonly sourceKind?: string | null | undefined;
  readonly samples?: Readonly<Record<string, DryRunSampleValue>> | undefined;
}): DryRunFlowCheckReport {
  const findings: DryRunFlowFinding[] = [];
  const roleById = new Map<string, DryRunRoleInput>();
  for (const r of input.roles) roleById.set(r.id, r);

  const fieldByKey = new Map<string, DryRunFieldInput>();
  const duplicateKeys = new Set<string>();
  for (const f of input.fields) {
    const key = (f.fieldKey ?? '').trim();
    if (!key) continue;
    if (fieldByKey.has(key)) duplicateKeys.add(key);
    else fieldByKey.set(key, f);
  }

  // 1. Role-level checks: signer with zero fields or signer with no signature/stamp field.
  for (const role of input.roles) {
    if (role.signerRole !== 'signer') continue;
    const assigned = input.fields.filter((f) => f.signerId === role.id);
    const rName = roleDisplayName(role);
    if (assigned.length === 0) {
      findings.push({
        id: `role-zero-${role.id}`,
        code: 'SIGNER_ZERO_FIELDS',
        severity: 'critical',
        roleId: role.id,
        roleName: rName,
        fieldId: null,
        fieldLabel: null,
        referencedKey: null,
      });
    } else if (!assigned.some((f) => f.fieldType === 'signature' || f.fieldType === 'stamp')) {
      findings.push({
        id: `role-no-sig-${role.id}`,
        code: 'SIGNER_MISSING_SIGNATURE',
        severity: 'critical',
        roleId: role.id,
        roleName: rName,
        fieldId: null,
        fieldLabel: null,
        referencedKey: null,
      });
    }
  }

  // Evaluate current visibility across all fields so formulas referencing hidden fields are caught.
  const samples = input.samples ?? buildInitialDryRunSamples(input.fields);
  const allAnswers: Record<string, SignFieldAnswerInput> = {};
  for (const f of input.fields) {
    allAnswers[f.id] = toAnswerInput(f, samples[f.id]);
  }
  const packetEval = evaluateSignFieldLogic({
    fields: input.fields.map((f) => ({
      id: f.id,
      fieldKey: f.fieldKey ?? null,
      fieldType: f.fieldType,
      required: f.required,
      valueText: f.valueText ?? null,
      options: f.options,
      condition: f.condition ?? null,
      formula: f.formula ?? null,
    })),
    answers: allAnswers,
    Decimal,
  });

  const graphResult = validateSignFieldLogicGraph(
    input.fields.map((f) => ({
      id: f.id,
      fieldKey: f.fieldKey ?? null,
      fieldType: f.fieldType,
      ownerId: f.signerId,
      routingOrder: roleById.get(f.signerId)?.routingOrder ?? 1,
      condition: f.condition ?? null,
      formula: f.formula ?? null,
    })),
    { routingMode: input.routingMode },
  );
  // topologicalOrder holds 0-based indices into `input.fields` (SignLogicGraphValidationResult.topologicalOrder: number[]).
  const inOrderIdxSet: ReadonlySet<number> = new Set(graphResult.topologicalOrder);
  const unreachableFieldKeys = new Set<string>();

  // 2. Per-field checks: unreachable conditions, missing labels, choice options.
  for (let i = 0; i < input.fields.length; i += 1) {
    const field = input.fields[i]!;
    const owner = roleById.get(field.signerId);
    const ownerName = owner ? roleDisplayName(owner) : null;
    const fLabel = field.label?.trim() || field.fieldKey?.trim() || field.fieldType;
    const inCycle = !inOrderIdxSet.has(i);

    if (field.required && INPUT_TYPES_REQUIRING_EXPLICIT_LABEL.has(field.fieldType) && !field.label?.trim()) {
      findings.push({
        id: `missing-label-${field.id}`,
        code: 'MISSING_REQUIRED_LABEL',
        severity: 'warn',
        roleId: owner?.id ?? null,
        roleName: ownerName,
        fieldId: field.id,
        fieldLabel: field.fieldKey?.trim() || field.fieldType,
        referencedKey: null,
      });
    }

    if (
      (field.fieldType === 'dropdown' || field.fieldType === 'radio') &&
      normalizeChoiceOptions(Array.isArray(field.options) ? field.options : null).length === 0
    ) {
      findings.push({
        id: `missing-opts-${field.id}`,
        code: 'MISSING_CHOICE_OPTIONS',
        severity: 'critical',
        roleId: owner?.id ?? null,
        roleName: ownerName,
        fieldId: field.id,
        fieldLabel: fLabel,
        referencedKey: null,
      });
    }

    if (field.condition !== null && field.condition !== undefined) {
      let unreachableRef: string | null = null;
      let isUnreachable = false;

      if (SIGN_UNCONDITIONAL_FIELD_TYPES.has(field.fieldType)) {
        isUnreachable = true;
      } else {
        const parsedCond = zSignFieldCondition.safeParse(field.condition);
        if (!parsedCond.success) {
          isUnreachable = true;
        } else {
          const cond = parsedCond.data;
          if (cond.mode === 'all' && areConditionRulesContradictory(cond.rules)) {
            isUnreachable = true;
            unreachableRef = cond.rules[0]?.fieldKey ?? null;
          }
          if (!isUnreachable) {
            let impossibleRuleCount = 0;
            for (const rule of cond.rules) {
              const target = fieldByKey.get(rule.fieldKey);
              if (!target || target.id === field.id || duplicateKeys.has(rule.fieldKey)) {
                if (cond.mode === 'all') {
                  isUnreachable = true;
                  unreachableRef = rule.fieldKey;
                  break;
                }
                impossibleRuleCount += 1;
                unreachableRef = unreachableRef ?? rule.fieldKey;
                continue;
              }
              const targetOwner = roleById.get(target.signerId);
              if (!canFieldDependOnSource(owner, targetOwner, field.signerId, target.signerId, input.routingMode)) {
                isUnreachable = true;
                unreachableRef = rule.fieldKey;
                break;
              }
              if (isRuleImpossibleAgainstSource(rule, target)) {
                if (cond.mode === 'all') {
                  isUnreachable = true;
                  unreachableRef = rule.fieldKey;
                  break;
                }
                impossibleRuleCount += 1;
                unreachableRef = unreachableRef ?? rule.fieldKey;
              }
            }
            if (!isUnreachable && cond.mode === 'any' && impossibleRuleCount === cond.rules.length) {
              isUnreachable = true;
            }
          }
        }
      }

      if (inCycle && extractSignConditionReferences(field.condition).length > 0) {
        isUnreachable = true;
      }

      if (isUnreachable) {
        if (field.fieldKey?.trim()) unreachableFieldKeys.add(field.fieldKey.trim());
        findings.push({
          id: `unreachable-cond-${field.id}`,
          code: 'UNREACHABLE_CONDITION',
          severity: 'critical',
          roleId: owner?.id ?? null,
          roleName: ownerName,
          fieldId: field.id,
          fieldLabel: fLabel,
          referencedKey: unreachableRef,
        });
      }
    }
  }

  // 3. Formula checks: syntax/cycle/missing/non-numeric ref + conditional/hidden dependency ref.
  for (let i = 0; i < input.fields.length; i += 1) {
    const field = input.fields[i]!;
    if (field.fieldType !== 'formula') continue;
    const owner = roleById.get(field.signerId);
    const ownerName = owner ? roleDisplayName(owner) : null;
    const fLabel = field.label?.trim() || field.fieldKey?.trim() || field.fieldType;
    const inCycle = !inOrderIdxSet.has(i);

    if (!field.formula || !field.formula.expression.trim()) {
      findings.push({
        id: `formula-empty-${field.id}`,
        code: 'FORMULA_MISSING_OR_INVALID_REF',
        severity: 'critical',
        roleId: owner?.id ?? null,
        roleName: ownerName,
        fieldId: field.id,
        fieldLabel: fLabel,
        referencedKey: null,
      });
      continue;
    }

    const parsedAst = parseSignFormulaAst(field.formula.expression);
    if (!parsedAst.ok || inCycle) {
      findings.push({
        id: `formula-syntax-${field.id}`,
        code: 'FORMULA_MISSING_OR_INVALID_REF',
        severity: 'critical',
        roleId: owner?.id ?? null,
        roleName: ownerName,
        fieldId: field.id,
        fieldLabel: fLabel,
        referencedKey: null,
      });
      continue;
    }

    const refs = extractSignFormulaReferences(field.formula.expression);
    let reportedBrokenRef = false;
    for (const refKey of refs) {
      const depField = fieldByKey.get(refKey);
      const depOwner = depField ? roleById.get(depField.signerId) : undefined;
      if (
        !depField ||
        depField.id === field.id ||
        duplicateKeys.has(refKey) ||
        !NUMERIC_FORMULA_SOURCE_TYPES.has(depField.fieldType) ||
        !canFieldDependOnSource(owner, depOwner, field.signerId, depField.signerId, input.routingMode)
      ) {
        findings.push({
          id: `formula-bad-ref-${field.id}-${refKey}`,
          code: 'FORMULA_MISSING_OR_INVALID_REF',
          severity: 'critical',
          roleId: owner?.id ?? null,
          roleName: ownerName,
          fieldId: field.id,
          fieldLabel: fLabel,
          referencedKey: refKey,
        });
        reportedBrokenRef = true;
        continue;
      }

      const depHiddenNow = packetEval.visibleByFieldId[depField.id] === false;
      const depUnreachable = unreachableFieldKeys.has(refKey);
      if (depUnreachable || depHiddenNow || depField.condition != null) {
        findings.push({
          id: `formula-hidden-ref-${field.id}-${refKey}`,
          code: 'FORMULA_HIDDEN_FIELD',
          severity: depUnreachable ? 'critical' : 'warn',
          roleId: owner?.id ?? null,
          roleName: ownerName,
          fieldId: field.id,
          fieldLabel: fLabel,
          referencedKey: refKey,
        });
      }
    }

    if (!reportedBrokenRef && packetEval.formulaErrors[field.id] === 'DIVISION_BY_ZERO') {
      findings.push({
        id: `formula-div-zero-${field.id}`,
        code: 'FORMULA_MISSING_OR_INVALID_REF',
        severity: 'warn',
        roleId: owner?.id ?? null,
        roleName: ownerName,
        fieldId: field.id,
        fieldLabel: fLabel,
        referencedKey: null,
      });
    }
  }

  // 4. VietQR formula deposit reference check (non-confidential only).
  if (
    input.deposit &&
    input.deposit.amountMode === 'formula' &&
    !isDryRunConfidentialSource(input.sourceKind)
  ) {
    const depKey = input.deposit.formulaFieldKey?.trim() || null;
    const isDuplicateDepKey = depKey !== null && duplicateKeys.has(depKey);
    const depField = depKey && !isDuplicateDepKey ? fieldByKey.get(depKey) : undefined;
    if (
      !depKey ||
      isDuplicateDepKey ||
      !depField ||
      (depField.fieldType !== 'number' && depField.fieldType !== 'formula' && depField.fieldType !== 'pricing_table') ||
      unreachableFieldKeys.has(depKey)
    ) {
      findings.push({
        id: 'deposit-formula-missing-ref',
        code: 'DEPOSIT_FORMULA_MISSING_REF',
        severity: 'critical',
        roleId: null,
        roleName: null,
        fieldId: depField?.id ?? null,
        fieldLabel: depField?.label?.trim() || null,
        referencedKey: depKey,
      });
    } else if (
      depField.fieldType === 'formula' &&
      isUnsupportedDepositFormulaCurrency(depField.formula)
    ) {
      const depOwner = roleById.get(depField.signerId);
      findings.push({
        id: 'deposit-currency-mismatch',
        code: 'SIGN_DEPOSIT_CURRENCY_MISMATCH',
        severity: 'critical',
        roleId: depOwner?.id ?? null,
        roleName: depOwner ? roleDisplayName(depOwner) : null,
        fieldId: depField.id,
        fieldLabel: depField.label?.trim() || depKey,
        referencedKey: depKey,
      });
    }
  }

  let criticalCount = 0;
  let warnCount = 0;
  for (const f of findings) {
    if (f.severity === 'critical') criticalCount += 1;
    else warnCount += 1;
  }

  return {
    ok: criticalCount === 0 && warnCount === 0,
    criticalCount,
    warnCount,
    findings,
  };
}
