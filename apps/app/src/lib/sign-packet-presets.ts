// SPDX-License-Identifier: AGPL-3.0-only
// Vietnam SME vertical service packet presets, custom 2-5 doc bundle composer helpers,
// deterministic completeness recommendations, and SSR-safe org-scoped local preset store (Slice 70).
import type {
  SignContractCurrency,
  SignContractDraftVariables,
  SignStarterTemplateKind,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  SIGN_BUNDLE_MAX_BYTES,
  buildBundleDocDraftVariables,
  buildBundleDraftEnvelopeFields,
  buildBundleTemplateFields,
  validateBundleTotalBytes,
  type BundleEnvelopeFieldInput,
  type BundleTemplateFieldInput,
  type BundleTemplateRoleInput,
  type BundleTotalBytesCheck,
  type SignStarterBundleDocDef,
} from './sign-starter-bundles.ts';
import {
  base64ToPdfBytes,
  buildOfflineStarterContractPdfBytes,
  neutralizeClientContractText,
} from './sign-starter-pdf.ts';

export { SIGN_BUNDLE_MAX_BYTES };

export const SIGN_PACKET_MIN_DOCS = 2;
export const SIGN_PACKET_MAX_DOCS = 5;
export const SIGN_CUSTOM_PRESETS_MAX = 10;
export const SIGN_CUSTOM_PRESET_NAME_MAX = 80;
export const SIGN_CUSTOM_PRESET_SCHEMA_VERSION = 1;
export const SIGN_CUSTOM_PRESET_STORAGE_PREFIX = 'ludy.sign.packetPresets.v1:';

const DECIMAL_VALUE_PATTERN = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const SIGN_VERTICAL_PACKET_PRESET_IDS = [
  'agency_retainer',
  'it_web_delivery',
  'accounting_tax_retainer',
  'clinic_training_service',
  'distribution_logistics',
] as const;

export type SignVerticalPacketPresetId = (typeof SIGN_VERTICAL_PACKET_PRESET_IDS)[number];

export interface SignComposerDocCatalogItem extends SignStarterBundleDocDef {
  readonly category: 'commercial' | 'confidentiality' | 'handover' | 'freelance' | 'lease';
}

export const SIGN_COMPOSER_DOC_CATALOG: readonly SignComposerDocCatalogItem[] = [
  {
    kind: 'service_agreement',
    category: 'commercial',
    labelVi: 'Hợp đồng dịch vụ',
    labelEn: 'Service Agreement',
    scopeVi: 'Cung cấp dịch vụ theo phạm vi, tiến độ nghiệm thu và điều khoản thanh toán đã thống nhất.',
    scopeEn: 'Deliver agreed B2B services with milestone acceptance and payment terms.',
  },
  {
    kind: 'nda_mutual',
    category: 'confidentiality',
    labelVi: 'NDA 2 chiều',
    labelEn: 'Mutual NDA',
    scopeVi: 'Bảo mật thông tin kinh doanh, dữ liệu khách hàng và tài liệu kỹ thuật trao đổi giữa hai bên.',
    scopeEn: 'Protect confidential commercial, customer, and technical information shared by both parties.',
  },
  {
    kind: 'acceptance_minutes',
    category: 'handover',
    labelVi: 'Biên bản nghiệm thu',
    labelEn: 'Acceptance Minutes',
    scopeVi: 'Xác nhận kết quả bàn giao, khối lượng và chất lượng nghiệm thu hạng mục hoàn thành.',
    scopeEn: 'Confirm deliverable handover, volume, and acceptance quality for completed milestones.',
  },
  {
    kind: 'liquidation_minutes',
    category: 'handover',
    labelVi: 'Biên bản thanh lý',
    labelEn: 'Liquidation Minutes',
    scopeVi: 'Chốt hoàn thành nghĩa vụ hợp đồng, đối chiếu công nợ và quyết toán đợt cuối.',
    scopeEn: 'Confirm full performance, final settlement balance, and clean contract closure.',
  },
  {
    kind: 'combined_acceptance_liquidation',
    category: 'handover',
    labelVi: 'Biên bản nghiệm thu và thanh lý gộp',
    labelEn: 'Combined Acceptance & Liquidation Minutes',
    scopeVi: 'Xác nhận bàn giao nghiệm thu đồng thời thanh lý quyết toán và đối chiếu hóa đơn GTGT.',
    scopeEn: 'Confirm deliverable handover together with final settlement closure and VAT invoice.',
  },
  {
    kind: 'freelancer_contract',
    category: 'freelance',
    labelVi: 'Hợp đồng cộng tác viên',
    labelEn: 'Freelancer Contract',
    scopeVi: 'Thực hiện công việc độc lập theo đầu mục bàn giao, quyền sở hữu sản phẩm và thù lao.',
    scopeEn: 'Perform independent specialist deliverables with IP assignment and agreed fee.',
  },
  {
    kind: 'goods_purchase',
    category: 'commercial',
    labelVi: 'Hợp đồng mua bán hàng hóa',
    labelEn: 'Goods Purchase Agreement',
    scopeVi: 'Mua bán hàng hóa theo danh mục, quy cách, tiến độ giao nhận, thuế GTGT và bảo hành.',
    scopeEn: 'Supply and purchase goods with specifications, delivery schedule, VAT invoice, and warranty.',
  },
  {
    kind: 'office_house_lease',
    category: 'lease',
    labelVi: 'Hợp đồng thuê văn phòng / nhà ở',
    labelEn: 'Office & House Lease',
    scopeVi: 'Cho thuê mặt bằng văn phòng hoặc nhà ở theo tiền cọc, giá thuê và kỳ thanh toán.',
    scopeEn: 'Lease office or residential premises with deposit, rent schedule, and usage terms.',
  },
  {
    kind: 'business_cooperation',
    category: 'commercial',
    labelVi: 'Hợp đồng hợp tác kinh doanh / đại lý',
    labelEn: 'Business Cooperation & Agency Agreement',
    scopeVi: 'Hợp tác phân phối hoặc đại lý theo doanh số, chiết khấu, kỳ đối soát và nghĩa vụ hai bên.',
    scopeEn: 'Commercial cooperation or distribution agreement covering quotas, rebates, and settlement.',
  },
] as const;

