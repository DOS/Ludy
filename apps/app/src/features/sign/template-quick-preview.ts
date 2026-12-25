// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic template quick-preview analyzer for /sign/templates (Wave 48C, Slice 161, #12781).
// Summarizes signer roles, sequential vs parallel signing order, field counts by type, and Vietnam SME
// variable/field checklist (MST, CCCD, address, contract value, etc.) with zero AI calls and zero network I/O.
import type {
  SignDeliveryMode,
  SignFieldType,
  SignInspectStatus,
  SignRoutingMode,
  SignSignerRole,
} from '../../lib/sign-fields.ts';
import type {
  SignTemplateDetail,
  SignTemplateFieldRecord,
  SignTemplateRoleRecord,
  SignTemplateStatus,
  SignTemplateSummary,
} from '../../lib/sign-api.ts';
import {
  extractTemplateVariables,
  type TemplateVariableFormatKind,
} from './template-variable-preview.ts';

export const QUICK_PREVIEW_FIELD_CATEGORIES = [
  'signature',
  'initials',
  'stamp',
  'date',
  'text',
  'other',
] as const;

export type QuickPreviewFieldCategory = (typeof QUICK_PREVIEW_FIELD_CATEGORIES)[number];

export const VN_SME_CHECKLIST_CATEGORIES = [
  'vn_mst',
  'vn_cccd',
  'vn_address',
  'contract_value',
  'vn_phone',
  'email',
  'date',
  'party_info',
  'custom',
] as const;

export type VnSmeChecklistCategory = (typeof VN_SME_CHECKLIST_CATEGORIES)[number];

export const CORE_VN_SME_CATEGORIES: readonly VnSmeChecklistCategory[] = [
  'vn_mst',
  'vn_cccd',
  'vn_address',
  'contract_value',
] as const;

export interface QuickPreviewRoleItem {
  readonly id: string;
  readonly roleKey: string;
  readonly roleLabel: string;
  readonly signerRole: SignSignerRole;
  readonly routingOrder: number;
  /** 1-based step number for non-CC roles (always 1 in parallel mode); null for CC recipients. */
  readonly stepNumber: number | null;
  readonly deliveryMode: SignDeliveryMode;
  readonly requireEmailOtp: boolean;
  readonly isInternalFixed: boolean;
  readonly fieldCount: number;
  readonly requiredFieldCount: number;
  readonly hasSignatureOrStamp: boolean;
}

export interface QuickPreviewFieldTypeCount {
  readonly category: QuickPreviewFieldCategory;
  readonly count: number;
  readonly requiredCount: number;
}

export interface QuickPreviewFieldSummary {
  readonly totalFields: number;
  readonly requiredFields: number;
  readonly optionalFields: number;
  readonly byCategory: Readonly<Record<QuickPreviewFieldCategory, number>>;
  readonly breakdown: readonly QuickPreviewFieldTypeCount[];
}

export type QuickPreviewChecklistSource = 'merge_variable' | 'text_placeholder' | 'template_field';

export interface QuickPreviewChecklistItem {
  readonly key: string;
  readonly rawKey: string;
  readonly category: VnSmeChecklistCategory;
  readonly source: QuickPreviewChecklistSource;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly hintVi: string;
  readonly hintEn: string;
  readonly required: boolean;
  readonly isCoreVnSme: boolean;
}

export interface TemplateQuickPreviewInput {
  readonly summary: SignTemplateSummary;
  readonly detail?: SignTemplateDetail | null | undefined;
}

