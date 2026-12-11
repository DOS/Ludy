// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese SME 1-click multi-file contract bundle starter catalog and pure field/size builders (Slice 53, #8069).
import type { SignContractDraftVariables, SignStarterTemplateKind } from '@ludy/kernel-contract';
import type { SignDeliveryMode, SignFieldType, SignSignerRole } from './sign-fields.ts';

export const SIGN_BUNDLE_MAX_BYTES = 25 * 1024 * 1024;

export const SIGN_STARTER_BUNDLE_IDS = [
  'service_nda',
  'project_full_pack',
  'office_lease_handover',
  'freelancer_nda',
  'goods_acceptance',
] as const;

export type SignStarterBundleId = (typeof SIGN_STARTER_BUNDLE_IDS)[number];

export interface SignStarterBundleDocDef {
  readonly kind: SignStarterTemplateKind;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly scopeVi: string;
  readonly scopeEn: string;
}

export interface SignStarterBundleDef {
  readonly id: SignStarterBundleId;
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

export const SIGN_STARTER_BUNDLES: readonly SignStarterBundleDef[] = [
  {
    id: 'service_nda',
    titleVi: 'Bộ Hợp đồng dịch vụ + NDA',
    titleEn: 'Service Agreement + Mutual NDA',
    descriptionVi: 'Chốt phạm vi dịch vụ B2B kèm cam kết bảo mật hai chiều trong cùng một lượt ký.',
    descriptionEn: 'Close B2B service scope together with a mutual confidentiality agreement in one packet.',
    partyALabelVi: 'Bên A (Bên sử dụng dịch vụ)',
    partyALabelEn: 'Party A (Client)',
    partyBLabelVi: 'Bên B (Bên cung cấp dịch vụ)',
    partyBLabelEn: 'Party B (Provider)',
    documents: [
      {
        kind: 'service_agreement',
        labelVi: 'Hợp đồng dịch vụ',
        labelEn: 'Service Agreement',
        scopeVi: 'Cung cấp dịch vụ theo phạm vi, tiến độ nghiệm thu và điều khoản thanh toán đã thống nhất.',
        scopeEn: 'Deliver agreed B2B services with milestone acceptance and payment terms.',
      },
      {
        kind: 'nda_mutual',
        labelVi: 'NDA 2 chiều',
        labelEn: 'Mutual NDA',
        scopeVi: 'Bảo mật thông tin kinh doanh, dữ liệu khách hàng và tài liệu kỹ thuật trao đổi giữa hai bên.',
        scopeEn: 'Protect confidential commercial, customer, and technical information shared by both parties.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 12,
  },
  {
    id: 'project_full_pack',
    titleVi: 'Bộ Dự án trọn gói (HĐ + Nghiệm thu + Thanh lý)',
    titleEn: 'Full Project Pack (Service + Acceptance + Liquidation)',
    descriptionVi: 'Đủ 3 hồ sơ từ ký triển khai, bàn giao nghiệm thu đến thanh lý quyết toán dự án.',
    descriptionEn: 'Complete 3-document project pack from service kickoff to handover acceptance and closure.',
    partyALabelVi: 'Bên A (Chủ đầu tư / Khách hàng)',
    partyALabelEn: 'Party A (Client)',
    partyBLabelVi: 'Bên B (Đơn vị triển khai)',
    partyBLabelEn: 'Party B (Contractor)',
    documents: [
      {
        kind: 'service_agreement',
        labelVi: 'Hợp đồng dịch vụ',
        labelEn: 'Service Agreement',
        scopeVi: 'Triển khai hạng mục dự án theo phạm vi, lịch bàn giao và mức phí đã thống nhất.',
        scopeEn: 'Execute project deliverables according to agreed scope, schedule, and fees.',
      },
      {
        kind: 'acceptance_minutes',
        labelVi: 'Biên bản nghiệm thu',
        labelEn: 'Acceptance Minutes',
        scopeVi: 'Xác nhận kết quả bàn giao và chất lượng nghiệm thu hạng mục hoàn thành.',
        scopeEn: 'Confirm deliverable handover and acceptance quality for completed milestones.',
      },
      {
        kind: 'liquidation_minutes',
        labelVi: 'Biên bản thanh lý',
        labelEn: 'Liquidation Minutes',
        scopeVi: 'Chốt hoàn thành nghĩa vụ hợp đồng, đối chiếu công nợ và quyết toán đợt cuối.',
        scopeEn: 'Confirm full performance, final settlement balance, and clean contract closure.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 18,
  },
  {
    id: 'office_lease_handover',
    titleVi: 'Bộ Thuê văn phòng / nhà + Biên bản bàn giao',
    titleEn: 'Office Lease + Handover Minutes',
    descriptionVi: 'Ký hợp đồng thuê mặt bằng cùng biên bản bàn giao hiện trạng và tài sản đi kèm.',
    descriptionEn: 'Sign office or house lease terms together with premises handover minutes.',
    partyALabelVi: 'Bên A (Bên cho thuê)',
    partyALabelEn: 'Party A (Landlord)',
    partyBLabelVi: 'Bên B (Bên thuê)',
    partyBLabelEn: 'Party B (Tenant)',
    documents: [
      {
        kind: 'office_house_lease',
        labelVi: 'Hợp đồng thuê văn phòng / nhà ở',
        labelEn: 'Office & House Lease',
        scopeVi: 'Cho thuê mặt bằng văn phòng hoặc nhà ở theo tiền cọc, giá thuê và kỳ thanh toán thỏa thuận.',
        scopeEn: 'Lease office or residential premises with deposit, rent schedule, and usage terms.',
      },
      {
        kind: 'acceptance_minutes',
        labelVi: 'Biên bản bàn giao',
        labelEn: 'Handover Minutes',
        scopeVi: 'Ghi nhận hiện trạng mặt bằng, chìa khóa, công tơ điện nước và trang thiết bị bàn giao.',
        scopeEn: 'Record premises condition, keys, utility meters, and handed-over equipment.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 12,
  },
  {
    id: 'freelancer_nda',
    titleVi: 'Bộ Cộng tác viên + NDA',
    titleEn: 'Freelancer Contract + Mutual NDA',
    descriptionVi: 'Thuê cộng tác viên độc lập kèm cam kết bảo mật và quyền sở hữu sản phẩm bàn giao.',
    descriptionEn: 'Onboard an independent contractor with IP handover and mutual confidentiality terms.',
    partyALabelVi: 'Bên A (Doanh nghiệp thuê)',
    partyALabelEn: 'Party A (Hiring Company)',
    partyBLabelVi: 'Bên B (Cộng tác viên)',
    partyBLabelEn: 'Party B (Freelancer)',
    documents: [
      {
        kind: 'freelancer_contract',
        labelVi: 'Hợp đồng cộng tác viên',
        labelEn: 'Freelancer Contract',
        scopeVi: 'Thực hiện công việc độc lập theo đầu mục bàn giao, quyền sở hữu trí tuệ và thù lao thỏa thuận.',
        scopeEn: 'Perform independent contractor deliverables with IP assignment and agreed fee.',
      },
      {
        kind: 'nda_mutual',
        labelVi: 'NDA 2 chiều',
        labelEn: 'Mutual NDA',
        scopeVi: 'Bảo mật mã nguồn, tài liệu nội bộ và dữ liệu dự án trong và sau thời gian hợp tác.',
        scopeEn: 'Protect source code, internal files, and project data during and after engagement.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 12,
  },
  {
    id: 'goods_acceptance',
    titleVi: 'Bộ Mua bán hàng hóa + Biên bản nghiệm thu',
    titleEn: 'Goods Purchase + Acceptance Minutes',
    descriptionVi: 'Đặt mua hàng hóa kèm biên bản kiểm nhận giao hàng làm căn cứ xuất hóa đơn và thanh toán.',
    descriptionEn: 'Purchase commercial goods with delivery acceptance minutes for invoicing and settlement.',
    partyALabelVi: 'Bên A (Bên mua)',
    partyALabelEn: 'Party A (Buyer)',
    partyBLabelVi: 'Bên B (Bên bán)',
    partyBLabelEn: 'Party B (Seller)',
    documents: [
      {
        kind: 'goods_purchase',
        labelVi: 'Hợp đồng mua bán hàng hóa',
        labelEn: 'Goods Purchase Agreement',
        scopeVi: 'Mua bán hàng hóa theo danh mục, quy cách, tiến độ giao nhận, thuế GTGT và bảo hành.',
        scopeEn: 'Supply and purchase goods with specifications, delivery schedule, VAT invoice, and warranty.',
      },
      {
        kind: 'acceptance_minutes',
        labelVi: 'Biên bản nghiệm thu',
        labelEn: 'Acceptance Minutes',
        scopeVi: 'Xác nhận số lượng, chất lượng hàng hóa đã giao nhận đầy đủ giữa Bên mua và Bên bán.',
        scopeEn: 'Confirm delivered goods quantity and quality accepted by both buyer and seller.',
      },
    ],
    defaultRolesCount: 2,
    defaultFieldsCount: 12,
  },
] as const;

export interface BundleTemplateRoleInput {
  roleKey: 'party_a' | 'party_b';
  signerRole: SignSignerRole;
  roleLabel: string;
  routingOrder: number;
  deliveryMode: SignDeliveryMode;
  requireEmailOtp: boolean;
}

export interface BundleTemplateFieldInput {
  roleKey: 'party_a' | 'party_b';
  docIndex: number;
  fieldKey: string;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label: string;
  required: boolean;
  fontSizePt?: number;
}

export interface BundleEnvelopeFieldInput {
  documentId: string | null;
  signerId: string;
  fieldKey: string;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label: string;
  required: boolean;
  proposedByAi: boolean;
  fontSizePt?: number;
}

export type BundleTotalBytesCheck =
  | { readonly ok: true; readonly totalBytes: number }
  | { readonly ok: false; readonly totalBytes: number; readonly maxBytes: number };

const DEFAULT_EFFECTIVE_DATE = () => new Date().toISOString().slice(0, 10);

export function buildBundleDocDraftVariables(
  doc: SignStarterBundleDocDef,
  opts: {
    orgName?: string | null | undefined;
    isVi: boolean;
    effectiveDate?: string | undefined;
  },
): SignContractDraftVariables {
  const effectiveDate = opts.effectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.effectiveDate)
    ? opts.effectiveDate
    : DEFAULT_EFFECTIVE_DATE();
  const cleanOrgName = opts.orgName?.trim() || (opts.isVi ? 'Công ty Bên A' : 'Party A Company');
  const partnerPlaceholder = opts.isVi ? 'Đối tác Bên B' : 'Party B Counterparty';

  return {
    templateKind: doc.kind,
    partyA: { name: cleanOrgName.slice(0, 200) },
    partyB: { name: partnerPlaceholder },
    scopeSummary: opts.isVi ? doc.scopeVi : doc.scopeEn,
    currency: 'VND',
    effectiveDate,
    customClauses: [],
  };
}

export function buildBundleTemplateRoles(bundle: SignStarterBundleDef, isVi: boolean): BundleTemplateRoleInput[] {
  return [
    {
      roleKey: 'party_a',
      signerRole: 'signer',
      roleLabel: isVi ? bundle.partyALabelVi : bundle.partyALabelEn,
      routingOrder: 1,
      deliveryMode: 'link',
      requireEmailOtp: false,
    },
    {
      roleKey: 'party_b',
      signerRole: 'signer',
      roleLabel: isVi ? bundle.partyBLabelVi : bundle.partyBLabelEn,
      routingOrder: 2,
      deliveryMode: 'link',
      requireEmailOtp: false,
    },
  ];
}

interface DocFieldBlueprint {
  readonly roleKey: 'party_a' | 'party_b';
  readonly suffix: 'signature' | 'date' | 'signer_name';
  readonly fieldType: SignFieldType;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly wNorm: number;
  readonly hNorm: number;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly fontSizePt?: number;
}

const TWO_PARTY_DOC_FIELD_BLUEPRINTS: readonly DocFieldBlueprint[] = [
  {
    roleKey: 'party_a',
    suffix: 'signature',
    fieldType: 'signature',
    xNorm: 0.08,
    yNorm: 0.72,
    wNorm: 0.38,
    hNorm: 0.08,
    labelVi: 'Chữ ký Bên A',
    labelEn: 'Party A Signature',
  },
  {
    roleKey: 'party_a',
    suffix: 'date',
    fieldType: 'date',
    xNorm: 0.08,
    yNorm: 0.82,
    wNorm: 0.38,
    hNorm: 0.04,
    labelVi: 'Ngày ký Bên A',
    labelEn: 'Party A Date',
    fontSizePt: 10,
  },
  {
    roleKey: 'party_a',
    suffix: 'signer_name',
    fieldType: 'text',
    xNorm: 0.08,
    yNorm: 0.88,
    wNorm: 0.38,
    hNorm: 0.04,
    labelVi: 'Họ tên Bên A',
    labelEn: 'Party A Full Name',
    fontSizePt: 10,
  },
  {
    roleKey: 'party_b',
    suffix: 'signature',
    fieldType: 'signature',
    xNorm: 0.54,
    yNorm: 0.72,
    wNorm: 0.38,
    hNorm: 0.08,
    labelVi: 'Chữ ký Bên B',
    labelEn: 'Party B Signature',
  },
  {
    roleKey: 'party_b',
    suffix: 'date',
    fieldType: 'date',
    xNorm: 0.54,
    yNorm: 0.82,
    wNorm: 0.38,
    hNorm: 0.04,
    labelVi: 'Ngày ký Bên B',
    labelEn: 'Party B Date',
    fontSizePt: 10,
  },
  {
    roleKey: 'party_b',
    suffix: 'signer_name',
    fieldType: 'text',
    xNorm: 0.54,
    yNorm: 0.88,
    wNorm: 0.38,
    hNorm: 0.04,
    labelVi: 'Họ tên Bên B',
    labelEn: 'Party B Full Name',
    fontSizePt: 10,
  },
] as const;

export function buildBundleTemplateFields(
  docs: ReadonlyArray<{ docIndex: number; pageNumber: number }>,
  isVi: boolean,
): BundleTemplateFieldInput[] {
  const fields: BundleTemplateFieldInput[] = [];
  for (const doc of docs) {
    const docIndex = Math.max(1, Math.floor(doc.docIndex));
    const pageNumber = Math.max(1, Math.floor(doc.pageNumber));
    for (const bp of TWO_PARTY_DOC_FIELD_BLUEPRINTS) {
      fields.push({
        roleKey: bp.roleKey,
        docIndex,
        fieldKey: `d${docIndex}_${bp.roleKey}_${bp.suffix}`,
        fieldType: bp.fieldType,
        pageNumber,
        xNorm: bp.xNorm,
        yNorm: bp.yNorm,
        wNorm: bp.wNorm,
        hNorm: bp.hNorm,
        label: isVi ? bp.labelVi : bp.labelEn,
        required: true,
        ...(bp.fontSizePt !== undefined ? { fontSizePt: bp.fontSizePt } : {}),
      });
    }
  }
  return fields;
}

export function buildBundleDraftEnvelopeFields(
  docs: ReadonlyArray<{ documentId: string | null; docIndex: number; pageNumber: number }>,
  signers: { partyASignerId: string; partyBSignerId: string },
  isVi: boolean,
): BundleEnvelopeFieldInput[] {
  const fields: BundleEnvelopeFieldInput[] = [];
  for (const doc of docs) {
    const docIndex = Math.max(1, Math.floor(doc.docIndex));
    const pageNumber = Math.max(1, Math.floor(doc.pageNumber));
    for (const bp of TWO_PARTY_DOC_FIELD_BLUEPRINTS) {
      fields.push({
        documentId: doc.documentId,
        signerId: bp.roleKey === 'party_a' ? signers.partyASignerId : signers.partyBSignerId,
        fieldKey: `d${docIndex}_${bp.roleKey}_${bp.suffix}`,
        fieldType: bp.fieldType,
        pageNumber,
        xNorm: bp.xNorm,
        yNorm: bp.yNorm,
        wNorm: bp.wNorm,
        hNorm: bp.hNorm,
        label: isVi ? bp.labelVi : bp.labelEn,
        required: true,
        proposedByAi: false,
        ...(bp.fontSizePt !== undefined ? { fontSizePt: bp.fontSizePt } : {}),
      });
    }
  }
  return fields;
}

export function validateBundleTotalBytes(
  byteLengths: readonly number[],
  maxBytes: number = SIGN_BUNDLE_MAX_BYTES,
): BundleTotalBytesCheck {
  let totalBytes = 0;
  for (const size of byteLengths) {
    if (!Number.isFinite(size) || size < 0) {
      return { ok: false, totalBytes: maxBytes + 1, maxBytes };
    }
    totalBytes += size;
  }
  if (totalBytes > maxBytes) {
    return { ok: false, totalBytes, maxBytes };
  }
  return { ok: true, totalBytes };
}