const DOC_CATALOG_BY_KIND = new Map<SignStarterTemplateKind, SignComposerDocCatalogItem>(
  SIGN_COMPOSER_DOC_CATALOG.map((item) => [item.kind, item]),
);

const VALID_DOC_KINDS = new Set<string>(SIGN_COMPOSER_DOC_CATALOG.map((item) => item.kind));

export function getComposerDocCatalogItem(kind: SignStarterTemplateKind): SignComposerDocCatalogItem {
  return DOC_CATALOG_BY_KIND.get(kind) ?? SIGN_COMPOSER_DOC_CATALOG[0]!;
}

export interface SignVerticalPacketPresetDef {
  readonly id: SignVerticalPacketPresetId;
  readonly verticalVi: string;
  readonly verticalEn: string;
  readonly titleVi: string;
  readonly titleEn: string;
  readonly descriptionVi: string;
  readonly descriptionEn: string;
  readonly partyALabelVi: string;
  readonly partyALabelEn: string;
  readonly partyBLabelVi: string;
  readonly partyBLabelEn: string;
  readonly documents: readonly SignStarterBundleDocDef[];
  readonly defaultRolesCount: 2;
  readonly defaultFieldsCount: number;
}

export const SIGN_VERTICAL_PACKET_PRESETS: readonly SignVerticalPacketPresetDef[] = [
  {
    id: 'agency_retainer',
    verticalVi: 'Agency & Marketing',
    verticalEn: 'Agency & Marketing',
    titleVi: 'Gói Agency / Marketing định kỳ',
    titleEn: 'Agency & Marketing Retainer Pack',
    descriptionVi: 'Ký hợp đồng dịch vụ marketing, cam kết bảo mật dữ liệu khách và biên bản nghiệm thu tháng.',
    descriptionEn: 'Sign monthly marketing retainer terms with a mutual NDA and deliverable acceptance minutes.',
    partyALabelVi: 'Bên A (Doanh nghiệp thuê Agency)',
    partyALabelEn: 'Party A (Client Business)',
    partyBLabelVi: 'Bên B (Đơn vị Agency / Truyền thông)',
    partyBLabelEn: 'Party B (Agency)',
    documents: [
      {
        kind: 'service_agreement',
        labelVi: 'Hợp đồng dịch vụ Marketing định kỳ',
        labelEn: 'Marketing Retainer Service Agreement',
        scopeVi: 'Triển khai kế hoạch truyền thông, nội dung và quảng cáo định kỳ theo KPI và ngân sách duyệt.',
        scopeEn: 'Deliver monthly marketing campaigns, creative assets, and reporting per approved KPIs.',
      },
      {
        kind: 'nda_mutual',
        labelVi: 'NDA bảo mật dữ liệu chiến dịch',
        labelEn: 'Campaign Mutual NDA',
        scopeVi: 'Bảo mật tài khoản quảng cáo, dữ liệu khách hàng, báo cáo chuyển đổi và tài sản thương hiệu.',
        scopeEn: 'Protect ad accounts, customer lists, campaign analytics, and brand assets.',
      },
      {
        kind: 'acceptance_minutes',
        labelVi: 'Biên bản nghiệm thu kỳ dịch vụ',
        labelEn: 'Monthly Deliverable Acceptance Minutes',
        scopeVi: 'Xác nhận hoàn thành khối lượng bài đăng, chiến dịch và báo cáo làm căn cứ xuất hóa đơn.',
        scopeEn: 'Confirm completed deliverables and campaign reports for monthly invoicing.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 18,
  },
  {
    id: 'it_web_delivery',
    verticalVi: 'IT & Phần mềm',
    verticalEn: 'IT & Web',
    titleVi: 'Gói Triển khai IT / Website / Phần mềm',
    titleEn: 'IT & Web Delivery Pack',
    descriptionVi: 'Trọn bộ 4 tệp cho dự án phần mềm: hợp đồng, NDA mã nguồn, nghiệm thu bàn giao và thanh lý.',
    descriptionEn: 'Full 4-doc software pack covering service scope, source-code NDA, handover, and closure.',
    partyALabelVi: 'Bên A (Chủ đầu tư)',
    partyALabelEn: 'Party A (Client)',
    partyBLabelVi: 'Bên B (Đơn vị phát triển phần mềm)',
    partyBLabelEn: 'Party B (Software Vendor)',
    documents: [
      {
        kind: 'service_agreement',
        labelVi: 'Hợp đồng triển khai phần mềm / Website',
        labelEn: 'Software & Web Service Agreement',
        scopeVi: 'Thiết kế, lập trình, kiểm thử và triển khai hệ thống theo tài liệu yêu cầu và tiến độ mốc.',
        scopeEn: 'Design, build, test, and deploy web or software deliverables per milestone schedule.',
      },
      {
        kind: 'nda_mutual',
        labelVi: 'NDA bảo mật mã nguồn & hệ thống',
        labelEn: 'Source Code & System Mutual NDA',
        scopeVi: 'Bảo mật mã nguồn, thông tin hạ tầng, tài khoản quản trị và dữ liệu người dùng hệ thống.',
        scopeEn: 'Protect source code, infrastructure credentials, and system user data.',
      },
      {
        kind: 'acceptance_minutes',
        labelVi: 'Biên bản nghiệm thu bàn giao hệ thống',
        labelEn: 'System Handover Acceptance Minutes',
        scopeVi: 'Xác nhận bàn giao mã nguồn, tài liệu hướng dẫn và kết quả nghiệm thu chạy thử đạt yêu cầu.',
        scopeEn: 'Confirm source code handover, documentation, and UAT sign-off.',
      },
      {
        kind: 'liquidation_minutes',
        labelVi: 'Biên bản thanh lý dự án',
        labelEn: 'Project Liquidation Minutes',
        scopeVi: 'Xác nhận hoàn tất nghĩa vụ triển khai, chuyển giao bảo hành và quyết toán đợt cuối.',
        scopeEn: 'Confirm completion of delivery obligations, warranty handoff, and final payment.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 24,
  },
  {
    id: 'accounting_tax_retainer',
    verticalVi: 'Kế toán & Thuế',
    verticalEn: 'Accounting & Tax',
    titleVi: 'Gói Dịch vụ Kế toán / Thuế trọn gói',
    titleEn: 'Accounting & Tax Retainer Pack',
    descriptionVi: 'Hợp đồng dịch vụ kế toán thuế kèm NDA sổ sách chứng từ và biên bản nghiệm thu thanh lý gộp.',
    descriptionEn: 'Accounting and tax service contract with financial-records NDA and combined closure minutes.',
    partyALabelVi: 'Bên A (Doanh nghiệp sử dụng dịch vụ)',
    partyALabelEn: 'Party A (Client Business)',
    partyBLabelVi: 'Bên B (Đơn vị kế toán / đại lý thuế)',
    partyBLabelEn: 'Party B (Accounting Firm)',
    documents: [
      {
        kind: 'service_agreement',
        labelVi: 'Hợp đồng dịch vụ kế toán - thuế',
        labelEn: 'Accounting & Tax Service Agreement',
        scopeVi: 'Thực hiện hạch toán sổ sách, kê khai thuế định kỳ và lập báo cáo tài chính theo quy định.',
        scopeEn: 'Perform bookkeeping, periodic tax filings, and financial reporting per regulations.',
      },
      {
        kind: 'nda_mutual',
        labelVi: 'NDA bảo mật chứng từ và số liệu tài chính',
        labelEn: 'Financial Records Mutual NDA',
        scopeVi: 'Bảo mật hóa đơn, sao kê ngân hàng, bảng lương và toàn bộ số liệu kế toán của doanh nghiệp.',
        scopeEn: 'Protect invoices, bank statements, payroll records, and corporate financial data.',
      },
      {
        kind: 'combined_acceptance_liquidation',
        labelVi: 'Biên bản nghiệm thu & thanh lý kỳ kế toán',
        labelEn: 'Combined Period Acceptance & Liquidation',
        scopeVi: 'Xác nhận bàn giao tờ khai thuế, sổ sách kỳ kế toán và chốt thanh toán phí dịch vụ.',
        scopeEn: 'Confirm delivery of tax filings, ledgers, and final service fee settlement.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 18,
  },
  {
    id: 'clinic_training_service',
    verticalVi: 'Phòng khám & Đào tạo',
    verticalEn: 'Clinic & Training',
    titleVi: 'Gói Dịch vụ Phòng khám / Đào tạo',
    titleEn: 'Clinic & Training Service Pack',
    descriptionVi: 'Phù hợp phòng khám hoặc trung tâm đào tạo: hợp đồng dịch vụ, cộng tác chuyên gia và nghiệm thu.',
    descriptionEn: 'Tailored for clinics and training centers: service scope, specialist contract, and handover.',
    partyALabelVi: 'Bên A (Trung tâm / Phòng khám)',
    partyALabelEn: 'Party A (Clinic / Training Center)',
    partyBLabelVi: 'Bên B (Chuyên gia / Giảng viên / Đối tác)',
    partyBLabelEn: 'Party B (Specialist / Trainer)',
    documents: [
      {
        kind: 'service_agreement',
        labelVi: 'Hợp đồng cung cấp gói dịch vụ / đào tạo',
        labelEn: 'Clinic / Training Service Agreement',
        scopeVi: 'Cung cấp chương trình đào tạo hoặc dịch vụ chuyên môn theo lịch trình và chuẩn chất lượng.',
        scopeEn: 'Deliver training program or specialist service package according to agreed schedule.',
      },
      {
        kind: 'freelancer_contract',
        labelVi: 'Hợp đồng cộng tác giảng viên / chuyên gia',
        labelEn: 'Trainer / Specialist Contract',
        scopeVi: 'Phân công ca giảng dạy hoặc tư vấn chuyên môn, tài liệu giảng dạy và mức thù lao theo buổi.',
        scopeEn: 'Define specialist or instructor sessions, training materials, and per-session fee.',
      },
      {
        kind: 'acceptance_minutes',
        labelVi: 'Biên bản xác nhận hoàn thành buổi / khóa',
        labelEn: 'Session & Course Completion Minutes',
        scopeVi: 'Xác nhận số buổi đã thực hiện, danh sách kết quả và đối chiếu chi phí thanh toán.',
        scopeEn: 'Confirm completed sessions, outcomes, and payable service fee reconciliation.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 18,
  },
  {
    id: 'distribution_logistics',
    verticalVi: 'Phân phối & Giao nhận',
    verticalEn: 'Distribution & Logistics',
    titleVi: 'Gói Phân phối B2B / Giao nhận',
    titleEn: 'B2B Distribution & Logistics Pack',
    descriptionVi: 'Ký hợp đồng đại lý phân phối, đơn mua bán hàng hóa và biên bản kiểm nhận giao hàng trong một bộ.',
    descriptionEn: 'Combine distribution cooperation, goods purchase terms, and delivery acceptance in one packet.',
    partyALabelVi: 'Bên A (Bên mua / Đại lý phân phối)',
    partyALabelEn: 'Party A (Buyer / Distributor)',
    partyBLabelVi: 'Bên B (Bên bán / Nhà cung cấp)',
    partyBLabelEn: 'Party B (Seller / Supplier)',
    documents: [
      {
        kind: 'business_cooperation',
        labelVi: 'Hợp đồng đại lý / phân phối B2B',
        labelEn: 'B2B Distribution Agreement',
        scopeVi: 'Thiết lập chính sách chiết khấu, chỉ tiêu nhập hàng, khu vực phân phối và kỳ đối soát công nợ.',
        scopeEn: 'Set wholesale rebates, sales targets, territory terms, and credit settlement cycles.',
      },
      {
        kind: 'goods_purchase',
        labelVi: 'Hợp đồng mua bán lô hàng hóa',
        labelEn: 'Batch Goods Purchase Agreement',
        scopeVi: 'Quy định danh mục hàng, đơn giá, thuế GTGT, thời hạn giao nhận và điều kiện đổi trả bảo hành.',
        scopeEn: 'Define SKU quantities, unit pricing, VAT invoicing, delivery SLA, and warranty.',
      },
      {
        kind: 'acceptance_minutes',
        labelVi: 'Biên bản giao nhận và kiểm đếm hàng hóa',
        labelEn: 'Goods Delivery & Inspection Minutes',
        scopeVi: 'Xác nhận đủ số lượng, tình trạng niêm phong và chất lượng lô hàng tại điểm giao nhận.',
        scopeEn: 'Confirm delivered quantity, packaging integrity, and quality at handover point.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 18,
  },
] as const;

export function getVerticalPacketPreset(id: SignVerticalPacketPresetId): SignVerticalPacketPresetDef {
  return SIGN_VERTICAL_PACKET_PRESETS.find((preset) => preset.id === id) ?? SIGN_VERTICAL_PACKET_PRESETS[0]!;
}

export interface SignComposerDocItem extends SignStarterBundleDocDef {
  readonly id: string;
}

export function buildComposerDocsFromPreset(preset: SignVerticalPacketPresetDef): SignComposerDocItem[] {
  return preset.documents.map((doc, idx) => ({
    ...doc,
    id: `${preset.id}-${doc.kind}-${idx + 1}`,
  }));
}

export function buildComposerDocsFromKinds(
  kinds: readonly SignStarterTemplateKind[],
  prefix = 'custom',
): SignComposerDocItem[] {
  return kinds.slice(0, SIGN_PACKET_MAX_DOCS).map((kind, idx) => {
    const item = getComposerDocCatalogItem(kind);
    return {
      id: `${prefix}-${kind}-${idx + 1}`,
      kind: item.kind,
      labelVi: item.labelVi,
      labelEn: item.labelEn,
      scopeVi: item.scopeVi,
      scopeEn: item.scopeEn,
    };
  });
}

export function addComposerDocument(
  docs: readonly SignComposerDocItem[],
  kind: SignStarterTemplateKind,
  opts?: { maxDocs?: number | undefined },
): SignComposerDocItem[] {
  const maxDocs = opts?.maxDocs ?? SIGN_PACKET_MAX_DOCS;
  if (docs.length >= maxDocs) return [...docs];
  const catalogItem = getComposerDocCatalogItem(kind);
  const existingIds = new Set(docs.map((item) => item.id));
  let seq = docs.length + 1;
  let nextId = `doc-${kind}-${seq}`;
  while (existingIds.has(nextId)) {
    seq += 1;
    nextId = `doc-${kind}-${seq}`;
  }
  return [
    ...docs,
    {
      id: nextId,
      kind: catalogItem.kind,
      labelVi: catalogItem.labelVi,
      labelEn: catalogItem.labelEn,
      scopeVi: catalogItem.scopeVi,
      scopeEn: catalogItem.scopeEn,
    },
  ];
}

export function removeComposerDocument(
  docs: readonly SignComposerDocItem[],
  docId: string,
  opts?: { minDocs?: number | undefined },
): SignComposerDocItem[] {
  const minDocs = opts?.minDocs ?? SIGN_PACKET_MIN_DOCS;
  if (docs.length <= minDocs) return [...docs];
  return docs.filter((item) => item.id !== docId);
}

export function reorderComposerDocument(
  docs: readonly SignComposerDocItem[],
  index: number,
  direction: 'up' | 'down',
): SignComposerDocItem[] {
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || index >= docs.length || targetIndex < 0 || targetIndex >= docs.length) {
    return [...docs];
  }
  const next = [...docs];
  const currentItem = next[index]!;
  next[index] = next[targetIndex]!;
  next[targetIndex] = currentItem;
  return next;
}

export type ComposerSelectionValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'TOO_FEW_DOCS' | 'TOO_MANY_DOCS' };

export function validateComposerSelection(docs: readonly SignComposerDocItem[]): ComposerSelectionValidation {
  if (docs.length < SIGN_PACKET_MIN_DOCS) {
    return { ok: false, code: 'TOO_FEW_DOCS' };
  }
  if (docs.length > SIGN_PACKET_MAX_DOCS) {
    return { ok: false, code: 'TOO_MANY_DOCS' };
  }
  return { ok: true };
}

export function validateComposerByteBudget(
  byteLengths: readonly number[],
  maxBytes: number = SIGN_BUNDLE_MAX_BYTES,
): BundleTotalBytesCheck {
  return validateBundleTotalBytes(byteLengths, maxBytes);
}

export type ComposerContractValueParseResult =
  | { readonly ok: true; readonly normalized: string | null; readonly decimal: InstanceType<typeof Decimal> | null }
  | { readonly ok: false; readonly code: 'INVALID_AMOUNT' };

export function parseComposerContractValue(raw: string | null | undefined): ComposerContractValueParseResult {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, normalized: null, decimal: null };
  }
  if (!DECIMAL_VALUE_PATTERN.test(trimmed)) {
    return { ok: false, code: 'INVALID_AMOUNT' };
  }
  try {
    const decimal: InstanceType<typeof Decimal> = money(trimmed);
    if (!decimal.isFinite() || decimal.isNegative()) {
      return { ok: false, code: 'INVALID_AMOUNT' };
    }
    const normalized = decimal.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed();
    return { ok: true, normalized, decimal };
  } catch {
    return { ok: false, code: 'INVALID_AMOUNT' };
  }
}

export interface SignBundleSharedVariablesInput {
  readonly isVi: boolean;
  readonly partyAName?: string | null | undefined;
  readonly partyALabel?: string | null | undefined;
  readonly partyBName?: string | null | undefined;
  readonly partyBLabel?: string | null | undefined;
  readonly contractValue?: string | null | undefined;
  readonly currency?: SignContractCurrency | undefined;
  readonly effectiveDate?: string | undefined;
}

export function formatLocalIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function buildComposerDocVariablesList(
  docs: readonly SignComposerDocItem[],
  shared: SignBundleSharedVariablesInput,
): SignContractDraftVariables[] {
  const currency: SignContractCurrency = shared.currency === 'USD' ? 'USD' : 'VND';
  const effectiveDate =
    shared.effectiveDate && ISO_DATE_PATTERN.test(shared.effectiveDate.trim())
      ? shared.effectiveDate.trim()
      : formatLocalIsoDate();

  const parsedValue = parseComposerContractValue(shared.contractValue);
  const normalizedValue = parsedValue.ok ? parsedValue.normalized : null;

  const fallbackPartyA =
    neutralizeClientContractText(shared.partyALabel ?? '') || (shared.isVi ? 'Công ty Bên A' : 'Party A Company');
  const fallbackPartyB =
    neutralizeClientContractText(shared.partyBLabel ?? '') || (shared.isVi ? 'Đối tác Bên B' : 'Party B Counterparty');
  const partyAName = (neutralizeClientContractText(shared.partyAName ?? '') || fallbackPartyA).slice(0, 200);
  const partyBName = (neutralizeClientContractText(shared.partyBName ?? '') || fallbackPartyB).slice(0, 200);

  return docs.map((doc) => {
    const base = buildBundleDocDraftVariables(doc, {
      isVi: shared.isVi,
      orgName: partyAName,
      effectiveDate,
    });
    return {
      ...base,
      partyA: { name: partyAName },
      partyB: { name: partyBName },
      currency,
      ...(normalizedValue !== null ? { contractValue: normalizedValue } : {}),
    };
  });
}

export function buildComposerTemplateRoles(opts: {
  partyALabel: string;
  partyBLabel: string;
}): BundleTemplateRoleInput[] {
  return [
    {
      roleKey: 'party_a',
      signerRole: 'signer',
      roleLabel: opts.partyALabel.trim().slice(0, 120) || 'Party A',
      routingOrder: 1,
      deliveryMode: 'link',
      requireEmailOtp: false,
    },
    {
      roleKey: 'party_b',
      signerRole: 'signer',
      roleLabel: opts.partyBLabel.trim().slice(0, 120) || 'Party B',
      routingOrder: 2,
      deliveryMode: 'link',
      requireEmailOtp: false,
    },
  ];
}

export type SignPacketRecommendationReasonCode =
  | 'add_primary_agreement_for_minutes'
  | 'add_nda_for_service_or_freelancer'
  | 'add_acceptance_for_commercial_or_lease'
  | 'add_liquidation_for_project_closure';

export interface SignPacketRecommendation {
  readonly kind: SignStarterTemplateKind;
  readonly reasonCode: SignPacketRecommendationReasonCode;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly rationaleVi: string;
  readonly rationaleEn: string;
}

const PRIMARY_AGREEMENT_KINDS: ReadonlySet<SignStarterTemplateKind> = new Set([
  'service_agreement',
  'freelancer_contract',
  'goods_purchase',
  'office_house_lease',
  'business_cooperation',
]);

const NDA_COMPANION_TRIGGER_KINDS: ReadonlySet<SignStarterTemplateKind> = new Set([
  'service_agreement',
  'freelancer_contract',
  'business_cooperation',
]);

const MINUTES_KINDS: ReadonlySet<SignStarterTemplateKind> = new Set([
  'acceptance_minutes',
  'liquidation_minutes',
  'combined_acceptance_liquidation',
]);

export function recommendMissingPacketDocuments(
  docs: readonly SignComposerDocItem[],
): SignPacketRecommendation[] {
  if (docs.length === 0) {
    return [];
  }

  const presentKinds = new Set<SignStarterTemplateKind>(docs.map((item) => item.kind));
  const hasPrimary = [...presentKinds].some((kind) => PRIMARY_AGREEMENT_KINDS.has(kind));
  const hasMinutes = [...presentKinds].some((kind) => MINUTES_KINDS.has(kind));
  const hasNdaTrigger = [...presentKinds].some((kind) => NDA_COMPANION_TRIGGER_KINDS.has(kind));
  const hasAcceptance =
    presentKinds.has('acceptance_minutes') || presentKinds.has('combined_acceptance_liquidation');
  const hasLiquidation =
    presentKinds.has('liquidation_minutes') || presentKinds.has('combined_acceptance_liquidation');

  const suggestions: SignPacketRecommendation[] = [];

  if (hasMinutes && !hasPrimary && !presentKinds.has('service_agreement')) {
    const item = getComposerDocCatalogItem('service_agreement');
    suggestions.push({
      kind: 'service_agreement',
      reasonCode: 'add_primary_agreement_for_minutes',
      labelVi: item.labelVi,
      labelEn: item.labelEn,
      rationaleVi: 'Bộ hiện chỉ có biên bản. Nên kèm hợp đồng gốc để làm căn cứ đối chiếu.',
      rationaleEn: 'Packet currently only has minutes. Add a primary agreement as the binding reference.',
    });
  }

  if (hasNdaTrigger && !presentKinds.has('nda_mutual')) {
    const item = getComposerDocCatalogItem('nda_mutual');
    suggestions.push({
      kind: 'nda_mutual',
      reasonCode: 'add_nda_for_service_or_freelancer',
      labelVi: item.labelVi,
      labelEn: item.labelEn,
      rationaleVi: 'Hợp đồng dịch vụ / cộng tác thường cần kèm NDA 2 chiều để bảo mật dữ liệu trao đổi.',
      rationaleEn: 'Service or specialist contracts typically pair with a Mutual NDA to protect shared data.',
    });
  }

  if (hasPrimary && !hasAcceptance) {
    const item = getComposerDocCatalogItem('acceptance_minutes');
    suggestions.push({
      kind: 'acceptance_minutes',
      reasonCode: 'add_acceptance_for_commercial_or_lease',
      labelVi: item.labelVi,
      labelEn: item.labelEn,
      rationaleVi: 'Nên kèm biên bản nghiệm thu / bàn giao làm chứng từ xuất hóa đơn và thanh toán.',
      rationaleEn: 'Pair with acceptance or handover minutes to support invoicing and payment milestones.',
    });
  }

  if (hasPrimary && presentKinds.has('acceptance_minutes') && !hasLiquidation) {
    const item = getComposerDocCatalogItem('liquidation_minutes');
    suggestions.push({
      kind: 'liquidation_minutes',
      reasonCode: 'add_liquidation_for_project_closure',
      labelVi: item.labelVi,
      labelEn: item.labelEn,
      rationaleVi: 'Có thể thêm biên bản thanh lý để chốt công nợ và đóng hợp đồng gọn trong cùng bộ.',
      rationaleEn: 'Add liquidation minutes to close final settlement and contract obligations cleanly.',
    });
  }

  return suggestions;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/**
 * Stored strictly without PII or financial values: only structural preset name,
 * allowed template kinds (2-5), currency code, and save timestamp.
 */
export interface SignSavedCustomPacketPreset {
  readonly id: string;
  readonly name: string;
  readonly documentKinds: readonly SignStarterTemplateKind[];
  readonly currency: SignContractCurrency;
  readonly savedAtIso: string;
}

function getDefaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function buildCustomPacketPresetsStorageKey(orgScope: string | null | undefined): string | null {
  const clean = (orgScope ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  if (!clean) return null;
  return `${SIGN_CUSTOM_PRESET_STORAGE_PREFIX}${clean}`;
}

function parseSavedCustomPreset(raw: unknown): SignSavedCustomPacketPreset | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim() || candidate.id.length > 64) return null;
  if (typeof candidate.name !== 'string') return null;
  const name = neutralizeClientContractText(candidate.name).slice(0, SIGN_CUSTOM_PRESET_NAME_MAX);
  if (!name) return null;
  if (!Array.isArray(candidate.documentKinds)) return null;
  if (candidate.documentKinds.length < SIGN_PACKET_MIN_DOCS || candidate.documentKinds.length > SIGN_PACKET_MAX_DOCS) {
    return null;
  }
  const kinds: SignStarterTemplateKind[] = [];
  for (const kind of candidate.documentKinds) {
    if (typeof kind !== 'string' || !VALID_DOC_KINDS.has(kind)) return null;
    kinds.push(kind as SignStarterTemplateKind);
  }
  const currency: SignContractCurrency = candidate.currency === 'USD' ? 'USD' : 'VND';
  if (typeof candidate.savedAtIso !== 'string' || Number.isNaN(Date.parse(candidate.savedAtIso))) return null;

  return {
    id: candidate.id.trim(),
    name,
    documentKinds: kinds,
    currency,
    savedAtIso: candidate.savedAtIso,
  };
}

export function loadSavedCustomPacketPresets(
  orgScope: string | null | undefined,
  opts?: { storage?: StorageLike | null | undefined },
): SignSavedCustomPacketPreset[] {
  const key = buildCustomPacketPresetsStorageKey(orgScope);
  if (!key) return [];
  const storage = opts?.storage === undefined ? getDefaultStorage() : opts.storage;
  if (!storage) return [];

  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const envelope = parsed as Record<string, unknown>;
  if (envelope.version !== SIGN_CUSTOM_PRESET_SCHEMA_VERSION || !Array.isArray(envelope.presets)) {
    return [];
  }

  const out: SignSavedCustomPacketPreset[] = [];
  const seenIds = new Set<string>();
  for (const item of envelope.presets) {
    const valid = parseSavedCustomPreset(item);
    if (!valid || seenIds.has(valid.id)) continue;
    seenIds.add(valid.id);
    out.push(valid);
    if (out.length >= SIGN_CUSTOM_PRESETS_MAX) break;
  }
  return out;
}

function persistCustomPacketPresets(
  orgScope: string | null | undefined,
  presets: readonly SignSavedCustomPacketPreset[],
  storage: StorageLike | null,
): boolean {
  const key = buildCustomPacketPresetsStorageKey(orgScope);
  if (!key || !storage) return false;
  try {
    if (presets.length === 0) {
      storage.removeItem?.(key);
      return true;
    }
    storage.setItem(
      key,
      JSON.stringify({
        version: SIGN_CUSTOM_PRESET_SCHEMA_VERSION,
        presets: presets.slice(0, SIGN_CUSTOM_PRESETS_MAX),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export interface CustomPacketPresetMutationResult {
  readonly presets: SignSavedCustomPacketPreset[];
  readonly persisted: boolean;
}

export function saveCustomPacketPreset(
  orgScope: string | null | undefined,
  input: {
    name: string;
    documentKinds: readonly SignStarterTemplateKind[];
    currency?: SignContractCurrency | undefined;
  },
  opts?: { storage?: StorageLike | null | undefined; now?: Date | undefined },
): CustomPacketPresetMutationResult {
  const storage = opts?.storage === undefined ? getDefaultStorage() : opts.storage;
  const existing = loadSavedCustomPacketPresets(orgScope, { storage });
  const cleanName = neutralizeClientContractText(input.name).slice(0, SIGN_CUSTOM_PRESET_NAME_MAX);
  if (!cleanName) return { presets: existing, persisted: false };
  if (input.documentKinds.length < SIGN_PACKET_MIN_DOCS || input.documentKinds.length > SIGN_PACKET_MAX_DOCS) {
    return { presets: existing, persisted: false };
  }
  const validKinds: SignStarterTemplateKind[] = [];
  for (const kind of input.documentKinds) {
    if (!VALID_DOC_KINDS.has(kind)) return { presets: existing, persisted: false };
    validKinds.push(kind);
  }

  const nowDate = opts?.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const normalizedKey = cleanName.toLocaleLowerCase();
  const existingMatch = existing.find((item) => item.name.toLocaleLowerCase() === normalizedKey);
  const nextEntry: SignSavedCustomPacketPreset = {
    id: existingMatch?.id ?? `preset-${nowDate.getTime().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: cleanName,
    documentKinds: validKinds,
    currency: input.currency === 'USD' ? 'USD' : 'VND',
    savedAtIso: nowIso,
  };

  const merged = [nextEntry, ...existing.filter((item) => item.id !== nextEntry.id)].slice(0, SIGN_CUSTOM_PRESETS_MAX);
  const persisted = persistCustomPacketPresets(orgScope, merged, storage);
  return { presets: merged, persisted };
}

export function deleteCustomPacketPreset(
  orgScope: string | null | undefined,
  presetId: string,
  opts?: { storage?: StorageLike | null | undefined },
): CustomPacketPresetMutationResult {
  const storage = opts?.storage === undefined ? getDefaultStorage() : opts.storage;
  const existing = loadSavedCustomPacketPresets(orgScope, { storage });
  const next = existing.filter((item) => item.id !== presetId);
  const persisted = persistCustomPacketPresets(orgScope, next, storage);
  return { presets: next, persisted };
}

export interface ComposedBundleExecutionApi {
  renderStarterContractPdf: (input: SignContractDraftVariables) => Promise<{ filename: string; pdfBase64: string; pageCount: number }>;
  uploadSignPdf: (file: File) => Promise<{ fileId: string }>;
  createTemplate: (input: {
    title: string;
    description: string | null;
    routingMode: 'parallel';
    sourceFileId: string;
    copyRolesAndFields: false;
    status: 'draft';
  }) => Promise<{ templateId: string }>;
  addTemplateDocument: (input: { templateId: string; sourceFileId: string; title: string }) => Promise<unknown>;
  setTemplateRoles: (templateId: string, roles: BundleTemplateRoleInput[], routingMode: 'parallel') => Promise<unknown>;
  setTemplateFields: (templateId: string, fields: BundleTemplateFieldInput[]) => Promise<unknown>;
  createEnvelope: (input: { title: string; routingMode: 'parallel'; sourceFileId: string }) => Promise<{ envelopeId: string }>;
  addEnvelopeDocument: (input: { envelopeId: string; sourceFileId: string; title: string }) => Promise<{ documentId: string }>;
  addSigner: (input: {
    envelopeId: string;
    routingOrder: number;
    signerRole: 'signer';
    roleLabel: string;
    name: string;
    deliveryMode: 'link';
    requireEmailOtp: false;
  }) => Promise<{ signerId: string }>;
  setFields: (envelopeId: string, fields: BundleEnvelopeFieldInput[]) => Promise<unknown>;
}

export type ComposedBundleExecutionResult =
  | {
      readonly ok: true;
      readonly mode: 'template';
      readonly templateId: string;
      readonly documentCount: number;
      readonly usedOfflineFallback: boolean;
      readonly offlineFallbackCount: number;
    }
  | {
      readonly ok: true;
      readonly mode: 'draft';
      readonly envelopeId: string;
      readonly documentCount: number;
      readonly usedOfflineFallback: boolean;
      readonly offlineFallbackCount: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'TOO_FEW_DOCS'
        | 'TOO_MANY_DOCS'
        | 'INVALID_AMOUNT'
        | 'TITLE_REQUIRED'
        | 'SIZE_LIMIT_EXCEEDED'
        | 'ORG_CONTEXT_CHANGED';
    };

export async function executeComposedBundleAction(input: {
  mode: 'template' | 'draft';
  title: string;
  description?: string | undefined;
  docs: readonly SignComposerDocItem[];
  shared: SignBundleSharedVariablesInput;
  api: ComposedBundleExecutionApi;
  maxBytes?: number | undefined;
  /** Optional tenant/session guard checked before each network step; returns false to abort cleanly. */
  isContextActive?: (() => boolean) | undefined;
}): Promise<ComposedBundleExecutionResult> {
  const checkContext = (): boolean => (input.isContextActive ? input.isContextActive() : true);
  if (!checkContext()) {
    return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
  }
  const cleanTitle = neutralizeClientContractText(input.title).slice(0, 200);
  if (!cleanTitle) {
    return { ok: false, code: 'TITLE_REQUIRED' };
  }
  const selectionCheck = validateComposerSelection(input.docs);
  if (!selectionCheck.ok) {
    return { ok: false, code: selectionCheck.code };
  }
  const valueCheck = parseComposerContractValue(input.shared.contractValue);
  if (!valueCheck.ok) {
    return { ok: false, code: valueCheck.code };
  }

  const variablesList = buildComposerDocVariablesList(input.docs, input.shared);
  const renderedDocs: Array<{ docLabel: string; filename: string; bytes: Uint8Array; pageCount: number }> = [];
  let offlineFallbackCount = 0;

  for (let idx = 0; idx < input.docs.length; idx += 1) {
    if (!checkContext()) {
      return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
    }
    const doc = input.docs[idx]!;
    const variables = variablesList[idx]!;
    const docLabel = input.shared.isVi ? doc.labelVi : doc.labelEn;
    try {
      const rendered = await input.api.renderStarterContractPdf(variables);
      renderedDocs.push({
        docLabel,
        filename: rendered.filename,
        bytes: base64ToPdfBytes(rendered.pdfBase64),
        pageCount: Math.max(1, rendered.pageCount),
      });
    } catch {
      offlineFallbackCount += 1;
      const fallbackFilename = `${doc.kind.replace(/_/g, '-')}-${idx + 1}.pdf`;
      renderedDocs.push({
        docLabel,
        filename: fallbackFilename,
        bytes: buildOfflineStarterContractPdfBytes(variables),
        pageCount: 1,
      });
    }
  }

  const byteCheck = validateComposerByteBudget(
    renderedDocs.map((doc) => doc.bytes.byteLength),
    input.maxBytes ?? SIGN_BUNDLE_MAX_BYTES,
  );
  if (!byteCheck.ok) {
    return { ok: false, code: 'SIZE_LIMIT_EXCEEDED' };
  }

  const uploadedDocs: Array<{ docLabel: string; fileId: string; pageCount: number }> = [];
  for (const doc of renderedDocs) {
    if (!checkContext()) {
      return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
    }
    const copy = new Uint8Array(doc.bytes.byteLength);
    copy.set(doc.bytes);
    const pdfFile = new File([copy], doc.filename, { type: 'application/pdf' });
    const uploaded = await input.api.uploadSignPdf(pdfFile);
    uploadedDocs.push({
      docLabel: doc.docLabel,
      fileId: uploaded.fileId,
      pageCount: doc.pageCount,
    });
  }

  if (!checkContext()) {
    return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
  }

  const firstDoc = uploadedDocs[0]!;
  const partyALabel =
    neutralizeClientContractText(input.shared.partyALabel ?? '') ||
    (input.shared.isVi ? 'Bên A (Đơn vị gửi)' : 'Party A (Sender)');
  const partyBLabel =
    neutralizeClientContractText(input.shared.partyBLabel ?? '') ||
    (input.shared.isVi ? 'Bên B (Đối tác)' : 'Party B (Counterparty)');

  if (input.mode === 'template') {
    const created = await input.api.createTemplate({
      title: cleanTitle,
      description: input.description?.trim() ? neutralizeClientContractText(input.description).slice(0, 500) : null,
      routingMode: 'parallel',
      sourceFileId: firstDoc.fileId,
      copyRolesAndFields: false,
      status: 'draft',
    });

    for (let idx = 1; idx < uploadedDocs.length; idx += 1) {
      if (!checkContext()) {
        return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
      }
      const doc = uploadedDocs[idx]!;
      await input.api.addTemplateDocument({
        templateId: created.templateId,
        sourceFileId: doc.fileId,
        title: doc.docLabel,
      });
    }

    if (!checkContext()) {
      return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
    }
    await input.api.setTemplateRoles(
      created.templateId,
      buildComposerTemplateRoles({ partyALabel, partyBLabel }),
      'parallel',
    );
    if (!checkContext()) {
      return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
    }
    await input.api.setTemplateFields(
      created.templateId,
      buildBundleTemplateFields(
        uploadedDocs.map((doc, idx) => ({ docIndex: idx + 1, pageNumber: doc.pageCount })),
        input.shared.isVi,
      ),
    );

    return {
      ok: true,
      mode: 'template',
      templateId: created.templateId,
      documentCount: uploadedDocs.length,
      usedOfflineFallback: offlineFallbackCount > 0,
      offlineFallbackCount,
    };
  }

  const createdEnvelope = await input.api.createEnvelope({
    title: cleanTitle,
    routingMode: 'parallel',
    sourceFileId: firstDoc.fileId,
  });

  const docTargets: Array<{ documentId: string | null; docIndex: number; pageNumber: number }> = [
    { documentId: null, docIndex: 1, pageNumber: firstDoc.pageCount },
  ];
  for (let idx = 1; idx < uploadedDocs.length; idx += 1) {
    if (!checkContext()) {
      return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
    }
    const doc = uploadedDocs[idx]!;
    const added = await input.api.addEnvelopeDocument({
      envelopeId: createdEnvelope.envelopeId,
      sourceFileId: doc.fileId,
      title: doc.docLabel,
    });
    docTargets.push({
      documentId: added.documentId,
      docIndex: idx + 1,
      pageNumber: doc.pageCount,
    });
  }

  if (!checkContext()) {
    return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
  }

  const partyAName = (neutralizeClientContractText(input.shared.partyAName ?? '') || partyALabel).slice(0, 200);
  const partyBName = (neutralizeClientContractText(input.shared.partyBName ?? '') || partyBLabel).slice(0, 200);

  const partyASigner = await input.api.addSigner({
    envelopeId: createdEnvelope.envelopeId,
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: partyALabel.slice(0, 120),
    name: partyAName,
    deliveryMode: 'link',
    requireEmailOtp: false,
  });
  if (!checkContext()) {
    return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
  }
  const partyBSigner = await input.api.addSigner({
    envelopeId: createdEnvelope.envelopeId,
    routingOrder: 2,
    signerRole: 'signer',
    roleLabel: partyBLabel.slice(0, 120),
    name: partyBName,
    deliveryMode: 'link',
    requireEmailOtp: false,
  });

  if (!checkContext()) {
    return { ok: false, code: 'ORG_CONTEXT_CHANGED' };
  }
  await input.api.setFields(
    createdEnvelope.envelopeId,
    buildBundleDraftEnvelopeFields(
      docTargets,
      { partyASignerId: partyASigner.signerId, partyBSignerId: partyBSigner.signerId },
      input.shared.isVi,
    ),
  );

  return {
    ok: true,
    mode: 'draft',
    envelopeId: createdEnvelope.envelopeId,
    documentCount: uploadedDocs.length,
    usedOfflineFallback: offlineFallbackCount > 0,
    offlineFallbackCount,
  };
}