export interface TemplateQuickPreviewModel {
  readonly templateId: string;
  readonly title: string;
  readonly description: string | null;
  readonly status: SignTemplateStatus;
  readonly inspectStatus: SignInspectStatus;
  readonly routingMode: SignRoutingMode;
  readonly pageCount: number | null;
  readonly documentCount: number;
  readonly approverCount: number;
  readonly directLinkEnabled: boolean;
  readonly hasDetail: boolean;
  readonly canUseTemplate: boolean;
  readonly totalRoleCount: number;
  readonly nonCcRoleCount: number;
  readonly ccRoleCount: number;
  readonly sequentialStepCount: number;
  readonly roles: readonly QuickPreviewRoleItem[];
  readonly fieldSummary: QuickPreviewFieldSummary;
  readonly variableChecklist: readonly QuickPreviewChecklistItem[];
  readonly coreVnSmeDetectedCount: number;
}

function normalizeAsciiText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .trim();
}

function tokenizeNormalized(normalized: string): string[] {
  return normalized
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length > 0);
}

function hasAnyToken(tokens: readonly string[], candidates: readonly string[]): boolean {
  return candidates.some((c) => tokens.includes(c));
}

export function mapFieldTypeToPreviewCategory(fieldType: SignFieldType): QuickPreviewFieldCategory {
  if (fieldType === 'signature') return 'signature';
  if (fieldType === 'initials') return 'initials';
  if (fieldType === 'stamp') return 'stamp';
  if (fieldType === 'date') return 'date';
  if (fieldType === 'text') return 'text';
  return 'other';
}

interface VnSmeCategoryPreset {
  readonly category: VnSmeChecklistCategory;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly hintVi: string;
  readonly hintEn: string;
}

const VN_SME_CATEGORY_PRESETS: Readonly<Record<VnSmeChecklistCategory, VnSmeCategoryPreset>> = {
  vn_mst: {
    category: 'vn_mst',
    labelVi: 'Mã số thuế (MST)',
    labelEn: 'Vietnam Tax ID (MST)',
    hintVi: '10 chữ số hoặc 13 chữ số có dấu gạch (VD: 0101234567)',
    hintEn: '10 digits or 13 digits with hyphen (e.g. 0101234567)',
  },
  vn_cccd: {
    category: 'vn_cccd',
    labelVi: 'Số CCCD / CMND',
    labelEn: 'Citizen ID (CCCD)',
    hintVi: 'Đúng 12 chữ số căn cước công dân',
    hintEn: 'Exactly 12 digits for Vietnam Citizen ID',
  },
  vn_address: {
    category: 'vn_address',
    labelVi: 'Địa chỉ',
    labelEn: 'Address',
    hintVi: 'Địa chỉ trụ sở hoặc địa chỉ liên hệ của bên ký',
    hintEn: 'Registered business or contact address',
  },
  contract_value: {
    category: 'contract_value',
    labelVi: 'Giá trị hợp đồng',
    labelEn: 'Contract value',
    hintVi: 'Số tiền giao dịch (VD: 50.000.000 VND)',
    hintEn: 'Transaction amount (e.g. 50,000,000 VND)',
  },
  vn_phone: {
    category: 'vn_phone',
    labelVi: 'Số điện thoại',
    labelEn: 'Phone number',
    hintVi: 'Số điện thoại VN 10 số bắt đầu bằng 0 hoặc +84',
    hintEn: 'Vietnam phone starting with 0 or +84',
  },
  email: {
    category: 'email',
    labelVi: 'Email',
    labelEn: 'Email address',
    hintVi: 'Địa chỉ email nhận bản sao và thông báo ký',
    hintEn: 'Email address for signing notices and copies',
  },
  date: {
    category: 'date',
    labelVi: 'Ngày hiệu lực / Ngày ký',
    labelEn: 'Effective / Signing date',
    hintVi: 'Định dạng DD/MM/YYYY hoặc YYYY-MM-DD',
    hintEn: 'DD/MM/YYYY or YYYY-MM-DD format',
  },
  party_info: {
    category: 'party_info',
    labelVi: 'Thông tin doanh nghiệp / Đại diện',
    labelEn: 'Company / Representative',
    hintVi: 'Tên công ty, người đại diện hoặc chức vụ',
    hintEn: 'Company name, legal representative, or title',
  },
  custom: {
    category: 'custom',
    labelVi: 'Thông tin bổ sung',
    labelEn: 'Additional field',
    hintVi: 'Điền giá trị tương ứng trước khi gửi ký',
    hintEn: 'Fill in the matching value before sending',
  },
};

export function classifyVnSmeChecklistCategory(
  rawIdentifier: string,
  hintedFormat?: TemplateVariableFormatKind,
): VnSmeChecklistCategory {
  const normalized = normalizeAsciiText(rawIdentifier);
  const tokens = tokenizeNormalized(normalized);

  if (
    hintedFormat === 'vn_mst' ||
    hasAnyToken(tokens, ['mst', 'taxcode', 'taxid']) ||
    normalized.includes('ma so thue') ||
    normalized.includes('ma_so_thue') ||
    normalized.includes('tax code') ||
    normalized.includes('tax_code') ||
    normalized.includes('tax_id')
  ) {
    return 'vn_mst';
  }

  if (
    hintedFormat === 'vn_cccd' ||
    hasAnyToken(tokens, ['cccd', 'cmnd']) ||
    normalized.includes('can cuoc') ||
    normalized.includes('can_cuoc') ||
    normalized.includes('citizen id') ||
    normalized.includes('citizen_id') ||
    normalized.includes('national id') ||
    normalized.includes('so cccd')
  ) {
    return 'vn_cccd';
  }

  if (
    hasAnyToken(tokens, ['address', 'addr', 'diachi']) ||
    normalized.includes('dia chi') ||
    normalized.includes('dia_chi') ||
    normalized.includes('tru so') ||
    normalized.includes('tru_so') ||
    normalized.includes('noi o')
  ) {
    return 'vn_address';
  }

  if (
    hintedFormat === 'amount' ||
    hasAnyToken(tokens, ['value', 'amount', 'price', 'total', 'fee', 'deposit', 'salary', 'budget']) ||
    normalized.includes('gia tri') ||
    normalized.includes('gia_tri') ||
    normalized.includes('so tien') ||
    normalized.includes('so_tien') ||
    normalized.includes('tong tien') ||
    normalized.includes('tong_tien') ||
    normalized.includes('thanh tien') ||
    normalized.includes('contract value') ||
    normalized.includes('contract_value')
  ) {
    if (
      normalized.includes('bang chu') ||
      normalized.includes('bang_chu') ||
      normalized.includes('in words') ||
      normalized.includes('in_words')
    ) {
      return 'custom';
    }
    return 'contract_value';
  }

  if (
    hintedFormat === 'vn_phone' ||
    hasAnyToken(tokens, ['phone', 'sdt', 'mobile', 'tel', 'hotline', 'zalo']) ||
    normalized.includes('dien thoai') ||
    normalized.includes('dien_thoai')
  ) {
    return 'vn_phone';
  }

  if (hintedFormat === 'email' || hasAnyToken(tokens, ['email', 'mail'])) {
    return 'email';
  }

  if (
    hintedFormat === 'date' ||
    hasAnyToken(tokens, ['date', 'ngay', 'dob', 'birthday', 'deadline']) ||
    normalized.includes('hieu luc') ||
    normalized.includes('hieu_luc')
  ) {
    if (normalized.includes('so ngay') || normalized.includes('so_ngay') || normalized.includes('duration')) {
      return 'custom';
    }
    return 'date';
  }

  if (
    hasAnyToken(tokens, ['company', 'congty', 'representative', 'daidien', 'customer', 'khachhang', 'party', 'ben']) ||
    normalized.includes('cong ty') ||
    normalized.includes('cong_ty') ||
    normalized.includes('dai dien') ||
    normalized.includes('dai_dien') ||
    normalized.includes('khach hang') ||
    normalized.includes('khach_hang') ||
    normalized.includes('ho ten') ||
    normalized.includes('ho_ten') ||
    normalized.includes('full name') ||
    normalized.includes('full_name')
  ) {
    return 'party_info';
  }

  return 'custom';
}

function isCoreVnSmeCategory(category: VnSmeChecklistCategory): boolean {
  return CORE_VN_SME_CATEGORIES.includes(category);
}

function buildRoleItems(
  roles: readonly SignTemplateRoleRecord[],
  fields: readonly SignTemplateFieldRecord[],
  routingMode: SignRoutingMode,
): { readonly items: readonly QuickPreviewRoleItem[]; readonly sequentialStepCount: number } {
  const fieldStatsByRoleId = new Map<
    string,
    { total: number; required: number; hasSigOrStamp: boolean }
  >();
  for (const field of fields) {
    const existing = fieldStatsByRoleId.get(field.templateRoleId) ?? {
      total: 0,
      required: 0,
      hasSigOrStamp: false,
    };
    existing.total += 1;
    if (field.required) existing.required += 1;
    if (field.fieldType === 'signature' || field.fieldType === 'stamp') {
      existing.hasSigOrStamp = true;
    }
    fieldStatsByRoleId.set(field.templateRoleId, existing);
  }

  const indexed = roles.map((role, index) => ({ role, index }));
  const nonCc = indexed
    .filter((entry) => entry.role.signerRole !== 'cc')
    .sort((a, b) => a.role.routingOrder - b.role.routingOrder || a.index - b.index);
  const cc = indexed
    .filter((entry) => entry.role.signerRole === 'cc')
    .sort((a, b) => a.role.routingOrder - b.role.routingOrder || a.index - b.index);

  const stepNumberByOrder = new Map<number, number>();
  let nextStep = 1;
  for (const { role } of nonCc) {
    if (!stepNumberByOrder.has(role.routingOrder)) {
      stepNumberByOrder.set(role.routingOrder, nextStep);
      nextStep += 1;
    }
  }

  const items: QuickPreviewRoleItem[] = [];
  for (const { role } of nonCc) {
    const stats = fieldStatsByRoleId.get(role.id) ?? {
      total: 0,
      required: 0,
      hasSigOrStamp: false,
    };
    items.push({
      id: role.id,
      roleKey: role.roleKey,
      roleLabel: role.roleLabel,
      signerRole: role.signerRole,
      routingOrder: role.routingOrder,
      stepNumber: routingMode === 'parallel' ? 1 : (stepNumberByOrder.get(role.routingOrder) ?? 1),
      deliveryMode: role.deliveryMode,
      requireEmailOtp: role.requireEmailOtp,
      isInternalFixed: Boolean(role.fixedUserId),
      fieldCount: stats.total,
      requiredFieldCount: stats.required,
      hasSignatureOrStamp: stats.hasSigOrStamp,
    });
  }

  for (const { role } of cc) {
    const stats = fieldStatsByRoleId.get(role.id) ?? {
      total: 0,
      required: 0,
      hasSigOrStamp: false,
    };
    items.push({
      id: role.id,
      roleKey: role.roleKey,
      roleLabel: role.roleLabel,
      signerRole: role.signerRole,
      routingOrder: role.routingOrder,
      stepNumber: null,
      deliveryMode: role.deliveryMode,
      requireEmailOtp: false,
      isInternalFixed: false,
      fieldCount: stats.total,
      requiredFieldCount: stats.required,
      hasSignatureOrStamp: stats.hasSigOrStamp,
    });
  }

  const sequentialStepCount =
    nonCc.length === 0 ? 0 : routingMode === 'parallel' ? 1 : stepNumberByOrder.size;

  return { items, sequentialStepCount };
}

function buildFieldSummary(
  summary: SignTemplateSummary,
  detail: SignTemplateDetail | null | undefined,
): QuickPreviewFieldSummary {
  const counts: Record<QuickPreviewFieldCategory, number> = {
    signature: 0,
    initials: 0,
    stamp: 0,
    date: 0,
    text: 0,
    other: 0,
  };
  const requiredCounts: Record<QuickPreviewFieldCategory, number> = {
    signature: 0,
    initials: 0,
    stamp: 0,
    date: 0,
    text: 0,
    other: 0,
  };

  if (!detail) {
    return {
      totalFields: summary.fieldCount,
      requiredFields: 0,
      optionalFields: 0,
      byCategory: counts,
      breakdown: QUICK_PREVIEW_FIELD_CATEGORIES.filter((cat) => cat !== 'other').map((category) => ({
        category,
        count: 0,
        requiredCount: 0,
      })),
    };
  }

  let requiredFields = 0;
  for (const field of detail.fields) {
    const category = mapFieldTypeToPreviewCategory(field.fieldType);
    counts[category] += 1;
    if (field.required) {
      requiredFields += 1;
      requiredCounts[category] += 1;
    }
  }

  const categoriesToShow: QuickPreviewFieldCategory[] =
    counts.other > 0
      ? [...QUICK_PREVIEW_FIELD_CATEGORIES]
      : QUICK_PREVIEW_FIELD_CATEGORIES.filter((cat) => cat !== 'other');

  return {
    totalFields: detail.fields.length,
    requiredFields,
    optionalFields: Math.max(0, detail.fields.length - requiredFields),
    byCategory: counts,
    breakdown: categoriesToShow.map((category) => ({
      category,
      count: counts[category],
      requiredCount: requiredCounts[category],
    })),
  };
}

function buildVariableChecklist(
  summary: SignTemplateSummary,
  detail: SignTemplateDetail | null | undefined,
): readonly QuickPreviewChecklistItem[] {
  const items: QuickPreviewChecklistItem[] = [];
  const seenKeys = new Set<string>();

  const textSources = [
    detail?.template.title ?? summary.title,
    detail?.template.description ?? summary.description ?? '',
    detail?.template.subject ?? summary.subject ?? '',
    detail?.template.message ?? summary.message ?? '',
  ];

  const declaredMergeVars: string[] = [];
  for (const v of summary.mergeVariables ?? []) {
    declaredMergeVars.push(v);
  }
  for (const v of detail?.template.mergeVariables ?? []) {
    declaredMergeVars.push(v);
  }
  for (const doc of detail?.documents ?? []) {
    for (const v of doc.mergeVariables ?? []) {
      declaredMergeVars.push(v);
    }
  }

  const extractedVars = extractTemplateVariables(textSources, declaredMergeVars);
  for (const descriptor of extractedVars) {
    const canonicalKey = `var:${descriptor.name.toLowerCase()}`;
    if (seenKeys.has(canonicalKey)) continue;
    seenKeys.add(canonicalKey);

    const category = classifyVnSmeChecklistCategory(descriptor.name, descriptor.format);
    const preset = VN_SME_CATEGORY_PRESETS[category];
    const source: QuickPreviewChecklistSource =
      descriptor.source === 'merge_list' ? 'merge_variable' : 'text_placeholder';

    items.push({
      key: canonicalKey,
      rawKey: `{{${descriptor.name}}}`,
      category,
      source,
      labelVi: category === 'vn_address' ? preset.labelVi : descriptor.labelVi,
      labelEn: category === 'vn_address' ? preset.labelEn : descriptor.labelEn,
      hintVi: category === 'vn_address' ? preset.hintVi : descriptor.hintVi,
      hintEn: category === 'vn_address' ? preset.hintEn : descriptor.hintEn,
      required: descriptor.required,
      isCoreVnSme: isCoreVnSmeCategory(category),
    });
  }

  if (detail) {
    for (const field of detail.fields) {
      if (field.fieldType === 'signature' || field.fieldType === 'initials' || field.fieldType === 'stamp') {
        continue;
      }
      const probeText = `${field.fieldKey ?? ''} ${field.label ?? ''}`.trim();
      if (!probeText) continue;

      const category = classifyVnSmeChecklistCategory(probeText);
      if (category === 'custom') continue;

      const rawId = field.fieldKey?.trim() || field.label?.trim() || field.id;
      const normalizedId = normalizeAsciiText(rawId).replace(/[^a-z0-9]+/g, '_');
      const canonicalKey =
        seenKeys.has(`var:${normalizedId}`)
          ? `var:${normalizedId}`
          : `field:${category}:${normalizedId || field.id}`;

      if (seenKeys.has(canonicalKey)) continue;
      // Avoid duplicating a core category already represented by a merge variable with the same key.
      if (
        isCoreVnSmeCategory(category) &&
        items.some((existing) => existing.category === category && existing.source !== 'template_field')
      ) {
        continue;
      }
      seenKeys.add(canonicalKey);

      const preset = VN_SME_CATEGORY_PRESETS[category];
      items.push({
        key: canonicalKey,
        rawKey: field.fieldKey?.trim() || field.label?.trim() || category,
        category,
        source: 'template_field',
        labelVi: field.label?.trim() || preset.labelVi,
        labelEn: field.label?.trim() || preset.labelEn,
        hintVi: preset.hintVi,
        hintEn: preset.hintEn,
        required: field.required,
        isCoreVnSme: isCoreVnSmeCategory(category),
      });
    }
  }

  // Sort core Vietnam SME checklist items first while preserving first-seen order within each group.
  const coreItems = items.filter((item) => item.isCoreVnSme);
  const otherItems = items.filter((item) => !item.isCoreVnSme);
  return [...coreItems, ...otherItems];
}

/**
 * Builds a deterministic quick-preview model for a template card before instantiation.
 * Works immediately from `SignTemplateSummary` and enriches seamlessly once `SignTemplateDetail` loads.
 */
export function buildTemplateQuickPreview(input: TemplateQuickPreviewInput): TemplateQuickPreviewModel {
  const { summary, detail } = input;
  const matchedDetail = detail && detail.template.id === summary.id ? detail : null;
  const routingMode = matchedDetail?.template.routingMode ?? summary.routingMode;
  const status = matchedDetail?.template.status ?? summary.status;
  const inspectStatus = matchedDetail?.template.inspectStatus ?? summary.inspectStatus;

  const { items: roles, sequentialStepCount } = matchedDetail
    ? buildRoleItems(matchedDetail.roles, matchedDetail.fields, routingMode)
    : { items: [], sequentialStepCount: 0 };

  const totalRoleCount = matchedDetail ? matchedDetail.roles.length : summary.roleCount;
  const nonCcRoleCount = matchedDetail
    ? matchedDetail.roles.filter((r) => r.signerRole !== 'cc').length
    : summary.nonCcRoleCount;
  const ccRoleCount = Math.max(0, totalRoleCount - nonCcRoleCount);

  const fieldSummary = buildFieldSummary(summary, matchedDetail);
  const variableChecklist = buildVariableChecklist(summary, matchedDetail);
  const coreCategorySet = new Set(
    variableChecklist.filter((item) => item.isCoreVnSme).map((item) => item.category),
  );

  return {
    templateId: summary.id,
    title: matchedDetail?.template.title ?? summary.title,
    description: matchedDetail?.template.description ?? summary.description,
    status,
    inspectStatus,
    routingMode,
    pageCount: matchedDetail?.template.pageCount ?? summary.pageCount,
    documentCount: matchedDetail?.documents?.length ?? summary.documentCount ?? 1,
    approverCount: matchedDetail?.approvers?.length ?? summary.approverCount ?? 0,
    directLinkEnabled: Boolean(matchedDetail?.directLink?.enabled ?? summary.directLink?.enabled),
    hasDetail: Boolean(matchedDetail),
    canUseTemplate: status !== 'archived',
    totalRoleCount,
    nonCcRoleCount,
    ccRoleCount,
    sequentialStepCount,
    roles,
    fieldSummary,
    variableChecklist,
    coreVnSmeDetectedCount: coreCategorySet.size,
  };
}
